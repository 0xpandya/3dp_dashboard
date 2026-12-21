-- SQL tests for RPCs, RLS and the request state machine.
-- Run via supabase/tests/run.sh (plain Postgres + supabase_stub.sql).
\set ON_ERROR_STOP 1

create or replace function pg_temp.expect_error(p_sql text, p_like text) returns void
language plpgsql as $$
begin
  execute p_sql;
  raise exception 'expected error like "%" but statement succeeded: %', p_like, p_sql;
exception when others then
  if sqlerrm not ilike '%' || p_like || '%' then
    raise exception 'expected error like "%", got "%" for: %', p_like, sqlerrm, p_sql;
  end if;
end $$;

create or replace function pg_temp.assert(p_ok boolean, p_msg text) returns void
language plpgsql as $$ begin if not coalesce(p_ok, false) then raise exception 'ASSERT FAILED: %', p_msg; end if; end $$;
grant execute on all functions in schema pg_temp to authenticated;

-- users: one admin (email) and two anonymous makers
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000000a', 'admin@example.org');
insert into auth.users (id, is_anonymous) values
  ('00000000-0000-0000-0000-0000000000b1', true),
  ('00000000-0000-0000-0000-0000000000b2', true);
update public.profiles set role = 'admin', display_name = 'Admin Ana' where id = '00000000-0000-0000-0000-00000000000a';
update public.settings set request_cooldown_seconds = 0;
update public.settings_private set event_code = 'MAKE2026';   -- seed picks a random one

-- ---------------------------------------------------------------- maker 1
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b1', false);

select pg_temp.expect_error($$select public.request_print(1)$$, 'event code');
select pg_temp.expect_error($$select public.join_event('WRONG', 'Mo')$$, 'not right');
select public.join_event('make2026', 'Mo', 'mo@example.org');   -- case-insensitive
select pg_temp.assert((select count(*) from public.designs) = 8, 'maker sees all 8 designs with no filter');
select pg_temp.expect_error($$select * from public.settings_private$$, 'permission');  -- 0 rows would also be fine, but grants block it
select pg_temp.assert((select count(*) from public.audit_log) = 0, 'maker cannot read audit log');

select (public.request_print((select id from public.designs where slug = 'fidget-spinner-p1s'))).id as r1 \gset
select pg_temp.assert((select status from public.print_requests where id = :r1) = 'pending', 'new request pending');
select pg_temp.expect_error($$select public.request_print((select id from public.designs where slug='coin-a1mini'))$$, 'active request');
select pg_temp.assert((public.my_queue_estimate() ->> 'position')::int = 1, 'queue position 1');
-- maker cannot update status directly
update public.print_requests set status = 'done' where id = :r1;
select pg_temp.assert((select status from public.print_requests where id = :r1) = 'pending', 'direct update blocked by RLS');
select pg_temp.expect_error(format('select public.approve_request(%s, %L, true)', :r1, 'p1s'), 'Admins only');

-- ---------------------------------------------------------------- maker 2 can't see maker 1
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', false);
select public.join_event('MAKE2026', 'Lin');
select pg_temp.assert((select count(*) from public.print_requests) = 0, 'maker 2 sees no foreign requests');

-- ---------------------------------------------------------------- admin
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
-- time filter: max 30 min hides the 45-min spinner from makers
update public.settings set max_print_seconds = 1800;
select pg_temp.assert((select count(*) from public.designs) = 8, 'admin still sees every design');
select pg_temp.assert(not public.design_is_visible(d), 'spinner hidden by filter') from public.designs d where slug = 'fidget-spinner-p1s';
update public.designs set force_visible = true where slug = 'fidget-spinner-p1s';
select pg_temp.assert(public.design_is_visible(d), 'force-allow overrides filter') from public.designs d where slug = 'fidget-spinner-p1s';

