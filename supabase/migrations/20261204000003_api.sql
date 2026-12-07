-- Secret Santa: public API.
--
-- These SECURITY DEFINER functions are the only way in. The browser calls
-- them through the Data API (POST /rest/v1/rpc/<name>) with the public anon
-- key plus the user's opaque session token as `p_session`. Each function
-- resolves the caller and enforces access before touching any data.
--
-- Functions whose names start with `auth_`, `admin_account` and
-- `invites_create` are callable by the service role only (Edge Functions).
--
-- Error convention: the exception message is a machine-readable code
-- (unauthorised, forbidden, not_found, wrong_stage, ...) and the DETAIL is a
-- human-readable sentence the front end shows as-is.

-- ===========================================================================
-- Service-only: sign-in (called by Edge Functions holding the secret pepper)
-- ===========================================================================

create or replace function public.auth_rate_hit(p_bucket text, p_max int, p_window_seconds int)
returns boolean
language sql volatile security definer
set search_path = ''
as $$ select app.rate_hit(p_bucket, p_max, make_interval(secs => p_window_seconds)) $$;

create or replace function public.auth_store_code(p_email_hash text, p_code_hash text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  update app.auth_codes set consumed_at = now()
   where email_hash = p_email_hash and consumed_at is null;
  insert into app.auth_codes(email_hash, code_hash) values (p_email_hash, p_code_hash);
end $$;

-- Returns {ok, is_new} or {ok:false, error, detail}. Never raises on a wrong
-- code, so the failed-attempt counter is committed.
-- Shared by every sign-in method: find or create the account (by email
-- hash only), refuse deactivated accounts, and open a session.
create or replace function app.start_session(
  p_email_hash text, p_token_hash text, p_device text, p_is_admin boolean, p_method text
) returns jsonb
language plpgsql volatile
set search_path = ''
as $$
declare
  u      app.users;
  is_new boolean := false;
begin
  select * into u from app.users where email_hash = p_email_hash for update;
  if not found then
    insert into app.users(email_hash, is_admin) values (p_email_hash, coalesce(p_is_admin, false))
    returning * into u;
    is_new := true;
  elsif u.deactivated_at is not null then
    return jsonb_build_object('ok', false, 'error', 'deactivated',
      'detail', 'This account has been deactivated. Contact the app admin if this is a mistake.');
  else
    update app.users set is_admin = coalesce(p_is_admin, false), last_seen_at = now()
     where id = u.id;
  end if;

  insert into app.sessions(user_id, token_hash, device_label)
  values (u.id, p_token_hash, left(coalesce(nullif(p_device, ''), 'Unknown device'), 80));

  perform app.track(u.id, 'sign_in_completed', jsonb_build_object('is_new', is_new, 'method', p_method));
  return jsonb_build_object('ok', true, 'is_new', is_new);
end $$;

create or replace function public.auth_verify_code(
  p_email_hash text, p_code_hash text, p_token_hash text, p_device text, p_is_admin boolean
) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  c      app.auth_codes;
begin
  select * into c from app.auth_codes
   where email_hash = p_email_hash and consumed_at is null and expires_at > now()
   order by created_at desc limit 1
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'code_expired',
      'detail', 'That code has expired. Please request a new one.');
  end if;
  if c.attempts >= 5 then
    return jsonb_build_object('ok', false, 'error', 'too_many_attempts',
      'detail', 'Too many wrong attempts. Please request a new code.');
  end if;
  if c.code_hash <> p_code_hash then
    update app.auth_codes set attempts = attempts + 1 where id = c.id;
    return jsonb_build_object('ok', false, 'error', 'invalid_code',
      'detail', 'That code is not right. Check the email and try again.');
  end if;

  update app.auth_codes set consumed_at = now() where id = c.id;
  return app.start_session(p_email_hash, p_token_hash, p_device, p_is_admin, 'code');
end $$;

-- Sign-in with Google. The Edge Function has already verified the ID token
-- (signature, audience, expiry, Workspace domain); here we make sure each
-- token's nonce is used once, then start the session.
create or replace function public.auth_google_sign_in(
  p_email_hash text, p_nonce_hash text, p_token_hash text, p_device text, p_is_admin boolean
) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  if coalesce(p_nonce_hash, '') = '' or not app.rate_hit('google_nonce:' || p_nonce_hash, 1, interval '1 day') then
    return jsonb_build_object('ok', false, 'error', 'invalid_token',
      'detail', 'That sign-in link has already been used. Please sign in again.');
  end if;
  return app.start_session(p_email_hash, p_token_hash, p_device, p_is_admin, 'google');
end $$;

