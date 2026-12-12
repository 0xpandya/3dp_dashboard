import { describe, expect, it } from "vitest";
import type { Design } from "../types";
import { colorName, fmtWish, parseWish, recommend, versionsOf } from "./filament";

const d = (id: number, type: string | null, color: string | null, variant_of: number | null = null) =>
  ({ id, name: "Clasp", filament_type: type, filament_color: color, variant_of } as unknown as Design);

describe("filament", () => {
  it("names colours", () => {
    expect(colorName("#A4AAAC")).toBe("Silver");
    expect(colorName("#DDC8F2")).toBe("Lilac");
    expect(colorName(null)).toBe("");
  });
  it("parses and formats wishes", () => {
    expect(parseWish("PETG · #a4aaac")).toMatchObject({ type: "PETG", color: "#A4AAAC", any: false });
    expect(parseWish("Any")?.any).toBe(true);
    expect(parseWish("  ")).toBeNull();
    expect(fmtWish("PETG · #A4AAAC")).toBe("PETG · Silver");
    expect(fmtWish("glow in the dark please")).toBe("glow in the dark please");
  });
  it("recommends the version that matches the loaded spool", () => {
    const all = [d(1, "PLA", "#DDC8F2"), d(2, "PETG", "#A4AAAC", 1), d(3, "PLA", "#FFFFFF", 9)];
    const versions = versionsOf(all[1], all);
    expect(versions.map((v) => v.id)).toEqual([1, 2]);
    const tai = [{ slot: "Ext", type: "PETG", color: "#A4AAAC" }];
    expect(recommend(versions, tai, "PLA · #DDC8F2").pick?.design.id).toBe(2);   // loaded beats the wish
    const r = recommend(versions, [{ slot: "A1", type: "ABS", color: "#000000" }], null);
    expect(r.reason).toMatch(/No version matches/);
    expect(recommend(versions, [], "PETG").pick?.design.id).toBe(2);              // unknown: follow the wish
  });
});
