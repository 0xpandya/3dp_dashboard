// Maker screens: join (event code) -> Designs -> My print.
// Flow after joining: tap a design (1) -> "Request print" (2) -> status page. Two taps.
// COPY: the friendly wording Makers see is in this file and logic/status.ts.
import type { Ctx } from "../main";
import type { Design, EventSettings, PrintRequest } from "../types";
import { assetUrl, debounce, html, onAction, raw } from "../lib/dom";
import { confirmDialog, errorMessage, refresher, sheet, toast } from "../lib/ui";
import { fmtDuration, fmtGrams, fmtTime } from "../logic/format";
import { isActive, MAKER_STATUS } from "../logic/status";
import { toastUploaded, uploadForm } from "../lib/upload";
import { filamentChooser, readFilamentWish, wireFilamentChooser } from "../lib/filament_ui";
import { fmtWish, versionsOf } from "../logic/filament";

// ------------------------------------------------------------------ join
export function mountJoin(ctx: Ctx) {
  const demo = ctx.api.mode === "demo";
  ctx.main.innerHTML = html`
    <form class="card join stack" id="join" novalidate>
      <img class="logo-lg" src="${import.meta.env.BASE_URL}icons/ma-logo.png" alt="Maker's Asylum">
      <p class="kicker center">// Quick Print</p>
      <h1 class="center">Print something of your <mark class="hl">own</mark></h1>
      <p class="center muted">Pick a design, we print it, you take it home.</p>
      <label class="field">Your name
        <input type="text" name="name" autocomplete="given-name" maxlength="40" required placeholder="e.g. Priya">
      </label>
      <label class="field">Email or phone <span class="hint">(optional, only to tell you it's ready)</span>
        <input type="text" name="contact" autocomplete="email" maxlength="80" inputmode="email">
      </label>
      <p class="wifi-ok" id="wifi" hidden></p>
      <label class="field" id="code-field">Event code <span class="hint">(ask at the counter)</span>
        <input type="text" name="code" class="code" autocomplete="off" autocapitalize="characters" maxlength="32" required
               ${raw(demo ? 'value="MAKE2026"' : "")}>
      </label>
      <p class="error" id="err" role="alert" hidden></p>
      <button class="btn primary big block" type="submit">Let's go</button>
      <p class="center small"><a href="#/admin/login">Team login</a></p>
    </form>`.value;
  const form = ctx.main.querySelector<HTMLFormElement>("#join")!;
  const err = ctx.main.querySelector<HTMLElement>("#err")!;
  // On the venue Wi-Fi (admin Settings) the code is not needed: hide the field.
  let trusted = false;
  void ctx.api.networkStatus().then((n) => {
    trusted = n.trusted;
    if (!trusted) return;
    const wifi = ctx.main.querySelector<HTMLElement>("#wifi");
    const field = ctx.main.querySelector<HTMLElement>("#code-field");
    if (!wifi || !field) return;
    wifi.textContent = `📶 You're on the ${n.label || "venue Wi-Fi"}, so no event code is needed.`;
    wifi.hidden = false;
    field.hidden = true;
  }).catch(() => {});
  const last = localStorage.getItem("qp_name");
  if (last) (form.elements.namedItem("name") as HTMLInputElement).value = last;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const name = String(f.get("name") || "").trim();
    const code = String(f.get("code") || "").trim();
    if (!name) { err.textContent = "Please tell us your name."; err.hidden = false; return; }
    if (!code && !trusted) { err.textContent = "Please enter the event code."; err.hidden = false; return; }
    const btn = form.querySelector("button")!;
    btn.disabled = true;
    try {
      await ctx.api.joinEvent(code, name, String(f.get("contact") || "").trim() || undefined);
      localStorage.setItem("qp_name", name);
      await ctx.refreshSession();
      ctx.go("#/designs");
    } catch (ex) {
      err.textContent = errorMessage(ex);
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
}

// ------------------------------------------------------------------ catalog
const skeletonGrid = () => html`<div class="grid" aria-busy="true">${Array.from({ length: 8 }, () => raw('<div class="skel card-skel"></div>'))}</div>`;

function designCard(d: Design) {
  return html`<button class="design" data-action="open" data-id="${d.id}" aria-label="${d.name}, ${fmtDuration(d.print_seconds)}">
    <div class="thumb">${d.thumbnail_url ? html`<img src="${assetUrl(d.thumbnail_url)}" alt="" loading="lazy">` : html`<span aria-hidden="true">🧩</span>`}</div>
    <div class="meta"><div class="name">${d.name}</div>
      <div class="facts"><span>⏱ ${fmtDuration(d.print_seconds)}</span><span>🧵 ${fmtGrams(d.filament_grams)}</span><span>🖨 ${d.printer_model}</span></div>
    </div></button>`;
}

export async function mountCatalog(ctx: Ctx) {
  ctx.main.innerHTML = skeletonGrid().value;
  let designs: Design[] = [];
  let settings: EventSettings | null = null;
  let active: PrintRequest | undefined;
  let models: string[] = [];

  const load = async () => {
    let printers;
    [designs, settings, printers] = await Promise.all([ctx.api.listDesigns(), ctx.api.getSettings(), ctx.api.listPrinters()]);
    models = [...new Set(printers.map((p) => p.model))];
    const mine = await ctx.api.myRequests();
    active = mine.find((r) => isActive(r.status));
    ctx.setNavBadge("/my", active ? 1 : 0);
    render();
  };

  const render = () => {
    const paused = settings?.paused;
    ctx.main.innerHTML = html`
      ${paused ? html`<div class="card status-hero warn"><div class="icon">☕</div><b>${settings?.paused_message || "Requests are paused."}</b></div>` : ""}
      ${active ? html`<a class="card row" href="#/my" style="text-decoration:none;color:inherit;margin-bottom:var(--space-4)">
          <span style="font-size:28px">${MAKER_STATUS[active.status].icon}</span>
          <span class="grow"><b>Your print: ${MAKER_STATUS[active.status].label}</b><br><span class="small muted">${active.design?.name ?? ""}</span></span>
          <span aria-hidden="true">›</span></a>` : ""}
      <h1>Pick a design</h1>
      ${settings?.uploads_enabled ? html`<div class="card row own-file" style="margin-bottom:var(--space-4)">
          <span style="font-size:28px" aria-hidden="true">📁</span>
          <span class="grow"><b>Got your own file?</b><br><span class="small muted">G-code prints right away; .3mf, .stl or .step files are sliced by the team.</span></span>
          <button class="btn primary" data-action="upload">Upload</button></div>` : ""}
      ${designs.length
        ? html`<div class="grid">${designs.filter((d) => !d.variant_of).map(designCard)}</div>`
        : html`<div class="empty-state"><div class="icon">🧺</div><p>No designs are available right now.</p><p class="small">Check back in a few minutes.</p></div>`}`.value;
  };

  const open = (id: number) => {
    const d = designs.find((x) => x.id === id);
    if (!d) return;
    const blocked = settings?.paused ? (settings.paused_message || "Requests are paused") : active ? "You already have a print in progress." : "";
    const dlg = sheet(html`
      <div class="thumb-lg">${d.thumbnail_url ? html`<img src="${assetUrl(d.thumbnail_url)}" alt="">` : ""}</div>
      <h2>${d.name}</h2>
      ${d.description ? html`<p class="muted">${d.description}</p>` : ""}
      <div class="facts-lg">
        <div><b>${fmtDuration(d.print_seconds)}</b><span>print time</span></div>
        <div><b>${fmtGrams(d.filament_grams)}</b><span>filament</span></div>
        <div><b>${d.printer_model}</b><span>printer</span></div>
      </div>
      ${blocked ? "" : filamentChooser(versionsOf(d, designs))}
      ${blocked ? html`<p class="error">${blocked}</p>` : ""}
      <button class="btn primary big block" data-request ${raw(blocked ? "disabled" : "")}>Request print</button>
      <button class="btn ghost block" data-close style="margin-top:var(--space-2)">Back</button>`);
    dlg.querySelector("[data-close]")!.addEventListener("click", () => dlg.close());
    wireFilamentChooser(dlg);
    dlg.querySelector<HTMLButtonElement>("[data-request]")!.addEventListener("click", async (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "Sending…";
      try {
        await ctx.api.requestPrint(d.id, readFilamentWish(dlg));
        dlg.close();
        toast("Request sent! 🎉");
        ctx.go("#/my");
      } catch (ex) {
        toast(errorMessage(ex), "error", 5000);
        btn.disabled = false;
        btn.textContent = "Request print";
      }
    });
  };

  const upload = () => {
    const blocked = settings?.paused ? (settings.paused_message || "Requests are paused") : active ? "You already have a print in progress." : "";
    if (blocked) return toast(blocked, "error", 4000);
    uploadForm({
      title: "Print your own file", models, maxMb: settings?.upload_max_mb ?? 50, submit: "Send to the team",
      onSubmit: async (u) => {
        await ctx.api.uploadAndRequest(u);
        toastUploaded(u.sliced);
        ctx.go("#/my");
      },
    });
  };

  const off = onAction(ctx.main, { open: (el) => open(Number(el.dataset.id)), upload });
  const unsub = ctx.api.subscribe(["designs", "settings", "print_requests"], debounce(refresher(load), 300));
  await load();
  return () => { off(); unsub(); };
}

// ------------------------------------------------------------------ my print
export async function mountMyPrint(ctx: Ctx) {
  ctx.main.innerHTML = `<div class="skel line"></div>`;
  let timer: ReturnType<typeof setInterval> | undefined;
  let printerNames: Record<string, string> = {};
  let announced = "";

  const load = async () => {
    const [mine, est] = await Promise.all([ctx.api.myRequests(), ctx.api.myQueueEstimate().catch(() => null)]);
    if (!Object.keys(printerNames).length) {
      printerNames = Object.fromEntries((await ctx.api.listPrinters().catch(() => [])).map((p) => [p.id, p.name]));
    }
    const current = mine.find((r) => isActive(r.status)) ?? mine[0];
    ctx.setNavBadge("/my", mine.some((r) => isActive(r.status)) ? 1 : 0);
    if (!current) {
      ctx.main.innerHTML = html`<div class="empty-state"><div class="icon">🖨️</div><h2>No print yet</h2>
        <p>Pick something you like and tap "Request print", or upload your own file.</p><a class="btn primary" href="#/designs">Browse designs</a></div>`.value;
      return;
    }
    const st = MAKER_STATUS[current.status];
    const waiting = ["pending", "approved", "queued"].includes(current.status) && est && est.request_id === current.id;
    const history = mine.filter((r) => r.id !== current.id);
    const printerName = current.printer_id ? (printerNames[current.printer_id] ?? current.printer_id) : "";
    // Only a change of status is announced to screen readers, not every refresh.
    const say = `${st.label}. ${current.design?.name ?? ""}`;
    const announce = say !== announced ? say : "";
    announced = say;
    const estimate = !waiting ? "" : current.status === "pending"
      ? (est!.estimated_wait_seconds < 90 ? "After approval" : `~${fmtDuration(est!.estimated_wait_seconds)}`)
      : (est!.estimated_wait_seconds < 90 ? "Any moment" : `~${fmtDuration(est!.estimated_wait_seconds)}`);
    ctx.main.innerHTML = html`
      <p class="sr-only" role="status">${announce}</p>
      <section class="card status-hero ${st.tone}">
        <div class="icon" aria-hidden="true">${st.icon}</div>
        <h1>${st.label}</h1>
        <p><b>${current.design?.name ?? "Your design"}</b>${printerName ? ` · ${printerName}` : ""}</p>
        ${current.filament_wish ? html`<p class="small">🧵 You asked for: ${fmtWish(current.filament_wish)}</p>` : ""}
        <p>${current.reason && !isActive(current.status) ? current.reason : st.text}</p>
        ${current.design?.needs_slicing && isActive(current.status) ? html`<p class="small">📐 Your file is waiting for the team to slice it.</p>` : ""}
        ${current.status === "printing" ? html`
          <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${current.progress}"><div style="width:${current.progress}%"></div></div>
          <p class="row" style="justify-content:space-between;margin-top:var(--space-2)"><b>${current.progress}%</b><span>${fmtDuration(current.remaining_seconds)} left</span></p>
          ${current.control_requested === "stop" ? html`<p class="small">Stopping…</p>` : ""}` : ""}
        ${waiting ? html`<p class="small muted">Estimated wait</p><div class="bigtime">${estimate}</div>
          <p class="small">You're number ${est!.position} in line for the ${current.design?.printer_model ?? ""}.</p>` : ""}
        ${current.status === "done" ? html`<p class="small">Finished ${fmtTime(current.finished_at)}</p>` : ""}
      </section>
      <div class="stack" style="margin-top:var(--space-4)">
        ${current.status === "pending" || current.status === "queued" ? html`<button class="btn ghost block" data-action="cancel" data-id="${current.id}">Cancel request</button>` : ""}
        ${!isActive(current.status) ? html`<a class="btn primary block big" href="#/designs">Print something else</a>` : ""}
      </div>
      ${history.length ? html`<h2 class="section-title">Earlier</h2><div class="card">${history.map((r) => html`
        <div class="list-row"><span class="grow">${r.design?.name ?? "Design"}<br><span class="small muted">${fmtTime(r.created_at)}</span></span>
        <span class="pill ${MAKER_STATUS[r.status].tone}">${MAKER_STATUS[r.status].label}</span></div>`)}</div>` : ""}`.value;
  };

  const off = onAction(ctx.main, {
    cancel: async (el) => {
      const ok = await confirmDialog({ title: "Cancel this request?", confirm: "Yes, cancel", danger: true });
      if (ok === null) return;
      try { await ctx.api.cancelMyRequest(Number(el.dataset.id)); toast("Request cancelled"); }
      catch (e) { toast(errorMessage(e), "error"); }
      reload();
    },
  });
  const reload = debounce(refresher(load), 250);
  // Own requests only: the bridge's printer status pushes would reload every maker's
  // page several times a minute. Progress arrives on the request row itself.
  const unsub = ctx.api.subscribe(["print_requests"], reload);
  timer = setInterval(reload, 30_000);   // keeps the wait estimate fresh even without events
  await load();
  return () => { off(); unsub(); clearInterval(timer); };
}
