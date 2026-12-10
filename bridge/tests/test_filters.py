import json
from pathlib import Path

import pytest

from quickprint_bridge.filters import design_visible, passes_time_filter

CASES = json.loads((Path(__file__).resolve().parents[2] / "tests-shared" / "filter_cases.json").read_text())["cases"]


@pytest.mark.parametrize("secs,force,lo,hi,expected", CASES)
def test_shared_cases(secs, force, lo, hi, expected):
    assert passes_time_filter(secs, force, lo, hi) is expected


def test_disabled_design_hidden_even_if_forced():
    assert not design_visible({"enabled": False, "print_seconds": 60, "force_visible": True}, {})


def test_design_visible_uses_settings():
    d = {"enabled": True, "print_seconds": 4000, "force_visible": None}
    assert design_visible(d, {"max_print_seconds": 3600}) is False
    assert design_visible(d, {"max_print_seconds": 7200}) is True
