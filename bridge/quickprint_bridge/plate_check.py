"""
Plate-clear detection: "is the P1S build plate clean and empty?"

Every checker returns a PlateVerdict with `confidence` = how sure we are the
plate is CLEAR (0..1). The auto-print gate compares it against the configured
threshold (default 0.90). Anything unexpected returns confidence 0 so the
system FAILS CLOSED and falls back to manual admin approval.

Method A - ReferenceDiffChecker (default, no ML)
    An admin taps "Calibrate empty plate" on the dashboard; the bridge stores
    that snapshot as the reference. Each new snapshot is compared to it inside
    the region of interest (ROI) the admin drew:
      1. convert both to greyscale, crop to ROI, downscale (noise reduction)
      2. brightness check: too dark -> fail closed
      3. lighting normalisation: fit gain/offset so the new image matches the
         reference's overall brightness/contrast (lamps, daylight)
      4. changed-area fraction: share of pixels that differ by > PIXEL_DELTA
      5. structural similarity (SSIM), worst block of an 8x8 grid, so one small object
         isn't averaged away
    Each metric maps to a 0..1 score through a logistic curve centred on its
    threshold; confidence = the lower of the two.

Method B - VisionModelChecker (optional, off by default)
    Sends the ROI crop to a vision model (Claude) with a strict prompt and a
    JSON schema: {"plate_clear": bool, "confidence": float, "reason": str}.
    The API key lives only in the bridge .env (ANTHROPIC_API_KEY).

Method 'reference+vision' runs both and takes the lower confidence.
"""
from __future__ import annotations

import base64
import io
import json
import logging
import math
from dataclasses import dataclass, field
from typing import Optional, Protocol

import numpy as np
from PIL import Image

from .config import AutoPrintConfig

log = logging.getLogger(__name__)

WORK_WIDTH = 192          # analysis resolution (pixels across the ROI)
PIXEL_DELTA = 22          # grey levels: a pixel counts as "changed" above this difference
DEFAULT_ROI = {"x": 0.1, "y": 0.35, "w": 0.8, "h": 0.6}


@dataclass
class PlateVerdict:
    clear: bool                      # confidence >= threshold (set by the caller via decide())
    confidence: float                # 0..1 confidence that the plate is clear
    method: str
    reasons: list[str] = field(default_factory=list)
    metrics: dict[str, float] = field(default_factory=dict)

    def to_json(self) -> dict:
        return {"clear": self.clear, "confidence": round(self.confidence, 3), "method": self.method,
                "reasons": self.reasons, "metrics": {k: round(v, 4) for k, v in self.metrics.items()}}


class PlateChecker(Protocol):
    name: str

    async def check(self, jpeg: bytes, roi: Optional[dict]) -> PlateVerdict: ...


def fail_closed(method: str, reason: str) -> PlateVerdict:
    return PlateVerdict(clear=False, confidence=0.0, method=method, reasons=[reason])


# ---------------------------------------------------------------------------
# image helpers
# ---------------------------------------------------------------------------
def decode_grey(jpeg: bytes) -> np.ndarray:
    img = Image.open(io.BytesIO(jpeg))
    img.load()
    return np.asarray(img.convert("L"), dtype=np.float32)


def crop_roi(grey: np.ndarray, roi: Optional[dict]) -> np.ndarray:
    r = roi or DEFAULT_ROI
    h, w = grey.shape
    x0 = int(max(0.0, min(1.0, r["x"])) * w)
    y0 = int(max(0.0, min(1.0, r["y"])) * h)
    x1 = int(max(0.0, min(1.0, r["x"] + r["w"])) * w)
    y1 = int(max(0.0, min(1.0, r["y"] + r["h"])) * h)
    if x1 - x0 < 16 or y1 - y0 < 16:
        raise ValueError("ROI is too small")
    return grey[y0:y1, x0:x1]


def resize(grey: np.ndarray, width: int = WORK_WIDTH) -> np.ndarray:
    h, w = grey.shape
    height = max(8, int(round(h * width / w)))
    img = Image.fromarray(np.clip(grey, 0, 255).astype(np.uint8)).resize((width, height), Image.BILINEAR)
    return np.asarray(img, dtype=np.float32)


def crop_roi_jpeg(jpeg: bytes, roi: Optional[dict], max_px: int = 768) -> bytes:
    """Colour ROI crop as JPEG (for the vision model)."""
    img = Image.open(io.BytesIO(jpeg)).convert("RGB")
    r = roi or DEFAULT_ROI
    w, h = img.size
    img = img.crop((int(r["x"] * w), int(r["y"] * h), int((r["x"] + r["w"]) * w), int((r["y"] + r["h"]) * h)))
    img.thumbnail((max_px, max_px))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=88)
    return buf.getvalue()


