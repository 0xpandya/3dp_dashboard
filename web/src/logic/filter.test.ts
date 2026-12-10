import { describe, expect, it } from "vitest";
import cases from "../../../tests-shared/filter_cases.json";
import { designVisibility, passesTimeFilter } from "./filter";
import type { Design } from "../types";

describe("passesTimeFilter (shared cases with SQL + Python)", () => {
  for (const [secs, force, min, max, expected] of cases.cases as [number | null, boolean | null, number | null, number | null, boolean][]) {
    it(`${secs}s force=${force} [${min}, ${max}] -> ${expected}`, () => {
      expect(passesTimeFilter(secs, force, min, max)).toBe(expected);
    });
  }
});

describe("designVisibility labels", () => {
  const base: Design = {
    id: 1, slug: "x", name: "X", file_path: "local:x", thumbnail_url: null, print_seconds: 4000,
    filament_grams: 1, printer_model: "A1", plate: 1, enabled: true, force_visible: null, sort_order: 0,
  };
  const s = { min_print_seconds: null, max_print_seconds: 3600 };
  it("hidden by filter", () => expect(designVisibility(base, s)).toBe("hidden-by-filter"));
  it("force allow", () => expect(designVisibility({ ...base, force_visible: true }, s)).toBe("visible"));
  it("force hide", () => expect(designVisibility({ ...base, print_seconds: 60, force_visible: false }, s)).toBe("force-hidden"));
  it("disabled wins", () => expect(designVisibility({ ...base, enabled: false, force_visible: true }, s)).toBe("disabled"));
});
