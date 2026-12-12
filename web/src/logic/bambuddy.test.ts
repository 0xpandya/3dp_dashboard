import { describe, expect, it } from "vitest";
import { normaliseBambuddyUrl, PRINTER_ID_RE, sameModel } from "./bambuddy";

describe("Bambuddy config helpers", () => {
  it("normalises addresses", () => {
    expect(normaliseBambuddyUrl("192.168.1.20:8000")).toBe("http://192.168.1.20:8000");
    expect(normaliseBambuddyUrl(" https://bambuddy.lan/ ")).toBe("https://bambuddy.lan");
    expect(normaliseBambuddyUrl("http://host:8000/bambuddy/")).toBe("http://host:8000/bambuddy");
    expect(normaliseBambuddyUrl("ftp://host")).toBeNull();
    expect(normaliseBambuddyUrl("")).toBeNull();
  });
  it("matches printer models loosely", () => {
    expect(sameModel("A1 mini", "A1 Mini")).toBe(true);
    expect(sameModel("A1 mini", "Bambu Lab A1-mini")).toBe(true);
    expect(sameModel("A1", "A1 mini")).toBe(false);
    expect(sameModel("P1S", null)).toBe(true);
  });
  it("checks printer ids like the database", () => {
    expect(PRINTER_ID_RE.test("p1s-2")).toBe(true);
    expect(PRINTER_ID_RE.test("P1S")).toBe(false);
  });
});