-- wrong printer model
select pg_temp.expect_error(format('select public.approve_request(%s, %L, true)', :r1, 'a1'), 'sliced for');
-- needs plate clear
update public.printers set needs_plate_clear = true, status = 'idle' where id = 'p1s';
select pg_temp.expect_error(format('select public.approve_request(%s, %L, false)', :r1, 'p1s'), 'plate');
select public.approve_request(:r1, 'p1s', true);
select public.approve_request(:r1, 'p1s', true);   -- idempotent
select pg_temp.assert((select status from public.print_requests where id = :r1) = 'approved', 'approved');
select pg_temp.assert(not (select needs_plate_clear from public.printers where id = 'p1s'), 'plate flag cleared');
select pg_temp.assert((select count(*) from public.audit_log where action = 'request.approve') = 1, 'one approve audit row');

-- maker 2 requests another P1S design; admin cannot double-book the P1S
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', false);
select (public.request_print((select id from public.designs where slug = 'fidget-spinner-p1s'))).id as r2 \gset
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select pg_temp.expect_error(format('select public.approve_request(%s, %L, true)', :r2, 'p1s'), 'busy');

-- reject r2, can't reject twice into a different state, stop r1 before it prints
select public.reject_request(:r2, 'Out of filament');
select pg_temp.assert((select reason from public.print_requests where id = :r2) = 'Out of filament', 'reject reason saved');
reset role;
-- bridge (service role, like on Supabase) moves r1 to printing, then admin asks to stop
set role service_role;
update public.print_requests set status = 'printing' where id = :r1;
reset role;
select pg_temp.expect_error(format('update public.print_requests set status = %L where id = %s', 'pending', :r1), 'Invalid request status');
set role authenticated;
select public.stop_request(:r1, 'Spaghetti');
select pg_temp.assert((select control_requested from public.print_requests where id = :r1) = 'stop', 'stop flag set for printing job');
select pg_temp.assert((select status from public.print_requests where id = :r1) = 'printing', 'status stays printing until bridge confirms');

-- settings changes are audited, event code masked
update public.settings_private set event_code = 'NEWCODE1';
select pg_temp.assert((select details -> 'event_code' ->> 'to' from public.audit_log where action = 'settings_private.update' order by id desc limit 1) = '***', 'event code masked in audit');

-- makers who joined with the old code must re-join
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', false);
select pg_temp.expect_error($$select public.request_print((select id from public.designs where slug='coin-a1mini'))$$, 'event code');

-- paused kiosk
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update public.settings set paused = true;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b2', false);
select public.join_event('NEWCODE1', 'Lin');
select pg_temp.expect_error($$select public.request_print((select id from public.designs where slug='coin-a1mini'))$$, 'paused');

-- purge
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
reset role;
select count(*) as requests_before_purge from public.print_requests \gset
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select public.purge_maker_data();
reset role;
select pg_temp.assert((select count(*) from public.profiles where contact is not null) = 0, 'contacts purged');
select pg_temp.assert((select count(*) from public.print_requests where maker_name <> 'Maker') = 0, 'names anonymised');
select pg_temp.assert((select count(*) from public.print_requests) = :requests_before_purge, 'purge keeps request history');


-- venue Wi-Fi: no event code needed from a trusted public IP
reset role;
insert into auth.users (id, is_anonymous) values ('00000000-0000-0000-0000-0000000000b3', true);
update public.settings_private set trusted_networks = array['203.0.113.0/24', 'not-an-ip'];
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b3', false);
select set_config('request.headers', '{"x-forwarded-for": "198.51.100.9, 10.0.0.1"}', false);
select pg_temp.assert(not (public.network_status()->>'trusted')::boolean, 'other network is not trusted');
select pg_temp.expect_error($$select public.join_event('', 'Wifi')$$, 'not right');
-- a forged X-Forwarded-For / X-Real-IP must not count (the browser can send those)
select set_config('request.headers', '{"x-forwarded-for": "203.0.113.42, 10.0.0.1", "x-real-ip": "203.0.113.42"}', false);
select pg_temp.assert(not (public.network_status()->>'trusted')::boolean, 'forged xff is not trusted');
select pg_temp.expect_error($$select public.join_event('', 'Wifi')$$, 'not right');
select set_config('request.headers', '{"cf-connecting-ip": "203.0.113.42", "x-forwarded-for": "198.51.100.9"}', false);
select pg_temp.assert((public.network_status()->>'trusted')::boolean, 'venue network trusted (cf-connecting-ip)');
select public.join_event('', 'Wifi');
select pg_temp.expect_error($$select public.admin_current_ip()$$, 'Admins only');
select set_config('request.headers', '{"cf-connecting-ip": "203.0.113.7"}', false);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select pg_temp.assert(public.admin_current_ip() = '203.0.113.7', 'admin sees own ip');
-- print history: admin sees everything with names and durations; makers only their own
select pg_temp.assert((select count(*) from public.print_history) = (select count(*) from public.print_requests), 'admin sees all history');
select pg_temp.assert((select count(*) from public.print_history where design_name is null) = 0, 'history has design names');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b3', false);
select pg_temp.assert((select count(*) from public.print_history) = 0, 'maker sees only own history');
select set_config('request.headers', '', false);
reset role;

