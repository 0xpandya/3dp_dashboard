-- =============================================================================
-- Quick Print: seed data (demo catalog + the three lab printers)
-- Safe to re-run. Replace the demo designs with real ones from
-- tools/ingest_catalog.py (it writes supabase/catalog_seed.sql or upserts directly).
-- =============================================================================

insert into public.settings (id) values (1) on conflict (id) do nothing;
-- A random event code for a new project (MAKE2026 is in this public repo, so anyone could
-- use it). Admins see and change it in Settings. Existing projects keep their code.
insert into public.settings_private (id, event_code)
values (1, 'QP-' || upper(substr(md5(gen_random_uuid()::text), 1, 6))) on conflict (id) do nothing;
insert into public.bridge_status (id) values (1) on conflict (id) do nothing;
insert into public.bridge_secrets (id) values (1) on conflict (id) do nothing;
insert into public.bambuddy_status (id) values (1) on conflict (id) do nothing;

-- Printer ids must match [printers.<id>] in bridge/printers.toml. Admins edit and add
-- printers in the web app (Config), so re-running this file doesn't overwrite them.
insert into public.printers (id, name, model, sort_order, camera_available, auto_print_supported)
values
  ('a1',      'A1',      'A1',      1, false, false),
  ('a1mini',  'A1 mini', 'A1 mini', 2, false, false),
  ('p1s',     'P1S',     'P1S',     3, true,  true)
on conflict (id) do nothing;

-- Demo designs. file_path 'local:demo/...' files don't exist: in mock mode the
-- MockPrinter accepts any path, so the full flow works with zero hardware.
-- Thumbnails ship with the web app (web/public/demo-thumbs/).
insert into public.designs (slug, name, description, file_path, thumbnail_url, print_seconds, filament_grams, printer_model, sort_order)
values
  ('keychain-tag-a1mini', 'Name tag keychain', 'A flat keychain tag. Quick and sturdy.',
     'local:demo/A1mini_keychain.gcode.3mf', 'demo-thumbs/keychain.svg', 1260, 4.2, 'A1 mini', 1),
  ('phone-stand-a1', 'Phone stand', 'Folds flat, holds a phone at a nice angle.',
     'local:demo/A1_phone_stand.gcode.3mf', 'demo-thumbs/phone-stand.svg', 3480, 22.5, 'A1', 2),
  ('cable-clip-a1mini', 'Cable clips (x4)', 'Tidy your desk cables.',
     'local:demo/A1mini_cable_clips.gcode.3mf', 'demo-thumbs/cable-clip.svg', 900, 3.1, 'A1 mini', 3),
  ('fidget-spinner-p1s', 'Print-in-place spinner', 'Spins straight off the plate.',
     'local:demo/P1S_spinner.gcode.3mf', 'demo-thumbs/spinner.svg', 2700, 14.0, 'P1S', 4),
  ('mini-vase-p1s', 'Spiral mini vase', 'Vase mode, one continuous wall.',
     'local:demo/P1S_mini_vase.gcode.3mf', 'demo-thumbs/vase.svg', 5400, 18.7, 'P1S', 5),
  ('bookmark-a1', 'Hex bookmark', 'Thin, flexible bookmark.',
     'local:demo/A1_bookmark.gcode.3mf', 'demo-thumbs/bookmark.svg', 1500, 3.8, 'A1', 6),
  ('articulated-snake-p1s', 'Articulated snake', 'Wiggly print-in-place snake.',
     'local:demo/P1S_snake.gcode.3mf', 'demo-thumbs/snake.svg', 8400, 31.0, 'P1S', 7),
  ('coin-a1mini', 'Lab token coin', 'A souvenir coin with the lab logo.',
     'local:demo/A1mini_coin.gcode.3mf', 'demo-thumbs/coin.svg', 1080, 5.0, 'A1 mini', 8)
on conflict (slug) do nothing;
