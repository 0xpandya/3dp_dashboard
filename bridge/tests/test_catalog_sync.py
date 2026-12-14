"""Designs bucket -> catalog sync."""
import asyncio
import io
import zipfile

from PIL import Image

from quickprint_bridge import catalog_sync

from .test_bambuddy import FakeBambuddy, make_bridge


def sliced_3mf(model_id="N2S", project_model="Bambu Lab A1", sliced=True, prediction=1110, weight=5.2) -> bytes:
    buf = io.BytesIO()
    png = io.BytesIO()
    Image.new("RGB", (64, 64), "yellow").save(png, "PNG")
    with zipfile.ZipFile(buf, "w") as z:
        if sliced:
            z.writestr("Metadata/plate_1.gcode", "G28\n")
        z.writestr("Metadata/slice_info.config",
                   f'<config><plate><metadata key="index" value="1"/><metadata key="prediction" value="{prediction}"/>'
                   f'<metadata key="weight" value="{weight}"/><metadata key="printer_model_id" value="{model_id}"/>'
                   '<filament id="1" type="PLA" color="#ddc8f2" used_g="5.2"/><filament id="2" type="PETG" color="#000000" used_g="0"/>'
                   '</plate></config>')
        if project_model is not None:
            z.writestr("Metadata/project_settings.config", f'{{"printer_model": "{project_model}"}}')
        z.writestr("Metadata/plate_1.png", png.getvalue())
    return buf.getvalue()


def test_read_sliced_and_names():
    info = catalog_sync.read_sliced(sliced_3mf(project_model=None, model_id="N1"), "x.gcode.3mf")
    assert (info.printer_model, info.print_seconds, info.filament_grams, info.plate) == ("A1 mini", 1110, 5.2, 1)
    assert info.thumbnail_png and not info.problems
    assert (info.filament_type, info.filament_color) == ("PLA", "#DDC8F2")
    assert catalog_sync.read_sliced(sliced_3mf(sliced=False), "x.3mf").problems
    assert catalog_sync.read_sliced(b"nope", "x.3mf").problems
    assert catalog_sync.pretty_name("knurled-fidget-ring-20mm-sliced.gcode.3mf") == "Knurled fidget ring 20mm"
    assert catalog_sync.pretty_name("A1mini_name_tag.gcode.3mf") == "Name tag"
    assert catalog_sync.unique_slug("ring", {"ring", "ring-2"}) == "ring-3"


def test_bucket_files_become_designs_and_missing_ones_switch_off(tmp_path):
    async def go():
        b, db, d = make_bridge(tmp_path, FakeBambuddy())
        db.storage["designs/update-carabiner-clasp.gcode.3mf"] = sliced_3mf()
        db.storage["designs/notes.txt"] = b"hi"
        db.storage["designs/unsliced.3mf"] = sliced_3mf(sliced=False)
        db.storage["designs/uploads/u1/abc-robot.gcode"] = b"G28"         # a maker upload: never listed
        gone = db.add("designs", slug="old", name="Old", file_path="storage:old.gcode.3mf", source="catalog",
                      enabled=True, printer_model="A1")
        demo = db.add("designs", slug="demo", name="Demo", file_path="local:demo/x.gcode.3mf", source="catalog",
                      enabled=True, printer_model="X1E")
        await b.sync_catalog(force=True)

        added = [r for r in db.tables["designs"] if r["file_path"] == "storage:update-carabiner-clasp.gcode.3mf"]
        assert len(added) == 1
        a = added[0]
        assert (a["name"], a["slug"], a["printer_model"], a["print_seconds"], a["source"], a["enabled"]) == \
            ("Update carabiner clasp", "update-carabiner-clasp", "A1", 1110, "catalog", True)
        assert (a["filament_type"], a["filament_color"]) == ("PLA", "#DDC8F2")
        assert a["thumbnail_url"].endswith("/thumbnails/update-carabiner-clasp.webp")
        assert "thumbnails/update-carabiner-clasp.webp" in db.storage
        assert not any(r["file_path"].endswith(("unsliced.3mf", "notes.txt")) for r in db.tables["designs"])
        assert any(r["action"] == "catalog.file_skipped" for r in db.tables["audit_log"])
        assert gone["enabled"] is False and demo["enabled"] is False
        assert d["enabled"] is True                       # the upload design is untouched

        # second pass: nothing new, admin's re-enable sticks for this run
        gone["enabled"] = True
        n = len(db.tables["designs"])
        await b.sync_catalog(force=True)
        assert len(db.tables["designs"]) == n and gone["enabled"] is True
        for c in b.clients.values():
            await c.close()
    asyncio.run(go())


def test_loaded_filaments_from_reports():
    from quickprint_bridge.printer_base import loaded_filaments
    from quickprint_bridge.bambuddy import merge_state
    # Bambuddy status (as on Tai Lung: PETG silver on the external spool, no AMS)
    st = merge_state({"connected": True, "state": "IDLE", "ams": [],
                      "vt_tray": [{"id": 254, "tray_type": "PETG", "tray_color": "A4AAACFF"}]}, None)
    assert st.loaded_filaments == [{"slot": "Ext", "type": "PETG", "color": "#A4AAAC"}]
    # printer MQTT report: nested ams, dict vt_tray, empty slot skipped
    got = loaded_filaments({"ams": [{"id": "0", "tray": [{"id": "0", "tray_type": "PLA", "tray_color": "FFFFFFFF"},
                                                          {"id": "1"}]}]},
                           {"tray_type": "", "tray_color": "00000000"})
    assert got == [{"slot": "A1", "type": "PLA", "color": "#FFFFFF"}]


def test_replaced_storage_file_is_downloaded_again(tmp_path):
    import hashlib
    async def go():
        b, db, d = make_bridge(tmp_path, FakeBambuddy())
        new = b"new sliced file"
        db.storage["designs/ring.gcode.3mf"] = new
        design = {"file_path": "storage:ring.gcode.3mf", "file_sha256": hashlib.sha256(new).hexdigest(), "printer_model": "A1"}
        cache = b.resolve_file(design)
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_bytes(b"old cached copy")
        path = await b.fetch_file(design)
        assert path.read_bytes() == new
        for c in b.clients.values():
            await c.close()
    asyncio.run(go())
