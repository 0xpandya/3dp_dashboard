# Plate-check test fixtures

`tests/test_plate_check.py` generates **synthetic** camera images on the fly
(`quickprint_bridge.mock_printer.render_plate_image`): an empty plate, a plate
with a printed part, a hand reaching in, and a very dark frame.

## Adding real images from your P1S (recommended before the event)

1. Put the P1S in its normal event lighting.
2. With the plate clean and empty, save a snapshot as the reference:
   `real/<setup-name>/reference.jpg`
   (the dashboard's "Calibrate empty plate" button saves the same image to
   `DATA_DIR/reference/p1s.jpg` on the bridge; you can copy that).
3. Save more snapshots into:
   - `real/<setup-name>/clear/`      plate empty (different times of day, lamp on/off)
   - `real/<setup-name>/not_clear/`  a finished print, a purge line, a small coin-sized part,
                                     a hand, a scraper left on the plate
4. Optional: `real/<setup-name>/roi.json` with the ROI you drew in the dashboard,
   e.g. `{"x": 0.1, "y": 0.35, "w": 0.8, "h": 0.6}`.
5. Run `pytest tests/test_plate_check.py -k real -v`.

Every `clear/` image must score ≥ the confidence threshold (0.90) and every
`not_clear/` image must score below it. If a `not_clear` image passes, lower
`diff_threshold` or raise `ssim_threshold` under `[printers.p1s.auto_print]` in
printers.toml; if a `clear` image fails, do the opposite or re-calibrate.

You can also try single images without pytest:

    python -m quickprint_bridge.auto_print --reference real/x/reference.jpg --image real/x/clear/*.jpg
