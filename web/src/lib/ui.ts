// Toasts, confirm dialogs and bottom sheets.
import { esc, html, raw, type Raw } from "./dom";
import { fmtFilament } from "../logic/filament";

let wrap: HTMLElement | null = null;
export function toast(msg: string, kind: "info" | "error" = "info", ms = 3500) {
  if (!wrap) {
    wrap = document.createElement("div");
    wrap.className = "toast-wrap";
    wrap.setAttribute("role", "status");
    wrap.setAttribute("aria-live", "polite");
    document.body.append(wrap);
  }
  const t = document.createElement("div");
  t.className = `toast ${kind === "error" ? "error" : ""}`;
  t.textContent = msg;
  wrap.append(t);
  setTimeout(() => t.remove(), ms);
}

/**
 * Background refresh (realtime events, timers) that never fails silently: on an
 * error it tells the person once and tries again a little later, so a page never
 * sits on stale data without saying so.
 */
let lastRefreshToast = 0;
export function refresher(load: () => Promise<void>, retryMs = 10_000): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    clearTimeout(retry);
    load().catch((e) => {
      console.warn("refresh failed", e);
      if (Date.now() - lastRefreshToast > 30_000) {
        lastRefreshToast = Date.now();
        toast(navigator.onLine ? "Couldn't refresh. Retrying…" : "You're offline. Retrying when you're back…", "error", 4000);
      }
      retry = setTimeout(run, retryMs);
    });
  };
  return run;
}

export function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** Open a bottom sheet with arbitrary content. Returns the dialog; it removes itself on close. */
export function sheet(content: Raw, onMount?: (d: HTMLDialogElement) => void): HTMLDialogElement {
  const d = document.createElement("dialog");
  d.innerHTML = `<div class="sheet" role="document">${content.value}</div>`;
  document.body.append(d);
  d.addEventListener("close", () => d.remove());
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); });   // tap backdrop to close
  d.showModal();
  onMount?.(d);
  return d;
}

/** Confirmation dialog. Resolves to the entered reason (string) or null if cancelled. */
export function confirmDialog(opts: {
  title: string; body?: string; confirm: string; danger?: boolean; reason?: string | false; checkbox?: string;
}): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const d = sheet(html`
      <form method="dialog" class="stack">
        <h2>${opts.title}</h2>
        ${opts.body ? html`<p>${opts.body}</p>` : ""}
        ${opts.reason !== undefined && opts.reason !== false
          ? html`<label class="field">Reason (shown to the maker)
               <input type="text" name="reason" maxlength="200" value="${opts.reason}"></label>` : ""}
        ${opts.checkbox ? html`<label class="check"><input type="checkbox" name="cb" required> ${opts.checkbox}</label>` : ""}
        <div class="row">
          <button type="button" class="btn ghost" data-cancel>Cancel</button>
          <span class="spacer"></span>
          <button class="btn ${opts.danger ? "danger" : "primary"}" value="ok">${opts.confirm}</button>
        </div>
      </form>`);
    const form = d.querySelector("form")!;
    d.querySelector("[data-cancel]")!.addEventListener("click", () => d.close());
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      done = true;
      const reason = (form.elements.namedItem("reason") as HTMLInputElement | null)?.value ?? "";
      d.close();
      resolve(reason);
    });
    d.addEventListener("close", () => { if (!done) resolve(null); });
  });
}

export const icons = {
  chart: raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15v3M12 10v8M17 6v12"/></svg>`),
  grid: raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>`),
  print: raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 9V3h12v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M7 14h10v7H7z"/></svg>`),
  inbox: raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 13h5l2 3h4l2-3h5"/><path d="M5 5h14l2 8v6H3v-6z"/></svg>`),
  printer: raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 17h8M12 7v6M9 10h6"/></svg>`),
  box: raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 8 12 3 3 8l9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/></svg>`),
  sliders: raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/></svg>`),
  cog: raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>`),
};

export { esc };

/** A pill with a colour dot for a filament: "PLA · Lilac". Colour must be #RRGGBB. */
export function filamentPill(type: string | null | undefined, color: string | null | undefined, label?: string, cls = "") {
  const c = color && /^#[0-9a-f]{6}$/i.test(color) ? color : "transparent";
  return html`<span class="pill fil ${cls}" style="--dot:${c}" title="${[type, color].filter(Boolean).join(" ")}">${label ?? fmtFilament(type, color)}</span>`;
}
