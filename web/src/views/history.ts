// Admin dashboard: every past print, who printed it, on which printer, how long
// it took, plus stats, filters and CSV export. Data: supabase view public.print_history.
import type { Ctx } from "../main";
import type { HistoryRow, Printer } from "../types";
import { debounce, html, onAction, raw } from "../lib/dom";
import { errorMessage, refresher, sheet } from "../lib/ui";
import { fmtDuration, fmtGrams } from "../logic/format";
import { filterHistory, historyCsv, historyStats, type Count, type HistoryFilter } from "../logic/history";

const RANGES = [
  { key: "today", label: "Today" },
  { key: "7d", label: "7 days" },
  { key: "30d", label: "30 days" },
  { key: "all", label: "All" },
] as const;
type RangeKey = (typeof RANGES)[number]["key"];

function sinceFor(r: RangeKey): string | null {
  const d = new Date();
  if (r === "today") { d.setHours(0, 0, 0, 0); return d.toISOString(); }
  if (r === "7d") return new Date(Date.now() - 7 * 86400e3).toISOString();
  if (r === "30d") return new Date(Date.now() - 30 * 86400e3).toISOString();
  return null;
}

const STATUS_LABEL: Record<string, { label: string; tone: string }> = {
  pending: { label: "Waiting", tone: "warn" }, approved: { label: "Approved", tone: "info" }, queued: { label: "Queued", tone: "warn" },
  printing: { label: "Printing", tone: "info" }, done: { label: "Done", tone: "ok" }, failed: { label: "Failed", tone: "danger" },
  stopped: { label: "Stopped", tone: "danger" }, rejected: { label: "Rejected", tone: "idle" },
};
const statusPill = (s: string) => html`<span class="pill ${STATUS_LABEL[s]?.tone ?? "idle"}">${STATUS_LABEL[s]?.label ?? s}</span>`;

const fmtDateTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "–";

function bars(items: Count[], empty = "Nothing yet") {
  if (!items.length) return html`<p class="muted small">${empty}</p>`;
  const max = Math.max(...items.map((i) => i.count));
  return html`<div class="hbars">${items.map((i) => html`
    <div class="hbar"><span class="lbl" title="${i.label}">${i.label}</span>
      <span class="track"><span style="width:${Math.max(4, Math.round((i.count / max) * 100))}%"></span></span>
      <b>${i.count}</b></div>`)}</div>`;
}

function dayChart(days: Count[]) {
  if (days.length < 2) return html``;
  const max = Math.max(...days.map((d) => d.count));
  const short = (key: string) => new Date(key + "T12:00:00").toLocaleDateString([], { day: "numeric", month: "short" });
  return html`<section class="card"><h2 class="h3">Prints per day</h2>
    <div class="vbars" role="img" aria-label="${days.map((d) => `${short(d.key)}: ${d.count}`).join(", ")}">
      ${days.map((d) => html`<div class="vbar" title="${short(d.key)}: ${d.count}">
        <b>${d.count}</b><span style="height:${Math.max(4, Math.round((d.count / max) * 100))}%"></span><i>${short(d.key)}</i></div>`)}
    </div></section>`;
}

function detail(r: HistoryRow) {
  const row = (k: string, v: unknown) => html`<div class="list-row"><span class="kicker" style="width:40%">${k}</span><span class="grow">${v ?? "–"}</span></div>`;
  sheet(html`<div class="stack">
    <div class="row"><h2 class="grow" style="margin:0">#${r.id} ${r.design_name ?? ""}</h2>${statusPill(r.status)}</div>
    <div>
      ${row("Maker", r.maker_name)}
      ${row("Contact", r.maker_contact)}
      ${row("Printer", r.printer_name)}
      ${row("Approved", r.approved_via === "auto" ? "Auto-print" : r.approved_by_name ?? (r.approved_via ? "Admin" : null))}
      ${row("Requested", fmtDateTime(r.created_at))}
      ${row("Started", fmtDateTime(r.started_at))}
      ${row("Finished", fmtDateTime(r.finished_at))}
      ${row("Waited", r.wait_seconds != null ? fmtDuration(r.wait_seconds) : null)}
      ${row("Print time", r.print_seconds != null ? `${fmtDuration(r.print_seconds)} (est. ${fmtDuration(r.estimated_seconds)})` : null)}
      ${row("Filament", r.filament_grams != null ? fmtGrams(r.filament_grams) : null)}
      ${row("Note", r.reason)}
    </div>
    <form method="dialog"><button class="btn block">Close</button></form>
  </div>`);
}

