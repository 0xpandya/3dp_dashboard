"""Tests for tools/ingest_catalog.py using synthetic .gcode.3mf files."""
import io
import json
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ingest_catalog as ic  # noqa: E402

SLICE_INFO = """<?xml version="1.0" encoding="UTF-8"?>
<config><header><header_item key="X-BBL-Client-Type" value="slicer"/></header>
<plate><metadata key="index" value="1"/><metadata key="printer_model_id" value="{mid}"/>
<metadata key="prediction" value="1265"/><metadata key="weight" value="4.21"/>
<filament id="1" type="PLA" color="#FFFFFF" used_m="1.4" used_g="4.21"/></plate></config>"""


def png_bytes() -> bytes:
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (512, 512), (200, 80, 40)).save(buf, "PNG")
    return buf.getvalue()


def make_3mf(path: Path, mid="N1", project_model=None, thumb=True, slice_info=True):
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("Metadata/plate_1.gcode", "G28\n")
        if slice_info:
            z.writestr("Metadata/slice_info.config", SLICE_INFO.format(mid=mid))
        if project_model:
            z.writestr("Metadata/project_settings.config", json.dumps({"printer_model": project_model}))
        if thumb:
            z.writestr("Metadata/plate_1.png", png_bytes())


def test_full_metadata(tmp_path):
    src = tmp_path / "in"; src.mkdir()
    make_3mf(src / "keychain.gcode.3mf", mid="N1", project_model="Bambu Lab A1 mini")
    out = tmp_path / "out"
    assert ic.main([str(src), "--out", str(out)]) == 0
    cat = json.loads((out / "catalog.json").read_text())
    assert cat[0]["printer_model"] == "A1 mini"
    assert cat[0]["model_source"] == "project_settings"
    assert cat[0]["print_seconds"] == 1265
    assert cat[0]["filament_grams"] == 4.21
    assert (out / "thumbnails" / "keychain.webp").exists()
    assert "insert into public.designs" in (out / "catalog_seed.sql").read_text()


def test_model_id_and_filename_fallback(tmp_path):
    src = tmp_path / "in"; src.mkdir()
    make_3mf(src / "spinner.gcode.3mf", mid="C12")                       # slice_info id -> P1S
    make_3mf(src / "A1_stand.gcode.3mf", mid="???", slice_info=True)    # filename -> A1
    make_3mf(src / "mystery.gcode.3mf", mid="???", thumb=False, slice_info=False)  # skipped
    (src / "broken.gcode.3mf").write_bytes(b"not a zip")                 # skipped, no crash
    out = tmp_path / "out"
    assert ic.main([str(src), "--out", str(out)]) == 0
    cat = {d["slug"]: d for d in json.loads((out / "catalog.json").read_text())}
    assert cat["spinner"]["printer_model"] == "P1S"
    assert cat["a1-stand"]["printer_model"] == "A1"
    assert cat["a1-stand"]["model_source"] == "filename"
    assert cat["a1-stand"]["name"] == "Stand"
    assert "mystery" not in cat and "broken" not in cat


def test_filename_prefixes():
    assert ic.model_from_filename("A1mini_keychain.gcode.3mf") == "A1 mini"
    assert ic.model_from_filename("a1-mini_x.gcode.3mf") == "A1 mini"
    assert ic.model_from_filename("P1S_x.gcode.3mf") == "P1S"
    assert ic.model_from_filename("A1_x.gcode.3mf") == "A1"
    assert ic.model_from_filename("keychain.gcode.3mf") is None
