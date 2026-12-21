# Changelog

## Unreleased

### Printer fallback when the Pi is down ([docs/fallback.md](docs/fallback.md))
- Standby bridge: run a second bridge (e.g. the venue PC) on the same Supabase project. Only the
  holder of a database lease drives the printers; the standby takes over about 30 s after the
  active one stops, and admins get a notification. The Printers page shows the active bridge and
  whether a standby is ready. `PRINT_BACKEND=lan` lets a standby print directly when Bambuddy
  lives on the Pi.
- Smart-plug power control for the printers (Shelly, Tasmota, Tapo):
  `python -m quickprint_bridge.power status|on|off`, and double-click scripts on Windows.
- Windows autostart installer in the repo (`bridge/windows/`), now also turns sleep off.
- Steps for printing from Bambu Studio over LAN, cloud mode, remote access and SD card.

Upgrade: run `supabase/schema.sql`, then `supabase/policies.sql`, **before** starting a second
bridge; then restart the bridge.

## Version 1 (1.0.0) - 2026-12-14

First named release of Quick Print: the maker print web app (GitHub Pages + Supabase),
the admin dashboard and the print bridge (Bambu LAN or Bambuddy) for Bambu A1, A1 mini and P1S.

Includes everything up to and including the QC review fixes:
- Makers join with the event code (or on the venue Wi-Fi), pick a catalog design or upload
  their own file, choose a filament and follow their print live.
- Admins approve, reject, stop, pause and resume prints, pick filament versions, manage the
  catalog, printers, print backend (LAN or Bambuddy), settings and print history.
- The bridge sends jobs, follows them, takes camera snapshots and can auto-print catalog
  designs when the plate is checked clear.
- QC fixes: safe Stop while a job is being sent, no mixed-up uploaded files, auto-print only
  for catalog files, Bambuddy jobs survive a bridge restart, limits on code guessing, uploads
  and the queue, history kept after a purge, and accessibility and mobile polish.

Upgrade an existing Supabase project: run `supabase/schema.sql`, then `supabase/policies.sql`.