-- ---------------------------------------------------------------- own-file uploads
reset role;
insert into auth.users (id, is_anonymous) values ('00000000-0000-0000-0000-0000000000b4', true);
update public.settings set paused = false, request_cooldown_seconds = 0;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b4', false);
select public.join_event('NEWCODE1', 'Upa');
select pg_temp.expect_error($$select public.request_upload_print('uploads/someone-else/x.gcode.3mf', 'x', 'P1S')$$, 'Invalid upload path');
select pg_temp.expect_error($$select public.request_upload_print('uploads/00000000-0000-0000-0000-0000000000b4/x.exe', 'x', 'P1S')$$, 'Upload a');
select pg_temp.expect_error($$select public.request_upload_print('uploads/00000000-0000-0000-0000-0000000000b4/x.gcode', 'x', 'X1C')$$, 'No X1C printer');
select (public.request_upload_print('uploads/00000000-0000-0000-0000-0000000000b4/abc-robot.stl', 'Robot.stl', 'A1 mini', 1200, 8.5)).id as u1 \gset
select pg_temp.assert((select needs_slicing and source = 'upload' and name = 'Robot' from public.designs d
  join public.print_requests r on r.design_id = d.id where r.id = :u1), 'stl upload needs slicing, named Robot');
select pg_temp.assert((select count(*) from public.designs where source = 'upload') = 1, 'uploader reads own upload design');
select pg_temp.assert(not public.design_is_visible(d), 'uploads never show in the catalog') from public.designs d where source = 'upload';
select pg_temp.assert((public.my_queue_estimate() ->> 'position')::int >= 1, 'upload gets a queue estimate');
select pg_temp.expect_error($$select public.admin_set_bambuddy_key('bb_x')$$, 'Admins only');
select pg_temp.expect_error($$select * from public.bridge_secrets$$, 'permission');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b3', false);
select pg_temp.assert((select count(*) from public.designs where source = 'upload') = 0, 'other makers cannot see the upload');
-- uploads switched off
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update public.settings set uploads_enabled = false;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b3', false);
select pg_temp.expect_error($$select public.request_upload_print('uploads/00000000-0000-0000-0000-0000000000b3/a.gcode', 'a', 'P1S')$$, 'turned off');

-- admin: can't approve until sliced, attaches a sliced file, then approves
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update public.settings set uploads_enabled = true;
reset role;
update public.printers set needs_plate_clear = false, status = 'idle';
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select pg_temp.expect_error(format('select public.approve_request(%s, %L, true)', :u1, 'a1mini'), 'needs slicing');
select pg_temp.expect_error(format('select public.admin_attach_sliced_file(%s, %L, %L)', :u1, 'uploads/00000000-0000-0000-0000-00000000000a/r.stl', 'A1 mini'), 'sliced');
select public.admin_attach_sliced_file(:u1, 'uploads/00000000-0000-0000-0000-00000000000a/r.gcode.3mf', 'A1 mini', 1500, null, 1, 'abc');
select pg_temp.assert((select not needs_slicing and print_seconds = 1500 and file_path = 'storage:uploads/00000000-0000-0000-0000-00000000000a/r.gcode.3mf'
  from public.designs d join public.print_requests r on r.design_id = d.id where r.id = :u1), 'sliced file attached');
