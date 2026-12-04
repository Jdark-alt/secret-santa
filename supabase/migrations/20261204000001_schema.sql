-- Secret Santa: core schema.
--
-- Security model (see docs/DECISIONS.md, D-003):
--   * Every table lives in the private `app` schema, which the Data API does
--     not expose and which the anon/authenticated roles cannot even USE.
--   * Row-level security is enabled on every table with NO policies, so even a
--     mis-granted role sees zero rows (deny-all, defence in depth).
--   * The browser only ever calls SECURITY DEFINER functions in `public`
--     (see the api migration). Each one resolves the caller from an opaque
--     session token and enforces access itself, server-side.
--   * No raw email address is stored anywhere. `users.email_hash` is an
--     HMAC-SHA256 of the normalised address, computed in an Edge Function with
--     a secret pepper that never reaches the database.

create extension if not exists pgcrypto with schema extensions;

create schema if not exists app;
revoke all on schema app from public;

-- ---------------------------------------------------------------------------
-- Accounts and sessions
-- ---------------------------------------------------------------------------

create table app.users (
  id                 uuid primary key default gen_random_uuid(),
  email_hash         text not null unique,
  display_name       text not null default '' check (char_length(display_name) <= 60),
  department         text check (char_length(department) <= 60),
  avatar_emoji       text check (char_length(avatar_emoji) <= 16),
  -- Random pseudonymous ID used for analytics only. Never the email or its hash.
  analytics_id       uuid not null unique default gen_random_uuid(),
  analytics_opt_out  boolean not null default false,
  consented_at       timestamptz,
  is_admin           boolean not null default false,
  deactivated_at     timestamptz,
  created_at         timestamptz not null default now(),
  last_seen_at       timestamptz not null default now()
);

-- Gift preferences, shown only to the person who draws this user.
create table app.preferences (
  user_id     uuid primary key references app.users(id) on delete cascade,
  wishlist    text not null default '' check (char_length(wishlist) <= 2000),
  likes       text not null default '' check (char_length(likes) <= 1000),
  dislikes    text not null default '' check (char_length(dislikes) <= 1000),
  avoid       text not null default '' check (char_length(avoid) <= 1000),
  note        text not null default '' check (char_length(note) <= 1000),
  delivery    text not null default '' check (char_length(delivery) <= 500),
  remote      boolean not null default false,
  updated_at  timestamptz not null default now()
);

create table app.sessions (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references app.users(id) on delete cascade,
  -- SHA-256 of the opaque bearer token. The token itself is never stored.
  token_hash    text not null unique,
  device_label  text not null default 'Unknown device' check (char_length(device_label) <= 80),
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  expires_at    timestamptz not null default now() + interval '400 days'
);
create index sessions_user_idx on app.sessions(user_id);

create table app.auth_codes (
  id          uuid primary key default gen_random_uuid(),
  email_hash  text not null,
  code_hash   text not null,
  attempts    int not null default 0,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '10 minutes',
  consumed_at timestamptz
);
create index auth_codes_email_idx on app.auth_codes(email_hash, created_at desc);

-- Generic sliding-window rate limiter. `bucket` is e.g. 'code:email:<hash>'.
create table app.rate_events (
  bucket      text not null,
  created_at  timestamptz not null default now()
);
create index rate_events_idx on app.rate_events(bucket, created_at);

-- ---------------------------------------------------------------------------
-- Groups
-- ---------------------------------------------------------------------------

create table app.groups (
  id                uuid primary key default gen_random_uuid(),
  name              text not null check (char_length(name) between 1 and 80),
  description       text not null default '' check (char_length(description) <= 500),
  emoji             text not null default '🎁' check (char_length(emoji) <= 16),
  department        text check (char_length(department) <= 60),
  budget_min        numeric(10,2) check (budget_min >= 0),
  budget_max        numeric(10,2) check (budget_max >= 0),
  currency          text not null default 'GBP' check (currency ~ '^[A-Z]{3}$'),
  exchange_date     date not null,
  signup_deadline   date,
  draw_date         date,
  max_participants  int check (max_participants between 3 and 500),
  status            text not null default 'open'
                    check (status in ('open', 'drawn', 'completed', 'cancelled')),
  -- Set when someone leaves or deletes their data after the draw.
  needs_redraw      boolean not null default false,
  hidden            boolean not null default false,
  -- When true, anyone signed in can join from the company dashboard
  -- without an invite.
  open_to_all       boolean not null default false,
  -- When members can see everyone's matches (the organiser chooses, and it
  -- is fixed once the draw runs):
  --   after_unwrap  each participant sees all pairings once they have
  --                 unwrapped their own match
  --   at_close      pairings stay secret until the exchange is closed
  reveal_mode       text not null default 'after_unwrap'
                    check (reveal_mode in ('after_unwrap', 'at_close')),
  -- Shareable link token (256 bits). NULL means the link is disabled.
  invite_token      text unique,
  created_by        uuid references app.users(id) on delete set null,
  created_at        timestamptz not null default now(),
  drawn_at          timestamptz,
  completed_at      timestamptz,
  check (budget_max is null or budget_min is null or budget_max >= budget_min)
);

