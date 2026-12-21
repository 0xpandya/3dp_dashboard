-- =============================================================================
-- Quick Print: database schema
-- Run order: schema.sql -> policies.sql -> seed.sql (see README, step 2)
--
-- Design notes for maintainers:
--   * Makers never INSERT/UPDATE tables directly. They call SECURITY DEFINER
--     functions (join_event, request_print, cancel_my_request) that validate
--     everything server-side. Admin actions also go through functions so they
--     are idempotent and always write to the audit log.
--   * The print bridge uses the service-role key (it bypasses RLS) and runs on
--     the LAN. Printer IPs, serials and access codes live ONLY in the bridge's
--     printers.toml, never in this database.
--   * Request status changes are guarded by a trigger that enforces the state
--     machine (same table as bridge/quickprint_bridge/state_machine.py and
--     web/src/logic/status.ts; keep the three in sync).
-- =============================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Types
-- ---------------------------------------------------------------------------
do $$ begin
  create type public.user_role as enum ('admin', 'maker');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.request_status as enum
    ('pending', 'approved', 'queued', 'printing', 'done', 'rejected', 'stopped', 'failed');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.approved_via as enum ('admin', 'auto');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- profiles: one row per auth user (Makers are anonymous auth users)
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id            uuid primary key references auth.users (id) on delete cascade,
  display_name  text not null default 'Maker'
                check (char_length(display_name) between 1 and 40),
  role          public.user_role not null default 'maker',
  -- Optional contact (email or phone) a Maker may leave. Purged after the event.
  contact       text check (contact is null or char_length(contact) <= 80),
  joined_at     timestamptz,           -- when they last entered a valid event code
  created_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- printers: public-facing printer state. NO ip / serial / access code here.
-- `id` is a short slug that must match the [printers.<id>] key in the
-- bridge's printers.toml.
-- ---------------------------------------------------------------------------
create table if not exists public.printers (
  id                    text primary key check (id ~ '^[a-z0-9_-]{1,32}$'),
  name                  text not null,
  model                 text not null,          -- 'A1' | 'A1 mini' | 'P1S' | ...
  sort_order            int  not null default 0,
  enabled               boolean not null default true,
  camera_available      boolean not null default false,
  auto_print_supported  boolean not null default false, -- set true only for printers with a usable camera (P1S)
  auto_print_enabled    boolean not null default false,
  -- live state pushed by the bridge
  status                text not null default 'offline'
                        check (status in ('offline','idle','printing','paused','finished','error','busy')),
  gcode_state           text,
  progress              int check (progress between 0 and 100),
  remaining_seconds     int,
  nozzle_temp           real,
  bed_temp              real,
  hms_errors            jsonb not null default '[]'::jsonb,
  current_request_id    bigint,
  needs_plate_clear     boolean not null default false,
  last_job_outcome      text check (last_job_outcome in ('done','failed','stopped')),
  last_seen             timestamptz,
  -- camera / auto-print
  snapshot_path         text,          -- storage path in bucket 'snapshots'
  snapshot_at           timestamptz,
  snapshot_requested_at timestamptz,   -- admin taps "refresh snapshot"
  calibrate_requested_at timestamptz,  -- admin taps "Calibrate empty plate"
  reference_path        text,          -- storage path of the empty-plate reference
  reference_at          timestamptz,
  plate_roi             jsonb,         -- {"x":0.1,"y":0.2,"w":0.8,"h":0.6} normalised 0..1
  last_plate_check      jsonb,         -- {verdict, confidence, method, reasons[], snapshot_path, at, auto_started}
  updated_at            timestamptz not null default now()
);
-- Bambuddy's own printer id (GET /api/v1/printers/). Used when print_backend = 'bambuddy'.
alter table public.printers
  add column if not exists bambuddy_printer_id int;
-- Filament the printer has loaded, pushed by the bridge from Bambuddy / the printer:
-- [{"slot": "Ext" | "A1".."D4", "type": "PLA", "color": "#DDC8F2"}]
alter table public.printers
  add column if not exists loaded_filaments jsonb not null default '[]'::jsonb;
-- What the printer is printing (name from the printer / Bambuddy), also for prints
-- started outside Quick Print, so the dashboard shows the printer as busy.
alter table public.printers
  add column if not exists current_file text check (current_file is null or char_length(current_file) <= 200);