-- Admin action on an account identified by email hash (the Edge Function
-- hashes the email the admin typed). Requires an admin session.
create or replace function public.admin_account(p_session text, p_email_hash text, p_action text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  a app.users := app.require_admin(p_session);
  u app.users;
  m record;
  n int;
begin
  select * into u from app.users where email_hash = p_email_hash for update;
  if not found then
    perform app.fail('not_found', 'No account has signed in with that email.');
  end if;

  if p_action = 'deactivate' then
    if u.id = a.id then perform app.fail('forbidden', 'You cannot deactivate yourself.'); end if;
    update app.users set deactivated_at = now() where id = u.id;
    delete from app.sessions where user_id = u.id;
    for m in select ms.group_id from app.memberships ms join app.groups g on g.id = ms.group_id
              where ms.user_id = u.id and g.status in ('open', 'drawn') loop
      perform app.remove_from_group(m.group_id, u.id);
    end loop;
  elsif p_action = 'reactivate' then
    update app.users set deactivated_at = null where id = u.id;
  elsif p_action = 'revoke_sessions' then
    delete from app.sessions where user_id = u.id;
  elsif p_action = 'delete' then
    perform app.delete_user(u.id, 'admin');
    return jsonb_build_object('ok', true, 'action', p_action);
  elsif p_action = 'lookup' then
    null;
  else
    perform app.fail('bad_request', 'Unknown action.');
  end if;

  if p_action <> 'lookup' then
    perform app.audit('admin_' || p_action, 'admin');
  end if;

  select count(*) into n from app.sessions where user_id = u.id and expires_at > now();
  select * into u from app.users where id = u.id;
  return jsonb_build_object(
    'ok', true, 'action', p_action,
    'display_name', u.display_name,
    'deactivated', u.deactivated_at is not null,
    'active_sessions', n,
    'groups', (select count(*) from app.memberships where user_id = u.id));
end $$;

-- Record email invites created by the send-invites Edge Function. Only token
-- hashes are stored; the addresses are never seen by the database.
create or replace function public.invites_create(p_session text, p_group uuid, p_token_hashes text[])
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  g app.groups;
  n int := coalesce(array_length(p_token_hashes, 1), 0);
begin
  perform app.membership(p_group, u.id);
  g := app.lock_group(p_group, array['open']);
  if n = 0 then return jsonb_build_object('created', 0, 'group_name', g.name); end if;
  if n > 50 then
    perform app.fail('too_many', 'You can invite up to 50 people at a time.');
  end if;
  if not app.rate_hit('invites:' || u.id, 200, interval '1 day') then
    perform app.fail('rate_limited', 'You have sent a lot of invites today. Please try again tomorrow.');
  end if;
  insert into app.invites(group_id, token_hash, created_by)
  select p_group, h, u.id from unnest(p_token_hashes) h;
  perform app.track(u.id, 'invite_sent', jsonb_build_object('channel', 'email', 'count', n));
  return jsonb_build_object('created', n, 'group_name', g.name,
                            'inviter', coalesce(nullif(u.display_name, ''), 'A colleague'));
end $$;

-- ===========================================================================
-- Public: health and housekeeping
-- ===========================================================================

-- Called daily by the keep-alive GitHub Action. Doing real work keeps a free
-- Supabase project from pausing. Also runs due scheduled jobs (automatic
-- draws, auto-close), at most once an hour no matter who calls it.
create or replace function public.ping() returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  jobs jsonb := null;
begin
  if app.rate_hit('ping:scheduled', 1, interval '1 hour') then
    jobs := app.run_scheduled();
  end if;
  return jsonb_build_object('ok', true, 'at', now(), 'jobs', jobs);
end $$;

-- ===========================================================================
-- Public: account, profile and sessions
-- ===========================================================================

create or replace function public.me(p_session text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  return jsonb_build_object(
    'id', u.id,
    'display_name', u.display_name,
    'department', u.department,
    'avatar_emoji', u.avatar_emoji,
    'is_admin', u.is_admin,
    'analytics_opt_out', u.analytics_opt_out,
    'onboarded', u.consented_at is not null,
    'created_at', u.created_at,
    'unread_notifications',
      (select count(*) from app.notifications where user_id = u.id and read_at is null));
end $$;

-- Called each time the app opens: silently extends the session (sessions
-- last ~a year from last use) and records session_started.
create or replace function public.session_touch(p_session text, p_device_type text, p_device_label text)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u    app.users := app.caller(p_session);
  prev timestamptz;
begin
  select last_seen_at into prev from app.sessions where token_hash = app.sha256(p_session);
  update app.sessions
     set last_seen_at = now(),
         expires_at = now() + interval '400 days',
         device_label = coalesce(left(nullif(p_device_label, ''), 80), device_label)
   where token_hash = app.sha256(p_session);
  update app.users set last_seen_at = now() where id = u.id;
  -- Count an app open at most once per 30 minutes per device.
  if prev is null or prev < now() - interval '30 minutes' or not exists (
       select 1 from app.events where analytics_id = u.analytics_id and name = 'session_started') then
    perform app.track(u.id, 'session_started', jsonb_build_object(
      'device_type', case when p_device_type in ('mobile', 'tablet', 'desktop') then p_device_type else 'unknown' end));
  end if;
  return public.me(p_session);
end $$;

-- Finish first-time onboarding: display name, team, privacy consent and the
-- analytics choice.
create or replace function public.onboarding_complete(
  p_session text, p_display_name text, p_department text, p_avatar_emoji text, p_analytics_opt_out boolean
) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  if char_length(trim(coalesce(p_display_name, ''))) = 0 then
    perform app.fail('bad_request', 'Please choose a display name.');
  end if;
  update app.users
     set display_name = left(trim(p_display_name), 60),
         department = nullif(left(trim(coalesce(p_department, '')), 60), ''),
         avatar_emoji = nullif(left(coalesce(p_avatar_emoji, ''), 16), ''),
         analytics_opt_out = coalesce(p_analytics_opt_out, false),
         consented_at = coalesce(consented_at, now())
   where id = u.id;
  if coalesce(p_analytics_opt_out, false) then
    delete from app.events where analytics_id = u.analytics_id;
  else
    perform app.track(u.id, 'onboarding_completed', jsonb_build_object('has_department', p_department is not null and p_department <> ''));
  end if;
  return public.me(p_session);
end $$;

create or replace function public.profile_update(
  p_session text, p_display_name text, p_department text, p_avatar_emoji text
) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  if char_length(trim(coalesce(p_display_name, ''))) = 0 then
    perform app.fail('bad_request', 'Your display name cannot be empty.');
  end if;
  update app.users
     set display_name = left(trim(p_display_name), 60),
         department = nullif(left(trim(coalesce(p_department, '')), 60), ''),
         avatar_emoji = nullif(left(coalesce(p_avatar_emoji, ''), 16), '')
   where id = u.id;
  return public.me(p_session);
end $$;

create or replace function public.preferences_get(p_session text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  p app.preferences;
begin
  select * into p from app.preferences where user_id = u.id;
  if not found then
    return jsonb_build_object('wishlist', '', 'likes', '', 'dislikes', '', 'avoid', '',
                              'note', '', 'delivery', '', 'remote', false);
  end if;
  return jsonb_build_object('wishlist', p.wishlist, 'likes', p.likes, 'dislikes', p.dislikes,
                            'avoid', p.avoid, 'note', p.note, 'delivery', p.delivery,
                            'remote', p.remote, 'updated_at', p.updated_at);
end $$;

create or replace function public.preferences_update(p_session text, p_prefs jsonb) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  insert into app.preferences as p (user_id, wishlist, likes, dislikes, avoid, note, delivery, remote, updated_at)
  values (u.id,
          left(coalesce(p_prefs->>'wishlist', ''), 2000),
          left(coalesce(p_prefs->>'likes', ''), 1000),
          left(coalesce(p_prefs->>'dislikes', ''), 1000),
          left(coalesce(p_prefs->>'avoid', ''), 1000),
          left(coalesce(p_prefs->>'note', ''), 1000),
          left(coalesce(p_prefs->>'delivery', ''), 500),
          coalesce((p_prefs->>'remote')::boolean, false),
          now())
  on conflict (user_id) do update set
    wishlist = excluded.wishlist, likes = excluded.likes, dislikes = excluded.dislikes,
    avoid = excluded.avoid, note = excluded.note, delivery = excluded.delivery,
    remote = excluded.remote, updated_at = now();
  return public.preferences_get(p_session);
end $$;

create or replace function public.analytics_set_opt_out(p_session text, p_opt_out boolean) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  update app.users set analytics_opt_out = coalesce(p_opt_out, false) where id = u.id;
  if coalesce(p_opt_out, false) then
    -- Opting out also deletes the analytics record collected so far.
    delete from app.events where analytics_id = u.analytics_id;
    -- And starts any future record under a fresh pseudonym.
    update app.users set analytics_id = gen_random_uuid() where id = u.id;
  end if;
  return public.me(p_session);
end $$;

create or replace function public.sessions_list(p_session text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  cur text := app.sha256(p_session);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', s.id, 'device_label', s.device_label, 'created_at', s.created_at,
             'last_seen_at', s.last_seen_at, 'is_current', s.token_hash = cur)
           order by s.last_seen_at desc)
      from app.sessions s where s.user_id = u.id and s.expires_at > now()), '[]'::jsonb);