create table app.memberships (
  group_id       uuid not null references app.groups(id) on delete cascade,
  user_id        uuid not null references app.users(id) on delete cascade,
  role           text not null default 'member' check (role in ('organiser', 'member')),
  -- An organiser can run a group without taking part in the draw.
  participating  boolean not null default true,
  joined_at      timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index memberships_user_idx on app.memberships(user_id);

-- "giver must not draw receiver". The UI adds both directions for couples.
create table app.exclusions (
  group_id     uuid not null references app.groups(id) on delete cascade,
  giver_id     uuid not null references app.users(id) on delete cascade,
  receiver_id  uuid not null references app.users(id) on delete cascade,
  primary key (group_id, giver_id, receiver_id),
  check (giver_id <> receiver_id)
);

-- Draw results. Only reachable through functions that return a caller's own
-- row; table viewers in the dashboard see opaque UUIDs only.
create table app.assignments (
  group_id      uuid not null references app.groups(id) on delete cascade,
  giver_id      uuid not null references app.users(id) on delete cascade,
  receiver_id   uuid not null references app.users(id) on delete cascade,
  revealed_at   timestamptz,
  purchased_at  timestamptz,
  given_at      timestamptz,
  received_at   timestamptz,
  primary key (group_id, giver_id),
  unique (group_id, receiver_id),
  check (giver_id <> receiver_id)
);

-- Email invites. The address itself is never stored: only a hash of the
-- per-invite token, so the organiser can see "pending" and revoke.
create table app.invites (
  id           uuid primary key default gen_random_uuid(),
  group_id     uuid not null references app.groups(id) on delete cascade,
  token_hash   text not null unique,
  created_by   uuid references app.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  accepted_at  timestamptz,
  revoked_at   timestamptz
);
create index invites_group_idx on app.invites(group_id);

-- ---------------------------------------------------------------------------
-- In-app notifications, feedback, analytics, audit
-- ---------------------------------------------------------------------------

create table app.notifications (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references app.users(id) on delete cascade,
  kind        text not null,
  group_id    uuid references app.groups(id) on delete cascade,
  body        text not null,
  created_at  timestamptz not null default now(),
  read_at     timestamptz
);
create index notifications_user_idx on app.notifications(user_id, created_at desc);

-- One-question satisfaction pulse after a group completes.
create table app.feedback (
  group_id    uuid not null references app.groups(id) on delete cascade,
  user_id     uuid not null references app.users(id) on delete cascade,
  rating      int not null check (rating between 1 and 5),
  created_at  timestamptz not null default now(),
  primary key (group_id, user_id)
);

-- Product analytics. Keyed by the pseudonymous analytics_id only: no user_id,
-- names, wishlists, messages or pairings are ever written here.
create table app.events (
  id            bigint generated always as identity primary key,
  analytics_id  uuid not null,
  name          text not null,
  props         jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now()
);
create index events_name_idx on app.events(name, created_at);
create index events_actor_idx on app.events(analytics_id);

-- Audit log of sensitive actions. Holds no personal data: actor is a role
-- label, subjects are opaque IDs.
create table app.audit_log (
  id          bigint generated always as identity primary key,
  action      text not null,
  actor       text not null,
  group_id    uuid,
  detail      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);

-- IDs of deleted accounts, so a restored backup can re-apply deletions
-- (see app.reapply_deletions). A random UUID is not personal data.
create table app.deletion_tombstones (
  user_id     uuid primary key,
  deleted_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Deny-all row-level security on every table (defence in depth).
-- ---------------------------------------------------------------------------
do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname = 'app' loop
    -- Not FORCE: the table owner (which owns the API functions) must bypass it.
    execute format('alter table app.%I enable row level security', t.tablename);
    execute format('revoke all on app.%I from public', t.tablename);
  end loop;
end $$;

-- Supabase roles never get direct access to the private schema.
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema app from %I', r);
      execute format('revoke all on all tables in schema app from %I', r);
    end if;
  end loop;
end $$;
