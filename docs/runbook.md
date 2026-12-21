# Event day runbook (for admins)

Keep this open on a phone or print it.

## The day before
- [ ] Printers: firmware **not** updated in the last days (updates can break LAN control). LAN Only + Developer Mode still on, SD card in, access codes unchanged.
- [ ] Filament loaded and enough spares for each printer. Plates clean (wash PEI with soap, dry).
- [ ] Bridge machine on the same Wi-Fi/LAN as the printers, plugged into power, bridge running
      (`journalctl -u quickprint-bridge -f` or `docker logs -f quickprint-bridge` shows `MQTT connected` for each printer).
- [ ] Dashboard → **Printers**: every printer shows **Ready** with a fresh "Last report".
      If the top shows **"Print bridge offline"**, fix that first.
- [ ] Fallback ready ([docs/fallback.md](fallback.md)): Printers page shows `standby <pc> ready`,
      smart plugs ON, one laptop with Bambu Studio connected over LAN, SD card at each printer.
- [ ] Test print one small design per printer end to end (request as a Maker, approve, collect).
- [ ] **Catalog**: set the print-time filter for the event (e.g. ≤ 30 min), check the designs look right.
- [ ] **Settings**: set a fresh event code, per-Maker limit, ntfy topic. Tap **Send test notification**;
      every admin installs the ntfy app and subscribes to the topic.
- [ ] **Requests** page: tap **Sound on** on the phone/tablet that stays at the counter.
- [ ] P1S auto-print (optional): plate empty and clean, event lighting on → **Calibrate empty plate**,
      **Edit plate area** to cover just the build plate, then test: auto-print ON, request a P1S design,
      check it starts; leave a print on the plate, request again, check it does **not** start.

## During the event
- New request → phone buzzes (ntfy) and the dashboard dings. **Look at the printer**, then **Approve**
  and tick *The build plate is clean and empty*. Reject with a short, friendly reason if needed.
- Print finished → hand it over, clear the plate, tap **"I removed the print: mark plate clear"**
  on the Printers page. The next job won't start on that printer until you do (or the P1S camera check passes).
- A job showing **queued** means the bridge didn't start it (printer busy, plate not confirmed, error).
  The reason is shown; fix it and tap **Send again**.
- Too busy? **Settings → Pause all requests** (Makers see the pause message). Tighten the time filter
  in **Catalog** to keep the queue moving.

## When a print fails
1. Tap **Stop print** on the Requests page if it's still running (confirmation required).
   If the bridge is offline, also press stop **on the printer's screen**.
2. The request shows *failed* or *stopped* to the Maker with the reason. Tell them at the counter.
3. Go to the printer: remove the failed print, check the nozzle (no blob), check the plate.
4. Tap **mark plate clear**. After a failure or stop the P1S will **never** auto-print until a person does this.
5. If the same design fails twice, disable it in **Catalog**.
6. Printer shows **Error** / HMS errors: read the message on the printer screen and fix it there.

## How to turn off auto-print
- **One tap, everywhere:** Printers page → top switch **Auto-print (all printers)** → off
  (same switch in Settings). Every request then needs manual approval.
- Just the P1S: Printers → P1S → **Auto-print when plate is clear** → off.
- Why didn't it auto-start? The P1S card shows the last decision, the camera image and every check
  (e.g. "bed is 41°C", "3.2% of the plate area differs", "last job stopped").

## If the bridge goes offline (Pi down)
- With a standby bridge running, it takes over by itself within about 30 s and admins get
  *🔁 Standby print bridge took over*. Carry on as normal; look at the Pi later.
- Without one, the dashboard shows **Print bridge offline**. Nothing starts or stops automatically.
  Approvals, rejections and stops are saved and executed when the bridge returns.
- For anything urgent use the printer's own screen.
- Printers off? Turn them on with their smart plugs: double-click `bridge\windows\printers-on.cmd`
  on the venue PC, or the plug's own app.
- Keep printing without Quick Print: Bambu Studio on a staff laptop on the printers' network
  (LAN), or a microSD card. Steps in [docs/fallback.md](fallback.md).
- Restart: `sudo systemctl restart quickprint-bridge` (or `docker restart quickprint-bridge`).

## After the event
- **Settings → Purge maker data** (removes names and contacts, cancels waiting requests).
- Change the event code. Optionally turn LAN Only mode off again on the printers.