end $$;

-- Sign out one device (by id), or the current one when p_session_id is null.
create or replace function public.session_revoke(p_session text, p_session_id uuid) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  if p_session_id is null then
    delete from app.sessions where token_hash = app.sha256(p_session);
  else
    delete from app.sessions where id = p_session_id and user_id = u.id;
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.sessions_revoke_all(p_session text) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  n int;
begin
  delete from app.sessions where user_id = u.id;
  get diagnostics n = row_count;
  return jsonb_build_object('ok', true, 'signed_out', n);
end $$;

-- ===========================================================================
-- Public: groups
-- ===========================================================================

-- Validate and normalise group fields from JSON onto a group row.
create or replace function app.apply_group_fields(g app.groups, p jsonb) returns app.groups
language plpgsql volatile
set search_path = ''
as $$
begin
  if p ? 'name' then g.name := left(trim(p->>'name'), 80); end if;
  if p ? 'description' then g.description := left(coalesce(p->>'description', ''), 500); end if;
  if p ? 'emoji' then g.emoji := left(coalesce(nullif(p->>'emoji', ''), '🎁'), 16); end if;
  if p ? 'department' then g.department := nullif(left(trim(coalesce(p->>'department', '')), 60), ''); end if;
  if p ? 'budget_min' then g.budget_min := nullif(p->>'budget_min', '')::numeric; end if;
  if p ? 'budget_max' then g.budget_max := nullif(p->>'budget_max', '')::numeric; end if;
  if p ? 'currency' then g.currency := upper(coalesce(nullif(p->>'currency', ''), 'GBP')); end if;
  if p ? 'exchange_date' then g.exchange_date := (p->>'exchange_date')::date; end if;
  if p ? 'signup_deadline' then g.signup_deadline := nullif(p->>'signup_deadline', '')::date; end if;
  if p ? 'draw_date' then g.draw_date := nullif(p->>'draw_date', '')::date; end if;
  if p ? 'max_participants' then g.max_participants := nullif(p->>'max_participants', '')::int; end if;
  if p ? 'open_to_all' then g.open_to_all := coalesce((p->>'open_to_all')::boolean, false); end if;
  if p ? 'reveal_mode' then
    if p->>'reveal_mode' not in ('after_unwrap', 'at_close') then
      perform app.fail('bad_request', 'Please choose when matches are revealed.');
    end if;
    g.reveal_mode := p->>'reveal_mode';
  end if;

  if g.name is null or char_length(g.name) = 0 then
    perform app.fail('bad_request', 'Please give the group a name.');
  end if;
  if g.exchange_date is null then
    perform app.fail('bad_request', 'Please choose an exchange date.');
  end if;
  if g.exchange_date < current_date then
    perform app.fail('bad_request', 'The exchange date cannot be in the past.');
  end if;
  if g.draw_date is not null and g.draw_date > g.exchange_date then
    perform app.fail('bad_request', 'The draw date must be on or before the exchange date.');
  end if;
  if g.signup_deadline is not null and g.signup_deadline > coalesce(g.draw_date, g.exchange_date) then
    perform app.fail('bad_request', 'The sign-up deadline must be before the draw.');
  end if;
  if g.budget_min is not null and g.budget_max is not null and g.budget_max < g.budget_min then
    perform app.fail('bad_request', 'The maximum budget must be at least the minimum.');
  end if;
  if g.max_participants is not null and g.max_participants < 3 then
    perform app.fail('bad_request', 'A group needs room for at least three people.');
  end if;
  return g;
exception
  when invalid_datetime_format or invalid_text_representation or datetime_field_overflow then
    perform app.fail('bad_request', 'Please check the dates and numbers.');
    return g;
end $$;

create or replace function public.group_create(p_session text, p_data jsonb) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  g app.groups;
begin
  if not app.rate_hit('group_create:' || u.id, 10, interval '1 day') then
    perform app.fail('rate_limited', 'You have created a lot of groups today. Please try again tomorrow.');
  end if;
  g.currency := 'GBP';
  g.emoji := '🎁';
  g.description := '';
  g.open_to_all := false;
  g.reveal_mode := 'after_unwrap';
  g := app.apply_group_fields(g, p_data);
  insert into app.groups(name, description, emoji, department, budget_min, budget_max, currency,
                         exchange_date, signup_deadline, draw_date, max_participants, open_to_all,
                         reveal_mode, invite_token, created_by)
  values (g.name, g.description, g.emoji, g.department, g.budget_min, g.budget_max, g.currency,
          g.exchange_date, g.signup_deadline, g.draw_date, g.max_participants, g.open_to_all,
          g.reveal_mode, app.random_token(), u.id)
  returning * into g;
  insert into app.memberships(group_id, user_id, role, participating)
  values (g.id, u.id, 'organiser', coalesce((p_data->>'organiser_participating')::boolean, true));
  perform app.track(u.id, 'group_created', jsonb_build_object(
    'has_department', g.department is not null,
    'has_budget', g.budget_max is not null,
    'has_draw_date', g.draw_date is not null,
    'open_to_all', g.open_to_all,
    'reveal_mode', g.reveal_mode,
    'days_to_exchange', g.exchange_date - current_date));
  perform app.audit('group_created', 'user', g.id);
  return jsonb_build_object('id', g.id);
end $$;

create or replace function public.group_update(p_session text, p_group uuid, p_data jsonb) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  g app.groups;
begin
  perform app.require_organiser(p_group, u.id);
  g := app.lock_group(p_group, array['open']);
  g := app.apply_group_fields(g, p_data);
  if g.max_participants is not null and
     g.max_participants < (select count(*) from app.memberships where group_id = p_group) then
    perform app.fail('bad_request', 'The group already has more members than that.');
  end if;
  update app.groups set
    name = g.name, description = g.description, emoji = g.emoji, department = g.department,
    budget_min = g.budget_min, budget_max = g.budget_max, currency = g.currency,
    exchange_date = g.exchange_date, signup_deadline = g.signup_deadline, draw_date = g.draw_date,
    max_participants = g.max_participants, open_to_all = g.open_to_all,
    reveal_mode = g.reveal_mode
  where id = p_group;
  return jsonb_build_object('ok', true);
