"""
Print-time filter. Mirrors `public.design_passes_time_filter` (SQL) and
web/src/logic/filter.ts. Keep all three identical; each has unit tests.
"""
from __future__ import annotations

from typing import Optional


def passes_time_filter(print_seconds: Optional[int], force_visible: Optional[bool],
                       min_seconds: Optional[int], max_seconds: Optional[int]) -> bool:
    if force_visible is False:
        return False
    if force_visible is True:
        return True
    if min_seconds is None and max_seconds is None:
        return True
    if print_seconds is None:
        return False  # unknown time is hidden while a filter is active
    if min_seconds is not None and print_seconds < min_seconds:
        return False
    if max_seconds is not None and print_seconds > max_seconds:
        return False
    return True


def design_visible(design: dict, settings: dict) -> bool:
    """`design` and `settings` are rows as returned by Supabase."""
    return bool(design.get("enabled", True)) and passes_time_filter(
        design.get("print_seconds"), design.get("force_visible"),
        settings.get("min_print_seconds"), settings.get("max_print_seconds"))
