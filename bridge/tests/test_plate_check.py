"""Plate-clear decision logic (Method A) on synthetic and (optionally) real images."""
import asyncio
import io
import json
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

from quickprint_bridge.config import AutoPrintConfig
from quickprint_bridge.mock_printer import render_plate_image as render
from quickprint_bridge.plate_check import (CombinedChecker, ReferenceDiffChecker, VisionModelChecker,
                                           build_checker)

THRESHOLD = AutoPrintConfig().confidence_threshold
REF = render(False, seed=1)


def check(img, ref=REF, roi=None, cfg=None):
    return asyncio.run(ReferenceDiffChecker(ref, cfg or AutoPrintConfig()).check(img, roi))


def small_part(seed: int) -> bytes:
    im = Image.open(io.BytesIO(render(False, seed=seed)))
    ImageDraw.Draw(im).rectangle([300, 330, 330, 345], fill=(240, 240, 240))   # ~ a 12 mm white tag
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=85)
    return buf.getvalue()


@pytest.mark.parametrize("seed,brightness", [(2, 1.0), (3, 0.8), (4, 1.15), (9, 1.0)])
def test_empty_plate_passes_with_lighting_changes(seed, brightness):
    v = check(render(False, seed=seed, brightness=brightness))
    assert v.confidence >= THRESHOLD, v


def test_printed_part_blocks():
    v = check(render(True, seed=5))
    assert v.confidence < 0.1 and not v.clear


def test_small_part_blocks():
    assert check(small_part(8)).confidence < THRESHOLD


def test_hand_blocks():
    assert check(render(False, seed=6, hand=True)).confidence < THRESHOLD


def test_too_dark_fails_closed():
    v = check(render(False, seed=7, brightness=0.2))
    assert v.confidence == 0 and "dark" in v.reasons[0]


def test_no_reference_fails_closed():
    v = check(render(False, seed=2), ref=None)
    assert v.confidence == 0 and "Calibrate" in v.reasons[0]


def test_garbage_image_fails_closed():
    v = check(b"not a jpeg")
    assert v.confidence == 0 and "error" in v.reasons[0]


def test_tiny_roi_fails_closed():
    v = check(render(False, seed=2), roi={"x": 0.5, "y": 0.5, "w": 0.001, "h": 0.001})
    assert v.confidence == 0


def test_roi_excludes_object_outside_it():
    # object drawn in the lower middle; ROI covering only the top strip of the plate ignores it
    roi = {"x": 0.15, "y": 0.31, "w": 0.7, "h": 0.12}
    assert check(render(True, seed=5), roi=roi).confidence >= THRESHOLD


def test_vision_without_key_fails_closed():
    v = asyncio.run(VisionModelChecker(None).check(REF, None))
    assert v.confidence == 0


def test_combined_takes_lowest():
    combo = build_checker("reference+vision", REF, AutoPrintConfig(), None, "x")
    assert isinstance(combo, CombinedChecker)
    v = asyncio.run(combo.check(render(False, seed=2), None))
    assert v.confidence == 0     # vision part has no key -> whole check fails closed


# --- real images (see tests/fixtures/README.md) ------------------------------
REAL = Path(__file__).parent / "fixtures" / "real"
REAL_CASES = []
for setup in sorted(p for p in REAL.iterdir() if p.is_dir()) if REAL.exists() else []:
    ref = setup / "reference.jpg"
    if not ref.exists():
        continue
    roi = json.loads((setup / "roi.json").read_text()) if (setup / "roi.json").exists() else None
    for label in ("clear", "not_clear"):
        for img in sorted((setup / label).glob("*.jp*g")) if (setup / label).exists() else []:
            REAL_CASES.append(pytest.param(ref, img, roi, label == "clear", id=f"real-{setup.name}-{label}-{img.name}"))


@pytest.mark.skipif(not REAL_CASES, reason="no real fixtures added yet")
@pytest.mark.parametrize("ref,img,roi,expect_clear", REAL_CASES)
def test_real_images(ref, img, roi, expect_clear):
    v = check(img.read_bytes(), ref=ref.read_bytes(), roi=roi)
    assert (v.confidence >= THRESHOLD) == expect_clear, v.to_json()
