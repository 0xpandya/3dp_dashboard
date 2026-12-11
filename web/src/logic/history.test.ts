import { describe, expect, it } from "vitest";
import type { HistoryRow } from "../types";
import { filterHistory, historyCsv, historyStats } from "./history";

const row = (o: Partial<HistoryRow>): HistoryRow => ({
  id: 1, status: "done", maker_id: "m1", maker_name: "Priya", maker_contact: null, design_id: 1, design_name: "Keychain",
  design_printer_model: "A1 mini", estimated_seconds: 1200, filament_grams: 4, printer_id: "a1mini", printer_name: "A1 mini",
  approved_via: "admin", approved_by_name: "Ana", reason: null, created_at: "2026-12-10T10:00:00Z", approved_at: null,
  started_at: "2026-12-10T10:05:00Z", finished_at: "2026-12-10T10:25:00Z", print_seconds: 1200, wait_seconds: 300, ...o,
});

const rows = [
  row({ id: 1 }),
  row({ id: 2, status: "failed", maker_id: "m2", maker_name: "Arjun", printer_id: "p1s", printer_name: "P1S", print_seconds: 300, wait_seconds: 100 }),
  row({ id: 3, status: "rejected", maker_id: "m2", maker_name: "Arjun", printer_id: null, printer_name: null, print_seconds: null, wait_seconds: null, design_id: 2, design_name: "Stand" }),
  row({ id: 4, maker_contact: "zoya@example.org", maker_id: "m3", maker_name: "Zoya", wait_seconds: 500 }),
];

describe("historyStats", () => {
  const s = historyStats(rows);
  it("counts outcomes", () => {
    expect([s.total, s.done, s.failed, s.rejected]).toEqual([4, 2, 1, 1]);
    expect(s.successRate).toBeCloseTo(2 / 3);
    expect(s.printSeconds).toBe(2700);
    expect(s.filamentGrams).toBe(8);
    expect(s.makers).toBe(3);
    expect(s.medianWaitSeconds).toBe(300);
  });
  it("ranks printers, designs and makers", () => {
    expect(s.byPrinter[0]).toMatchObject({ key: "a1mini", count: 2 });
    expect(s.topDesigns[0]).toMatchObject({ label: "Keychain", count: 3 });
    expect(s.topMakers[0]).toMatchObject({ label: "Arjun", count: 2 });
  });
  it("handles empty input", () => {
    expect(historyStats([])).toMatchObject({ total: 0, successRate: null, medianWaitSeconds: null });
  });
});

describe("filterHistory", () => {
  it("filters by printer, status and search", () => {
    expect(filterHistory(rows, { printer: "p1s", status: "", q: "" }).map((r) => r.id)).toEqual([2]);
    expect(filterHistory(rows, { printer: "", status: "finished", q: "" }).map((r) => r.id)).toEqual([1, 2, 4]);
    expect(filterHistory(rows, { printer: "", status: "rejected", q: "" }).map((r) => r.id)).toEqual([3]);
    expect(filterHistory(rows, { printer: "", status: "", q: "ZOYA@" }).map((r) => r.id)).toEqual([4]);
  });
});

describe("historyCsv", () => {
  it("quotes and blocks formula injection", () => {
    const csv = historyCsv([row({ maker_name: '=HYPERLINK("x")', reason: "a, b" })]);
    const line = csv.trim().split("\n")[1];
    expect(line).toContain(`"'=HYPERLINK(""x"")"`);
    expect(line).toContain('"a, b"');
  });
});
