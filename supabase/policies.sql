-- =============================================================================
-- Quick Print: Row Level Security policies + storage buckets
-- Run after schema.sql.
--
-- Summary
--   Makers (anonymous auth users): read visible designs, printers (public state
--     only), public settings, and their OWN requests. Create/cancel requests
--     only through RPCs (request_print / cancel_my_request).
--   Admins: read everything, update designs/settings/printer config, act on
--     requests through RPCs (approve/reject/stop) which write the audit log.
--   Bridge: uses the service-role key, which bypasses RLS.
--   Printer credentials are never stored in Supabase.
-- =============================================================================

alter table public.profiles        enable row level security;
alter table public.printers        enable row level security;
alter table public.designs         enable row level security;
alter table public.settings        enable row level security;
alter table public.settings_private enable row level security;
alter table public.print_requests  enable row level security;
alter table public.audit_log       enable row level security;
alter table public.bridge_status   enable row level security;
alter table public.join_attempts   enable row level security;
alter table public.bridge_secrets  enable row level security;
alter table public.bambuddy_status enable row level security;

-- Start from a clean slate so this file can be re-run.
do $$
declare pol record;
begin
  for pol in select policyname, tablename from pg_policies where schemaname = 'public' loop
    execute format('drop policy if exists %I on public.%I', pol.policyname, pol.tablename);
  end loop;
end $$;

-- profiles ---------------------------------------------------------------
create policy "read own profile or admin reads all" on public.profiles
  for select to authenticated using (id = auth.uid() or public.is_admin());
create policy "admins update profiles" on public.profiles
  for update to authenticated using (public.is_admin()) with check (public.is_admin());
-- (Makers change their own name only via join_event.)

-- printers ---------------------------------------------------------------
create policy "signed-in users read printers" on public.printers
  for select to authenticated using (true);
create policy "admins update printers" on public.printers
  for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "admins insert printers" on public.printers
  for insert to authenticated with check (public.is_admin());
create policy "admins delete printers" on public.printers
  for delete to authenticated using (public.is_admin());

-- Camera snapshots themselves are protected by the storage policies below (admins only).

-- designs ----------------------------------------------------------------
create policy "makers read visible designs, admins read all" on public.designs
  for select to authenticated
  using (public.is_admin() or public.design_is_visible(designs) or uploaded_by = auth.uid());
create policy "admins insert designs" on public.designs
  for insert to authenticated with check (public.is_admin());
create policy "admins update designs" on public.designs
  for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "admins delete designs" on public.designs
  for delete to authenticated using (public.is_admin());
-- Unauthenticated visitors can't read the catalog: they must enter the event code first.

-- settings (public, no secrets) -------------------------------------------
create policy "signed-in users read settings" on public.settings
  for select to authenticated using (true);
create policy "admins update settings" on public.settings
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- settings_private (event code, notification topic) -----------------------
create policy "admins read private settings" on public.settings_private
  for select to authenticated using (public.is_admin());
create policy "admins update private settings" on public.settings_private
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- print_requests -----------------------------------------------------------
create policy "makers read own requests, admins read all" on public.print_requests
  for select to authenticated using (maker_id = auth.uid() or public.is_admin());
-- No insert/update/delete policies: all changes go through the RPCs in schema.sql.

-- audit_log ------------------------------------------------------------------
create policy "admins read audit log" on public.audit_log
  for select to authenticated using (public.is_admin());

-- bridge_status ----------------------------------------------------------------
create policy "signed-in users read bridge status" on public.bridge_status
  for select to authenticated using (true);

-- bambuddy_status (what the bridge saw on the Bambuddy server) ------------------
create policy "admins read bambuddy status" on public.bambuddy_status
  for select to authenticated using (public.is_admin());

