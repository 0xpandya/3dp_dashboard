// Print-time filter. Mirrors public.design_passes_time_filter (SQL) and
// bridge/quickprint_bridge/filters.py. All three share tests-shared/filter_cases.json.
import type { Design, EventSettings } from "../types";

export function passesTimeFilter(
  printSeconds: number | null,
  forceVisible: boolean | null,
  min: number | null,
  max: number | null,
): boolean {
  if (forceVisible === false) return false;
  if (forceVisible === true) return true;
  if (min == null && max == null) return true;
  if (printSeconds == null) return false; // unknown time hidden while a filter is active
  if (min != null && printSeconds < min) return false;
  if (max != null && printSeconds > max) return false;
  return true;
}

export type Visibility = "visible" | "disabled" | "hidden-by-filter" | "force-hidden";

/** Why is (or isn't) a design shown to Makers? Used for the admin catalog labels. */
export function designVisibility(d: Design, s: Pick<EventSettings, "min_print_seconds" | "max_print_seconds">): Visibility {
  if (!d.enabled) return "disabled";
  if (d.force_visible === false) return "force-hidden";
  return passesTimeFilter(d.print_seconds, d.force_visible, s.min_print_seconds, s.max_print_seconds)
    ? "visible"
    : "hidden-by-filter";
}

export const TIME_PRESETS: { label: string; max: number | null }[] = [
  { label: "≤ 30 min", max: 30 * 60 },
  { label: "≤ 1 h", max: 60 * 60 },
  { label: "≤ 2 h", max: 2 * 60 * 60 },
  { label: "No limit", max: null },
];