end $$;

-- Full group view for a member. Pairings: a participant sees who THEY gift.
-- The full list appears once the group is complete or, in 'after_unwrap'
-- groups, to each participant once they have unwrapped their own match.
-- Non-participants (e.g. an organiser sitting out) wait for completion.
create or replace function public.group_get(p_session text, p_group uuid) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  u      app.users := app.caller(p_session);
  m      app.memberships := app.membership(p_group, u.id);
  g      app.groups;
  a      app.assignments;
  mine   app.assignments;
  result jsonb;
begin
  select * into g from app.groups where id = p_group;

  result := jsonb_build_object(
    'group', jsonb_build_object(
      'id', g.id, 'name', g.name, 'description', g.description, 'emoji', g.emoji,
      'department', g.department, 'budget_min', g.budget_min, 'budget_max', g.budget_max,
      'currency', g.currency, 'exchange_date', g.exchange_date,
      'signup_deadline', g.signup_deadline, 'draw_date', g.draw_date,
      'max_participants', g.max_participants, 'status', g.status,
      'needs_redraw', g.needs_redraw, 'open_to_all', g.open_to_all,
      'reveal_mode', g.reveal_mode,
      'created_at', g.created_at, 'drawn_at', g.drawn_at, 'completed_at', g.completed_at,
      'invite_token', case when g.status = 'open' then g.invite_token end),
    'me', jsonb_build_object('role', m.role, 'participating', m.participating),
    'members', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', usr.id, 'display_name', usr.display_name, 'avatar_emoji', usr.avatar_emoji,
               'department', usr.department, 'role', ms.role, 'participating', ms.participating,
               'is_me', usr.id = u.id) order by ms.joined_at), '[]'::jsonb)
        from app.memberships ms join app.users usr on usr.id = ms.user_id
       where ms.group_id = p_group),
    'progress', (
      select jsonb_build_object(
               'participants', count(*),
               'purchased', count(*) filter (where purchased_at is not null),
               'given', count(*) filter (where given_at is not null),
               'received', count(*) filter (where received_at is not null))
        from app.assignments where group_id = p_group));

  -- Who I gift (with their wishlist and delivery details).
  select * into a from app.assignments where group_id = p_group and giver_id = u.id;
  if found then
    result := result || jsonb_build_object('assignment', (
      select jsonb_build_object(
               'receiver', jsonb_build_object(
                 'display_name', r.display_name, 'avatar_emoji', r.avatar_emoji,
                 'department', r.department,
                 'preferences', jsonb_build_object(
                   'wishlist', coalesce(p.wishlist, ''), 'likes', coalesce(p.likes, ''),
                   'dislikes', coalesce(p.dislikes, ''), 'avoid', coalesce(p.avoid, ''),
                   'note', coalesce(p.note, ''), 'delivery', coalesce(p.delivery, ''),
                   'remote', coalesce(p.remote, false))),
               'revealed', a.revealed_at is not null,
               'purchased', a.purchased_at is not null,
               'given', a.given_at is not null,
               'received', a.received_at is not null)
        from app.users r left join app.preferences p on p.user_id = r.id
       where r.id = a.receiver_id));
  end if;

  -- Whether I have marked my own gift received. Never who it is from.
  select * into mine from app.assignments where group_id = p_group and receiver_id = u.id;
  if found then
    result := result || jsonb_build_object('my_gift', jsonb_build_object(
      'received', mine.received_at is not null));
  end if;

  if m.role = 'organiser' then
    result := result || jsonb_build_object('organiser', jsonb_build_object(
      'exclusions', (select coalesce(jsonb_agg(jsonb_build_object(
                       'giver_id', giver_id, 'receiver_id', receiver_id)), '[]'::jsonb)
                       from app.exclusions where group_id = p_group),
      'invites_pending', (select count(*) from app.invites
                           where group_id = p_group and accepted_at is null and revoked_at is null),
      'invites_accepted', (select count(*) from app.invites
                            where group_id = p_group and accepted_at is not null)));
  end if;

  -- The full list of pairings (see the rule above). Hidden while a re-draw
  -- is pending, because the chain is incomplete.
  if g.status = 'completed'
     or (g.status = 'drawn' and g.reveal_mode = 'after_unwrap' and not g.needs_redraw
         and a.revealed_at is not null) then
    result := result || jsonb_build_object('reveal', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'giver', gv.display_name, 'giver_emoji', gv.avatar_emoji,
               'receiver', rv.display_name, 'receiver_emoji', rv.avatar_emoji)
               order by gv.display_name), '[]'::jsonb)
        from app.assignments x
        join app.users gv on gv.id = x.giver_id
        join app.users rv on rv.id = x.receiver_id
       where x.group_id = p_group));
  end if;
  if g.status = 'completed' then
    result := result || jsonb_build_object(
      'my_feedback', (select rating from app.feedback where group_id = p_group and user_id = u.id));
  end if;

  return result;
end $$;

create or replace function public.groups_mine(p_session text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', g.id, 'name', g.name, 'emoji', g.emoji, 'status', g.status,
             'needs_redraw', g.needs_redraw, 'exchange_date', g.exchange_date,
             'draw_date', g.draw_date, 'role', ms.role, 'participating', ms.participating,
             'members', (select count(*) from app.memberships x where x.group_id = g.id),
             'has_assignment', exists (select 1 from app.assignments a
                                        where a.group_id = g.id and a.giver_id = u.id),
             'revealed', exists (select 1 from app.assignments a
                                  where a.group_id = g.id and a.giver_id = u.id and a.revealed_at is not null),
             'given', exists (select 1 from app.assignments a
                               where a.group_id = g.id and a.giver_id = u.id and a.given_at is not null))
           order by (g.status in ('completed', 'cancelled')), g.exchange_date)
      from app.memberships ms join app.groups g on g.id = ms.group_id
     where ms.user_id = u.id), '[]'::jsonb);
end $$;

create or replace function public.group_set_invite_link(p_session text, p_group uuid, p_enabled boolean, p_regenerate boolean)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  g app.groups;
begin
  perform app.require_organiser(p_group, u.id);
  g := app.lock_group(p_group, array['open']);
  update app.groups set invite_token = case
      when not p_enabled then null
      when p_regenerate or invite_token is null then app.random_token()
      else invite_token end
   where id = p_group
  returning * into g;
  return jsonb_build_object('invite_token', g.invite_token);
end $$;

