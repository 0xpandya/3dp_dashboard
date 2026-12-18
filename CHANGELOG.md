# Changelog

## Unreleased

- Bridge Pi on Tailscale, no open ports ([docs/tailscale.md](docs/tailscale.md)): the bridge only
  sends the Bambuddy API key to localhost, LAN or Tailscale addresses (`BAMBUDDY_ALLOWED_NETWORKS`),
  `BAMBUDDY_URL` in `.env` can pin the address, new `bridge/pi/` scripts for autostart (starts after
  Tailscale, locks down `.env`) and a deny-incoming firewall that only lets the tailnet in.
  Printer-network isolation steps for security audit finding 1.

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