-- ---------------------------------------------------------------------------
-- designs: the pre-sliced catalog
-- ---------------------------------------------------------------------------
create table if not exists public.designs (
  id              bigint generated always as identity primary key,
  slug            text unique not null check (slug ~ '^[a-z0-9_-]{1,80}$'),
  name            text not null check (char_length(name) between 1 and 80),
  description     text check (description is null or char_length(description) <= 280),
  -- 'local:<path relative to the bridge catalog dir>' or 'storage:<path in designs bucket>'
  file_path       text not null,
  file_sha256     text,
  thumbnail_url   text,
  print_seconds   int  check (print_seconds is null or print_seconds >= 0),
  filament_grams  real check (filament_grams is null or filament_grams >= 0),
  printer_model   text not null,
  plate           int  not null default 1 check (plate between 1 and 64),
  enabled         boolean not null default true,
  -- manual override of the print-time filter: null = follow filter, true = always show, false = always hide
  force_visible   boolean,
  sort_order      int not null default 0,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
-- Maker / admin uploads are stored as designs too (source = 'upload'), so the
-- bridge, history and queue estimates treat them like catalog designs. They
-- never appear in the catalog (design_is_visible) and only their uploader and
-- admins can read them. Files that still need slicing (.3mf project, .stl, .step,
-- .obj) wait for an admin to attach a sliced file before they can be approved.
alter table public.designs
  add column if not exists source        text not null default 'catalog',
  add column if not exists uploaded_by   uuid,
  add column if not exists original_name text,
  add column if not exists needs_slicing boolean not null default false;
do $$ begin
  alter table public.designs add constraint designs_source_check check (source in ('catalog','upload'));
exception when duplicate_object then null; end $$;
create index if not exists designs_uploaded_by_idx on public.designs (uploaded_by) where source = 'upload';

-- Filament a sliced file was made for (read from the file's slice_info), and
-- filament versions: the same design sliced for another filament is a designs row
-- with variant_of = the main design. Makers see one card per main design and pick
-- a filament; the admin picks the version when approving.
alter table public.designs
  add column if not exists filament_type  text check (filament_type is null or char_length(filament_type) <= 40),
  add column if not exists filament_color text check (filament_color is null or filament_color ~ '^#[0-9A-Fa-f]{6}$'),
  add column if not exists variant_of     bigint references public.designs (id) on delete cascade;
create index if not exists designs_variant_of_idx on public.designs (variant_of) where variant_of is not null;

-- ---------------------------------------------------------------------------
-- settings: singleton, readable by every signed-in user (no secrets here!)
-- settings_private: singleton, admins only (event code, notification topic)
-- ---------------------------------------------------------------------------
create table if not exists public.settings (
  id                       int primary key default 1 check (id = 1),
  event_name               text not null default 'Quick Print',
  min_print_seconds        int check (min_print_seconds is null or min_print_seconds >= 0),
  max_print_seconds        int check (max_print_seconds is null or max_print_seconds > 0),
  per_maker_limit          int not null default 1 check (per_maker_limit between 1 and 10),
  request_cooldown_seconds int not null default 30 check (request_cooldown_seconds between 0 and 3600),
  max_pending_total        int not null default 50 check (max_pending_total between 1 and 1000),
  paused                   boolean not null default false,
  paused_message           text default 'Requests are paused for a moment. Please check back soon!',
  -- global kill switch: when false, no printer auto-prints regardless of per-printer setting
  auto_print_global        boolean not null default false,
  updated_at               timestamptz not null default now(),
  updated_by               uuid,
  constraint min_le_max check (min_print_seconds is null or max_print_seconds is null
                               or min_print_seconds <= max_print_seconds)
);

create table if not exists public.settings_private (
  id                  int primary key default 1 check (id = 1),
  event_code          text not null default 'MAKE2026' check (char_length(event_code) between 3 and 32),
  event_code_changed_at timestamptz not null default now(),
  ntfy_topic          text,              -- e.g. 'makersasylum-quickprint-8f3k2'; null disables ntfy
  ntfy_server         text not null default 'https://ntfy.sh',
  updated_at          timestamptz not null default now()
);
-- Venue Wi-Fi: Makers whose request comes from one of these public IPs / CIDR
-- ranges join without the event code. Browsers can't read the Wi-Fi name (SSID),
-- so "on the venue Wi-Fi" means "the venue router's public IP", which is what
-- every device on that Wi-Fi shares. Empty = everyone needs the code.
alter table public.settings_private
  add column if not exists trusted_networks text[] not null default '{}',
  add column if not exists trusted_network_label text not null default 'venue Wi-Fi';

-- Own-file uploads (Makers and admins). Public so the maker screen can show or hide the button.
alter table public.settings
  add column if not exists uploads_enabled boolean not null default true,
  add column if not exists upload_max_mb   int     not null default 50;
do $$ begin
  alter table public.settings add constraint settings_upload_max_mb_check check (upload_max_mb between 1 and 500);
exception when duplicate_object then null; end $$;

-- How the bridge sends jobs: 'lan' = straight to the printers (printers.toml),
-- 'bambuddy' = through a Bambuddy server (https://github.com/maziggy/bambuddy).
-- The Bambuddy API key is NOT stored here: see bridge_secrets (write-only for admins).
alter table public.settings_private
  add column if not exists print_backend text not null default 'lan',
  add column if not exists bambuddy_url  text,
  add column if not exists bambuddy_check_requested_at timestamptz;
do $$ begin
  alter table public.settings_private add constraint settings_private_backend_check
    check (print_backend in ('lan','bambuddy'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.settings_private add constraint settings_private_bambuddy_url_check
    check (bambuddy_url is null or bambuddy_url ~ '^https?://[^\s/]+(/.*)?$');
exception when duplicate_object then null; end $$;

-- Secrets the bridge needs. RLS on with no policies and no grants: only the
-- service role (the bridge) can read it. Admins write it via admin_set_bambuddy_key().
create table if not exists public.bridge_secrets (
  id               int primary key default 1 check (id = 1),
  bambuddy_api_key text,
  updated_at       timestamptz not null default now()
);

-- What the bridge last saw on the Bambuddy server (admins only): connection
-- result and the printers Bambuddy manages, so admins can link them below.
create table if not exists public.bambuddy_status (
  id         int primary key default 1 check (id = 1),
  checked_at timestamptz,
  ok         boolean not null default false,
  error      text,
  printers   jsonb not null default '[]'::jsonb   -- [{id, name, model, serial, connected, state}]
);
insert into public.bridge_secrets (id) values (1) on conflict (id) do nothing;
insert into public.bambuddy_status (id) values (1) on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- print_requests
-- ---------------------------------------------------------------------------
create table if not exists public.print_requests (
  id                 bigint generated always as identity primary key,
  maker_id           uuid not null references public.profiles (id) on delete cascade,
  maker_name         text not null,       -- snapshot of display_name at request time
  design_id          bigint not null references public.designs (id),
  printer_id         text references public.printers (id),
  status             public.request_status not null default 'pending',
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  approved_at        timestamptz,
  approved_by        uuid references public.profiles (id) on delete set null,
  approved_via       public.approved_via,
  plate_confirmed    boolean not null default false,
  started_at         timestamptz,
  finished_at        timestamptz,
  progress           int not null default 0 check (progress between 0 and 100),
  remaining_seconds  int,
  reason             text check (reason is null or char_length(reason) <= 200),
  -- admin control flags executed by the bridge (works even if the bridge is offline:
  -- it is picked up when the bridge comes back)
  control_requested  text check (control_requested in ('stop','pause','resume')),
  control_requested_by uuid,
  attempts           int not null default 0
);
-- What the maker asked for ("PLA · #DDC8F2", "any", or their own words). The admin checks it.
alter table public.print_requests
  add column if not exists filament_wish text check (filament_wish is null or char_length(filament_wish) <= 80);

-- Deleting a maker (purge_maker_data removes anonymous users) keeps their
-- request history: maker_id becomes null instead of the row being deleted.
alter table public.print_requests alter column maker_id drop not null;
do $$ begin
  alter table public.print_requests drop constraint if exists print_requests_maker_id_fkey;
  alter table public.print_requests add constraint print_requests_maker_id_fkey
    foreign key (maker_id) references public.profiles (id) on delete set null;
end $$;
-- The print backend's own job id (Bambuddy queue item), so the bridge can pick a
-- job up again after a restart and still stop or follow it.
alter table public.print_requests
  add column if not exists backend_job_id text check (backend_job_id is null or char_length(backend_job_id) <= 64);

create index if not exists print_requests_status_idx on public.print_requests (status, created_at);
create index if not exists print_requests_maker_idx  on public.print_requests (maker_id, created_at desc);

-- A printer can only have ONE job that is approved (about to start) or printing.
-- This is the database-level guard against double-starting a printer.
create unique index if not exists one_active_job_per_printer
  on public.print_requests (printer_id)
  where status in ('approved', 'printing');

-- ---------------------------------------------------------------------------
-- audit_log: every approve / reject / stop / auto-print decision / setting change
-- ---------------------------------------------------------------------------
create table if not exists public.audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_id    uuid,                 -- null for bridge / system
  actor_label text not null,        -- display name, 'bridge', 'auto-print', 'system'
  action      text not null,        -- e.g. 'request.approve', 'settings.update', 'autoprint.decision'
  target      text,                 -- e.g. 'request:42', 'printer:p1s'
  details     jsonb not null default '{}'::jsonb
);
create index if not exists audit_log_at_idx on public.audit_log (at desc);

-- ---------------------------------------------------------------------------
-- bridge_status: heartbeat singleton written by the bridge every ~10 s
-- ---------------------------------------------------------------------------
create table if not exists public.bridge_status (
  id         int primary key default 1 check (id = 1),
  last_seen  timestamptz,
  version    text,
  mode       text,          -- 'mock' | 'live' | 'mixed'
  dry_run    boolean not null default false,
  message    text
);
-- which machine is the active bridge, and the standby that takes over if it stops (failover)
alter table public.bridge_status add column if not exists host          text;
alter table public.bridge_status add column if not exists standby_host  text;
alter table public.bridge_status add column if not exists standby_seen  timestamptz;

-- ---------------------------------------------------------------------------
-- bridge_lease: only one bridge drives the printers at a time.
-- Every bridge (e.g. the Pi and a standby PC) calls claim_bridge_lease() every
-- few seconds. The holder keeps renewing it; another bridge only gets it once
-- the holder has missed renewals for p_ttl_s seconds (Pi off, crashed, offline).
-- Times come from the database clock, so the machines' clocks don't matter.
-- Service role only (no policies, no grants to API roles).
-- ---------------------------------------------------------------------------
create table if not exists public.bridge_lease (
  id           int primary key default 1 check (id = 1),
  holder       text,
  acquired_at  timestamptz,
  expires_at   timestamptz
);
insert into public.bridge_lease (id) values (1) on conflict (id) do nothing;

create or replace function public.claim_bridge_lease(p_holder text, p_ttl_s int default 30)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  l public.bridge_lease;
  ttl int := least(greatest(coalesce(p_ttl_s, 30), 5), 600);
begin
  if coalesce(trim(p_holder), '') = '' then
    raise exception 'holder required';
  end if;
  insert into public.bridge_lease (id) values (1) on conflict (id) do nothing;
  select * into l from public.bridge_lease where id = 1 for update;
  if l.holder is null or l.holder = p_holder or l.expires_at is null or l.expires_at < now() then
    update public.bridge_lease
       set holder = p_holder,
           acquired_at = case when l.holder is distinct from p_holder or l.expires_at < now()
                              then now() else l.acquired_at end,
           expires_at = now() + make_interval(secs => ttl)
     where id = 1
    returning * into l;
    if l.acquired_at = now() then
      perform public.write_audit('bridge.lease_acquired', 'bridge:' || p_holder, jsonb_build_object('ttl_s', ttl));
    end if;
    return jsonb_build_object('held', true, 'holder', l.holder, 'expires_at', l.expires_at);
  end if;
  return jsonb_build_object('held', false, 'holder', l.holder, 'expires_at', l.expires_at);
end $$;

-- A bridge that stops cleanly hands the lease over at once instead of letting it expire.
create or replace function public.release_bridge_lease(p_holder text)
returns void
language sql security definer set search_path = public as $$
  update public.bridge_lease set expires_at = now() - interval '1 second'
   where id = 1 and holder = p_holder;
$$;

-- failed event-code attempts (brute-force protection for join_event)
create table if not exists public.join_attempts (
  id       bigint generated always as identity primary key,
  user_id  uuid not null,
  at       timestamptz not null default now()
);
create index if not exists join_attempts_user_idx on public.join_attempts (user_id, at desc);
-- Failed attempts are also counted per caller IP: a new anonymous user per guess
-- must not reset the limit.
alter table public.join_attempts add column if not exists ip inet;
create index if not exists join_attempts_ip_idx on public.join_attempts (ip, at desc) where ip is not null;

-- =============================================================================
-- Helper functions
-- =============================================================================

-- Is the current user an admin?  SECURITY DEFINER so it can be used inside RLS
-- policies on profiles without recursion.
create or replace function public.is_admin()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

create or replace function public.actor_label()
returns text
language sql stable security definer set search_path = public
as $$
  select coalesce((select display_name from public.profiles where id = auth.uid()), 'system');
$$;

create or replace function public.write_audit(p_action text, p_target text, p_details jsonb default '{}'::jsonb)
returns void
language sql security definer set search_path = public
as $$
  insert into public.audit_log (actor_id, actor_label, action, target, details)
  values (auth.uid(), public.actor_label(), p_action, p_target, coalesce(p_details, '{}'::jsonb));
$$;

-- The print-time filter. Mirrors web/src/logic/filter.ts and
-- bridge/quickprint_bridge/filters.py (keep in sync; all three are unit tested).
--   force_visible = false -> hidden
--   force_visible = true  -> visible (ignores time filter)
--   otherwise             -> visible if print_seconds within [min, max]
--   unknown print time    -> hidden while any time filter is active
create or replace function public.design_passes_time_filter(
  p_print_seconds int, p_force_visible boolean, p_min int, p_max int)
returns boolean
language sql immutable
as $$
  select case
    when p_force_visible is false then false
    when p_force_visible is true  then true
    when p_min is null and p_max is null then true
    when p_print_seconds is null then false
    else (p_min is null or p_print_seconds >= p_min)
     and (p_max is null or p_print_seconds <= p_max)
  end;
$$;

create or replace function public.design_is_visible(d public.designs)
returns boolean
language sql stable security definer set search_path = public
as $$
  select d.enabled and d.source = 'catalog' and case
    when d.variant_of is null then public.design_passes_time_filter(
      d.print_seconds, d.force_visible, s.min_print_seconds, s.max_print_seconds)
    -- a filament version is visible while its main design is
    else exists (select 1 from public.designs m
                  where m.id = d.variant_of and m.enabled and m.source = 'catalog' and m.variant_of is null
                    and public.design_passes_time_filter(m.print_seconds, m.force_visible,
                                                         s.min_print_seconds, s.max_print_seconds))
  end
  from public.settings s where s.id = 1;
$$;

-- =============================================================================
-- Triggers
-- =============================================================================

-- New auth user -> profile row (Makers are anonymous users; admins sign up by email)
create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(nullif(left(split_part(coalesce(new.email, ''), '@', 1), 40), ''), 'Maker'))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- users created before this script ran (e.g. the first admin) get their profile now
insert into public.profiles (id, display_name)
select u.id, coalesce(nullif(left(split_part(coalesce(u.email, ''), '@', 1), 40), ''), 'Maker')
from auth.users u
on conflict (id) do nothing;

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;

drop trigger if exists designs_touch on public.designs;
create trigger designs_touch before update on public.designs
  for each row execute function public.touch_updated_at();
drop trigger if exists printers_touch on public.printers;
create trigger printers_touch before update on public.printers
  for each row execute function public.touch_updated_at();
drop trigger if exists requests_touch on public.print_requests;
create trigger requests_touch before update on public.print_requests
  for each row execute function public.touch_updated_at();

-- Request state machine. Allowed transitions (anything else raises):
--   pending  -> approved | rejected | stopped
--   approved -> printing | queued | failed | stopped
--   queued   -> approved | rejected | stopped
--   printing -> done | failed | stopped
--   done / rejected / stopped / failed are terminal
create or replace function public.request_transition_allowed(p_from public.request_status, p_to public.request_status)
returns boolean language sql immutable as $$
  select p_from = p_to or (p_from, p_to) in (
    ('pending','approved'), ('pending','rejected'), ('pending','stopped'),
    ('approved','printing'), ('approved','queued'), ('approved','failed'), ('approved','stopped'),
    ('queued','approved'), ('queued','rejected'), ('queued','stopped'),
    ('printing','done'), ('printing','failed'), ('printing','stopped')
  );
$$;

create or replace function public.enforce_request_transition()
returns trigger language plpgsql as $$
begin
  if not public.request_transition_allowed(old.status, new.status) then
    raise exception 'Invalid request status change % -> %', old.status, new.status
      using errcode = 'check_violation';
  end if;
  if new.status in ('done','rejected','stopped','failed') and old.status <> new.status then
    new.finished_at := coalesce(new.finished_at, now());
    new.control_requested := null;
  end if;
  if new.status = 'printing' and old.status <> 'printing' then
    new.started_at := coalesce(new.started_at, now());
  end if;
  return new;
end $$;

drop trigger if exists requests_state_machine on public.print_requests;
create trigger requests_state_machine before update of status on public.print_requests
  for each row execute function public.enforce_request_transition();

-- Audit admin edits of settings / designs / printer config made through the UI.
-- Bridge writes use the service role (auth.uid() is null) and are not audited here,
-- so the 10-second status pushes don't flood the log.
create or replace function public.audit_row_change()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  diff jsonb := '{}'::jsonb;
  k text;
  ignore text[] := array['updated_at','status','gcode_state','progress','remaining_seconds',
                         'nozzle_temp','bed_temp','hms_errors','last_seen','snapshot_path',
                         'snapshot_at','last_plate_check','current_request_id'];
begin
  if auth.uid() is null then return new; end if;
  for k in select jsonb_object_keys(to_jsonb(new)) loop
    if not (k = any(ignore)) and (to_jsonb(new) -> k) is distinct from (to_jsonb(old) -> k) then
      diff := diff || jsonb_build_object(k, jsonb_build_object(
        'from', case when k = 'event_code' then '"***"'::jsonb else to_jsonb(old) -> k end,
        'to',   case when k = 'event_code' then '"***"'::jsonb else to_jsonb(new) -> k end));
    end if;
  end loop;
  if diff <> '{}'::jsonb then
    perform public.write_audit(tg_table_name || '.update',
      tg_table_name || ':' || coalesce(to_jsonb(new) ->> 'id', '?'), diff);
  end if;
  return new;
end $$;

drop trigger if exists settings_audit on public.settings;
create trigger settings_audit after update on public.settings
  for each row execute function public.audit_row_change();
drop trigger if exists settings_private_audit on public.settings_private;
create trigger settings_private_audit after update on public.settings_private
  for each row execute function public.audit_row_change();
drop trigger if exists designs_audit on public.designs;
create trigger designs_audit after update on public.designs
  for each row execute function public.audit_row_change();
drop trigger if exists printers_audit on public.printers;
create trigger printers_audit after update on public.printers
  for each row execute function public.audit_row_change();

-- Track when the event code changes, so Makers who joined with an old code must re-enter it.
create or replace function public.settings_private_code_changed()
returns trigger language plpgsql as $$
begin
  if new.event_code is distinct from old.event_code then
    new.event_code_changed_at := now();
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists settings_private_code on public.settings_private;
create trigger settings_private_code before update on public.settings_private
  for each row execute function public.settings_private_code_changed();

-- Settings > upload limit also sets the designs bucket's size limit (min 100 MB for catalog files).
create or replace function public.settings_sync_bucket_limit()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.upload_max_mb is distinct from old.upload_max_mb
     and exists (select 1 from information_schema.columns where table_schema = 'storage'
                  and table_name = 'buckets' and column_name = 'file_size_limit') then
    execute 'update storage.buckets set file_size_limit = $1 where id = ''designs'''
      using greatest(new.upload_max_mb, 100)::bigint * 1024 * 1024;
  end if;
  return new;
end $$;
drop trigger if exists settings_bucket_limit on public.settings;
create trigger settings_bucket_limit after update of upload_max_mb on public.settings
  for each row execute function public.settings_sync_bucket_limit();

create or replace function public.settings_stamp()
returns trigger language plpgsql as $$
begin new.updated_at := now(); new.updated_by := auth.uid(); return new; end $$;
drop trigger if exists settings_stamp on public.settings;
create trigger settings_stamp before update on public.settings
  for each row execute function public.settings_stamp();


-- ---------------------------------------------------------------------------
-- Venue Wi-Fi detection (server-side, can't be faked from the browser)
-- PostgREST exposes the HTTP request headers. Only cf-connecting-ip is trusted:
-- Supabase's Cloudflare edge overwrites it with the real caller address, while
-- x-forwarded-for / x-real-ip can be sent by the browser itself (a forged
-- "venue IP" would skip the event code). No cf-connecting-ip = unknown = not trusted.
-- Settings > Venue Wi-Fi shows the detected IP, so admins can see it works.
-- ---------------------------------------------------------------------------
create or replace function public.request_ip()
returns inet
language plpgsql stable
as $$
declare h json; v text;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::json;
  exception when others then return null;
  end;
  if h is null then return null; end if;
  v := btrim(coalesce(h->>'cf-connecting-ip', ''));
  if v is null or v = '' then return null; end if;
  return v::inet;
exception when others then
  return null;
end $$;

create or replace function public.request_is_trusted()
returns boolean
language plpgsql stable security definer set search_path = public
as $$
declare ip inet := public.request_ip(); nets text[]; n text;
begin
  if ip is null then return false; end if;
  select trusted_networks into nets from public.settings_private where id = 1;
  foreach n in array coalesce(nets, '{}') loop
    begin
      if ip <<= n::inet then return true; end if;
    exception when others then null;   -- ignore a malformed entry
    end;
  end loop;
  return false;
end $$;

-- What the join page asks: "do I need a code?" Never reveals the list itself.
create or replace function public.network_status()
returns jsonb
language sql stable security definer set search_path = public
as $$
  select jsonb_build_object(
    'trusted', public.request_is_trusted(),
    'label', (select trusted_network_label from public.settings_private where id = 1));
$$;

-- Admin helper: the public IP the database sees for this admin right now,
-- so "Add the network I'm on" works without looking anything up.
create or replace function public.admin_current_ip()
returns text
language plpgsql stable security definer set search_path = public
as $$
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  return host(public.request_ip());
end $$;

-- =============================================================================
-- Maker-facing RPCs
-- =============================================================================

-- Enter the shared event code. Creates/updates the caller's profile.
create or replace function public.join_event(p_code text, p_display_name text, p_contact text default null)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  uid uuid := auth.uid();
  name text := btrim(coalesce(p_display_name, ''));
  contact text := nullif(btrim(coalesce(p_contact, '')), '');
  caller_ip inet := public.request_ip();
  recent_fails int;
begin
  if uid is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  if char_length(name) < 1 or char_length(name) > 40 then
    raise exception 'Please enter a name (1-40 characters)' using errcode = '22023';
  end if;
  if contact is not null and char_length(contact) > 80 then
    raise exception 'Contact is too long' using errcode = '22023';
  end if;

  select count(*) into recent_fails from public.join_attempts
   where user_id = uid and at > now() - interval '10 minutes';
  if recent_fails >= 8 then
    raise exception 'Too many wrong codes. Please ask a team member.' using errcode = '54000';
  end if;
  -- same limit per network, so throwaway anonymous accounts don't help a guesser
  -- (30: a busy venue shares one public IP and people mistype)
  if caller_ip is not null then
    select count(*) into recent_fails from public.join_attempts a
     where a.ip = caller_ip and at > now() - interval '10 minutes';
    if recent_fails >= 30 then
      raise exception 'Too many wrong codes from this network. Please ask a team member.' using errcode = '54000';
    end if;
  end if;

  -- On the venue Wi-Fi (see trusted_networks) no code is needed.
  if not public.request_is_trusted()
     and not exists (select 1 from public.settings_private
                  where id = 1 and upper(event_code) = upper(btrim(coalesce(p_code, '')))) then
    insert into public.join_attempts (user_id, ip) values (uid, caller_ip);
    raise exception 'That event code is not right' using errcode = '28P01';
  end if;

  insert into public.profiles (id, display_name, contact, joined_at)
  values (uid, name, contact, now())
  on conflict (id) do update
    set display_name = excluded.display_name,
        contact      = excluded.contact,
        joined_at    = now();

  return jsonb_build_object('ok', true, 'display_name', name);
end $$;

-- Checks shared by request_print and request_upload_print: signed in, joined
-- with the current event code, not paused, per-maker limit, cooldown, queue size.
-- Admins (printing their own file) skip the event-code, pause and limit checks.
-- Internal: not granted to API roles.
create or replace function public.request_guard()
returns public.profiles
language plpgsql security definer set search_path = public
as $$
declare
  uid uuid := auth.uid();
  prof public.profiles;
  s public.settings;
  sp public.settings_private;
  active_count int;
  pending_total int;
  last_at timestamptz;
begin
  if uid is null then raise exception 'Not signed in' using errcode = '28000'; end if;

  -- serialise requests from the same maker so the limit can't be raced
  perform pg_advisory_xact_lock(hashtext(uid::text));

  select * into prof from public.profiles where id = uid;
  if prof.id is not null and prof.role = 'admin' then return prof; end if;

  select * into s  from public.settings where id = 1;
  select * into sp from public.settings_private where id = 1;

  if prof.id is null or prof.joined_at is null or prof.joined_at < sp.event_code_changed_at then
    raise exception 'Please enter the event code again' using errcode = '28000';
  end if;
  if s.paused then
    raise exception '%', coalesce(s.paused_message, 'Requests are paused') using errcode = '55000';
  end if;

  select count(*) into active_count from public.print_requests
   where maker_id = uid and status in ('pending','approved','queued','printing');
  if active_count >= s.per_maker_limit then
    raise exception 'You already have % active request(s). Wait until it is done.', active_count
      using errcode = '54000';
  end if;

  select max(created_at) into last_at from public.print_requests where maker_id = uid;
  if last_at is not null and last_at > now() - make_interval(secs => s.request_cooldown_seconds) then
    raise exception 'Please wait a few seconds before requesting again' using errcode = '54000';
  end if;

  -- serialise the queue-size check across makers so parallel requests can't overshoot it
  perform pg_advisory_xact_lock(hashtext('quickprint:pending_total'));
  select count(*) into pending_total from public.print_requests where status = 'pending';
  if pending_total >= s.max_pending_total then
    raise exception 'The queue is full right now. Please try again later.' using errcode = '54000';
  end if;
  return prof;
end $$;

-- Tidy a maker's filament wish: one line, at most 80 characters, null when empty.
create or replace function public.clean_filament_wish(p text)
returns text
language sql immutable
as $$
  select nullif(left(btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g')), 80), '');
$$;

-- Request a print from the catalog. All validation and rate limiting lives here.
-- p_filament: the filament the maker would like (see print_requests.filament_wish).
drop function if exists public.request_print(bigint);
create or replace function public.request_print(p_design_id bigint, p_filament text default null)
returns public.print_requests
language plpgsql security definer set search_path = public
as $$
declare
  prof public.profiles;
  d public.designs;
  r public.print_requests;
begin
  prof := public.request_guard();

  select * into d from public.designs where id = p_design_id;
  if d.id is null or not public.design_is_visible(d) then
    raise exception 'That design is not available right now' using errcode = '22023';
  end if;
  -- requests always point at the main design; the admin picks the filament version
  if d.variant_of is not null then
    select * into d from public.designs where id = d.variant_of;
  end if;

  insert into public.print_requests (maker_id, maker_name, design_id, filament_wish)
  values (prof.id, prof.display_name, d.id, public.clean_filament_wish(p_filament))
  returning * into r;
  return r;
end $$;

-- File types a Maker may upload. Sliced files print as they are; the rest wait
-- for an admin to slice them (Bambu Studio / Bambuddy) and attach the result.
create or replace function public.upload_file_kind(p_name text)
returns text
language sql immutable
as $$
  select case
    when lower(p_name) ~ '\.(gcode\.3mf|gcode)$' then 'sliced'
    when lower(p_name) ~ '\.(3mf|stl|obj|step|stp)$' then 'model'
  end;
$$;

-- Request a print of the caller's own file. The browser first uploads it to the
-- 'designs' bucket under uploads/<user id>/ (storage policy below), then calls this.
-- p_sliced lets the browser say a .3mf contains G-code (Bambu Studio "Export plate
-- sliced file" saved as .3mf); the bridge still fails safe if it doesn't.
drop function if exists public.request_upload_print(text, text, text, int, real, int, text, boolean);
create or replace function public.request_upload_print(
  p_path text, p_name text, p_printer_model text,
  p_print_seconds int default null, p_filament_grams real default null,
  p_plate int default 1, p_sha256 text default null, p_sliced boolean default null,
  p_filament text default null, p_filament_type text default null, p_filament_color text default null)
returns public.print_requests
language plpgsql security definer set search_path = public, storage
as $$
declare
  prof public.profiles;
  s public.settings;
  kind text;
  size_bytes bigint;
  d public.designs;
  r public.print_requests;
  clean_name text := left(regexp_replace(coalesce(p_name, ''), '[\r\n\t]', ' ', 'g'), 120);
begin
  prof := public.request_guard();
  select * into s from public.settings where id = 1;
  if not s.uploads_enabled and prof.role <> 'admin' then
    raise exception 'Uploading your own files is turned off right now' using errcode = '55000';
  end if;
  if p_path is null or p_path !~ ('^uploads/' || prof.id::text || '/[A-Za-z0-9._-]{1,160}$') then
    raise exception 'Invalid upload path' using errcode = '22023';
  end if;
  kind := public.upload_file_kind(p_path);
  if kind is null then
    raise exception 'Upload a .gcode, .gcode.3mf, .3mf, .stl, .obj or .step file' using errcode = '22023';
  end if;
  if kind = 'model' and lower(p_path) ~ '\.3mf$' and coalesce(p_sliced, false) then kind := 'sliced'; end if;
  if not exists (select 1 from public.printers where enabled and model = p_printer_model) then
    raise exception 'No % printer here. Pick one of the printers at this event.', coalesce(p_printer_model, '?')
      using errcode = '22023';
  end if;
  if p_plate is null or p_plate not between 1 and 64 then
    raise exception 'Plate must be between 1 and 64' using errcode = '22023';
  end if;

  -- the object must exist (uploaded by this user); check its size where storage is present
  if to_regclass('storage.objects') is not null then
    execute 'select (metadata->>''size'')::bigint from storage.objects where bucket_id = ''designs'' and name = $1'
      into size_bytes using p_path;
    if size_bytes is null then
      raise exception 'Upload not found. Please try again.' using errcode = 'P0002';
    end if;
    if size_bytes > s.upload_max_mb::bigint * 1024 * 1024 then
      raise exception 'File is too big (max % MB)', s.upload_max_mb using errcode = '54000';
    end if;
  end if;

  insert into public.designs (slug, name, file_path, file_sha256, print_seconds, filament_grams,
                              printer_model, plate, enabled, source, uploaded_by, original_name, needs_slicing,
                              filament_type, filament_color)
  values ('upload-' || replace(gen_random_uuid()::text, '-', ''),
          coalesce(nullif(left(btrim(regexp_replace(clean_name, '(\.gcode)?\.(3mf|gcode|stl|obj|step|stp)$', '', 'i')), 80), ''), 'My file'),
          'storage:' || p_path, p_sha256,
          case when p_print_seconds >= 0 then p_print_seconds end,
          case when p_filament_grams >= 0 then p_filament_grams end,
          p_printer_model, p_plate, true, 'upload', prof.id, clean_name, kind = 'model',
          nullif(left(btrim(coalesce(p_filament_type, '')), 40), ''),
          case when p_filament_color ~ '^#[0-9A-Fa-f]{6}$' then upper(p_filament_color) end)
  returning * into d;

  insert into public.print_requests (maker_id, maker_name, design_id, filament_wish)
  values (prof.id, prof.display_name, d.id, public.clean_filament_wish(p_filament))
  returning * into r;
  return r;
end $$;

-- Makers may cancel their own request until it is sent to a printer (pending or queued).
create or replace function public.cancel_my_request(p_request_id bigint)
returns public.print_requests
language plpgsql security definer set search_path = public
as $$
declare r public.print_requests;
begin
  update public.print_requests
     set status = 'stopped', reason = 'Cancelled by maker'
   where id = p_request_id and maker_id = auth.uid() and status in ('pending','queued')
  returning * into r;
  if r.id is null then
    raise exception 'Only requests that are still waiting can be cancelled' using errcode = '22023';
  end if;
  return r;
end $$;

-- Queue position + estimated wait for the caller's newest active request.
-- Estimate = remaining time of the job currently on a compatible printer
--          + print time of every request ahead of ours for the same printer model,
--          divided by the number of enabled printers of that model.
create or replace function public.my_queue_estimate()
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  r public.print_requests;
  d public.designs;
  ahead int;
  ahead_seconds bigint;
  running_seconds bigint;
  printer_count int;
begin
  select * into r from public.print_requests
   where maker_id = auth.uid() and status in ('pending','approved','queued')
   order by created_at desc limit 1;
  if r.id is null then return null; end if;
  select * into d from public.designs where id = r.design_id;

  select count(*), coalesce(sum(coalesce(dd.print_seconds, 1800)), 0)
    into ahead, ahead_seconds
    from public.print_requests pr join public.designs dd on dd.id = pr.design_id
   where pr.status in ('pending','approved','queued')
     and dd.printer_model = d.printer_model
     and pr.created_at < r.created_at;

  select coalesce(sum(coalesce(p.remaining_seconds, 0)), 0), greatest(count(*), 1)
    into running_seconds, printer_count
    from public.printers p
   where p.enabled and p.model = d.printer_model;

  return jsonb_build_object(
    'request_id', r.id,
    'position', ahead + 1,
    'estimated_wait_seconds', ((ahead_seconds + running_seconds) / printer_count)::int
  );
end $$;

-- =============================================================================
-- Admin RPCs (each checks is_admin() and writes the audit log)
-- =============================================================================

-- Approve ("Allow print"). Idempotent: approving an already-approved request on
-- the same printer is a no-op that returns the row.
-- p_design_id: the filament version to print (the request's design, or another
-- version of the same catalog design). Null keeps the request's design.
drop function if exists public.approve_request(bigint, text, boolean);
create or replace function public.approve_request(
  p_request_id bigint, p_printer_id text, p_plate_confirmed boolean default false,
  p_design_id bigint default null)
returns public.print_requests
language plpgsql security definer set search_path = public
as $$
declare
  r public.print_requests;
  d public.designs;
  cur public.designs;
  p public.printers;
  busy int;
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;

  select * into r from public.print_requests where id = p_request_id for update;
  if r.id is null then raise exception 'Request not found' using errcode = 'P0002'; end if;
  if r.status = 'approved' and r.printer_id = p_printer_id
     and (p_design_id is null or p_design_id = r.design_id) then return r; end if;   -- idempotent
  if r.status not in ('pending','queued') then
    raise exception 'Request is already %', r.status using errcode = '22023';
  end if;

  select * into cur from public.designs where id = r.design_id;
  d := cur;
  if p_design_id is not null and p_design_id <> cur.id then
    select * into d from public.designs where id = p_design_id;
    if d.id is null or cur.source <> 'catalog' or d.source <> 'catalog'
       or coalesce(d.variant_of, d.id) <> coalesce(cur.variant_of, cur.id) then
      raise exception 'Pick a version of the requested design' using errcode = '22023';
    end if;
  end if;
  select * into p from public.printers where id = p_printer_id for update;
  if p.id is null or not p.enabled then raise exception 'Printer not available' using errcode = '22023'; end if;
  if d.needs_slicing then
    raise exception 'This file still needs slicing: attach a sliced file first' using errcode = '55000';
  end if;
  if p.model <> d.printer_model then
    raise exception 'This design is sliced for %, not %', d.printer_model, p.model using errcode = '22023';
  end if;

  select count(*) into busy from public.print_requests
   where printer_id = p.id and status in ('approved','printing');
  if busy > 0 or p.status in ('printing','paused','busy') then
    raise exception '% is busy' , p.name using errcode = '55000';
  end if;
  if p.needs_plate_clear and not coalesce(p_plate_confirmed, false) then
    raise exception 'Confirm the build plate on % is clear first', p.name using errcode = '55000';
  end if;

  if p_plate_confirmed then
    update public.printers set needs_plate_clear = false, last_job_outcome = null where id = p.id;
  end if;

  update public.print_requests
     set status = 'approved', printer_id = p.id, approved_at = now(), approved_by = auth.uid(),
         design_id = d.id,
         approved_via = 'admin', plate_confirmed = coalesce(p_plate_confirmed, false),
         reason = null, control_requested = null
   where id = r.id
  returning * into r;

  perform public.write_audit('request.approve', 'request:' || r.id,
    jsonb_build_object('printer', p.id, 'design', d.slug, 'maker', r.maker_name,
                       'plate_confirmed', coalesce(p_plate_confirmed, false),
                       'filament', concat_ws(' ', d.filament_type, d.filament_color),
                       'filament_wish', r.filament_wish));
  return r;
end $$;

create or replace function public.reject_request(p_request_id bigint, p_reason text default null)
returns public.print_requests
language plpgsql security definer set search_path = public
as $$
declare r public.print_requests;
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  select * into r from public.print_requests where id = p_request_id for update;
  if r.id is null then raise exception 'Request not found' using errcode = 'P0002'; end if;
  if r.status = 'rejected' then return r; end if;
  if r.status not in ('pending','queued') then
    raise exception 'Cannot reject a % request; use Stop instead', r.status using errcode = '22023';
  end if;
  update public.print_requests
     set status = 'rejected', reason = left(coalesce(nullif(btrim(p_reason), ''), 'Not possible right now'), 200)
   where id = r.id returning * into r;
  perform public.write_audit('request.reject', 'request:' || r.id,
    jsonb_build_object('reason', r.reason, 'maker', r.maker_name));
  return r;
end $$;

-- Stop. For a job that has not reached the printer yet, it is stopped right away.
-- For a printing job, a stop flag is set and the bridge sends the stop command
-- (immediately, or as soon as it comes back online).
create or replace function public.stop_request(p_request_id bigint, p_reason text default null)
returns public.print_requests
language plpgsql security definer set search_path = public
as $$
declare r public.print_requests; why text;
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  why := left(coalesce(nullif(btrim(p_reason), ''), 'Stopped by the team'), 200);
  select * into r from public.print_requests where id = p_request_id for update;
  if r.id is null then raise exception 'Request not found' using errcode = 'P0002'; end if;
  if r.status in ('done','rejected','stopped','failed') then return r; end if;

  if r.status = 'printing' then
    update public.print_requests
       set control_requested = 'stop', control_requested_by = auth.uid(), reason = why
     where id = r.id returning * into r;
  else
    -- pending / approved / queued: the bridge either hasn't seen it, or will see the
    -- status change before starting (it re-reads the row right before upload).
    update public.print_requests set status = 'stopped', reason = why
     where id = r.id returning * into r;
  end if;
  perform public.write_audit('request.stop', 'request:' || r.id,
    jsonb_build_object('reason', why, 'was', r.status, 'printer', r.printer_id));
  return r;
end $$;

create or replace function public.control_request(p_request_id bigint, p_action text)
returns public.print_requests
language plpgsql security definer set search_path = public
as $$
declare r public.print_requests;
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  if p_action not in ('pause','resume') then raise exception 'Unknown action' using errcode = '22023'; end if;
  update public.print_requests set control_requested = p_action, control_requested_by = auth.uid()
   where id = p_request_id and status = 'printing' and coalesce(control_requested, '') <> 'stop'
  returning * into r;
  if r.id is null then raise exception 'Request is not printing' using errcode = '22023'; end if;
  perform public.write_audit('request.' || p_action, 'request:' || r.id, jsonb_build_object('printer', r.printer_id));
  return r;
end $$;

-- A human confirms the build plate is clear and empty after collecting a print.
create or replace function public.mark_plate_clear(p_printer_id text)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  -- a human has looked at the printer, so a failed/stopped previous job no longer blocks auto-print
  update public.printers set needs_plate_clear = false, last_job_outcome = null where id = p_printer_id;
  perform public.write_audit('printer.plate_clear', 'printer:' || p_printer_id, '{}'::jsonb);
end $$;

-- Promote an existing user (who has signed in once with that email) to admin.
create or replace function public.promote_to_admin(p_email text)
returns void
language plpgsql security definer set search_path = public, auth
as $$
declare target uuid;
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  select id into target from auth.users where lower(email) = lower(btrim(p_email));
  if target is null then
    raise exception 'No user with that email. Ask them to log in once first.' using errcode = 'P0002';
  end if;
  update public.profiles set role = 'admin' where id = target;
  perform public.write_audit('admin.promote', 'user:' || target, jsonb_build_object('email', lower(p_email)));
end $$;

-- Admin view of pending/active requests with maker contact (admins only).
create or replace function public.admin_list_admins()
returns table (id uuid, display_name text, email text)
language sql stable security definer set search_path = public, auth
as $$
  select p.id, p.display_name, u.email::text
    from public.profiles p join auth.users u on u.id = p.id
   where p.role = 'admin' and public.is_admin();
$$;

-- Purge Maker personal data after the event. Keeps anonymised request history
-- for stats. Also deletes the anonymous auth users (best effort).
create or replace function public.purge_maker_data()
returns jsonb
language plpgsql security definer set search_path = public, auth
as $$
declare n_req int; n_prof int; n_users int := 0;
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  -- cancel anything still open so nothing prints for a purged maker
  update public.print_requests set status = 'stopped', reason = 'Event closed'
   where status in ('pending','queued');
  update public.print_requests set maker_name = 'Maker'
   where maker_id in (select id from public.profiles where role = 'maker');
  get diagnostics n_req = row_count;
  update public.profiles set display_name = 'Maker', contact = null where role = 'maker';
  get diagnostics n_prof = row_count;
  delete from public.join_attempts;
  begin
    -- request rows keep their history (maker_id becomes null); users with a job
    -- still on a printer stay until it finishes
    delete from auth.users u
     where coalesce(u.is_anonymous, false)
       and not exists (select 1 from public.print_requests pr
                        where pr.maker_id = u.id and pr.status in ('approved','printing'));
    get diagnostics n_users = row_count;
  exception when others then
    n_users := -1;   -- not permitted on this instance: anonymised rows stay
  end;
  perform public.write_audit('event.purge', 'makers',
    jsonb_build_object('requests_anonymised', n_req, 'profiles_purged', n_prof, 'anon_users_deleted', n_users));
  return jsonb_build_object('requests_anonymised', n_req, 'profiles_purged', n_prof, 'anon_users_deleted', n_users);
end $$;


-- =============================================================================
-- Uploads + print backend configuration (admin)
-- =============================================================================

-- Attach a sliced file to an uploaded request that needed slicing (or replace
-- the file of any upload). The admin uploads it to uploads/<admin id>/ first.
create or replace function public.admin_attach_sliced_file(
  p_request_id bigint, p_path text, p_printer_model text,
  p_print_seconds int default null, p_filament_grams real default null,
  p_plate int default 1, p_sha256 text default null)
returns public.designs
language plpgsql security definer set search_path = public
as $$
declare r public.print_requests; d public.designs;
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  select * into r from public.print_requests where id = p_request_id;
  if r.id is null then raise exception 'Request not found' using errcode = 'P0002'; end if;
  if r.status not in ('pending','queued') then
    raise exception 'Request is already %', r.status using errcode = '22023';
  end if;
  select * into d from public.designs where id = r.design_id;
  if d.source <> 'upload' then raise exception 'Only uploaded files can be replaced' using errcode = '22023'; end if;
  if p_path is null or p_path !~ ('^uploads/' || auth.uid()::text || '/[A-Za-z0-9._-]{1,160}$')
     or lower(p_path) !~ '\.(gcode\.3mf|gcode|3mf)$' then
    raise exception 'Attach a sliced .gcode.3mf or .gcode file' using errcode = '22023';
  end if;
  if not exists (select 1 from public.printers where model = p_printer_model) then
    raise exception 'No % printer is configured', coalesce(p_printer_model, '?') using errcode = '22023';
  end if;
  update public.designs
     set file_path = 'storage:' || p_path, file_sha256 = p_sha256, printer_model = p_printer_model,
         print_seconds = coalesce(p_print_seconds, print_seconds),
         filament_grams = coalesce(p_filament_grams, filament_grams),
         plate = coalesce(p_plate, 1), needs_slicing = false
   where id = d.id
  returning * into d;
  perform public.write_audit('request.attach_sliced', 'request:' || r.id,
    jsonb_build_object('file', p_path, 'model', p_printer_model));
  return d;
end $$;

-- How many files the caller has in uploads/<their id>/ (storage policy limit).
-- SECURITY DEFINER: a policy on storage.objects can't query storage.objects itself.
create or replace function public.my_upload_count()
returns int
language plpgsql stable security definer set search_path = public
as $$
declare n int := 0;
begin
  if to_regclass('storage.objects') is null or auth.uid() is null then return 0; end if;
  execute 'select count(*) from storage.objects where bucket_id = ''designs'' and name like $1'
    into n using 'uploads/' || auth.uid()::text || '/%';
  return n;
end $$;

-- The Bambuddy API key is write-only for admins: they can set or clear it, and
-- see whether one is set, but never read it back. Only the bridge reads it.
create or replace function public.admin_set_bambuddy_key(p_key text)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare k text := nullif(btrim(coalesce(p_key, '')), '');
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  if k is not null and char_length(k) > 200 then raise exception 'That key is too long' using errcode = '22023'; end if;
  insert into public.bridge_secrets (id, bambuddy_api_key, updated_at) values (1, k, now())
  on conflict (id) do update set bambuddy_api_key = excluded.bambuddy_api_key, updated_at = now();
  update public.settings_private set bambuddy_check_requested_at = now() where id = 1;
  perform public.write_audit(case when k is null then 'bambuddy.key_cleared' else 'bambuddy.key_set' end,
    'settings_private:1', '{}'::jsonb);
  return k is not null;
end $$;

create or replace function public.admin_bambuddy_key_info()
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare k text; at timestamptz;
begin
  if not public.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  select bambuddy_api_key, updated_at into k, at from public.bridge_secrets where id = 1;
  return jsonb_build_object('set', k is not null, 'hint', case when k is not null then '…' || right(k, 4) end,
                            'updated_at', at);
end $$;

-- =============================================================================
-- Print history for the admin dashboard. security_invoker: RLS of the
-- underlying tables applies, so only admins see every row.
-- =============================================================================
create or replace view public.print_history
with (security_invoker = on) as
select
  r.id,
  r.status,
  r.maker_id,
  r.maker_name,
  mp.contact                                   as maker_contact,
  r.design_id,
  d.name                                       as design_name,
  d.printer_model                              as design_printer_model,
  d.print_seconds                              as estimated_seconds,
  d.filament_grams,
  r.printer_id,
  p.name                                       as printer_name,
  r.approved_via,
  ap.display_name                              as approved_by_name,
  r.reason,
  r.created_at,
  r.approved_at,
  r.started_at,
  r.finished_at,
  case when r.started_at is not null and r.finished_at is not null
       then extract(epoch from (r.finished_at - r.started_at))::int end  as print_seconds,
  case when r.started_at is not null
       then extract(epoch from (r.started_at - r.created_at))::int end   as wait_seconds
from public.print_requests r
left join public.designs  d  on d.id  = r.design_id
left join public.printers p  on p.id  = r.printer_id
left join public.profiles mp on mp.id = r.maker_id
left join public.profiles ap on ap.id = r.approved_by;

-- =============================================================================
-- Realtime: publish the tables the UI subscribes to (RLS still applies)
-- =============================================================================
do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['print_requests','printers','designs','settings','bridge_status','audit_log','bambuddy_status','settings_private'] loop
      begin
        execute format('alter publication supabase_realtime add table public.%I', t);
      exception when duplicate_object then null;
      end;
    end loop;
  end if;
end $$;