-- Find the group an invite points at. p_kind: 'link' (shareable link token),
-- 'email' (single-use email invite token) or 'open' (group id of a group
-- that is open to all from the dashboard).
create or replace function app.resolve_invite(p_kind text, p_token text) returns uuid
language plpgsql stable
set search_path = ''
as $$
declare
  gid uuid;
  inv app.invites;
begin
  if p_kind = 'link' then
    select id into gid from app.groups where invite_token = p_token;
  elsif p_kind = 'email' then
    select * into inv from app.invites where token_hash = app.sha256(p_token);
    if found and inv.revoked_at is null then gid := inv.group_id; end if;
  elsif p_kind = 'open' then
    begin
      select id into gid from app.groups where id = p_token::uuid and open_to_all and not hidden;
    exception when invalid_text_representation then gid := null;
    end;
  end if;
  if gid is null then
    perform app.fail('invalid_invite', 'This invite link is not valid any more. Ask the organiser for a new one.');
  end if;
  return gid;
end $$;

create or replace function public.group_preview(p_session text, p_kind text, p_token text) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u   app.users := app.caller(p_session);
  gid uuid;
  g   app.groups;
begin
  if not app.rate_hit('preview:' || u.id, 120, interval '1 hour') then
    perform app.fail('rate_limited', 'Too many attempts. Please wait a while and try again.');
  end if;
  gid := app.resolve_invite(p_kind, p_token);
  select * into g from app.groups where id = gid;
  return jsonb_build_object(
    'id', g.id, 'name', g.name, 'description', g.description, 'emoji', g.emoji,
    'department', g.department, 'budget_min', g.budget_min, 'budget_max', g.budget_max,
    'currency', g.currency, 'exchange_date', g.exchange_date, 'draw_date', g.draw_date,
    'signup_deadline', g.signup_deadline, 'status', g.status, 'reveal_mode', g.reveal_mode,
    'members', (select count(*) from app.memberships where group_id = g.id),
    'max_participants', g.max_participants,
    'organisers', (select coalesce(jsonb_agg(usr.display_name), '[]'::jsonb)
                     from app.memberships ms join app.users usr on usr.id = ms.user_id
                    where ms.group_id = g.id and ms.role = 'organiser'),
    'already_member', exists (select 1 from app.memberships where group_id = g.id and user_id = u.id));
end $$;

create or replace function public.group_join(p_session text, p_kind text, p_token text) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u   app.users := app.caller(p_session);
  gid uuid;
  g   app.groups;
  inv app.invites;
  o   record;
begin
  if not app.rate_hit('join:' || u.id, 60, interval '1 hour') then
    perform app.fail('rate_limited', 'Too many attempts. Please wait a while and try again.');
  end if;
  gid := app.resolve_invite(p_kind, p_token);
  if exists (select 1 from app.memberships where group_id = gid and user_id = u.id) then
    return jsonb_build_object('id', gid, 'already_member', true);
  end if;
  g := app.lock_group(gid, array['open']);
  if g.signup_deadline is not null and g.signup_deadline < current_date then
    perform app.fail('closed', 'Sign-ups for this group have closed.');
  end if;
  if g.max_participants is not null and
     (select count(*) from app.memberships where group_id = gid) >= g.max_participants then
    perform app.fail('full', 'This group is full.');
  end if;

  if p_kind = 'email' then
    select * into inv from app.invites where token_hash = app.sha256(p_token) for update;
    if inv.accepted_at is not null then
      perform app.fail('invalid_invite', 'This invite has already been used. Ask the organiser for a new one.');
    end if;
    update app.invites set accepted_at = now() where id = inv.id;
  end if;

  insert into app.memberships(group_id, user_id) values (gid, u.id);
  perform app.track(u.id, 'invite_accepted', jsonb_build_object('channel', p_kind));
  perform app.track(u.id, 'group_joined', jsonb_build_object('via', p_kind));
  for o in select user_id from app.memberships where group_id = gid and role = 'organiser' loop
    perform app.notify(o.user_id, 'member_joined', gid,
      coalesce(nullif(u.display_name, ''), 'Someone') || ' joined "' || g.name || '".');
  end loop;
  return jsonb_build_object('id', gid, 'already_member', false);
end $$;

create or replace function public.group_leave(p_session text, p_group uuid) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  m app.memberships := app.membership(p_group, u.id);
begin
  perform app.lock_group(p_group, array['open']);
  perform app.remove_from_group(p_group, u.id);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.group_remove_member(p_session text, p_group uuid, p_user uuid) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  perform app.require_organiser(p_group, u.id);
  perform app.lock_group(p_group, array['open']);
  if p_user = u.id then
    perform app.fail('bad_request', 'Use "Leave group" to remove yourself.');
  end if;
  perform app.membership(p_group, p_user);
  perform app.remove_from_group(p_group, p_user);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.group_set_role(p_session text, p_group uuid, p_user uuid, p_role text) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  perform app.require_organiser(p_group, u.id);
  perform app.lock_group(p_group, array['open', 'drawn']);
  perform app.membership(p_group, p_user);
  if p_role not in ('organiser', 'member') then
    perform app.fail('bad_request', 'Unknown role.');
  end if;
  update app.memberships set role = p_role where group_id = p_group and user_id = p_user;
  if not exists (select 1 from app.memberships where group_id = p_group and role = 'organiser') then
    perform app.fail('bad_request', 'A group needs at least one organiser.');
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- Organisers may run a group without taking part in the draw.
create or replace function public.group_set_participating(p_session text, p_group uuid, p_participating boolean)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  m app.memberships := app.membership(p_group, u.id);
begin
  perform app.lock_group(p_group, array['open']);
  if m.role <> 'organiser' and not p_participating then
    perform app.fail('forbidden', 'Only organisers can sit out of the draw. You can leave the group instead.');
  end if;
  update app.memberships set participating = p_participating
   where group_id = p_group and user_id = u.id;
  if not p_participating then
    delete from app.exclusions where group_id = p_group and (giver_id = u.id or receiver_id = u.id);
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.exclusion_set(
  p_session text, p_group uuid, p_giver uuid, p_receiver uuid, p_both_ways boolean, p_excluded boolean
) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  perform app.require_organiser(p_group, u.id);
  perform app.lock_group(p_group, array['open']);
  perform app.membership(p_group, p_giver);
  perform app.membership(p_group, p_receiver);
  if p_giver = p_receiver then
    perform app.fail('bad_request', 'Pick two different people.');
  end if;
  if p_excluded then
    insert into app.exclusions values (p_group, p_giver, p_receiver) on conflict do nothing;
    if p_both_ways then
      insert into app.exclusions values (p_group, p_receiver, p_giver) on conflict do nothing;
    end if;
  else
    delete from app.exclusions where group_id = p_group and
      ((giver_id = p_giver and receiver_id = p_receiver) or
       (p_both_ways and giver_id = p_receiver and receiver_id = p_giver));
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.invites_revoke_all(p_session text, p_group uuid) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  n int;
begin
  perform app.require_organiser(p_group, u.id);
  update app.invites set revoked_at = now()
   where group_id = p_group and accepted_at is null and revoked_at is null;
  get diagnostics n = row_count;
  return jsonb_build_object('revoked', n);