select public.approve_request(:u1, 'a1mini', true);
-- admins print their own sliced file without the event code or limits
select (public.request_upload_print('uploads/00000000-0000-0000-0000-00000000000a/team.gcode', 'team.gcode', 'P1S')).id as u2 \gset
select pg_temp.assert((select not needs_slicing from public.designs d join public.print_requests r on r.design_id = d.id where r.id = :u2), 'gcode is ready to print');
-- a .3mf the browser found G-code in counts as sliced
select (public.request_upload_print('uploads/00000000-0000-0000-0000-00000000000a/plate.3mf', 'plate.3mf', 'P1S', null, null, 2, null, true)).id as u3 \gset
select pg_temp.assert((select not needs_slicing and plate = 2 from public.designs d join public.print_requests r on r.design_id = d.id where r.id = :u3), 'sliced 3mf ok');
select pg_temp.assert((select count(*) from public.designs where source = 'catalog') = 8, 'catalog unchanged');

-- Bambuddy key: write-only
select pg_temp.assert(not (public.admin_bambuddy_key_info() ->> 'set')::boolean, 'no key yet');
select public.admin_set_bambuddy_key('bb_secret_1234');
select pg_temp.assert(public.admin_bambuddy_key_info() ->> 'hint' = '…1234', 'key hint only');
select pg_temp.expect_error($$select bambuddy_api_key from public.bridge_secrets$$, 'permission');
select pg_temp.assert((select count(*) from public.audit_log where action = 'bambuddy.key_set' and details::text not like '%secret%') = 1, 'key set audited without the key');
update public.settings_private set print_backend = 'bambuddy', bambuddy_url = 'http://192.168.1.20:8000';
select pg_temp.expect_error($$update public.settings_private set bambuddy_url = 'ftp://x'$$, 'check');
select pg_temp.expect_error($$update public.settings_private set print_backend = 'cloud'$$, 'check');
update public.printers set bambuddy_printer_id = 3 where id = 'p1s';
select pg_temp.assert((select count(*) from public.bambuddy_status) = 1, 'admin reads bambuddy status');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b4', false);
select pg_temp.assert((select count(*) from public.bambuddy_status) = 0, 'makers cannot read bambuddy status');
reset role;
select pg_temp.assert((select bambuddy_api_key from public.bridge_secrets) = 'bb_secret_1234', 'bridge (service role) reads the key');

-- filament versions + maker's filament wish
insert into auth.users (id, is_anonymous) values ('00000000-0000-0000-0000-0000000000b5', true);
update public.settings set paused = false, max_print_seconds = 1800;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update public.designs set filament_type = 'PLA', filament_color = '#FFFFFF' where slug = 'bookmark-a1';
insert into public.designs (slug, name, file_path, printer_model, print_seconds, filament_type, filament_color, variant_of)
values ('bookmark-a1-petg', 'Hex bookmark', 'storage:bookmark-petg.gcode.3mf', 'A1', 1500, 'PETG', '#A4AAAC',
        (select id from public.designs where slug = 'bookmark-a1'))
returning id as v1 \gset
select pg_temp.expect_error($$update public.designs set filament_color = 'white' where slug = 'bookmark-a1'$$, 'check');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b5', false);
select public.join_event('NEWCODE1', 'Fil');
select pg_temp.assert((select count(*) from public.designs where variant_of is not null) = 1, 'makers see filament versions');
select (public.request_print(:v1, E'  PETG \n· #A4AAAC  ')).id as f1 \gset
select pg_temp.assert((select r.filament_wish = 'PETG · #A4AAAC' and d.slug = 'bookmark-a1'
  from public.print_requests r join public.designs d on d.id = r.design_id where r.id = :f1),
  'request points at the main design and keeps the tidied wish');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update public.printers set needs_plate_clear = false, status = 'idle' where id = 'a1';
select pg_temp.expect_error(format('select public.approve_request(%s, %L, true, %s)', :f1, 'a1',
  (select id from public.designs where slug = 'coin-a1mini')), 'version of the requested');
select public.approve_request(:f1, 'a1', true, :v1);
select pg_temp.assert((select design_id from public.print_requests where id = :f1) = :v1, 'approved with the PETG version');
update public.designs set enabled = false where slug = 'bookmark-a1';
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b5', false);
select pg_temp.assert((select count(*) from public.designs where variant_of is not null) = 0, 'versions hide with their main design');
reset role;