def _box_mean(a: np.ndarray, k: int) -> np.ndarray:
    """Mean over k x k windows (valid region) using an integral image."""
    s = np.pad(a, ((1, 0), (1, 0))).cumsum(0).cumsum(1)
    return (s[k:, k:] - s[:-k, k:] - s[k:, :-k] + s[:-k, :-k]) / (k * k)


def ssim_map(a: np.ndarray, b: np.ndarray, k: int = 7) -> np.ndarray:
    """Structural similarity map (Wang et al. 2004) with a box window."""
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    mu_a, mu_b = _box_mean(a, k), _box_mean(b, k)
    var_a = _box_mean(a * a, k) - mu_a ** 2
    var_b = _box_mean(b * b, k) - mu_b ** 2
    cov = _box_mean(a * b, k) - mu_a * mu_b
    return ((2 * mu_a * mu_b + c1) * (2 * cov + c2)) / ((mu_a ** 2 + mu_b ** 2 + c1) * (var_a + var_b + c2))


def match_lighting(img: np.ndarray, ref: np.ndarray) -> np.ndarray:
    """Robust gain/offset so `img` matches `ref` brightness and contrast.

    Uses medians and inter-quartile ranges instead of means/variances so a
    small object on the plate doesn't skew the correction and hide itself."""
    q1x, medx, q3x = np.percentile(img, [25, 50, 75])
    q1y, medy, q3y = np.percentile(ref, [25, 50, 75])
    iqr_x = q3x - q1x
    gain = float(np.clip((q3y - q1y) / iqr_x, 0.4, 2.5)) if iqr_x > 1e-3 else 1.0
    return (img - medx) * gain + medy


def _logistic(margin: float, softness: float) -> float:
    """margin > 0 means 'looks clear'. Returns 0..1, 0.5 at margin 0."""
    z = max(-30.0, min(30.0, margin / max(softness, 1e-9)))
    return 1.0 / (1.0 + math.exp(-z))