end $$;

create or replace function public.group_draw(p_session text, p_group uuid) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u   app.users := app.caller(p_session);
  res jsonb;
begin
  perform app.require_organiser(p_group, u.id);
  res := app.run_draw(p_group, 'organiser');
  perform app.track(u.id, 'draw_completed', jsonb_build_object(
    'size', res->'participants', 'method', res->'method', 'redraw', res->'redraw',
    'exclusions', (select count(*) from app.exclusions where group_id = p_group),
    'trigger', 'manual'));
  return res;
end $$;

-- p_what: 'revealed' | 'purchased' | 'given' (as gifter) or 'received' (as recipient).
create or replace function public.gift_mark(p_session text, p_group uuid, p_what text, p_value boolean)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u   app.users := app.caller(p_session);
  ts  timestamptz := case when p_value then now() end;
  n   int;
  completed boolean := false;
begin
  perform app.membership(p_group, u.id);
  perform app.lock_group(p_group, array['drawn']);
  if p_what = 'revealed' then
    update app.assignments set revealed_at = coalesce(revealed_at, now())
     where group_id = p_group and giver_id = u.id and revealed_at is null;
    get diagnostics n = row_count;
    if n > 0 then perform app.track(u.id, 'reveal_viewed'); end if;
    return jsonb_build_object('ok', true);
  elsif p_what = 'purchased' then
    update app.assignments set purchased_at = ts,
                               given_at = case when p_value then given_at end
     where group_id = p_group and giver_id = u.id;
  elsif p_what = 'given' then
    -- Handing a gift over implies it was bought; record that step too so
    -- the funnel does not show a false drop-off.
    if p_value and exists (select 1 from app.assignments
                            where group_id = p_group and giver_id = u.id and purchased_at is null) then
      perform app.track(u.id, 'gift_marked_purchased', jsonb_build_object('implied', true));
    end if;
    update app.assignments set given_at = ts,
                               purchased_at = case when p_value then coalesce(purchased_at, now()) else purchased_at end
     where group_id = p_group and giver_id = u.id;
  elsif p_what = 'received' then
    update app.assignments set received_at = ts
     where group_id = p_group and receiver_id = u.id;
  else
    perform app.fail('bad_request', 'Unknown gift status.');
  end if;
  get diagnostics n = row_count;
  if n = 0 then
    perform app.fail('not_found', 'You do not have a gift to update in this group.');
  end if;
  if p_value then
    perform app.track(u.id, 'gift_marked_' || p_what);
  end if;
  if p_what = 'received' and p_value then
    completed := app.maybe_complete(p_group);
  end if;
  return jsonb_build_object('ok', true, 'completed', completed);
end $$;

-- Remind everyone who has not yet marked their gift as given. The organiser
-- learns how many were nudged, never who.
create or replace function public.group_nudge(p_session text, p_group uuid) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  g app.groups;
  r record;
  n int := 0;
begin
  perform app.require_organiser(p_group, u.id);
  g := app.lock_group(p_group, array['drawn']);
  if not app.rate_hit('nudge:' || p_group, 1, interval '20 hours') then
    perform app.fail('rate_limited', 'You already sent a nudge today. Try again tomorrow.');
  end if;
  for r in select giver_id from app.assignments where group_id = p_group and given_at is null loop
    perform app.notify(r.giver_id, 'nudge', p_group,
      'Friendly reminder from "' || g.name || '": the exchange is on ' ||
      to_char(g.exchange_date, 'FMDay FMDD FMMonth') || '. Don''t forget your gift!');
    n := n + 1;
  end loop;
  perform app.audit('nudge', 'organiser', p_group, jsonb_build_object('count', n));
  return jsonb_build_object('nudged', n);
end $$;

create or replace function public.group_complete(p_session text, p_group uuid) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  g app.groups;
begin
  perform app.require_organiser(p_group, u.id);
  g := app.lock_group(p_group, array['drawn']);
  if g.exchange_date > current_date then
    perform app.fail('too_early', 'You can close the group from the exchange date onwards.');
  end if;
  perform app.complete_group(p_group, 'organiser');
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.group_cancel(p_session text, p_group uuid) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
  g app.groups;
  r record;
begin
  perform app.require_organiser(p_group, u.id);
  g := app.lock_group(p_group, array['open', 'drawn']);
  update app.groups set status = 'cancelled', invite_token = null where id = p_group;
  delete from app.assignments where group_id = p_group;
  for r in select user_id from app.memberships where group_id = p_group and user_id <> u.id loop
    perform app.notify(r.user_id, 'group_cancelled', p_group, '"' || g.name || '" was cancelled by its organiser.');
  end loop;
  perform app.audit('group_cancelled', 'organiser', p_group);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.feedback_submit(p_session text, p_group uuid, p_rating int) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  perform app.membership(p_group, u.id);
  perform app.lock_group(p_group, array['completed']);
  if p_rating is null or p_rating not between 1 and 5 then
    perform app.fail('bad_request', 'Pick a rating from 1 to 5.');
  end if;
  insert into app.feedback(group_id, user_id, rating) values (p_group, u.id, p_rating)
  on conflict (group_id, user_id) do update set rating = excluded.rating, created_at = now();
  perform app.track(u.id, 'feedback_submitted', jsonb_build_object('rating', p_rating));
  return jsonb_build_object('ok', true);
end $$;

-- ===========================================================================
-- Public: company dashboard (aggregates only: no names, no pairings)
-- ===========================================================================

