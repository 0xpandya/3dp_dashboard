# Printing through Bambuddy, and the Config page

[Bambuddy](https://github.com/maziggy/bambuddy) is a self-hosted print manager for Bambu Lab
printers: it holds the LAN connection to each printer and runs a print queue and file library.
Quick Print can hand its jobs to Bambuddy instead of talking to the printers itself.

```
 phone (HTTPS) ─► GitHub Pages app ─► Supabase ◄─ print bridge (LAN) ─► Bambuddy (http://…:8000) ─► printers
```

The web app never calls Bambuddy. The site is HTTPS and Bambuddy is plain HTTP on the LAN, so a
browser would block it (mixed content), and the API key would be exposed to every visitor. The
bridge already runs on the LAN with the service-role key, so it is the proxy: it reads the
settings from Supabase, talks to Bambuddy, and writes what it sees back to `bambuddy_status`.

## Switch it on (5 minutes)

1. **Upgrade the database**: in Supabase → SQL Editor run `supabase/schema.sql`, then
   `supabase/policies.sql` (both are safe to re-run).
2. **Update the bridge** (`git pull`, restart the service). The bridge only sends the API key to
   Bambuddy addresses on this machine, the LAN or the tailnet (`BAMBUDDY_ALLOWED_NETWORKS`), and
   `BAMBUDDY_URL` in `.env` can pin the address. See [tailscale.md](tailscale.md) step 3.
3. **Make an API key in Bambuddy**: Settings → API Keys → new key with **Read status**, **Queue**,
   **Control printer** and **Manage library**. If Bambuddy has user accounts turned on, the key's
   owner must be allowed to print without review, otherwise jobs wait in Bambuddy for approval
   (the bridge detects that, cancels the job and tells you).
4. In Quick Print open **Config** (team login → Config):
   * pick **Bridge → Bambuddy** and enter Bambuddy's address as the *bridge computer* reaches
     it, e.g. `http://192.168.1.20:8000`, then **Save**;
   * paste the key under **Bambuddy API key** → **Save key**;
   * the **Connection** box turns green within a few seconds and lists Bambuddy's printers.
5. For each printer card pick its **Bambuddy printer** and **Save printer**. Linked printers now
   print through Bambuddy; unlinked ones keep using `printers.toml`.

Switching back is the same radio button. A printer that is busy switches when its job ends.

### What happens to a job

| Quick Print | Bambuddy call |
|---|---|
| admin approves, printer idle and plate confirmed | `POST /api/v1/printers/{id}/clear-plate` (best effort) |
| bridge starts the job | `POST /api/v1/library/files` (once per file, cached by SHA-256), then `POST /api/v1/queue/` with `library_file_id`, `printer_id`, `plate_id`, `label` = "Maker - design" |
| progress, temperatures, errors | `GET /api/v1/printers/{id}/status` every 3 s, `GET /api/v1/queue/{item}` |
| Stop (before it started / while printing) | `POST /api/v1/queue/{item}/cancel` / `POST /api/v1/printers/{id}/print/stop` |
| Pause / Resume | `POST /api/v1/printers/{id}/print/pause` / `…/resume` |
| camera snapshots, plate check | `GET /api/v1/printers/{id}/camera/snapshot` |
| Config → connection test | `GET /api/v1/printers/` + status of each |

Print options (bed levelling, timelapse, AMS mapping, …) come from Bambuddy's own defaults, so set
them in Bambuddy. While Bambuddy still holds the job (uploading over FTP, waiting on its own
checks) Quick Print shows it as printing at 0 %. If Bambuddy holds it for more than 3 minutes,
admins get a notification with Bambuddy's reason. If Bambuddy gives up on the job, the request is
marked failed.

Endpoints were checked against Bambuddy's source (main branch, 11 Dec 2026). **TODO: verify on
device** with the Bambuddy version you run.

## Own-file uploads

* Makers: Designs → **Upload** (can be turned off in Config). Admins: Requests → **Print a file**.
* `.gcode` and `.gcode.3mf` (and `.3mf` files that contain sliced plates) are ready to print and
  go through the normal approve step.
* `.3mf` projects, `.stl`, `.obj`, `.step` show **needs slicing**. Tap **⬇ File**, slice it in
  Bambu Studio (or Bambuddy's slicer), export the plate as a sliced file and tap **Attach sliced
  file**. Then approve as usual.
* Plain `.gcode` prints only through Bambuddy. In LAN mode export `.gcode.3mf` instead.
* Size limit: Config → *Largest file* (Supabase's free plan caps a file at 50 MB).
* Files stay in Storage (`designs/uploads/…`). Delete old ones in Supabase → Storage after the event.

## The Config page

| Section | Stored in | Who reads it |
|---|---|---|
| How jobs reach the printers, Bambuddy address | `settings_private.print_backend`, `.bambuddy_url` (admins) | bridge, every tick |
| Bambuddy API key | `bridge_secrets` (no API access; write-only RPC) | bridge only |
| Connection box | `bambuddy_status` (written by the bridge, admins read) | admins |
| Printers (name, model, order, on/off, camera, auto-print, Bambuddy link, add, delete) | `printers` | everyone / bridge |
| Own-file uploads (on/off, max MB) | `settings.uploads_enabled`, `.upload_max_mb` | makers, `request_upload_print` |

If you'd rather not store the key in Supabase, leave it empty in Config and set
`BAMBUDDY_API_KEY=` in the bridge's `.env`.

## Troubleshooting

* **"No Bambuddy API key set"**: save a key in Config (or `.env`).
* **"can't reach Bambuddy at …"**: the address must work *from the bridge computer*
  (`curl http://192.168.1.20:8000/api/v1/printers/ -H "X-API-Key: bb_…"`).
* **"Bambuddy rejected the API key (401)"** / **"lacks a permission"**: make a new key with the
  four permissions above.
* **"Bambuddy holds this API key's jobs for review"**: give the key's owner print-without-review
  in Bambuddy, or use an admin's key.
* **A Bambu printer only allows a few LAN connections.** When a printer is linked to Bambuddy the
  bridge closes its own LAN connection to it. Don't run another LAN tool against it at the same time.
* **"Bambuddy: No filament loaded on this printer matches the file …"**: Bambuddy checks the
  loaded filament against the material and colour sliced into the file. Load the filament the
  file asks for (external spool or AMS) and press *Send again*, or reslice the file for the
  filament that's loaded. Any other reason starting with "Bambuddy:" is copied from Bambuddy's
  queue history.
* **A print started in Bambuddy (or on the printer) shows as idle**: that printer isn't linked.
  The bridge follows only Quick Print printers that have a Bambuddy printer picked in Config;
  an unlinked one keeps the bridge's own printers.toml client (or a simulated printer). Config
  and Printers warn about every Bambuddy printer nobody is linked to, with a one-tap *Link*
  button. Once linked, the dashboard shows the printer as printing (file name, progress, time
  left) whoever started the job, and Quick Print jobs wait until it's free.
* **Bambuddy shows a printer offline after its IP address changed**: update the address in
  Bambuddy's printer settings; the bridge only talks to Bambuddy.
