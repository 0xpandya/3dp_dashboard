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
-- bridge (service role / superuser) moves r1 to printing, then admin asks to stop
update public.print_requests set status = 'printing' where id = :r1;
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
select public.purge_maker_data();
reset role;
select pg_temp.assert((select count(*) from public.profiles where contact is not null) = 0, 'contacts purged');
select pg_temp.assert((select count(*) from public.print_requests where maker_name <> 'Maker') = 0, 'names anonymised');


-- venue Wi-Fi: no event code needed from a trusted public IP
reset role;
insert into auth.users (id, is_anonymous) values ('00000000-0000-0000-0000-0000000000b3', true);
update public.settings_private set trusted_networks = array['203.0.113.0/24', 'not-an-ip'];
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b3', false);
select set_config('request.headers', '{"x-forwarded-for": "198.51.100.9, 10.0.0.1"}', false);
select pg_temp.assert(not (public.network_status()->>'trusted')::boolean, 'other network is not trusted');
select pg_temp.expect_error($$select public.join_event('', 'Wifi')$$, 'not right');
select set_config('request.headers', '{"x-forwarded-for": "203.0.113.42, 10.0.0.1"}', false);
select pg_temp.assert((public.network_status()->>'trusted')::boolean, 'venue network trusted (xff)');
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

-- shared print-time filter cases (same file as the Python and TypeScript tests)
\set cases `cat ../tests-shared/filter_cases.json`
select pg_temp.assert(
  public.design_passes_time_filter((c->>0)::int, (c->>1)::boolean, (c->>2)::int, (c->>3)::int) = (c->>4)::boolean,
  'filter case ' || c::text)
from jsonb_array_elements((:'cases')::jsonb -> 'cases') c;

\echo 'all SQL assertions passed'