-- ---------------------------------------------------------------- QC fixes
-- makers can cancel a queued request too
reset role;
insert into auth.users (id, is_anonymous) values ('00000000-0000-0000-0000-0000000000c1', true);
update public.settings set paused = false, request_cooldown_seconds = 0, max_print_seconds = null;
update public.settings_private set event_code = 'QCCODE1', trusted_networks = '{}';
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000c1', false);
select public.join_event('QCCODE1', 'Cy');
select (public.request_print((select id from public.designs where slug = 'cable-clip-a1mini'))).id as q1 \gset
reset role;
update public.print_requests set status = 'stopped' where status in ('approved','printing');
update public.print_requests set status = 'approved', printer_id = 'a1mini' where id = :q1;
update public.print_requests set status = 'queued' where id = :q1;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000c1', false);
select public.cancel_my_request(:q1);
select pg_temp.assert((select status from public.print_requests where id = :q1) = 'stopped', 'maker cancels a queued request');

-- wrong codes are limited per network, not just per (throwaway) user
reset role;
delete from public.join_attempts;
insert into auth.users (id, is_anonymous)
select ('00000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid, true from generate_series(10, 14) i;
set role authenticated;
select set_config('request.headers', '{"cf-connecting-ip": "198.51.100.77"}', false);
do $$
declare i int; g int;
begin
  for i in 10..13 loop
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'), false);
    for g in 1..8 loop
      begin perform public.join_event('GUESS' || g, 'x'); exception when others then null; end;
    end loop;
  end loop;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000114', false);
select pg_temp.expect_error($$select public.join_event('QCCODE1', 'x')$$, 'from this network');
select set_config('request.headers', '', false);
reset role;

-- internal helpers are not callable from the API
set role authenticated;
select pg_temp.expect_error($$select public.write_audit('x', 'y', '{}')$$, 'permission denied');
select pg_temp.expect_error($$select public.request_guard()$$, 'permission denied');
reset role;

-- bridge failover lease: one holder at a time, takeover only after expiry
select pg_temp.assert((public.claim_bridge_lease('pi', 30)->>'held')::boolean, 'pi gets the free lease');
select pg_temp.assert((public.claim_bridge_lease('pi', 30)->>'held')::boolean, 'pi renews its lease');
select pg_temp.assert(not (public.claim_bridge_lease('pc', 30)->>'held')::boolean, 'standby cannot take a live lease');
select pg_temp.assert(public.claim_bridge_lease('pc', 30)->>'holder' = 'pi', 'standby sees who holds it');
update public.bridge_lease set expires_at = now() - interval '1 second';
select pg_temp.assert((public.claim_bridge_lease('pc', 30)->>'held')::boolean, 'standby takes an expired lease');
select pg_temp.assert(not (public.claim_bridge_lease('pi', 30)->>'held')::boolean, 'old holder cannot grab it back');
select public.release_bridge_lease('pi');   -- not the holder: no effect
select pg_temp.assert(not (public.claim_bridge_lease('pi', 30)->>'held')::boolean, 'release by a non-holder does nothing');
select public.release_bridge_lease('pc');
select pg_temp.assert((public.claim_bridge_lease('pi', 30)->>'held')::boolean, 'released lease is free at once');
select pg_temp.assert((select count(*) from public.audit_log where action = 'bridge.lease_acquired') = 3, 'lease changes are audited');
set role authenticated;
select pg_temp.expect_error($$select public.claim_bridge_lease('evil', 30)$$, 'permission denied');
select pg_temp.expect_error($$select * from public.bridge_lease$$, 'permission denied');
reset role;

-- shared print-time filter cases (same file as the Python and TypeScript tests)
\set cases `cat ../tests-shared/filter_cases.json`
select pg_temp.assert(
  public.design_passes_time_filter((c->>0)::int, (c->>1)::boolean, (c->>2)::int, (c->>3)::int) = (c->>4)::boolean,
  'filter case ' || c::text)
from jsonb_array_elements((:'cases')::jsonb -> 'cases') c;

\echo 'all SQL assertions passed'
