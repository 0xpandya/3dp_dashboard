# Quick Print

Walk-in visitors ("Makers") pick a pre-sliced design on their phone, or upload their own file
(G-code, 3MF, STL, STEP), and request a print. Lab staff ("Admins") approve, monitor and stop
prints from a realtime dashboard and change the setup on the fly in **Config**. A small Python
**print bridge** on the lab LAN sends jobs to the Bambu Lab printers (A1, A1 mini, P1S), either
directly in LAN mode or through a self-hosted [Bambuddy](https://github.com/maziggy/bambuddy)
server, and can auto-start jobs on the P1S once its camera confirms the build plate is clear.

```
 phones / kiosk ──► GitHub Pages (static PWA, web/) ──► Supabase (Postgres, Auth, Realtime, Storage)
                                                              ▲
                                    lab LAN                   │ service-role key (LAN only)
 Bambu A1 / A1 mini / P1S ◄─ MQTT/FTPS/camera ─► print bridge (bridge/, Python) ──► ntfy / Telegram
          ▲                                              │ (when Config → "Bridge → Bambuddy")
          └──────────── Bambuddy (LAN, REST API) ◄───────┘
```

**Try it now, no setup:** open the site with `?demo` (or leave `web/public/config.js` empty)
for *demo mode*. Everything (printers, auto-print, approvals) is simulated in your browser.
Event code `MAKE2026`. Open one tab as a Maker and a second tab at `#/admin/login`
(any email/password) to play both roles.

| Folder | What's in it |
|---|---|
| `web/` | Vite + vanilla TypeScript PWA. `src/tokens.css` = all brand values |
| `supabase/` | `setup.sql` (one-shot), `schema.sql`, `policies.sql`, `seed.sql`, SQL tests |
| `bridge/` | Print bridge: Bambu LAN client, MockPrinter, auto-print, Dockerfile, systemd unit |
| `tools/` | `ingest_catalog.py`: turns a folder of sliced `.gcode.3mf` files into catalog entries |
| `docs/` | [Bambuddy + configuration](docs/bambuddy.md), [Event day runbook](docs/runbook.md), [Bambu LAN notes](docs/bambu-lan.md), [Tailscale / no open ports](docs/tailscale.md), [notifications](docs/notifications.md), [architecture](docs/architecture.md), [15–25 min MakerWorld picks](docs/makerworld-picks.md) |

---

## Setup, step by step

### 1. Create a Supabase project
1. Create a free project at [supabase.com](https://supabase.com).
2. **Authentication → Sign In / Providers**: turn on **Allow anonymous sign-ins** (Makers are
   anonymous users, no password). Keep **Email** on for admins. Consider turning on CAPTCHA
   protection for extra abuse protection.
3. **Authentication → URL Configuration**: set *Site URL* to your Pages URL
   (e.g. `https://0xpandya.github.io/3dp_dashboard/`) and add it to *Redirect URLs*
   (needed for admin magic links).
4. Note from **Project Settings → API**: the Project URL, the `anon` public key (for the web
   app) and the `service_role` key (for the bridge only, keep it secret).

### 2. Create the database
**New project:** paste `supabase/setup.sql` into the **SQL Editor** and run it once. It is
`schema.sql` + `policies.sql` + `seed.sql` in one file (regenerate with `supabase/build_setup.sh`).

**Existing project (upgrading):** run `supabase/schema.sql` again, then `supabase/policies.sql`
(both are safe to re-run; policies.sql rebuilds every policy and grant). The Bambuddy / own-file
upload release (Dec 2026) needs both: it adds tables, a storage policy and changes the designs policy.

The three files, if you prefer running them in order:
1. `supabase/schema.sql`: tables, state machine, RPCs, realtime publication
2. `supabase/policies.sql`: Row Level Security + storage buckets (`thumbnails`, `designs`, `snapshots`)
3. `supabase/seed.sql`: the three printers, demo designs, default settings (a random event code: find it in the app under Settings)

Change the event code later in the admin Settings page.

### 3. Make the first admin
1. **Authentication → Users → Add user**: enter your email + a password, tick *Auto confirm*.
2. In the SQL Editor:
   ```sql
   -- works even if the user was created before setup.sql ran (no profile row yet)
   insert into public.profiles (id, display_name, role)
   select id, split_part(email, '@', 1), 'admin' from auth.users where email = 'you@example.org'
   on conflict (id) do update set role = 'admin';
   ```
   The login page shows this SQL with your email if you sign in before doing it.
3. More admins: ask them to log in once at `#/admin/login` (magic link), then promote them in
   **Settings → Team** (or run the same SQL).

### 4. Ingest the catalog
Slice each design in Bambu Studio for ONE printer model and export it as a sliced file
(`File → Export → Export plate sliced file`, giving `*.gcode.3mf`). Then:

```bash
pip install -r tools/requirements.txt
python tools/ingest_catalog.py ./sliced --out ./catalog_out \
  --upload --supabase-url https://YOUR.supabase.co --service-key "$SUPABASE_SERVICE_ROLE_KEY"
```

* Reads print time + filament weight from `Metadata/slice_info.config`, the printer model from
  `Metadata/project_settings.config` (falls back to the slicer's model id, then to the
  **filename convention** `A1mini_keychain.gcode.3mf`, `A1_stand.gcode.3mf`, `P1S_spinner.gcode.3mf`),
  and the plate thumbnail (resized to WebP).
* Without `--upload` it just writes `catalog.json`, `catalog_seed.sql` (paste into the SQL editor)
  and `thumbnails/`.
* Files stay on the bridge machine by default (`file_path = local:<name>`; point the bridge's
  `CATALOG_DIR` at the same folder). Add `--files-to-storage` to upload them to the private
  `designs` bucket instead. Each design gets a SHA-256 checksum the bridge verifies.
* Bad files are skipped with a warning; one broken file never stops the run.
* Delete the demo designs when you're done: `delete from designs where file_path like 'local:demo/%';`

Admins can also add single files from the dashboard (**Catalog → Add sliced file**); the
browser reads the same metadata and uploads to Storage.

**Or just drop files into Storage.** Put a sliced `.gcode.3mf` in the root of the `designs`
bucket (Supabase → Storage) and the running bridge adds it to Designs within a minute, with
print time, weight, printer model, filament and picture read from the file. A file that isn't
sliced, or whose printer model is unknown, is skipped and noted in the audit log. Catalog designs
whose file is gone (deleted from the bucket, or a missing `local:` file such as the demo designs)
are switched off; switch them back on in Catalog if you need to.

**Filament.** Each sliced file records the filament it was sliced for. When makers request a
design they pick a filament (one of the design's versions, "any colour", or their own words),
and admins see that wish on the request. To offer a design in more than one filament, slice it
once per filament and add each file with **Catalog → ＋ Filament version** (or link a file from
the bucket with "Version of: …"). The bridge reports what each printer has loaded (from Bambuddy
or the printer), and the approve dialog recommends the version that matches the chosen
printer's loaded spool. Bambuddy refuses a file whose filament isn't loaded, so pick or load accordingly.

### 5. Configure the bridge
On a machine on the same LAN as the printers (Raspberry Pi 4/5, NUC, old laptop):

```bash
cd bridge
cp .env.example .env               # SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY, CATALOG_DIR, ntfy topic
cp printers.example.toml printers.toml   # host, serial, access code per printer, driver = "bambu"
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python -m quickprint_bridge          # Ctrl+C to stop
```

Run it permanently with **Docker** (`bridge/Dockerfile`, use `--network host`) or **systemd**
(`sudo bash bridge/pi/install-bridge-autostart-linux.sh`, or `bridge/quickprint-bridge.service`).
The bridge only makes outgoing connections: **never forward a port or open a tunnel to it.** To
reach the Pi remotely and lock it down, use Tailscale: [docs/tailscale.md](docs/tailscale.md).
The `[printers.<id>]` names must match the `printers.id` rows (`a1`, `a1mini`, `p1s`).
Access codes can live in `.env` as `PRINTER_P1S_ACCESS_CODE=...` instead of the TOML file.
Printer IPs, serials and access codes never leave this machine.

### 6. Printer LAN-mode setup (do this for each printer)
> ⚠️ **Firmware changes authorization behaviour.** In January 2025 Bambu Lab introduced
> "Authorization Control" that restricts third-party control unless the printer is in
> **LAN Only mode with Developer Mode** enabled. Updates can change this again. Check the
> current Bambu wiki before the event and **don't update firmware right before an event**.

1. Insert a **microSD card** (needed for LAN printing; files are uploaded to it).
2. Give the printer a **static IP / DHCP reservation** on your router.
3. On the printer screen enable **LAN Only mode**, then **Developer Mode** (if your firmware
   has it; needed for third-party MQTT/FTP control on current firmware).
4. Write down the **access code** and **serial number** (printer settings → network/device).
   The access code can change when you toggle LAN mode: re-check it.
5. Put host/serial/code into `printers.toml`, set `driver = "bambu"`, restart the bridge, and
   watch the logs for `MQTT connected`.

Protocol details and what is still unverified on real hardware: [docs/bambu-lan.md](docs/bambu-lan.md).
Anything marked `TODO: verify on device` in the code has not been tested on a physical printer.

### 7. Deploy the web app to GitHub Pages
1. Repo **Settings → Pages → Source: GitHub Actions**.
2. The Supabase URL and **publishable** (anon) key live in `web/public/config.js` (committed:
   both are public by design and RLS protects the data). Optional override: repo variables
   `SUPABASE_URL` / `SUPABASE_ANON_KEY`. Open the site with `?demo` to use the in-browser demo.
3. Push to `main` (or run the *Deploy to GitHub Pages* workflow manually). The site appears at
   `https://<user>.github.io/<repo>/`. Hash routing (`#/designs`) means no server rewrites are needed.

For local development: `cd web && npm install && npm run dev`. To point a local build at
Supabase, edit `web/public/config.js` (don't commit keys you don't want public; the anon key is
designed to be public).

### 8. Run the whole system in mock mode (no printers)
Use a real (free) Supabase project from steps 1–3, then:

```bash
cd bridge && cp .env.example .env    # fill in SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
pip install -r requirements.txt
python -m quickprint_bridge --mock   # all printers simulated, 30x speed (MOCK_SPEED)
```

Open the site with your Supabase keys, join with the event code from Settings, request a design, approve it as
admin and watch it print, finish and ask for the plate to be cleared. The mock P1S has a
synthetic camera: tap **Calibrate empty plate**, turn on auto-print, and new P1S requests start
by themselves until a finished part is left on the plate. `--dry-run` evaluates everything but
never sends a print command.

---

## How it works (short)

* **Makers** get an anonymous Supabase session, enter name + event code (`join_event` RPC), and
  can only create requests via `request_print`, which enforces the event code, pause switch,
  time filter, per-Maker limit (default 1), a cooldown and a global queue cap.
* **Admins** act through RPCs (`approve_request`, `reject_request`, `stop_request`, ...) that are
  idempotent and write the **audit log**. A unique index allows only one approved/printing job
  per printer, so a printer can't be double-started.
* **Stops work while the bridge is offline:** the request is flagged and the bridge executes the
  stop when it reconnects. Not-yet-started jobs are stopped immediately.
* **The bridge** re-checks the printer is IDLE/FINISH with no HMS errors right before every
  start; otherwise the job goes back to `queued` and admins are notified. It never retries a
  start on its own. After every job the printer is marked *needs plate clear*.
* **Auto-print (P1S)**: six gate conditions, two camera checks 5 s apart, fail-closed. See
  `bridge/quickprint_bridge/auto_print.py` and the [runbook](docs/runbook.md).
* **Print-time filter**: presets or sliders in **Catalog**; hidden designs are greyed out for
  admins with "hidden by time filter"; per-design *Always show / Always hide* overrides.
* **Venue Wi-Fi (no event code)**: in **Settings → Venue Wi-Fi** admins add the venue's public
  IP (one tap: *Add the network I'm on*). Browsers can't read the Wi-Fi name (SSID), so the
  database checks the caller's public IP (`request_is_trusted()`, from the request headers) and
  `join_event` skips the code for those networks. Anyone sharing that internet line can join.
* **History dashboard** (`#/admin/history`): every print with maker, contact, printer, who
  approved it, wait and print time; stats, per-day chart, filters and CSV export. Backed by the
  `print_history` view (admins only through RLS).
* **Own files**: Makers tap *Upload* on the Designs page (admins: *Print a file* on Requests).
  Files go to the private `designs` bucket under `uploads/<user id>/`, then `request_upload_print`
  checks type, size (Config → max MB), printer model and the usual limits. `.gcode` / `.gcode.3mf`
  print after approval; `.3mf` projects, `.stl`, `.obj` and `.step` show *needs slicing*: an admin
  downloads the file, slices it and taps *Attach sliced file* before approving. Uploads never
  appear in the catalog. Plain `.gcode` needs the Bambuddy backend (LAN mode prints `.gcode.3mf`).
* **Config page** (`#/admin/config`): print backend (direct LAN or Bambuddy), Bambuddy address,
  write-only API key, connection test, add/edit/link printers, upload switch and size limit. The
  bridge re-reads it every few seconds. Details: [docs/bambuddy.md](docs/bambuddy.md).
* **Privacy**: contact details are optional and stored only on the profile. **Settings → Purge
  maker data** anonymises everything after the event.

## Branding
All colours, fonts, radii and spacing are CSS custom properties in **`web/src/tokens.css`**,
sampled from Maker's Asylum's tool kit (the Dot Matrix Laser Plate tool): yellow `#FCBF15`,
ink `#231F20`, dark grounds `#191617` / `#231F20`, white top bar with a yellow/black hazard
stripe, rounded cards, pill buttons, UPPERCASE section labels with a yellow ▲, system
Helvetica/Arial and monospace for numbers. Red and green appear only for errors/Stop and "done".

**Light and dark mode:** follows the device setting by default; the top-bar button cycles
device → light → dark and remembers the choice (`web/src/lib/theme.ts`, dark tokens in the
`:root[data-theme="dark"]` block). Logos are in `web/public/icons/`. Maker-facing wording lives in
`web/src/logic/status.ts` and `web/src/views/maker.ts` (search for `COPY:`).

## Tests
```bash
cd web && npm test                                  # filter + state machine (shared cases)
python -m pytest bridge/tests tools/tests           # bridge loop, mock printer, auto-print, plate check, ingest
PGURL=postgres://postgres@localhost/qp_test supabase/tests/run.sh   # schema, RLS, RPCs (scratch DB!)
```
CI runs all three (`.github/workflows/ci.yml`). The print-time filter cases in
`tests-shared/filter_cases.json` are checked against the SQL, Python and TypeScript versions,
and the request state machine is checked to be identical in all three.

## License
GPL-3.0, see [LICENSE](LICENSE).
