# Architecture

## Components
* **web/**: static PWA (Vite + TypeScript, no framework, one runtime dependency: supabase-js,
  loaded only when Supabase is configured). Hash routing, installable, offline app shell.
  `api/api.ts` defines the data layer; `api/supabase.ts` is the real backend, `api/demo.ts`
  a full in-browser simulation used when no keys are configured.
* **Supabase**: Postgres with RLS, anonymous auth for Makers, email auth for Admins, Realtime
  for live updates, Storage for thumbnails / sliced files / camera snapshots.
* **bridge/**: asyncio Python service on the LAN with the service-role key. Realtime is only a
  wake-up signal; the loop always re-reads state over REST and also polls every 5 s, so a dropped
  websocket can delay but never lose work.

## Request lifecycle
```
pending ──approve──► approved ──bridge starts──► printing ──► done
   │                    │  ▲                         ├──► failed
   ├─reject──► rejected │  └─admin "send again"─┐    └──► stopped (admin Stop / at printer)
   └─cancel/stop─► stopped                     queued ◄── bridge couldn't start (busy, error, plate)
```
Enforced by a trigger in Postgres (`request_transition_allowed`), mirrored in
`bridge/quickprint_bridge/state_machine.py` and `web/src/logic/status.ts`; tests check all three match.

## Security model
* Frontend: anon key only. Makers can read the visible catalog, printer state, public settings
  and their own requests; all writes go through SECURITY DEFINER RPCs with validation and rate limits.
* Admin-only: approve/reject/stop RPCs, designs, settings, `settings_private` (event code, ntfy topic),
  audit log, camera snapshots (storage policy).
* Printer IPs, serials and access codes exist only in the bridge's `printers.toml` / `.env`.
* Double starts prevented by a partial unique index (one approved/printing job per printer) plus
  compare-and-set status updates in the bridge.