export async function mountHistory(ctx: Ctx) {
  ctx.main.innerHTML = `<div class="skel line"></div>`;
  let range: RangeKey = (sessionStorage.getItem("qp_hist_range") as RangeKey) || "7d";
  const filter: HistoryFilter = { printer: "", status: "", q: "" };
  let rows: HistoryRow[] = [];
  let printers: Printer[] = [];
  let shown = 50;

  ctx.main.innerHTML = html`
    <div class="history stack">
      <div class="row">
        <h1 class="grow" style="margin:0">Print history</h1>
        <button class="btn sm ghost" data-action="csv">${raw("&#8681;")} CSV</button>
      </div>
      <div class="presets" role="group" aria-label="Time range">
        ${RANGES.map((r) => html`<button class="btn sm" data-action="range" data-range="${r.key}" aria-pressed="${r.key === range}">${r.label}</button>`)}
      </div>
      <div id="stats"></div>
      <section class="card stack">
        <div class="filters">
          <label class="field">Search <input type="text" id="q" placeholder="Maker, design, contact, #id" autocomplete="off"></label>
          <label class="field">Printer <select id="printer"><option value="">All printers</option></select></label>
          <label class="field">Status <select id="status">
            <option value="">Any</option><option value="finished">Finished (done, failed, stopped)</option>
            <option value="done">Done</option><option value="failed">Failed</option><option value="stopped">Stopped</option>
            <option value="rejected">Rejected</option><option value="pending">Waiting</option><option value="printing">Printing</option>
          </select></label>
        </div>
        <div id="table"></div>
      </section>
    </div>`.value;

  const $stats = ctx.main.querySelector<HTMLElement>("#stats")!;
  const $table = ctx.main.querySelector<HTMLElement>("#table")!;
  const $printer = ctx.main.querySelector<HTMLSelectElement>("#printer")!;

  const render = () => {
    const list = filterHistory(rows, filter);
    const s = historyStats(list);
    $stats.innerHTML = html`
      <div class="tiles">
        <div class="tile"><span>Prints</span><b>${s.total}</b><i>${s.done} done</i></div>
        <div class="tile"><span>Success</span><b>${s.successRate == null ? "–" : `${Math.round(s.successRate * 100)}%`}</b><i>${s.failed} failed or stopped</i></div>
        <div class="tile"><span>Makers</span><b>${s.makers}</b><i>${s.rejected} rejected</i></div>
        <div class="tile"><span>Machine time</span><b>${s.printSeconds ? fmtDuration(s.printSeconds) : "–"}</b><i>${fmtGrams(s.filamentGrams)} filament</i></div>
        <div class="tile"><span>Median wait</span><b>${s.medianWaitSeconds == null ? "–" : fmtDuration(s.medianWaitSeconds)}</b><i>request to start</i></div>
      </div>
      ${dayChart(s.byDay)}
      <div class="dash-grid">
        <section class="card"><h2 class="h3">By printer</h2>${bars(s.byPrinter)}</section>
        <section class="card"><h2 class="h3">Top designs</h2>${bars(s.topDesigns)}</section>
        <section class="card"><h2 class="h3">Top makers</h2>${bars(s.topMakers)}</section>
      </div>`.value;

    if (!list.length) {
      $table.innerHTML = html`<div class="empty-state"><div class="icon">🗂️</div><p>No prints match.</p></div>`.value;
      return;
    }
    const page = list.slice(0, shown);
    $table.innerHTML = html`
      <div class="table-wrap"><table class="htable">
        <thead><tr><th>When</th><th>Maker</th><th>Design</th><th>Printer</th><th>Status</th><th>Print time</th><th>Approved by</th></tr></thead>
        <tbody>${page.map((r) => html`<tr data-action="row" data-id="${r.id}" tabindex="0">
          <td class="mono">${fmtDateTime(r.created_at)}</td>
          <td><b>${r.maker_name}</b>${r.maker_contact ? html`<br><span class="small muted">${r.maker_contact}</span>` : ""}</td>
          <td>${r.design_name ?? `#${r.design_id}`}</td>
          <td>${r.printer_name ?? "–"}</td>
          <td>${statusPill(r.status)}</td>
          <td class="mono">${r.print_seconds != null ? fmtDuration(r.print_seconds) : "–"}</td>
          <td>${r.approved_via === "auto" ? "Auto" : r.approved_by_name ?? "–"}</td>
        </tr>`)}</tbody>
      </table></div>
      <div class="row"><span class="small muted grow">Showing ${page.length} of ${list.length}</span>
        ${list.length > shown ? html`<button class="btn sm ghost" data-action="more">Show more</button>` : ""}</div>`.value;
  };

  const load = async () => {
    try {
      [rows, printers] = await Promise.all([ctx.api.listHistory(sinceFor(range)), printers.length ? Promise.resolve(printers) : ctx.api.listPrinters()]);
      if ($printer.options.length === 1) {
        $printer.insertAdjacentHTML("beforeend", printers.map((p) => html`<option value="${p.id}">${p.name}</option>`.value).join(""));
      }
      render();
    } catch (e) {
      $stats.innerHTML = html`<div class="card error">Couldn't load history: ${errorMessage(e)}</div>`.value;
    }
  };

  ctx.main.querySelector<HTMLInputElement>("#q")!.addEventListener("input", debounce((e: Event) => {
    filter.q = (e.target as HTMLInputElement).value; shown = 50; render();
  }, 150));
  $printer.addEventListener("change", () => { filter.printer = $printer.value; shown = 50; render(); });
  const $status = ctx.main.querySelector<HTMLSelectElement>("#status")!;
  $status.addEventListener("change", () => { filter.status = $status.value as HistoryFilter["status"]; shown = 50; render(); });
  $table.addEventListener("keydown", (e) => {
    const tr = (e.target as HTMLElement).closest<HTMLElement>("tr[data-id]");
    if (tr && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); tr.click(); }
  });

  const off = onAction(ctx.main, {
    range: (el) => {
      range = el.dataset.range as RangeKey;
      sessionStorage.setItem("qp_hist_range", range);
      ctx.main.querySelectorAll<HTMLElement>("[data-action=range]").forEach((b) => b.setAttribute("aria-pressed", String(b === el)));
      shown = 50;
      void load();
    },
    more: () => { shown += 100; render(); },
    row: (el) => { const r = rows.find((x) => x.id === Number(el.dataset.id)); if (r) detail(r); },
    csv: () => {
      const blob = new Blob([historyCsv(filterHistory(rows, filter))], { type: "text/csv" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `quick-print-history-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    },
  });

  await load();
  const unsub = ctx.api.subscribe(["print_requests"], debounce(refresher(load), 1500));
  return () => { off(); unsub(); };
}
