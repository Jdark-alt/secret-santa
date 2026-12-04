-- Secret Santa: internal helpers (schema `app`, unreachable from the API).

-- ---------------------------------------------------------------------------
-- Small utilities
-- ---------------------------------------------------------------------------

create or replace function app.sha256(p text) returns text
language sql immutable strict
set search_path = ''
as $$ select encode(extensions.digest(p, 'sha256'), 'hex') $$;

-- Cryptographically secure uniform integer in [0, k). Rejection sampling over
-- 32 random bits from pgcrypto avoids modulo bias.
create or replace function app.rand_below(k int) returns int
language plpgsql volatile
set search_path = ''
as $$
declare
  v   bigint;
  lim bigint;
begin
  if k is null or k <= 0 then
    raise exception 'rand_below: k must be positive';
  end if;
  lim := 4294967296 - (4294967296 % k);
  loop
    v := ('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint;
    exit when v < lim;
  end loop;
  return (v % k)::int;
end $$;

-- 256-bit URL-safe random token (used for shareable invite links).
create or replace function app.random_token() returns text
language sql volatile
set search_path = ''
as $$
  select translate(rtrim(encode(extensions.gen_random_bytes(32), 'base64'), '='), '+/', '-_')
$$;

-- Raise a client-facing error: `code` is machine-readable, `msg` is shown.
create or replace function app.fail(code text, msg text) returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception '%', code using detail = msg;
end $$;

-- ---------------------------------------------------------------------------
-- Sessions
-- ---------------------------------------------------------------------------

-- Resolve the caller from an opaque session token, or fail.
create or replace function app.caller(p_session text) returns app.users
language plpgsql stable
set search_path = ''
as $$
declare
  u app.users;
begin
  if p_session is null or char_length(p_session) < 20 then
    perform app.fail('unauthorised', 'Please sign in to continue.');
  end if;
  select usr.* into u
    from app.sessions s
    join app.users usr on usr.id = s.user_id
   where s.token_hash = app.sha256(p_session)
     and s.expires_at > now()
     and usr.deactivated_at is null;
  if not found then
    perform app.fail('unauthorised', 'Your session has ended. Please sign in again.');
  end if;
  return u;
end $$;

create or replace function app.require_admin(p_session text) returns app.users
language plpgsql stable
set search_path = ''
as $$
declare
  u app.users := app.caller(p_session);
begin
  if not u.is_admin then
    perform app.fail('forbidden', 'Only platform admins can do that.');
  end if;
  return u;
end $$;

-- ---------------------------------------------------------------------------
-- Rate limiting
-- ---------------------------------------------------------------------------

-- Records a hit and returns true if the bucket is still under `max_hits` in
-- the trailing window; returns false (and records nothing) when over.
create or replace function app.rate_hit(p_bucket text, p_max int, p_window interval)
returns boolean
language plpgsql volatile
set search_path = ''
as $$
declare
  n int;
begin
  -- Serialise concurrent hits on the same bucket.
  perform pg_advisory_xact_lock(hashtext(p_bucket));
  select count(*) into n from app.rate_events
   where bucket = p_bucket and created_at > now() - p_window;
  if n >= p_max then
    return false;
  end if;
  insert into app.rate_events(bucket) values (p_bucket);
  return true;
end $$;

-- ---------------------------------------------------------------------------
-- Analytics, notifications, audit
-- ---------------------------------------------------------------------------

-- Record a product-analytics event for a user, unless they opted out.
-- Only the pseudonymous analytics_id is written; never the user id.
create or replace function app.track(p_user uuid, p_name text, p_props jsonb default '{}'::jsonb)
returns void
language plpgsql volatile
set search_path = ''
as $$
declare
  aid uuid;
begin
  select analytics_id into aid from app.users
   where id = p_user and not analytics_opt_out;
  if aid is not null then
    insert into app.events(analytics_id, name, props)
    values (aid, p_name, coalesce(p_props, '{}'::jsonb));
  end if;
end $$;

create or replace function app.notify(p_user uuid, p_kind text, p_group uuid, p_body text)
returns void
language sql volatile
set search_path = ''
as $$
  insert into app.notifications(user_id, kind, group_id, body)
  values (p_user, p_kind, p_group, p_body);
$$;

create or replace function app.audit(p_action text, p_actor text, p_group uuid default null,
                                     p_detail jsonb default '{}'::jsonb)
returns void
language sql volatile
set search_path = ''
as $$
  insert into app.audit_log(action, actor, group_id, detail)
  values (p_action, p_actor, p_group, coalesce(p_detail, '{}'::jsonb));
$$;

-- ---------------------------------------------------------------------------
-- Group access
-- ---------------------------------------------------------------------------

create or replace function app.membership(p_group uuid, p_user uuid) returns app.memberships
language plpgsql stable
set search_path = ''
as $$
declare
  m app.memberships;
begin
  select * into m from app.memberships where group_id = p_group and user_id = p_user;
  if not found then
    perform app.fail('not_found', 'That group does not exist or you are not a member.');
  end if;
  return m;
end $$;

create or replace function app.require_organiser(p_group uuid, p_user uuid) returns app.memberships
language plpgsql stable
set search_path = ''
as $$
declare
  m app.memberships := app.membership(p_group, p_user);
begin
  if m.role <> 'organiser' then
    perform app.fail('forbidden', 'Only organisers can do that.');
  end if;
  return m;
end $$;

-- Lock and return a group row, failing if it is not in an allowed status.
create or replace function app.lock_group(p_group uuid, p_allowed text[]) returns app.groups
language plpgsql volatile
set search_path = ''
as $$
declare
  g app.groups;
begin
  select * into g from app.groups where id = p_group for update;
  if not found then
    perform app.fail('not_found', 'That group does not exist.');
  end if;
  if not (g.status = any(p_allowed)) then
    perform app.fail('wrong_stage', case g.status
      when 'drawn' then 'The draw has already happened, so this can no longer be changed.'
      when 'completed' then 'This group has already completed.'
      when 'cancelled' then 'This group was cancelled.'
      else 'The draw has not happened yet.' end);
  end if;
  return g;
end $$;

-- ---------------------------------------------------------------------------
-- The draw (matching engine)
-- ---------------------------------------------------------------------------
--
-- Input: n participants (indices 1..n) and an n x n matrix `bad` where
-- bad[g][r] = true means giver g must not draw receiver r.
-- Output: recv int[] where recv[g] is the receiver index for giver g.
--
-- Strategy, in order:
--   1. Single closed loop by rejection sampling: draw a uniformly random
--      n-cycle (Sattolo's algorithm, crypto randomness) and reject it if it
--      breaks an exclusion. Because it is rejection sampling, the result is
--      exactly uniform over all valid single loops. Up to 300 attempts.
--   2. Single closed loop by depth-first search (heavily constrained groups).
--   3. Any valid derangement (several smaller loops) by depth-first search.
--   4. Otherwise: no valid draw exists; raise `draw_impossible`.

create or replace function app.sattolo(n int) returns int[]
language plpgsql volatile
set search_path = ''
as $$
declare
  a int[] := array(select generate_series(1, n));
  i int; j int; t int;
begin
  for i in reverse n..2 loop
    j := app.rand_below(i - 1) + 1;   -- j in [1, i-1]: guarantees one cycle
    t := a[i]; a[i] := a[j]; a[j] := t;
  end loop;
  return a;   -- the permutation i -> a[i] is a single n-cycle
end $$;

create or replace function app.find_cycle_dfs(n int, bad boolean[], budget int) returns int[]
language plpgsql volatile
set search_path = ''
as $$
declare
  path  int[]     := array_fill(0, array[n]);
  used  boolean[] := array_fill(false, array[n]);
  off   int[]     := array_fill(0, array[n]);
  ptr   int[]     := array_fill(0, array[n]);
  recv  int[]     := array_fill(0, array[n]);
  d int := 2; c int; k int; steps int := 0;
begin
  path[1] := app.rand_below(n) + 1;
  used[path[1]] := true;
  off[2] := app.rand_below(n); ptr[2] := 0;
  loop
    steps := steps + 1;
    if steps > budget then return null; end if;
    if ptr[d] >= n then              -- exhausted this depth: backtrack
      d := d - 1;
      if d < 2 then return null; end if;
      used[path[d]] := false; path[d] := 0;
      continue;
    end if;
    c := ((off[d] + ptr[d]) % n) + 1;
    ptr[d] := ptr[d] + 1;
    continue when used[c] or bad[path[d - 1]][c];
    path[d] := c; used[c] := true;
    if d = n then
      if not bad[c][path[1]] then
        for k in 1..n - 1 loop recv[path[k]] := path[k + 1]; end loop;
        recv[path[n]] := path[1];
        return recv;
      end if;
      used[c] := false; path[d] := 0;
      continue;
    end if;
    d := d + 1;
    off[d] := app.rand_below(n); ptr[d] := 0;
  end loop;
end $$;

create or replace function app.find_derangement_dfs(n int, bad boolean[], budget int) returns int[]
language plpgsql volatile
set search_path = ''
as $$
declare
  givers int[]    := app.sattolo(n);   -- any random order of givers will do
  taken  boolean[] := array_fill(false, array[n]);
  recv   int[]     := array_fill(0, array[n]);
  off    int[]     := array_fill(0, array[n]);
  ptr    int[]     := array_fill(0, array[n]);
  d int := 1; g int; c int; steps int := 0;
begin
  off[1] := app.rand_below(n);
  loop
    steps := steps + 1;
    if steps > budget then return null; end if;
    g := givers[d];
    if ptr[d] >= n then
      d := d - 1;
      if d < 1 then return null; end if;
      taken[recv[givers[d]]] := false; recv[givers[d]] := 0;
      continue;
    end if;
    c := ((off[d] + ptr[d]) % n) + 1;
    ptr[d] := ptr[d] + 1;
    continue when c = g or taken[c] or bad[g][c];
    recv[g] := c; taken[c] := true;
    if d = n then return recv; end if;
    d := d + 1;
    off[d] := app.rand_below(n); ptr[d] := 0;
  end loop;
end $$;

-- Pure matching function over a list of user IDs and exclusion pairs.
-- Returns one row per participant. Raises `draw_impossible` if no valid
-- assignment exists (or none was found within the search budget).
create or replace function app.match(
  p_members   uuid[],
  p_ex_giver  uuid[] default '{}',
  p_ex_recv   uuid[] default '{}'
) returns table (giver_id uuid, receiver_id uuid, method text)
language plpgsql volatile
set search_path = ''
as $$
declare
  n      int := coalesce(array_length(p_members, 1), 0);
  bad    boolean[];
  recv   int[];
  how    text;
  i int; gi int; ri int; attempt int; ok boolean;
begin
  if n < 3 then
    perform app.fail('too_small', 'A draw needs at least three participants.');
  end if;
  if (select count(distinct m) from unnest(p_members) m) <> n then
    raise exception 'match: duplicate members';
  end if;

  bad := array_fill(false, array[n, n]);
  for i in 1..n loop bad[i][i] := true; end loop;
  for i in 1..coalesce(array_length(p_ex_giver, 1), 0) loop
    gi := array_position(p_members, p_ex_giver[i]);
    ri := array_position(p_members, p_ex_recv[i]);
    if gi is not null and ri is not null then
      bad[gi][ri] := true;
    end if;
  end loop;

  -- 1. Uniform single loop by rejection sampling.
  for attempt in 1..300 loop
    recv := app.sattolo(n);
    ok := true;
    for i in 1..n loop
      if bad[i][recv[i]] then ok := false; exit; end if;
    end loop;
    if ok then how := 'loop'; exit; end if;
    recv := null;
  end loop;

  -- 2. Single loop by search.
  if recv is null then
    recv := app.find_cycle_dfs(n, bad, 200000);
    if recv is not null then how := 'loop-search'; end if;
  end if;

  -- 3. Any derangement.
  if recv is null then
    recv := app.find_derangement_dfs(n, bad, 200000);
    if recv is not null then how := 'derangement'; end if;
  end if;

  if recv is null then
    perform app.fail('draw_impossible',
      'No valid draw exists with these exclusion rules. Remove some exclusions and try again.');
  end if;

  return query
    select p_members[i2], p_members[recv[i2]], how
      from generate_series(1, n) as i2;
end $$;

-- Run (or re-run) the draw for a group. Atomic: it runs inside the caller's
-- transaction, so either every assignment is written or none is.
create or replace function app.run_draw(p_group uuid, p_actor text) returns jsonb
language plpgsql volatile
set search_path = ''
as $$
declare
  g        app.groups;
  members  uuid[];
  ex_g     uuid[];
  ex_r     uuid[];
  how      text;
  n        int;
  redraw   boolean;
  r        record;
begin
  select * into g from app.groups where id = p_group for update;
  if not found then
    perform app.fail('not_found', 'That group does not exist.');
  end if;
  redraw := g.status = 'drawn';
  if g.status = 'drawn' and not g.needs_redraw then
    perform app.fail('wrong_stage', 'The draw has already happened.');
  end if;
  if g.status not in ('open', 'drawn') then
    perform app.fail('wrong_stage', 'This group can no longer be drawn.');
  end if;

  select array_agg(user_id order by joined_at) into members
    from app.memberships where group_id = p_group and participating;
  n := coalesce(array_length(members, 1), 0);

  select coalesce(array_agg(giver_id), '{}'), coalesce(array_agg(receiver_id), '{}')
    into ex_g, ex_r
    from app.exclusions where group_id = p_group;

  delete from app.assignments where group_id = p_group;

  for r in select * from app.match(members, ex_g, ex_r) loop
    insert into app.assignments(group_id, giver_id, receiver_id)
    values (p_group, r.giver_id, r.receiver_id);
    how := r.method;
  end loop;

  update app.groups
     set status = 'drawn', drawn_at = now(), needs_redraw = false
   where id = p_group;

  for r in select user_id from app.memberships where group_id = p_group loop
    perform app.notify(r.user_id, 'draw_completed', p_group,
      case when redraw
        then 'The draw for "' || g.name || '" was re-run. Check who you are gifting now.'
        else 'The draw for "' || g.name || '" is done. Find out who you are gifting!' end);
  end loop;

  perform app.audit(case when redraw then 'redraw' else 'draw' end, p_actor, p_group,
                    jsonb_build_object('participants', n, 'method', how));
  return jsonb_build_object('participants', n, 'method', how, 'redraw', redraw);
end $$;

-- Mark a group complete when every gift is marked received.
create or replace function app.maybe_complete(p_group uuid) returns boolean
language plpgsql volatile
set search_path = ''
as $$
declare
  g app.groups;
  r record;
begin
  select * into g from app.groups where id = p_group for update;
  if g.status <> 'drawn' or g.needs_redraw then return false; end if;
  if exists (select 1 from app.assignments where group_id = p_group and received_at is null) then
    return false;
  end if;
  perform app.complete_group(p_group, 'system');
  return true;
end $$;

create or replace function app.complete_group(p_group uuid, p_actor text) returns void
language plpgsql volatile
set search_path = ''
as $$
declare
  g app.groups;
  r record;
begin
  update app.groups set status = 'completed', completed_at = now()
   where id = p_group returning * into g;
  for r in select user_id from app.memberships where group_id = p_group loop
    perform app.notify(r.user_id, 'group_completed', p_group,
      '"' || g.name || '" is complete! See who gifted whom.');
    perform app.track(r.user_id, 'group_completed',
      jsonb_build_object('size', (select count(*) from app.assignments where group_id = p_group)));
  end loop;
  perform app.audit('complete', p_actor, p_group);
end $$;

-- ---------------------------------------------------------------------------
-- Account deletion
-- ---------------------------------------------------------------------------

-- Delete everything about a user. Handles post-draw dependencies by flagging
-- the affected group for a re-draw and telling its organisers, without
-- revealing who left.
create or replace function app.delete_user(p_user uuid, p_actor text) returns void
language plpgsql volatile
set search_path = ''
as $$
declare
  u  app.users;
  m  record;
  o  record;
begin
  select * into u from app.users where id = p_user for update;
  if not found then return; end if;

  for m in select ms.*, g.status, g.name
             from app.memberships ms join app.groups g on g.id = ms.group_id
            where ms.user_id = p_user loop
    perform app.remove_from_group(m.group_id, p_user);
  end loop;

  delete from app.events where analytics_id = u.analytics_id;
  delete from app.users where id = p_user;   -- cascades to every owned row
  insert into app.deletion_tombstones(user_id) values (p_user) on conflict do nothing;
  perform app.audit('account_deleted', p_actor);
end $$;

-- Remove a user from a group, handling organiser hand-over and the case
-- where the draw has already happened.
create or replace function app.remove_from_group(p_group uuid, p_user uuid) returns void
language plpgsql volatile
set search_path = ''
as $$
declare
  g        app.groups;
  m        app.memberships;
  had_pair boolean;
  o        record;
begin
  select * into g from app.groups where id = p_group for update;
  select * into m from app.memberships where group_id = p_group and user_id = p_user;
  if not found then return; end if;

  had_pair := exists (select 1 from app.assignments
                       where group_id = p_group and (giver_id = p_user or receiver_id = p_user));

  delete from app.exclusions where group_id = p_group and (giver_id = p_user or receiver_id = p_user);
  delete from app.memberships where group_id = p_group and user_id = p_user;

  -- Hand the organiser role to the longest-standing member if needed.
  if m.role = 'organiser' and not exists (
       select 1 from app.memberships where group_id = p_group and role = 'organiser') then
    update app.memberships set role = 'organiser'
     where group_id = p_group
       and user_id = (select user_id from app.memberships where group_id = p_group
                       order by joined_at limit 1);
  end if;

  if not exists (select 1 from app.memberships where group_id = p_group) then
    update app.groups set status = 'cancelled' where id = p_group and status in ('open', 'drawn');
    delete from app.assignments where group_id = p_group;
    return;
  end if;

  if g.status = 'drawn' and had_pair then
    -- Remove the broken pairings and ask organisers to re-draw.
    delete from app.assignments
     where group_id = p_group and (giver_id = p_user or receiver_id = p_user);
    update app.groups set needs_redraw = true where id = p_group;
    for o in select user_id from app.memberships where group_id = p_group and role = 'organiser' loop
      perform app.notify(o.user_id, 'redraw_needed', p_group,
        'A participant left "' || g.name || '" after the draw. Please re-run the draw.');
    end loop;
    perform app.audit('redraw_flagged', 'system', p_group);
  end if;
end $$;

-- After restoring a backup, re-apply deletions that happened after it was
-- taken: `select app.reapply_deletions();`
create or replace function app.reapply_deletions() returns int
language plpgsql volatile
set search_path = ''
as $$
declare
  t record;
  n int := 0;
begin
  for t in select user_id from app.deletion_tombstones loop
    if exists (select 1 from app.users where id = t.user_id) then
      perform app.delete_user(t.user_id, 'restore');
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- Scheduled jobs: automatic draws, auto-close, housekeeping.
-- Run by public.ping() (at most hourly), which the daily keep-alive Action calls.
-- ---------------------------------------------------------------------------
create or replace function app.run_scheduled() returns jsonb
language plpgsql volatile
set search_path = ''
as $$
declare
  g record;
  drawn int := 0;
  closed int := 0;
  failed int := 0;
  res jsonb;
  org uuid;
begin
  -- Automatic draws on the draw date.
  for g in select id from app.groups
            where status = 'open' and draw_date is not null and draw_date <= current_date loop
    begin
      res := app.run_draw(g.id, 'schedule');
      drawn := drawn + 1;
      -- Count it in the funnel against the (longest-standing) organiser.
      select user_id into org from app.memberships
       where group_id = g.id and role = 'organiser' order by joined_at limit 1;
      if org is not null then
        perform app.track(org, 'draw_completed', jsonb_build_object(
          'size', res->'participants', 'method', res->'method', 'redraw', res->'redraw',
          'exclusions', (select count(*) from app.exclusions where group_id = g.id),
          'trigger', 'schedule'));
      end if;
    exception when others then
      failed := failed + 1;   -- e.g. too few people; organisers can still draw manually
    end;
  end loop;

  -- Auto-close groups 7 days after the exchange date, even if not every gift
  -- was marked received.
  for g in select id from app.groups
            where status = 'drawn' and not needs_redraw
              and exchange_date + 7 <= current_date loop
    perform app.complete_group(g.id, 'schedule');
    closed := closed + 1;
  end loop;

  delete from app.auth_codes where expires_at < now() - interval '1 day';
  delete from app.rate_events where created_at < now() - interval '1 day';
  delete from app.sessions where expires_at < now();

  return jsonb_build_object('drawn', drawn, 'closed', closed, 'draw_failed', failed);
end $$;