create or replace function public.dashboard(p_session text) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  perform app.track(u.id, 'dashboard_viewed', jsonb_build_object(
    'in_a_group', exists (select 1 from app.memberships where user_id = u.id)));

  return jsonb_build_object(
    'headline', (
      select jsonb_build_object(
        'groups', (select count(*) from app.groups where status <> 'cancelled' and not hidden),
        'participants', (select count(distinct ms.user_id) from app.memberships ms
                           join app.groups g on g.id = ms.group_id
                          where g.status <> 'cancelled' and not g.hidden),
        'gifts_given', (select count(*) from app.assignments a join app.groups g on g.id = a.group_id
                         where a.given_at is not null and not g.hidden),
        'gifts_received', (select count(*) from app.assignments a join app.groups g on g.id = a.group_id
                            where a.received_at is not null and not g.hidden),
        'completed_groups', (select count(*) from app.groups where status = 'completed' and not hidden),
        'people_signed_up', (select count(*) from app.users where deactivated_at is null))),
    'groups', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', g.id, 'name', g.name, 'emoji', g.emoji, 'department', g.department,
               'status', g.status, 'exchange_date', g.exchange_date, 'draw_date', g.draw_date,
               'open_to_all', g.open_to_all and g.status = 'open',
               'participants', (select count(*) from app.memberships ms
                                 where ms.group_id = g.id and ms.participating),
               'purchased', (select count(*) from app.assignments a
                              where a.group_id = g.id and a.purchased_at is not null),
               'given', (select count(*) from app.assignments a
                          where a.group_id = g.id and a.given_at is not null),
               'received', (select count(*) from app.assignments a
                             where a.group_id = g.id and a.received_at is not null),
               'is_member', exists (select 1 from app.memberships ms
                                     where ms.group_id = g.id and ms.user_id = u.id))
               order by g.exchange_date, g.name), '[]'::jsonb)
        from app.groups g
       where g.status <> 'cancelled' and not g.hidden),
    'departments', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'department', d.department, 'people', d.people, 'participants', d.participants)
               order by d.participants desc, d.department), '[]'::jsonb)
        from (select usr.department,
                     count(*) as people,
                     count(*) filter (where exists (
                       select 1 from app.memberships ms join app.groups g on g.id = ms.group_id
                        where ms.user_id = usr.id and g.status <> 'cancelled')) as participants
                from app.users usr
               where usr.department is not null and usr.deactivated_at is null
               group by usr.department) d),
    'fastest', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'name', f.name, 'emoji', f.emoji, 'days', f.days) order by f.days, f.name), '[]'::jsonb)
        from (select g.name, g.emoji,
                     round(extract(epoch from (g.completed_at - g.drawn_at)) / 86400.0, 1) as days
                from app.groups g
               where g.status = 'completed' and not g.hidden and g.drawn_at is not null
               order by g.completed_at - g.drawn_at limit 3) f));
end $$;

-- ===========================================================================
-- Public: notifications, client analytics, export, deletion
-- ===========================================================================

create or replace function public.notifications_list(p_session text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', n.id, 'kind', n.kind, 'group_id', n.group_id, 'body', n.body,
             'created_at', n.created_at, 'read', n.read_at is not null)
           order by n.created_at desc)
      from (select * from app.notifications where user_id = u.id
             order by created_at desc limit 50) n), '[]'::jsonb);
end $$;

create or replace function public.notifications_mark_read(p_session text) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  update app.notifications set read_at = now() where user_id = u.id and read_at is null;
  return jsonb_build_object('ok', true);
end $$;

-- Client-side analytics events. Only allow-listed names and simple,
-- non-identifying properties are accepted.
create or replace function public.track(p_session text, p_name text, p_props jsonb) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u     app.users := app.caller(p_session);
  clean jsonb := '{}'::jsonb;
  kv    record;
begin
  if p_name not in ('invite_sent', 'dashboard_filtered', 'privacy_viewed', 'pulse_dismissed',
                    'onboarding_viewed', 'profile_preferences_saved') then
    perform app.fail('bad_request', 'Unknown event.');
  end if;
  if not app.rate_hit('track:' || u.id, 300, interval '1 hour') then
    return jsonb_build_object('ok', false);
  end if;
  for kv in select key, value from jsonb_each(coalesce(p_props, '{}'::jsonb)) limit 10 loop
    if char_length(kv.key) <= 30 and jsonb_typeof(kv.value) in ('string', 'number', 'boolean')
       and char_length(kv.value::text) <= 60 then
      clean := clean || jsonb_build_object(kv.key, kv.value);
    end if;
  end loop;
  perform app.track(u.id, p_name, clean);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.my_data_export(p_session text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  return jsonb_build_object(
    'exported_at', now(),
    'note', 'Your email address is not included because this app never stores it.',
    'profile', jsonb_build_object(
      'display_name', u.display_name, 'department', u.department, 'avatar_emoji', u.avatar_emoji,
      'created_at', u.created_at, 'analytics_opt_out', u.analytics_opt_out),
    'preferences', public.preferences_get(p_session),
    'groups', (select coalesce(jsonb_agg(jsonb_build_object(
                 'name', g.name, 'role', ms.role, 'joined_at', ms.joined_at, 'status', g.status,
                 'exchange_date', g.exchange_date,
                 'you_gift', (select r.display_name from app.assignments a join app.users r on r.id = a.receiver_id
                               where a.group_id = g.id and a.giver_id = u.id))), '[]'::jsonb)
                 from app.memberships ms join app.groups g on g.id = ms.group_id
                where ms.user_id = u.id),
    'devices', public.sessions_list(p_session),
    'notifications', public.notifications_list(p_session),
    'feedback', (select coalesce(jsonb_agg(jsonb_build_object('group', g.name, 'rating', f.rating)), '[]'::jsonb)
                   from app.feedback f join app.groups g on g.id = f.group_id where f.user_id = u.id),
    'analytics_events', (select coalesce(jsonb_agg(jsonb_build_object(
                           'name', e.name, 'props', e.props, 'at', e.created_at) order by e.created_at), '[]'::jsonb)
                           from app.events e where e.analytics_id = u.analytics_id));
end $$;

create or replace function public.my_data_delete(p_session text, p_confirm text) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  if p_confirm is distinct from 'DELETE' then
    perform app.fail('bad_request', 'Type DELETE to confirm.');
  end if;
  perform app.delete_user(u.id, 'self');
  return jsonb_build_object('ok', true);
end $$;

-- ===========================================================================
-- Public: platform admin (requires users.is_admin, set from ADMIN_EMAILS)
-- ===========================================================================

create or replace function public.admin_groups(p_session text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform app.require_admin(p_session);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', g.id, 'name', g.name, 'emoji', g.emoji, 'department', g.department,
             'status', g.status, 'hidden', g.hidden, 'needs_redraw', g.needs_redraw,
             'exchange_date', g.exchange_date, 'created_at', g.created_at,
             'members', (select count(*) from app.memberships ms where ms.group_id = g.id))
           order by g.created_at desc)
      from app.groups g), '[]'::jsonb);
end $$;

create or replace function public.admin_group_set_hidden(p_session text, p_group uuid, p_hidden boolean) returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  perform app.require_admin(p_session);
  update app.groups set hidden = p_hidden where id = p_group;
  perform app.audit(case when p_hidden then 'admin_hide_group' else 'admin_unhide_group' end, 'admin', p_group);
  return jsonb_build_object('ok', true);