def worst_block(m: np.ndarray, blocks: int = 8) -> float:
    h, w = m.shape
    vals = []
    for i in range(blocks):
        for j in range(blocks):
            blk = m[i * h // blocks:(i + 1) * h // blocks, j * w // blocks:(j + 1) * w // blocks]
            if blk.size:
                vals.append(float(blk.mean()))
    return min(vals) if vals else float(m.mean())


# ---------------------------------------------------------------------------
# Method A
# ---------------------------------------------------------------------------
class ReferenceDiffChecker:
    name = "reference"

    def __init__(self, reference_jpeg: Optional[bytes], cfg: AutoPrintConfig):
        self.reference_jpeg = reference_jpeg
        self.cfg = cfg

    async def check(self, jpeg: bytes, roi: Optional[dict]) -> PlateVerdict:
        try:
            return self.check_sync(jpeg, roi)
        except Exception as e:  # noqa: BLE001 - fail closed on anything
            log.exception("reference check crashed")
            return fail_closed(self.name, f"analysis error: {e}")

    def check_sync(self, jpeg: bytes, roi: Optional[dict]) -> PlateVerdict:
        if not self.reference_jpeg:
            return fail_closed(self.name, "no empty-plate reference: tap 'Calibrate empty plate'")
        ref_full = decode_grey(self.reference_jpeg)
        cur_full = decode_grey(jpeg)
        if cur_full.shape != ref_full.shape:
            cur_full = np.asarray(Image.fromarray(cur_full.astype(np.uint8)).resize(
                (ref_full.shape[1], ref_full.shape[0]), Image.BILINEAR), dtype=np.float32)
        ref = resize(crop_roi(ref_full, roi))
        cur = resize(crop_roi(cur_full, roi))

        brightness = float(cur.mean())
        metrics = {"brightness": brightness}
        if brightness < self.cfg.min_brightness:
            return PlateVerdict(False, 0.0, self.name, [f"too dark (brightness {brightness:.0f})"], metrics)
        if float(cur_full.std()) < 2.0:
            return PlateVerdict(False, 0.0, self.name, ["camera image is blank"], metrics)

        cur_n = match_lighting(cur, ref)
        diff = np.abs(cur_n - ref)
        # light blur on the difference to ignore single-pixel noise
        diff = _box_mean(np.pad(diff, 1, mode="edge"), 3)
        changed = float((diff > PIXEL_DELTA).mean())
        s_map = ssim_map(cur_n, ref)
        ssim_mean = float(s_map.mean())
        ssim_worst = worst_block(s_map)
        metrics.update(changed_fraction=changed, ssim_mean=ssim_mean, ssim_worst_block=ssim_worst)

        c_diff = _logistic(self.cfg.diff_threshold - changed, self.cfg.diff_threshold * 0.25)
        c_ssim = _logistic(ssim_worst - self.cfg.ssim_threshold, 0.025)
        confidence = min(c_diff, c_ssim)
        reasons = []
        if c_diff < 0.5:
            reasons.append(f"{changed:.1%} of the plate area differs from the empty reference")
        if c_ssim < 0.5:
            reasons.append(f"structure differs from reference (SSIM {ssim_worst:.2f})")
        if not reasons:
            reasons.append("matches the empty-plate reference")
        return PlateVerdict(confidence >= 0.5, confidence, self.name, reasons, metrics)


# ---------------------------------------------------------------------------
# Method B
# ---------------------------------------------------------------------------
VISION_PROMPT = """You are a safety check for a 3D printer. The image shows the printer's build plate \
from its built-in camera (cropped to the plate).

Decide whether the build plate is COMPLETELY clear: no printed parts, no leftover filament, \
no purge lines, no tools, no hands, nothing on it. Normal plate texture, reflections and \
markings printed on the plate surface do not count as objects.

If the image is too dark, blurry, obstructed, or you are unsure, answer plate_clear=false.
Return only the JSON object. confidence is your confidence in your answer (0 to 1)."""

VISION_SCHEMA = {
    "type": "object",
    "properties": {
        "plate_clear": {"type": "boolean"},
        "confidence": {"type": "number"},
        "reason": {"type": "string"},
    },
    "required": ["plate_clear", "confidence", "reason"],
    "additionalProperties": False,
}


class VisionModelChecker:
    """Optional Method B. Requires `pip install anthropic` and ANTHROPIC_API_KEY in the bridge env."""
    name = "vision"

    def __init__(self, api_key: Optional[str], model: str = "claude-opus-5-5"):
        self.api_key = api_key
        self.model = model

    async def check(self, jpeg: bytes, roi: Optional[dict]) -> PlateVerdict:
        if not self.api_key:
            return fail_closed(self.name, "vision check enabled but ANTHROPIC_API_KEY is not set")
        try:
            import anthropic
        except ImportError:
            return fail_closed(self.name, "vision check needs `pip install anthropic`")
        try:
            image_b64 = base64.standard_b64encode(crop_roi_jpeg(jpeg, roi)).decode()
            client = anthropic.AsyncAnthropic(api_key=self.api_key, timeout=60.0)
            # Server-side fallback: if the model declines, the API retries on a fallback model.
            resp = await client.beta.messages.create(
                model=self.model,
                max_tokens=1024,
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                output_config={"effort": "low",
                               "format": {"type": "json_schema", "schema": VISION_SCHEMA}},
                messages=[{"role": "user", "content": [
                    {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": image_b64}},
                    {"type": "text", "text": VISION_PROMPT},
                ]}],
            )
            if resp.stop_reason == "refusal":
                return fail_closed(self.name, "vision model declined")
            text = next((b.text for b in resp.content if b.type == "text"), "")
            data = json.loads(text)
            model_conf = float(max(0.0, min(1.0, data["confidence"])))
            # convert "confidence in the answer" into "confidence the plate is clear"
            conf_clear = model_conf if data["plate_clear"] else 1.0 - model_conf
            if not data["plate_clear"]:
                conf_clear = min(conf_clear, 0.2)
            return PlateVerdict(conf_clear >= 0.5, conf_clear, self.name,
                                [str(data.get("reason", ""))[:200]], {"model_confidence": model_conf})
        except Exception as e:  # noqa: BLE001 - fail closed: network, parsing, API errors
            log.warning("vision check failed: %s", e)
            return fail_closed(self.name, f"vision check error: {type(e).__name__}")


class CombinedChecker:
    name = "reference+vision"

    def __init__(self, *checkers: PlateChecker):
        self.checkers = checkers

    async def check(self, jpeg: bytes, roi: Optional[dict]) -> PlateVerdict:
        verdicts = [await c.check(jpeg, roi) for c in self.checkers]
        worst = min(verdicts, key=lambda v: v.confidence)
        metrics: dict[str, float] = {}
        reasons: list[str] = []
        for v in verdicts:
            metrics.update({f"{v.method}.{k}": val for k, val in v.metrics.items()})
            reasons += [f"{v.method}: {r}" for r in v.reasons]
        return PlateVerdict(worst.clear, worst.confidence, self.name, reasons, metrics)


def build_checker(method: str, reference_jpeg: Optional[bytes], cfg: AutoPrintConfig,
                  api_key: Optional[str], vision_model: str) -> PlateChecker:
    ref = ReferenceDiffChecker(reference_jpeg, cfg)
    if method == "reference":
        return ref
    vis = VisionModelChecker(api_key, vision_model)
    if method == "vision":
        return vis
    if method == "reference+vision":
        return CombinedChecker(ref, vis)
    raise ValueError(f"unknown plate check method {method!r}")
