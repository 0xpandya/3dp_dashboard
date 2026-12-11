// Admin print history: filtering, stats and CSV export (pure functions, tested).
import type { HistoryRow, RequestStatus } from "../types";

export interface HistoryFilter {
  printer: string;           // "" = all
  status: "" | "finished" | RequestStatus;   // finished = done + failed + stopped
  q: string;                 // matches maker, design, contact, approver
}

export function filterHistory(rows: HistoryRow[], f: HistoryFilter): HistoryRow[] {
  const q = f.q.trim().toLowerCase();
  return rows.filter((r) => {
    if (f.printer && r.printer_id !== f.printer) return false;
    if (f.status === "finished" && !["done", "failed", "stopped"].includes(r.status)) return false;
    if (f.status && f.status !== "finished" && r.status !== f.status) return false;
    if (q) {
      const hay = [r.maker_name, r.design_name, r.maker_contact, r.approved_by_name, r.printer_name, String(r.id)]
        .filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export interface Count { key: string; label: string; count: number }
export interface HistoryStats {
  total: number;
  done: number;
  failed: number;          // failed + stopped
  rejected: number;
  successRate: number | null;     // done / (done + failed + stopped)
  printSeconds: number;           // sum of actual print time
  filamentGrams: number;          // sum for done prints
  makers: number;                 // distinct makers
  medianWaitSeconds: number | null;
  byPrinter: Count[];
  topDesigns: Count[];
  topMakers: Count[];
  byDay: Count[];                 // key = YYYY-MM-DD (local), oldest first
}

const bump = (m: Map<string, Count>, key: string, label: string) => {
  const c = m.get(key) ?? { key, label, count: 0 };
  c.count++;
  m.set(key, c);
};
const sorted = (m: Map<string, Count>, n = Infinity) => [...m.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, n);

export function localDay(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function historyStats(rows: HistoryRow[]): HistoryStats {
  let done = 0, failed = 0, rejected = 0, printSeconds = 0, filamentGrams = 0;
  const printers = new Map<string, Count>(), designs = new Map<string, Count>(), makers = new Map<string, Count>(), days = new Map<string, Count>();
  const waits: number[] = [];
  for (const r of rows) {
    if (r.status === "done") { done++; filamentGrams += r.filament_grams ?? 0; }
    else if (r.status === "failed" || r.status === "stopped") failed++;
    else if (r.status === "rejected") rejected++;
    if (r.print_seconds != null && r.print_seconds > 0) printSeconds += r.print_seconds;
    if (r.wait_seconds != null && r.wait_seconds >= 0) waits.push(r.wait_seconds);
    if (r.printer_id) bump(printers, r.printer_id, r.printer_name ?? r.printer_id);
    bump(designs, String(r.design_id), r.design_name ?? `#${r.design_id}`);
    bump(makers, r.maker_id, r.maker_name);
    const day = localDay(r.created_at);
    bump(days, day, day);
  }
  waits.sort((a, b) => a - b);
  const median = waits.length ? (waits.length % 2 ? waits[(waits.length - 1) / 2] : (waits[waits.length / 2 - 1] + waits[waits.length / 2]) / 2) : null;
  const finished = done + failed;
  return {
    total: rows.length, done, failed, rejected,
    successRate: finished ? done / finished : null,
    printSeconds, filamentGrams: Math.round(filamentGrams * 10) / 10,
    makers: makers.size, medianWaitSeconds: median,
    byPrinter: sorted(printers), topDesigns: sorted(designs, 5), topMakers: sorted(makers, 5),
    byDay: [...days.values()].sort((a, b) => a.key.localeCompare(b.key)),
  };
}

const CSV_COLS: (keyof HistoryRow)[] = [
  "id", "status", "maker_name", "maker_contact", "design_name", "printer_name", "approved_via", "approved_by_name",
  "created_at", "started_at", "finished_at", "print_seconds", "wait_seconds", "estimated_seconds", "filament_grams", "reason",
];

export function historyCsv(rows: HistoryRow[]): string {
  const cell = (v: unknown) => {
    if (v == null) return "";
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;          // no formula injection in Excel / Sheets
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [CSV_COLS.join(","), ...rows.map((r) => CSV_COLS.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}
