#!/usr/bin/env python3
"""
Quick Print catalog ingester.

Reads a folder of Bambu Studio sliced files (*.gcode.3mf) and produces:
  * catalog.json                 - one entry per design (always)
  * catalog_seed.sql             - INSERT ... ON CONFLICT statements for Supabase (always)
  * thumbnails/<slug>.webp       - plate thumbnails resized to WebP (always)
  * optional: uploads thumbnails (+ optionally the .3mf files) to Supabase Storage
    and upserts the `designs` table directly (--upload).

For each file it extracts:
  * print time prediction (seconds) and filament weight (grams) from
    Metadata/slice_info.config
  * printer model from Metadata/project_settings.config ("printer_model"),
    else from slice_info's printer_model_id, else from the FILENAME CONVENTION:

        <MODEL>_<anything>.gcode.3mf     e.g.  A1mini_keychain.gcode.3mf
                                               A1_phone_stand.gcode.3mf
                                               P1S_spinner.gcode.3mf

    Accepted prefixes (case-insensitive): A1mini, A1-mini, A1M, A1, P1S, P1P, X1C, X1, X1E.
  * the plate thumbnail from Metadata/plate_<n>.png

It is defensive: a bad or incomplete file logs a warning and is skipped or
ingested with nulls; it never stops the whole run.

Usage:
  python tools/ingest_catalog.py ./sliced --out ./catalog_out
  python tools/ingest_catalog.py ./sliced --out ./catalog_out --upload \
        --supabase-url https://xyz.supabase.co --service-key "$SUPABASE_SERVICE_ROLE_KEY" \
        [--files-to-storage]

Without --files-to-storage the design's file_path is 'local:<filename>' and the
bridge reads it from its CATALOG_DIR (point CATALOG_DIR at the same folder).
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import logging
import os
import re
import sys
import zipfile
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Optional
from xml.etree import ElementTree as ET

log = logging.getLogger("ingest")

# Bambu Studio internal printer model ids (slice_info.config -> printer_model_id).
# TODO: verify on device / newer Bambu Studio versions; add new printers here.
MODEL_IDS: dict[str, str] = {
    "N1": "A1 mini",
    "N2S": "A1",
    "C11": "P1P",
    "C12": "P1S",
    "BL-P001": "X1C",
    "BL-P002": "X1",
    "C13": "X1E",
}

# Filename prefix -> canonical model name (longest prefixes first).
FILENAME_PREFIXES: list[tuple[str, str]] = [
    ("a1mini", "A1 mini"), ("a1-mini", "A1 mini"), ("a1m", "A1 mini"),
    ("p1s", "P1S"), ("p1p", "P1P"), ("x1c", "X1C"), ("x1e", "X1E"),
    ("a1", "A1"), ("x1", "X1"),
]


@dataclass
class Design:
    slug: str
    name: str
    source_file: str
    file_path: str
    file_sha256: str
    printer_model: Optional[str]
    print_seconds: Optional[int]
    filament_grams: Optional[float]
    plate: int = 1
    thumbnail_url: Optional[str] = None
    model_source: str = "unknown"          # project_settings | slice_info | filename | unknown
    warnings: list[str] = field(default_factory=list)


def canonical_model(raw: str) -> Optional[str]:
    """'Bambu Lab A1 mini' -> 'A1 mini'; 'Bambu Lab P1S' -> 'P1S'."""
    s = raw.strip().lower().replace("bambu lab", "").strip()
    s = s.replace(" ", "")
    for prefix, name in FILENAME_PREFIXES:
        if s == prefix:
            return name
    return None


def model_from_filename(filename: str) -> Optional[str]:
    base = filename.lower()
    for prefix, name in FILENAME_PREFIXES:
        if base.startswith(prefix + "_") or base.startswith(prefix + "-") or base.startswith(prefix + " "):
            return name
    return None


def slugify(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return (s or "design")[:80]


def pretty_name(filename: str) -> str:
    stem = re.sub(r"\.gcode\.3mf$|\.3mf$", "", filename, flags=re.I)
    if model_from_filename(stem):
        stem = re.split(r"[_\- ]", stem, maxsplit=1)[-1] if re.search(r"[_\- ]", stem) else stem
    return re.sub(r"[_\-]+", " ", stem).strip().capitalize()[:80] or "Design"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_slice_info(xml_bytes: bytes, plate: int) -> dict[str, Any]:
    """Return {'prediction': int|None, 'weight': float|None, 'printer_model_id': str|None}."""
    out: dict[str, Any] = {"prediction": None, "weight": None, "printer_model_id": None}
    root = ET.fromstring(xml_bytes)
    plates = root.findall("plate")
    chosen = None
    for p in plates:
        meta = {m.get("key"): m.get("value") for m in p.findall("metadata")}
        if str(meta.get("index", "1")) == str(plate):
            chosen = (p, meta)
            break
    if chosen is None and plates:
        p = plates[0]
        chosen = (p, {m.get("key"): m.get("value") for m in p.findall("metadata")})
    if chosen is None:
        return out
    p, meta = chosen
    if meta.get("prediction"):
        out["prediction"] = int(float(meta["prediction"]))
    if meta.get("weight"):
        out["weight"] = round(float(meta["weight"]), 2)
    else:
        # fall back to summing per-filament usage
        grams = [float(f.get("used_g", 0) or 0) for f in p.findall("filament")]
        if grams and sum(grams) > 0:
            out["weight"] = round(sum(grams), 2)
    out["printer_model_id"] = meta.get("printer_model_id")
    return out


def read_design(path: Path, thumbs_dir: Path, thumb_url_prefix: str, thumb_px: int,
                files_to_storage: bool) -> Optional[Design]:
    filename = path.name
    slug = slugify(re.sub(r"\.gcode\.3mf$|\.3mf$", "", filename, flags=re.I))
    d = Design(
        slug=slug, name=pretty_name(filename), source_file=str(path),
        file_path=(f"storage:{slug}.gcode.3mf" if files_to_storage else f"local:{filename}"),
        file_sha256=sha256_file(path), printer_model=None, print_seconds=None, filament_grams=None,
    )
    try:
        zf = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError) as e:
        log.warning("%s: not a valid 3MF/zip (%s) - skipped", filename, e)
        return None

    with zf:
        names = set(zf.namelist())
        # Which plate is sliced? Pick the first Metadata/plate_N.gcode present.
        plates = sorted(int(m.group(1)) for n in names if (m := re.match(r"Metadata/plate_(\d+)\.gcode$", n)))
        if not plates:
            d.warnings.append("no Metadata/plate_N.gcode found - is this file sliced? (export 'Sliced file')")
        else:
            d.plate = plates[0]
            if len(plates) > 1:
                d.warnings.append(f"multiple sliced plates {plates}; using plate {d.plate}")

        # --- slice info
        if "Metadata/slice_info.config" in names:
            try:
                info = parse_slice_info(zf.read("Metadata/slice_info.config"), d.plate)
                d.print_seconds = info["prediction"]
                d.filament_grams = info["weight"]
                if info["printer_model_id"] and info["printer_model_id"] in MODEL_IDS:
                    d.printer_model = MODEL_IDS[info["printer_model_id"]]
                    d.model_source = "slice_info"
                elif info["printer_model_id"]:
                    d.warnings.append(f"unknown printer_model_id {info['printer_model_id']!r}")
            except ET.ParseError as e:
                d.warnings.append(f"slice_info.config unreadable: {e}")
        else:
            d.warnings.append("missing Metadata/slice_info.config")

        # --- project settings (more readable model name)
        if "Metadata/project_settings.config" in names:
            try:
                ps = json.loads(zf.read("Metadata/project_settings.config"))
                raw = ps.get("printer_model") or ""
                m = canonical_model(raw) if raw else None
                if m:
                    d.printer_model, d.model_source = m, "project_settings"
            except (json.JSONDecodeError, UnicodeDecodeError) as e:
                d.warnings.append(f"project_settings.config unreadable: {e}")

        if not d.printer_model:
            m = model_from_filename(filename)
            if m:
                d.printer_model, d.model_source = m, "filename"
            else:
                d.warnings.append("printer model unknown: rename to e.g. A1mini_<name>.gcode.3mf")

        if d.print_seconds is None:
            d.warnings.append("no print time prediction: it will be hidden whenever a time filter is on")
        if d.filament_grams is None:
            d.warnings.append("no filament weight")

        # --- thumbnail
        thumb_name = f"Metadata/plate_{d.plate}.png"
        if thumb_name not in names:
            thumb_name = next((n for n in sorted(names) if re.match(r"Metadata/plate_\d+\.png$", n)), "")
        if thumb_name:
            try:
                from PIL import Image  # imported lazily so --help works without Pillow
                img = Image.open(io.BytesIO(zf.read(thumb_name))).convert("RGBA")
                img.thumbnail((thumb_px, thumb_px))
                thumbs_dir.mkdir(parents=True, exist_ok=True)
                out = thumbs_dir / f"{slug}.webp"
                img.save(out, "WEBP", quality=82, method=6)
                d.thumbnail_url = f"{thumb_url_prefix.rstrip('/')}/{slug}.webp" if thumb_url_prefix else f"{slug}.webp"
            except Exception as e:  # noqa: BLE001 - never crash on one bad image
                d.warnings.append(f"thumbnail failed: {e}")
        else:
            d.warnings.append("no plate thumbnail")

    for w in d.warnings:
        log.warning("%s: %s", filename, w)
    return d


def sql_literal(v: Any) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v)
    return "'" + str(v).replace("'", "''") + "'"


def to_sql(designs: list[Design]) -> str:
    lines = ["-- Generated by tools/ingest_catalog.py. Run in the Supabase SQL editor.",
             "insert into public.designs (slug, name, file_path, file_sha256, thumbnail_url,",
             "  print_seconds, filament_grams, printer_model, plate) values"]
    rows = []
    for d in designs:
        rows.append("  (" + ", ".join(sql_literal(v) for v in (
            d.slug, d.name, d.file_path, d.file_sha256, d.thumbnail_url,
            d.print_seconds, d.filament_grams, d.printer_model, d.plate)) + ")")
    lines.append(",\n".join(rows))
    lines.append("on conflict (slug) do update set name = excluded.name, file_path = excluded.file_path,")
    lines.append("  file_sha256 = excluded.file_sha256, thumbnail_url = excluded.thumbnail_url,")
    lines.append("  print_seconds = excluded.print_seconds, filament_grams = excluded.filament_grams,")
    lines.append("  printer_model = excluded.printer_model, plate = excluded.plate;")
    return "\n".join(lines) + "\n"


def upload(designs: list[Design], thumbs_dir: Path, url: str, key: str, files_to_storage: bool) -> None:
    import httpx
    headers = {"apikey": key, "Authorization": f"Bearer {key}"}
    base = url.rstrip("/")
    with httpx.Client(timeout=120, headers=headers) as c:
        for d in designs:
            try:
                thumb = thumbs_dir / f"{d.slug}.webp"
                if thumb.exists():
                    r = c.post(f"{base}/storage/v1/object/thumbnails/{d.slug}.webp",
                               content=thumb.read_bytes(),
                               headers={"Content-Type": "image/webp", "x-upsert": "true"})
                    r.raise_for_status()
                    d.thumbnail_url = f"{base}/storage/v1/object/public/thumbnails/{d.slug}.webp"
                if files_to_storage:
                    r = c.post(f"{base}/storage/v1/object/designs/{d.slug}.gcode.3mf",
                               content=Path(d.source_file).read_bytes(),
                               headers={"Content-Type": "application/octet-stream", "x-upsert": "true"})
                    r.raise_for_status()
                row = {k: getattr(d, k) for k in ("slug", "name", "file_path", "file_sha256", "thumbnail_url",
                                                   "print_seconds", "filament_grams", "printer_model", "plate")}
                r = c.post(f"{base}/rest/v1/designs?on_conflict=slug", json=row,
                           headers={"Prefer": "resolution=merge-duplicates,return=minimal"})
                r.raise_for_status()
                log.info("uploaded %s", d.slug)
            except Exception as e:  # noqa: BLE001
                log.error("%s: upload failed: %s", d.slug, e)


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("folder", type=Path, help="folder containing *.gcode.3mf files")
    ap.add_argument("--out", type=Path, default=Path("catalog_out"))
    ap.add_argument("--thumb-px", type=int, default=480)
    ap.add_argument("--thumb-url-prefix", default="", help="URL prefix for thumbnails when not uploading")
    ap.add_argument("--upload", action="store_true", help="upload to Supabase and upsert designs")
    ap.add_argument("--files-to-storage", action="store_true",
                    help="also upload .3mf files to the private 'designs' bucket (else bridge keeps them locally)")
    ap.add_argument("--supabase-url", default=os.environ.get("SUPABASE_URL"))
    ap.add_argument("--service-key", default=os.environ.get("SUPABASE_SERVICE_ROLE_KEY"))
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(levelname)s %(message)s")

    if not args.folder.is_dir():
        log.error("%s is not a folder", args.folder)
        return 2
    files = sorted(p for p in args.folder.iterdir() if p.name.lower().endswith(".3mf"))
    if not files:
        log.error("no .3mf files in %s", args.folder)
        return 1
    thumbs = args.out / "thumbnails"
    designs: list[Design] = []
    seen: set[str] = set()
    for f in files:
        try:
            d = read_design(f, thumbs, args.thumb_url_prefix, args.thumb_px, args.files_to_storage)
        except Exception as e:  # noqa: BLE001 - never crash on one bad file
            log.warning("%s: unexpected error %s - skipped", f.name, e)
            continue
        if d is None:
            continue
        if d.slug in seen:
            log.warning("%s: duplicate slug %s - skipped", f.name, d.slug)
            continue
        if not d.printer_model:
            log.warning("%s: skipped because printer model is unknown", f.name)
            continue
        seen.add(d.slug)
        designs.append(d)

    args.out.mkdir(parents=True, exist_ok=True)
    if args.upload:
        if not (args.supabase_url and args.service_key):
            log.error("--upload needs --supabase-url and --service-key (or env vars)")
            return 2
        upload(designs, thumbs, args.supabase_url, args.service_key, args.files_to_storage)
    (args.out / "catalog.json").write_text(json.dumps([asdict(d) for d in designs], indent=2))
    if designs:
        (args.out / "catalog_seed.sql").write_text(to_sql(designs))
    log.info("ingested %d of %d files -> %s", len(designs), len(files), args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
