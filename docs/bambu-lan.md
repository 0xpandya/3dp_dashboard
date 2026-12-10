# Bambu Lab LAN control: notes and open questions

The bridge talks to the printers directly on the LAN; nothing goes through Bambu's cloud.
Sources used (December 2026): the [OpenBambuAPI](https://github.com/Doridian/OpenBambuAPI)
documentation (`mqtt.md`, `video.md`), the bambu-printer-manager MQTT reference, the
`bambulabs_api` / ha-bambulab community clients, and Bambu's wiki pages on
[third-party integration](https://wiki.bambulab.com/en/software/third-party-integration) and
[Developer Mode](https://wiki.bambulab.com/en/knowledge-sharing/enable-developer-mode).

## Firmware and authorization
In January 2025 Bambu Lab added "Authorization Control" to printer firmware. Third-party tools
can only control a printer that is in **LAN Only mode with Developer Mode** turned on (Developer
Mode opens MQTT, FTP and the live stream, and Bambu warns it gives full control of the printer
to anything on the network). This has changed before and can change again with any update:

* Test the bridge after every firmware update, and avoid updates right before an event.
* Keep the printers and the bridge on a trusted network segment.

## What the bridge uses

| Feature | How | Status |
|---|---|---|
| Status | MQTT/TLS `:8883`, user `bblp`, password = access code, subscribe `device/<serial>/report`; P1/A1 send partial updates, the bridge merges them | Community-documented. TODO: verify on device |
| Commands | publish `device/<serial>/request`: `pushall`, `stop`, `pause`, `resume`, `project_file` | Community-documented. TODO: verify on device |
| Upload | FTPS with implicit TLS on `:990`, same credentials; data channel reuses the TLS session | TODO: verify on device (some firmware wants `/cache/`) |
| Start print | `project_file` with `param: Metadata/plate_<n>.gcode`, `url` from `sd_url_template` (default `file:///sdcard/<file>`), bed levelling / flow cali / timelapse / AMS from `printers.toml`. Both `bed_levelling` and `bed_leveling` keys are sent because sources disagree | TODO: verify on device |
| Remaining time | `mc_remaining_time` treated as **minutes** | TODO: verify on device |
| Errors | `hms` list + `print_error`; any entry blocks new starts | TODO: verify on device |
| Door | `home_flag` bit 23 (X1 docs); only used if `require_door_closed = true` | Unverified for P1S |
| Camera A1 / A1 mini / P1 | JPEG frames over TLS on `:6000` (80-byte auth packet, 16-byte frame header) | TODO: verify on device |
| Camera RTSPS | `rtsps://bblp:<code>@<ip>:322/streaming/live/1` via ffmpeg | X1 / newer models |

**P1S camera:** the task spec said RTSPS on port 322, but OpenBambuAPI lists the P1 series under
the port-6000 JPEG stream and RTSPS under X1/P2S. `printers.example.toml` therefore defaults the
P1S to `camera = "jpeg6000"`. If your P1S firmware offers RTSPS ("LAN Mode Liveview"), set
`camera = "rtsps"` (needs ffmpeg). Test with:

```bash
python -m quickprint_bridge.auto_print --printer p1s --printers printers.toml   # saves data/dryrun_p1s_*.jpg
```

## First hardware test plan
1. `driver = "bambu"` for one printer, run the bridge with `--dry-run`, check status/temps appear on the dashboard.
2. Request + approve a 10-minute design without `--dry-run`. Watch: upload succeeds, printer starts, progress moves, job ends `done`.
3. Press **Stop print** mid-print: printer stops, request `stopped`.
4. P1S: snapshot shows up, calibrate, run the auto-print dry run CLI with the plate empty and with a part on it.
5. Fix anything marked `TODO: verify on device` and update this table.
