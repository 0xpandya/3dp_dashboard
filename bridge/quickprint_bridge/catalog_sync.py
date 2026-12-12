"""Keep the Designs catalog in step with the Supabase `designs` bucket.

Drop a sliced Bambu Studio file (.gcode.3mf) into the root of the `designs`
bucket, for example from the Supabase dashboard, and the bridge adds it to the
catalog within a minute: it reads print time, filament weight, printer model and
the plate picture from the file, the same way tools/ingest_catalog.py and the
Catalog page do (keep the three in sync).

Catalog designs whose file has gone (deleted from the bucket, or a local: file
missing on the bridge) are switched off so makers can't request them. An admin
can switch them back on in Catalog; the bridge only does this once per run.
"""
from __future__ import annotations

import hashlib
import io
import json
import logging
import re
import zipfile
from dataclasses import dataclass, field
from typing import Optional
from xml.etree import ElementTree as ET

log = logging.getLogger("quickprint.catalog")

SLICED_EXT = (".gcode.3mf", ".3mf")

# Bambu Studio printer_model_id -> model name (same table as tools/ingest_catalog.py)
MODEL_IDS = {"N1": "A1 mini", "N2S": "A1", "C11": "P1P", "C12": "P1S", "BL-P001": "X1C", "BL-P002": "X1",
             "C13": "X1E"}
PREFIXES = [("a1mini", "A1 mini"), ("a1-mini", "A1 mini"), ("a1m", "A1 mini"), ("p1s", "P1S"), ("p1p", "P1P"),
            ("x1c", "X1C"), ("x1e", "X1E"), ("a1", "A1"), ("x1", "X1")]


@dataclass
class SlicedInfo:
    plate: int = 1
    print_seconds: Optional[int] = None
    filament_grams: Optional[float] = None
    printer_model: Optional[str] = None
    filament_type: Optional[str] = None     # "PLA", or "PLA+PETG" for a multi-material print
    filament_color: Optional[str] = None    # "#DDC8F2": the colour used most
    thumbnail_png: Optional[bytes] = None
    problems: list[str] = field(default_factory=list)


def canonical_model(raw: str) -> Optional[str]:
    s = raw.strip().lower().replace("bambu lab", "").replace(" ", "")
    return next((name for p, name in PREFIXES if s == p), None)


def model_from_filename(filename: str) -> Optional[str]:
    n = filename.lower()
    return next((name for p, name in PREFIXES if n.startswith((p + "_", p + "-", p + " "))), None)


def slugify(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return (s or "design")[:80].strip("-") or "design"


def pretty_name(filename: str) -> str:
    stem = re.sub(r"\.gcode\.3mf$|\.3mf$", "", filename, flags=re.I)
    if model_from_filename(stem) and re.search(r"[_\- ]", stem):
        stem = re.split(r"[_\- ]", stem, maxsplit=1)[-1]
    stem = re.sub(r"(?i)[_\- ]*sliced$", "", stem)
    return re.sub(r"[_\-]+", " ", stem).strip().capitalize()[:80] or "Design"


def read_sliced(data: bytes, filename: str) -> SlicedInfo:
    info = SlicedInfo()
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        info.problems.append("not a valid .3mf file")
        return info
    with zf:
        names = set(zf.namelist())
        plates = sorted(int(m.group(1)) for n in names if (m := re.match(r"Metadata/plate_(\d+)\.gcode$", n)))
        if not plates:
            info.problems.append("not sliced: export it from Bambu Studio with File > Export > Export sliced file")
            return info
        info.plate = plates[0]
        if "Metadata/slice_info.config" in names:
            try:
                root = ET.fromstring(zf.read("Metadata/slice_info.config"))
                chosen = None
                for p in root.findall("plate"):
                    meta = {m.get("key"): m.get("value") for m in p.findall("metadata")}
                    if chosen is None or str(meta.get("index")) == str(info.plate):
                        chosen = (p, meta)
                        if str(meta.get("index")) == str(info.plate):
                            break
                if chosen:
                    p, meta = chosen
                    if meta.get("prediction"):
                        info.print_seconds = int(float(meta["prediction"]))
                    if meta.get("weight"):
                        info.filament_grams = round(float(meta["weight"]), 2)
                    else:
                        g = sum(float(f.get("used_g", 0) or 0) for f in p.findall("filament"))
                        info.filament_grams = round(g, 2) if g > 0 else None
                    info.printer_model = MODEL_IDS.get(meta.get("printer_model_id") or "")
                    info.filament_type, info.filament_color = filament_of(p.findall("filament"))
            except (ET.ParseError, ValueError):
                pass
        if "Metadata/project_settings.config" in names:
            try:
                raw = json.loads(zf.read("Metadata/project_settings.config")).get("printer_model") or ""
                info.printer_model = canonical_model(raw) or info.printer_model
            except (ValueError, UnicodeDecodeError, AttributeError):
                pass
        info.printer_model = info.printer_model or model_from_filename(filename)
        if not info.printer_model:
            info.problems.append("printer model unknown: rename it like A1_name.gcode.3mf")
        thumb = f"Metadata/plate_{info.plate}.png"
        if thumb not in names:
            thumb = next((n for n in sorted(names) if re.match(r"Metadata/plate_\d+\.png$", n)), "")
        if thumb:
            info.thumbnail_png = zf.read(thumb)
    return info


def filament_of(filaments) -> tuple[Optional[str], Optional[str]]:
    """slice_info <filament type="PLA" color="#DDC8F2" used_g="5.1"/> -> ("PLA", "#DDC8F2")."""
    used = []
    for f in filaments:
        try:
            g = float(f.get("used_g") or 0)
        except ValueError:
            g = 0.0
        used.append((g, (f.get("type") or "").strip(), (f.get("color") or "").strip()))
    if any(g > 0 for g, _, _ in used):
        used = [u for u in used if u[0] > 0]
    used.sort(key=lambda u: -u[0])
    types = list(dict.fromkeys(t for _, t, _ in used if t))
    color = next((c.upper()[:7] for _, _, c in used if re.match(r"^#[0-9A-Fa-f]{6}", c)), None)
    return ("+".join(types)[:40] or None), color


def to_webp(png: bytes, px: int = 512) -> Optional[bytes]:
    try:
        from PIL import Image
        img = Image.open(io.BytesIO(png)).convert("RGBA")
        img.thumbnail((px, px))
        out = io.BytesIO()
        img.save(out, "WEBP", quality=82, method=6)
        return out.getvalue()
    except Exception as e:  # noqa: BLE001 - a bad picture never blocks the design
        log.warning("thumbnail failed: %s", e)
        return None


def unique_slug(base: str, taken: set[str]) -> str:
    slug, n = base, 2
    while slug in taken:
        suffix = f"-{n}"
        slug = base[: 80 - len(suffix)] + suffix
        n += 1
    return slug


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