-- join_attempts, bridge_secrets: no policies (only SECURITY DEFINER functions and
-- the bridge's service role touch them)

-- Table privileges ---------------------------------------------------------------
-- Newer Supabase projects don't grant table access to the API roles automatically.
-- Signed-in users (Makers are anonymous *authenticated* users, admins use email) get
-- table rights and RLS above decides which rows; the anon role (not signed in) gets none.
grant usage on schema public to anon, authenticated, service_role;
revoke all on all tables in schema public from anon;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to authenticated, service_role;
-- join_attempts is only touched by SECURITY DEFINER functions
revoke all on public.join_attempts from authenticated;
-- the Bambuddy API key: never readable through the API, set via admin_set_bambuddy_key()
revoke all on public.bridge_secrets from authenticated;
revoke insert, update, delete on public.bambuddy_status from authenticated;

-- Function execute rights -----------------------------------------------------
-- Supabase's default privileges can grant every new function to anon and
-- authenticated directly, so revoke from both: only the list below is callable.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function
  public.is_admin(),
  public.join_event(text, text, text),
  public.request_print(bigint, text),
  public.request_upload_print(text, text, text, int, real, int, text, boolean, text, text, text),
  public.upload_file_kind(text),
  public.admin_attach_sliced_file(bigint, text, text, int, real, int, text),
  public.admin_set_bambuddy_key(text),
  public.admin_bambuddy_key_info(),
  public.cancel_my_request(bigint),
  public.my_queue_estimate(),
  public.approve_request(bigint, text, boolean, bigint),
  public.reject_request(bigint, text),
  public.stop_request(bigint, text),
  public.control_request(bigint, text),
  public.mark_plate_clear(text),
  public.promote_to_admin(text),
  public.admin_list_admins(),
  public.purge_maker_data(),
  public.design_is_visible(public.designs),
  public.design_passes_time_filter(int, boolean, int, int),
  public.admin_current_ip(),
  public.my_upload_count()
to authenticated;

-- The bridge (service role) updates print_requests, which fires the state-machine
-- trigger and its helper functions: it needs execute on every function.
grant execute on all functions in schema public to service_role;

-- The join page asks "am I on the venue Wi-Fi?" before the Maker has signed in.
grant execute on function public.network_status() to anon, authenticated;

-- Admin print history (a security_invoker view: table RLS still decides the rows)
revoke all on public.print_history from anon;
grant select on public.print_history to authenticated;

-- =============================================================================
-- Storage buckets
--   thumbnails : public read (catalog images), admins write. Uploads use upsert, and
--                Storage upserts need INSERT + UPDATE + SELECT policies, so admins get
--                a SELECT policy too (the public URL needs no policy).
--   designs    : private; admins upload sliced files, bridge downloads (service role).
--                Signed-in users may also upload their own files under
--                uploads/<their user id>/ (request_upload_print checks the rest).
--   snapshots  : private; bridge uploads camera snapshots, admins read
-- =============================================================================
do $$
begin
  if exists (select 1 from information_schema.tables
              where table_schema = 'storage' and table_name = 'buckets') then
    insert into storage.buckets (id, name, public) values
      ('thumbnails', 'thumbnails', true),
      ('designs',    'designs',    false),
      ('snapshots',  'snapshots',  false)
    on conflict (id) do nothing;
    -- Storage refuses oversized files before they land (the upload RPC re-checks the
    -- admin's limit). Catalog files get at least 100 MB.
    if exists (select 1 from information_schema.columns where table_schema = 'storage'
                and table_name = 'buckets' and column_name = 'file_size_limit') then
      update storage.buckets
         set file_size_limit = greatest(coalesce((select upload_max_mb from public.settings where id = 1), 50), 100)::bigint * 1024 * 1024
       where id = 'designs';
      update storage.buckets set file_size_limit = 10 * 1024 * 1024 where id in ('thumbnails', 'snapshots');
    end if;

    drop policy if exists "qp thumbnails admin write"  on storage.objects;
    drop policy if exists "qp thumbnails admin update" on storage.objects;
    drop policy if exists "qp thumbnails admin read"   on storage.objects;
    drop policy if exists "qp designs admin write"     on storage.objects;
    drop policy if exists "qp designs admin read"      on storage.objects;
    drop policy if exists "qp designs admin update"    on storage.objects;
    drop policy if exists "qp designs admin delete"    on storage.objects;
    drop policy if exists "qp thumbnails admin delete" on storage.objects;
    drop policy if exists "qp snapshots admin read"    on storage.objects;
    drop policy if exists "qp uploads own write"       on storage.objects;
    drop policy if exists "qp uploads own read"        on storage.objects;

    create policy "qp thumbnails admin write" on storage.objects
      for insert to authenticated with check (bucket_id = 'thumbnails' and public.is_admin());
    create policy "qp thumbnails admin update" on storage.objects
      for update to authenticated using (bucket_id = 'thumbnails' and public.is_admin())
                                  with check (bucket_id = 'thumbnails' and public.is_admin());
    create policy "qp thumbnails admin read" on storage.objects
      for select to authenticated using (bucket_id = 'thumbnails' and public.is_admin());
    create policy "qp designs admin write" on storage.objects
      for insert to authenticated with check (bucket_id = 'designs' and public.is_admin());
    create policy "qp designs admin read" on storage.objects
      for select to authenticated using (bucket_id = 'designs' and public.is_admin());
    -- Catalog editor: replace (upsert) and delete catalog files and pictures
    create policy "qp designs admin update" on storage.objects
      for update to authenticated using (bucket_id = 'designs' and public.is_admin());
    create policy "qp designs admin delete" on storage.objects
      for delete to authenticated using (bucket_id = 'designs' and public.is_admin());
    create policy "qp thumbnails admin delete" on storage.objects
      for delete to authenticated using (bucket_id = 'thumbnails' and public.is_admin());
    create policy "qp snapshots admin read" on storage.objects
      for select to authenticated using (bucket_id = 'snapshots' and public.is_admin());
    -- own-file uploads: only into your own folder, only file types we can print or slice
    create policy "qp uploads own write" on storage.objects
      for insert to authenticated with check (
        bucket_id = 'designs'
        and (storage.foldername(name))[1] = 'uploads'
        and (storage.foldername(name))[2] = auth.uid()::text
        and public.upload_file_kind(name) is not null
        and (public.is_admin() or (
          (select uploads_enabled from public.settings where id = 1)
          and exists (select 1 from public.profiles where id = auth.uid() and joined_at is not null)
          -- at most 5 files per maker (the bridge deletes files no request uses after an hour)
          and public.my_upload_count() < 5)));
    create policy "qp uploads own read" on storage.objects
      for select to authenticated using (
        bucket_id = 'designs'
        and (storage.foldername(name))[1] = 'uploads'
        and (storage.foldername(name))[2] = auth.uid()::text);
  end if;
end $$;