end $$;

-- Product analytics for the builder: funnel, activation, retention, DAU.
-- Everything is aggregated over pseudonymous IDs.
create or replace function public.admin_analytics(p_session text) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  funnel_names text[] := array['sign_in_completed', 'group_created', 'group_joined', 'invite_sent',
    'invite_accepted', 'draw_completed', 'reveal_viewed', 'gift_marked_purchased', 'gift_marked_given',
    'gift_marked_received', 'group_completed', 'feedback_submitted', 'dashboard_viewed'];
begin
  perform app.require_admin(p_session);
  return jsonb_build_object(
    'generated_at', now(),
    'users', jsonb_build_object(
      'registered', (select count(*) from app.users),
      'active', (select count(*) from app.users where deactivated_at is null),
      'onboarded', (select count(*) from app.users where consented_at is not null),
      'opted_out', (select count(*) from app.users where analytics_opt_out),
      'with_department', (select count(*) from app.users where department is not null)),
    'funnel', (
      select jsonb_agg(jsonb_build_object('event', nm,
               'users', (select count(distinct analytics_id) from app.events where name = nm),
               'events', (select count(*) from app.events where name = nm)) order by ord)
        from unnest(funnel_names) with ordinality as t(nm, ord)),
    -- Activation: new users who created or joined a group within 24h of
    -- their first sign-in.
    'activation', (
      with firsts as (
        select analytics_id, min(created_at) as first_at from app.events
         where name = 'sign_in_completed' and (props->>'is_new')::boolean group by analytics_id),
      activated as (
        select f.analytics_id from firsts f
         where exists (select 1 from app.events e where e.analytics_id = f.analytics_id
                         and e.name in ('group_created', 'group_joined')
                         and e.created_at <= f.first_at + interval '24 hours'))
      select jsonb_build_object('new_users', (select count(*) from firsts),
                                'activated', (select count(*) from activated))),
    -- 7-day return: of users first seen 7+ days ago, how many opened the app
    -- again 7 or more days later.
    'return_7d', (
      with firsts as (
        select analytics_id, min(created_at) as first_at from app.events
         where name in ('sign_in_completed', 'session_started') group by analytics_id
        having min(created_at) <= now() - interval '7 days')
      select jsonb_build_object(
        'eligible', (select count(*) from firsts),
        'returned', (select count(*) from firsts f where exists (
                       select 1 from app.events e where e.analytics_id = f.analytics_id
                          and e.name = 'session_started' and e.created_at >= f.first_at + interval '7 days')))),
    'invites', jsonb_build_object(
      'email_sent', (select count(*) from app.invites),
      'email_accepted', (select count(*) from app.invites where accepted_at is not null),
      'link_joins', (select count(*) from app.events where name = 'group_joined' and props->>'via' = 'link'),
      'open_joins', (select count(*) from app.events where name = 'group_joined' and props->>'via' = 'open'),
      'link_shares', (select count(*) from app.events where name = 'invite_sent' and props->>'channel' = 'link')),
    'groups', jsonb_build_object(
      'by_status', (select coalesce(jsonb_object_agg(status, n), '{}'::jsonb)
                      from (select status, count(*) n from app.groups group by status) s),
      'eligible_for_draw', (select count(*) from app.groups g
                             where (select count(*) from app.memberships ms where ms.group_id = g.id and ms.participating) >= 3),
      'drawn_or_later', (select count(*) from app.groups where drawn_at is not null),
      'avg_size', (select round(avg(n), 1) from (select count(*) n from app.memberships group by group_id) s),
      'avg_days_draw_to_exchange', (select round(avg(exchange_date - drawn_at::date), 1)
                                      from app.groups where drawn_at is not null)),
    'gifts', (select jsonb_build_object(
                'assignments', count(*),
                'revealed', count(*) filter (where revealed_at is not null),
                'purchased', count(*) filter (where purchased_at is not null),
                'given', count(*) filter (where given_at is not null),
                'received', count(*) filter (where received_at is not null))
                from app.assignments),
    'satisfaction', (select jsonb_build_object('responses', count(*), 'average', round(avg(rating), 2),
                       'distribution', coalesce((select jsonb_object_agg(rating, n) from
                         (select rating, count(*) n from app.feedback group by rating) d), '{}'::jsonb))
                       from app.feedback),
    'devices', (select coalesce(jsonb_object_agg(dt, n), '{}'::jsonb) from
                  (select coalesce(props->>'device_type', 'unknown') dt, count(distinct analytics_id) n
                     from app.events where name = 'session_started' group by 1) d),
    'daily_active', (
      select coalesce(jsonb_agg(jsonb_build_object('day', d.day, 'users', d.users) order by d.day), '[]'::jsonb)
        from (select gs::date as day,
                     (select count(distinct analytics_id) from app.events e
                       where e.created_at >= gs and e.created_at < gs + interval '1 day') as users
                from generate_series(current_date - 29, current_date, interval '1 day') gs) d),
    'departments', (select coalesce(jsonb_agg(jsonb_build_object('department', department, 'users', n) order by n desc), '[]'::jsonb)
                      from (select coalesce(department, '(none)') department, count(*) n
                              from app.users group by 1) d));
end $$;

-- ===========================================================================
-- Grants: anon may call the public functions; service-only functions are
-- restricted to service_role. Nothing else is granted.
-- ===========================================================================
do $$
declare
  f record;
  service_only text[] := array['auth_rate_hit', 'auth_store_code', 'auth_verify_code',
                               'auth_google_sign_in', 'admin_account', 'invites_create'];
  has_roles boolean := exists (select 1 from pg_roles where rolname = 'anon');
begin
  for f in
    select p.oid::regprocedure as sig, p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prokind = 'f'
       and pg_get_userbyid(p.proowner) = current_user
  loop
    execute format('revoke all on function %s from public', f.sig);
    if has_roles then
      execute format('revoke all on function %s from anon, authenticated', f.sig);
      if f.proname = any(service_only) then
        execute format('grant execute on function %s to service_role', f.sig);
      else
        execute format('grant execute on function %s to anon, authenticated, service_role', f.sig);
      end if;
    end if;
  end loop;

  -- Internal helpers are never callable by API roles.
  for f in
    select p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'app'
  loop
    execute format('revoke all on function %s from public', f.sig);
  end loop;

  -- The API roles need to see the public schema to call its functions.
  -- Granted explicitly so it works whatever the project's defaults are
  -- (newer Supabase projects can start with the public schema locked down).
  if has_roles then
    grant usage on schema public to anon, authenticated, service_role;
  end if;
end $$;
