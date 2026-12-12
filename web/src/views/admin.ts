// Admin screens: Requests / Printers / Catalog / Settings (History lives in views/history.ts).
// Everything updates in realtime (Supabase Realtime, or the demo simulation).
import type { Ctx } from "../main";
import type { BridgeStatus, Design, EventSettings, PrintRequest, Printer, Roi } from "../types";
import { assetUrl, debounce, esc, html, onAction, raw } from "../lib/dom";
import { confirmDialog, errorMessage, filamentPill, sheet, toast } from "../lib/ui";
import { fmtWish, parseWish, recommend, versionsOf } from "../logic/filament";
import { ding, unlockSound } from "../lib/sound";
import { fmtAgo, fmtDuration, fmtGrams, fmtTemp, fmtTime } from "../logic/format";
import { designVisibility, TIME_PRESETS } from "../logic/filter";
import { ADMIN_STATUS_TONE, bridgeOnline, printerLabel, printerTone } from "../logic/status";
import { prettyName, readThreeMf, slugify } from "../lib/threemf";
import { ipInNetworks, normaliseNetwork } from "../logic/net";
import { toastUploaded, uploadForm } from "../lib/upload";

/** Pills for a Maker's own file: "own file" + "needs slicing". */
const uploadPills = (d?: Design | null) => d?.source === "upload"
  ? html` <span class="pill info" title="${d.original_name ?? ""}">own file</span>${d.needs_slicing ? html` <span class="pill warn">needs slicing</span>` : ""}`
  : "";

// ------------------------------------------------------------------ shared bits
function bridgeBanner(b: BridgeStatus | null) {
  if (bridgeOnline(b?.last_seen ?? null)) {
    return b?.dry_run ? html`<div class="card banner warn" style="margin-bottom:var(--space-3)">Bridge is in DRY RUN mode: nothing will actually print.</div>` : "";
  }
  return html`<div class="card banner warn" role="alert" style="margin-bottom:var(--space-3)">
    ⚠️ Print bridge offline (last seen ${fmtAgo(b?.last_seen)}). Approvals and stops are saved and run when it's back.
    For an urgent stop, use the printer's screen.</div>`;
}

const thumb = (d?: Design | null) =>
  d?.thumbnail_url ? html`<img src="${assetUrl(d.thumbnail_url)}" alt="" loading="lazy">`
    : d?.source === "upload" ? html`<div class="ph" aria-hidden="true" style="display:grid;place-items:center;font-size:24px">📁</div>` : html`<div class="ph"></div>`;

function wrap(fn: () => Promise<unknown>, ok?: string) {
  return fn().then(() => { if (ok) toast(ok); }).catch((e) => toast(errorMessage(e), "error", 5000));
}

// ------------------------------------------------------------------ login
export function mountAdminLogin(ctx: Ctx) {
  if (ctx.session?.role === "admin") return ctx.go("#/admin");
  const demo = ctx.api.mode === "demo";
  ctx.main.innerHTML = html`
    <form class="card join stack" id="login">
      <h1>Team login</h1>
      ${demo ? html`<p class="small muted">Demo: any email and password work.</p>` : ""}
      ${ctx.session && !demo && ctx.session.email ? html`<p class="error">${loginHelp(`NOT_ADMIN:${ctx.session.email}`)}</p>` : ""}
      <label class="field">Email <input type="email" name="email" autocomplete="username" required ${raw(demo ? 'value="team@demo.local"' : "")}></label>
      <label class="field">Password <span class="hint">(leave empty to get a magic link by email)</span>
        <input type="password" name="password" autocomplete="current-password" ${raw(demo ? 'value="demo"' : "")}></label>
      <p class="error" id="err" role="alert" hidden></p>
      <button class="btn primary big block">Sign in</button>
      <p class="center small"><a href="#/">Back to the maker screen</a></p>
    </form>`.value;
  const form = ctx.main.querySelector<HTMLFormElement>("#login")!;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = (form.elements.namedItem("email") as HTMLInputElement).value.trim();
    const password = (form.elements.namedItem("password") as HTMLInputElement).value;
    const err = form.querySelector<HTMLElement>("#err")!;
    try {
      if (password || demo) {
        await ctx.api.adminSignInPassword(email, password);
        // check the profile directly so a database problem isn't reported as "not an admin"
        const s = await ctx.api.getSession();
        await ctx.refreshSession();
        if (s?.role !== "admin") throw new Error(`NOT_ADMIN:${email}`);
        ctx.go("#/admin");
      } else {
        await ctx.api.adminMagicLink(email);
        err.hidden = true;
        toast("Check your email for the login link.");
      }
    } catch (ex) {
      err.innerHTML = loginHelp(errorMessage(ex)).value;
      err.hidden = false;
    }
  });
}

/** Turns Supabase auth/database errors into the setup step that fixes them. */
export function loginHelp(msg: string) {
  const promoteSql = (email: string) => `insert into public.profiles (id, display_name, role)
select id, split_part(email, '@', 1), 'admin' from auth.users where email = '${email.replace(/'/g, "''")}'
on conflict (id) do update set role = 'admin';`;
  if (msg.startsWith("NOT_ADMIN:")) {
    return html`Signed in, but this account isn't an admin yet. In Supabase → SQL Editor, run:
      <pre class="sql">${promoteSql(msg.slice(10))}</pre>then sign in again.`;
  }
  if (/invalid login credentials/i.test(msg)) {
    return html`Wrong email or password, or the user doesn't exist. Add it in Supabase → Authentication → Users →
      Add user (tick "Auto confirm user"), or leave the password empty to get a magic link.`;
  }
  if (/email not confirmed/i.test(msg)) {
    return html`This email isn't confirmed yet. Open the confirmation email, or confirm the user in Supabase →
      Authentication → Users.`;
  }
  if (/does not exist|schema cache|relation|permission denied|42P01|PGRST/i.test(msg)) {
    return html`The database isn't set up yet (${msg}). Run supabase/setup.sql in Supabase → SQL Editor.`;
  }
  if (/failed to fetch|network/i.test(msg)) {
    return html`Can't reach Supabase (${msg}). Check the connection and the URL in config.js.`;
  }
  if (/signups? not allowed|otp/i.test(msg)) {
    return html`${msg}. Turn on Email sign-ins in Supabase → Authentication → Sign In / Providers.`;
  }
  return html`${msg}`;
}

/** Spools a printer reports as loaded. */
const loadedPills = (p: Printer) => (p.loaded_filaments ?? []).length
  ? html`${(p.loaded_filaments ?? []).map((l) => html` ${filamentPill(l.type, l.color, `${l.slot}: ${l.type}`)}`)}`
  : html` <span class="small muted">filament not reported</span>`;

/** The maker's filament wish, as a pill. */
const wishPill = (r: PrintRequest) => {
  const w = parseWish(r.filament_wish);
  if (!w) return "";
  return html` ${filamentPill(w.type, w.color, `wants ${fmtWish(r.filament_wish)}`, "wish")}`;
};

// ------------------------------------------------------------------ approve dialog
function approveDialog(ctx: Ctx, req: PrintRequest, printers: Printer[], active: PrintRequest[], designs: Design[]) {
  const model = req.design?.printer_model;
  const versions = req.design && req.design.source !== "upload"
    ? versionsOf(req.design, designs.some((x) => x.id === req.design!.id) ? designs : [req.design, ...designs]).filter((v) => v.enabled || v.id === req.design_id)
    : req.design ? [req.design] : [];
  const compatible = printers.filter((p) => p.model === model);
  const busy = (p: Printer) => active.some((r) => r.printer_id === p.id && ["approved", "printing"].includes(r.status)) ||
    ["printing", "paused", "busy"].includes(p.status);
  const firstFree = compatible.find((p) => !busy(p) && p.status !== "offline");
  const d = sheet(html`
    <form class="stack" id="approve">
      <h2>Allow print?</h2>
      <p><b>${req.design?.name}</b> for <b>${req.maker_name}</b> · ${fmtDuration(req.design?.print_seconds)} · sliced for ${model}</p>
      ${req.filament_wish ? html`<p>🧵 ${req.maker_name} asked for ${filamentPill(parseWish(req.filament_wish)?.type, parseWish(req.filament_wish)?.color, fmtWish(req.filament_wish))}. Check it before you allow the print.</p>` : ""}
      <fieldset style="border:0;padding:0;margin:0" class="stack">
        <legend class="small muted" style="margin-bottom:var(--space-2)">Printer</legend>
        ${compatible.length ? compatible.map((p) => html`
          <label class="check card" style="padding:var(--space-3)">
            <input type="radio" name="printer" value="${p.id}" ${raw(p === firstFree ? "checked" : "")} ${raw(busy(p) ? "disabled" : "")}>
            <span class="grow"><b>${p.name}</b> <span class="pill ${printerTone(p.status, p.needs_plate_clear)}">${printerLabel(p.status, p.needs_plate_clear)}</span>
              <br><span class="small">Loaded:${loadedPills(p)}</span>
              ${busy(p) ? html`<br><span class="small muted">busy: ${p.progress ?? 0}% · ${fmtDuration(p.remaining_seconds)} left</span>` : ""}
              ${p.status === "offline" ? html`<br><span class="small muted">offline: the job will wait</span>` : ""}</span>
          </label>`) : html`<p class="error">No ${model} printer is configured.</p>`}
      </fieldset>
      <fieldset style="border:0;padding:0;margin:0" class="stack" id="versions"></fieldset>
      <label class="check"><input type="checkbox" name="plate" required> The build plate is clean and empty</label>
      <p class="small muted">Look at the printer before approving. Only one job per printer at a time.</p>
      <div class="row"><button type="button" class="btn ghost" data-cancel>Cancel</button><span class="spacer"></span>
        <button class="btn ok big" ${raw(compatible.length ? "" : "disabled")}>Allow print</button></div>
    </form>`);
  d.querySelector("[data-cancel]")!.addEventListener("click", () => d.close());
  // filament version: recommended from the chosen printer's loaded filament, then the maker's wish
  const box = d.querySelector<HTMLElement>("#versions")!;
  const showVersions = () => {
    const pid = d.querySelector<HTMLInputElement>('input[name="printer"]:checked')?.value;
    const p = printers.find((x) => x.id === pid);
    const usable = versions.filter((v) => v.printer_model === model);
    if (!usable.length || (usable.length === 1 && !usable[0].filament_type)) { box.innerHTML = ""; return; }
    const { pick, reason } = recommend(usable, p?.loaded_filaments ?? [], req.filament_wish);
    box.innerHTML = html`<legend class="small muted" style="margin-bottom:var(--space-2)">File to print${usable.length > 1 ? " (filament version)" : ""}</legend>
      <div class="versions">${usable.map((v) => html`<label>
        <input type="radio" name="version" value="${v.id}" ${raw(v.id === pick?.design.id ? "checked" : "")}>
        <span class="grow">${filamentPill(v.filament_type, v.filament_color)} <span class="small muted">${fmtDuration(v.print_seconds)} · ${fmtGrams(v.filament_grams)}</span>
          ${v.id === pick?.design.id ? html` <span class="pill ok">recommended</span>` : ""}</span></label>`)}</div>
      ${reason ? html`<p class="small ${pick?.loaded ? "muted" : "error"}">${pick?.loaded ? "" : "⚠ "}${reason}</p>` : ""}`.value;
  };
  d.querySelectorAll('input[name="printer"]').forEach((el) => el.addEventListener("change", showVersions));
  showVersions();
  d.querySelector("form")!.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    const pid = String(f.get("printer") || "");
    if (!pid) return toast("Pick a printer", "error");
    const version = f.get("version") ? Number(f.get("version")) : null;
    try {
      await ctx.api.approve(req.id, pid, f.get("plate") === "on", version);
      d.close();
      toast(`Approved for ${pid.toUpperCase()}`);
    } catch (ex) { toast(errorMessage(ex), "error", 5000); }
  });
}

// ------------------------------------------------------------------ requests
export async function mountRequests(ctx: Ctx) {
  ctx.main.innerHTML = `<div class="skel line"></div><div class="skel line" style="margin-top:12px"></div>`;
  let pending: PrintRequest[] = [];
  let active: PrintRequest[] = [];
  let recent: PrintRequest[] = [];
  let printers: Printer[] = [];
  let designs: Design[] = [];
  let bridge: BridgeStatus | null = null;
  let known: Set<number> | null = null;
  const fresh = new Set<number>();

  const load = async () => {
    [pending, active, recent, printers, bridge, designs] = await Promise.all([
      ctx.api.listRequests(["pending"]),
      ctx.api.listRequests(["approved", "queued", "printing"]),
      ctx.api.listRequests(["done", "rejected", "stopped", "failed"], 12),
      ctx.api.listPrinters(),
      ctx.api.getBridgeStatus(),
      ctx.api.listDesigns(),
    ]);
    const ids = new Set(pending.map((r) => r.id));
    if (known) {
      const added = [...ids].filter((id) => !known!.has(id));
      if (added.length) { ding(); added.forEach((id) => fresh.add(id)); toast(`${added.length} new request${added.length > 1 ? "s" : ""}`); }
    }
    known = ids;
    ctx.setNavBadge("/admin", pending.length);
    document.title = `${pending.length ? `(${pending.length}) ` : ""}Requests · Quick Print`;
    render();
  };

  const render = () => {
    const soundOn = localStorage.getItem("qp_sound") === "1";
    ctx.main.innerHTML = html`
      ${bridgeBanner(bridge)}
      <div class="row" style="margin-bottom:var(--space-3)">
        <h1 style="margin:0" class="grow">Pending ${pending.length ? html`<span class="badge" style="vertical-align:middle">${pending.length}</span>` : ""}</h1>
        <button class="btn sm primary" data-action="admin-upload">⬆ Print a file</button>
        <button class="btn sm ghost" data-action="sound" aria-pressed="${soundOn}">${soundOn ? "🔔 Sound on" : "🔕 Sound off"}</button>
      </div>
      ${pending.length ? html`<div class="stack">${pending.map((r) => html`
        <article class="card req ${fresh.has(r.id) ? "new" : ""}">
          ${thumb(r.design)}
          <div><b>${r.design?.name ?? "?"}</b>${uploadPills(r.design)}${wishPill(r)}<br>
            <span class="small">${r.maker_name} · ${fmtAgo(r.created_at)}</span><br>
            <span class="small muted">${r.design?.printer_model} · ${fmtDuration(r.design?.print_seconds)} · ${fmtGrams(r.design?.filament_grams)}${r.design?.original_name ? ` · ${r.design.original_name}` : ""}</span></div>
          <div class="actions">
            ${r.design?.source === "upload" ? html`<button class="btn ghost sm" data-action="download" data-id="${r.id}">⬇ File</button>
              <button class="btn ghost sm" data-action="attach" data-id="${r.id}">${r.design.needs_slicing ? "Attach sliced file" : "Replace file"}</button>` : ""}
            <button class="btn ghost big" data-action="reject" data-id="${r.id}">Reject</button>
            ${r.design?.needs_slicing ? "" : html`<button class="btn ok big" data-action="approve" data-id="${r.id}">Approve</button>`}
          </div>
        </article>`)}</div>`
        : html`<div class="empty-state card"><div class="icon">✨</div><p>No pending requests.</p></div>`}

      <h2 class="section-title">Active</h2>
      ${active.length ? html`<div class="stack">${active.map((r) => html`
        <article class="card stack">
          <div class="row"><b class="grow">${r.design?.name} <span class="muted small">for ${r.maker_name}</span>
            ${r.design?.filament_type ? html` ${filamentPill(r.design.filament_type, r.design.filament_color)}` : ""}${wishPill(r)}</b>
            <span class="pill ${ADMIN_STATUS_TONE[r.status]}">${r.status}${r.approved_via === "auto" ? " · auto" : ""}</span></div>
          <div class="small muted">${r.printer_id ? r.printer_id.toUpperCase() : "no printer"}${r.reason && r.status === "queued" ? ` · ${r.reason}` : ""}${r.started_at ? ` · started ${fmtTime(r.started_at)}` : ""}</div>
          ${r.status === "printing" ? html`<div class="progress"><div style="width:${r.progress}%"></div></div>
            <div class="small">${r.progress}% · ${fmtDuration(r.remaining_seconds)} left ${r.control_requested ? html`· <b>${r.control_requested} requested…</b>` : ""}</div>` : ""}
          <div class="row">
            ${r.status === "queued" ? html`<button class="btn ok sm" data-action="approve" data-id="${r.id}">Send again</button>
              <button class="btn ghost sm" data-action="reject" data-id="${r.id}">Reject</button>` : ""}
            ${r.status === "printing" && r.control_requested !== "stop" ? html`<button class="btn ghost sm" data-action="${raw(r.control_requested === "pause" ? "resume" : "pause")}" data-id="${r.id}">${r.control_requested === "pause" ? "Resume" : "Pause"}</button>` : ""}
            <span class="spacer"></span>
            ${r.control_requested !== "stop" ? html`<button class="btn danger" data-action="stop" data-id="${r.id}">Stop print</button>` : ""}
          </div>
        </article>`)}</div>`
        : html`<p class="muted">Nothing printing right now.</p>`}

      <h2 class="section-title">Recent</h2>
      <div class="card">${recent.length ? recent.map((r) => html`<div class="list-row"><span class="grow">${r.design?.name} · ${r.maker_name}
        <br><span class="small muted">${fmtTime(r.finished_at ?? r.created_at)}${r.reason ? ` · ${r.reason}` : ""}</span></span>
        <span class="pill ${ADMIN_STATUS_TONE[r.status]}">${r.status}</span></div>`) : html`<p class="muted">None yet.</p>`}</div>`.value;
  };

  const find = (el: HTMLElement) => [...pending, ...active].find((r) => r.id === Number(el.dataset.id))!;
  const off = onAction(ctx.main, {
    sound: () => {
      const on = localStorage.getItem("qp_sound") !== "1";
      if (on) unlockSound();
      localStorage.setItem("qp_sound", on ? "1" : "0");
      if (on) ding();
      render();
    },
    approve: (el) => approveDialog(ctx, find(el), printers, active, designs),
    "admin-upload": async () => {
      const settings = await ctx.api.getSettings();
      uploadForm({
        title: "Print a file", models: [...new Set(printers.map((p) => p.model))], maxMb: settings.upload_max_mb ?? 50,
        submit: "Add to queue", note: "Adds a request in your name. Sliced files go straight to the approve step.",
        onSubmit: async (u) => {
          const r = await ctx.api.uploadAndRequest(u);
          toastUploaded(u.sliced);
          await load();
          const req = pending.find((x) => x.id === r.id);
          if (req && !req.design?.needs_slicing) approveDialog(ctx, req, printers, active, designs);
        },
      });
    },
    download: async (el) => {
      const r = find(el);
      const url = r.design ? await ctx.api.fileUrl(r.design).catch(() => null) : null;
      if (!url) return toast(ctx.api.mode === "demo" ? "Files aren't stored in demo mode" : "Couldn't get a download link", "error");
      window.open(url, "_blank", "noopener");
    },
    attach: (el) => {
      const r = find(el);
      uploadForm({
        title: `Sliced file for ${r.design?.name ?? "request"}`, slicedOnly: true, maxMb: 500, submit: "Attach",
        models: [...new Set([r.design?.printer_model ?? "", ...printers.map((p) => p.model)].filter(Boolean))],
        note: "Slice the maker's file in Bambu Studio (or Bambuddy), export the plate as a sliced file, and attach it here.",
        onSubmit: async (u) => { await ctx.api.attachSlicedFile(r.id, u); toast("Sliced file attached: ready to approve"); },
      });
    },
    reject: async (el) => {
      const r = find(el);
      const reason = await confirmDialog({ title: `Reject ${r.design?.name}?`, body: `For ${r.maker_name}.`, confirm: "Reject", reason: "Not possible right now" });
      if (reason !== null) void wrap(() => ctx.api.reject(r.id, reason), "Rejected");
    },
    stop: async (el) => {
      const r = find(el);
      const offline = !bridgeOnline(bridge?.last_seen ?? null);
      const reason = await confirmDialog({
        title: "Stop this print?", confirm: "Stop print", danger: true, reason: "Stopped by the team",
        body: `${r.design?.name} for ${r.maker_name} on ${r.printer_id?.toUpperCase() ?? "?"}. This can't be undone.` +
          (offline && r.status === "printing" ? " The bridge is offline: the stop runs when it reconnects. Use the printer screen if urgent." : ""),
      });
      if (reason !== null) void wrap(() => ctx.api.stop(r.id, reason), r.status === "printing" ? "Stop sent" : "Stopped");
    },
    pause: (el) => void wrap(() => ctx.api.control(Number(el.dataset.id), "pause"), "Pause sent"),
    resume: (el) => void wrap(() => ctx.api.control(Number(el.dataset.id), "resume"), "Resume sent"),
  });
  if (localStorage.getItem("qp_sound") === "1") unlockSound();
  const unsub = ctx.api.subscribe(["print_requests", "printers", "bridge_status"], debounce(() => void load(), 250));
  const tick = setInterval(() => void load(), 20_000);   // refresh "x min ago" + bridge offline detection
  await load();
  return () => { off(); unsub(); clearInterval(tick); };
}

// ------------------------------------------------------------------ printers
export async function mountPrinters(ctx: Ctx) {
  ctx.main.innerHTML = `<div class="skel line"></div>`;
  let printers: Printer[] = [];
  let settings: EventSettings;
  let bridge: BridgeStatus | null = null;
  let jobs: PrintRequest[] = [];
  const snaps: Record<string, string | null> = {};
  let roiEdit: { id: string; roi: Roi } | null = null;

  const load = async () => {
    [printers, settings, bridge, jobs] = await Promise.all([
      ctx.api.listPrinters(), ctx.api.getSettings(), ctx.api.getBridgeStatus(), ctx.api.listRequests(["printing", "approved"]),
    ]);
    await Promise.all(printers.filter((p) => p.camera_available).map(async (p) => {
      snaps[p.id] = await ctx.api.snapshotUrl(p.last_plate_check?.snapshot_paths?.at(-1) && (p.last_plate_check.at > (p.snapshot_at ?? "")) ? p.last_plate_check.snapshot_paths.at(-1)! : p.snapshot_path);
    }));
    if (!roiEdit) render();
  };

  const roiBox = (r: Roi | null) => r ? html`<div class="roi" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%"></div>` : "";

  const card = (p: Printer) => {
    const tone = printerTone(p.status, p.needs_plate_clear);
    const job = jobs.find((j) => j.id === p.current_request_id || (j.printer_id === p.id && j.status === "printing"));
    const pc = p.last_plate_check;
    const editing = roiEdit?.id === p.id;
    return html`<article class="card printer ${tone} stack">
      <div class="row"><h2 style="margin:0" class="grow">${p.name}</h2>
        <span class="pill ${tone}">${printerLabel(p.status, p.needs_plate_clear)}</span></div>
      <div class="kv">
        <div><span class="muted">Progress</span><b>${p.status === "printing" || p.status === "paused" ? `${p.progress ?? 0}%` : "–"}</b></div>
        <div><span class="muted">Time left</span><b>${p.status === "printing" ? fmtDuration(p.remaining_seconds) : "–"}</b></div>
        <div><span class="muted">Nozzle / bed</span><b>${fmtTemp(p.nozzle_temp)} / ${fmtTemp(p.bed_temp)}</b></div>
      </div>
      ${p.status === "printing" || p.status === "paused" ? html`<div class="progress"><div style="width:${p.progress ?? 0}%"></div></div>` : ""}
      <div class="small">Filament:${loadedPills(p)}</div>
      ${job ? html`<div class="small">Now: <b>${job.design?.name}</b> for ${job.maker_name}</div>` : ""}
      ${p.hms_errors?.length ? html`<div class="error">${p.hms_errors.length} printer error(s): check the printer screen.</div>` : ""}
      ${p.last_job_outcome === "failed" || p.last_job_outcome === "stopped" ? html`<div class="small error">Last job ${p.last_job_outcome}: inspect the printer.</div>` : ""}
      ${p.needs_plate_clear && p.status !== "printing" ? html`<button class="btn primary block" data-action="plate" data-id="${p.id}">✋ I removed the print: mark plate clear</button>` : ""}
      <div class="small muted">Last report ${fmtAgo(p.last_seen)} · ${p.gcode_state ?? "?"}</div>
      ${p.camera_available ? html`
        <div class="snapshot" data-snap="${p.id}">
          ${snaps[p.id] ? html`<img src="${snaps[p.id]!}" alt="Camera view of ${p.name}" draggable="false">` : html`<div class="empty">No snapshot yet</div>`}
          ${roiBox(editing ? roiEdit!.roi : p.plate_roi)}
        </div>
        <div class="small muted">${p.snapshot_at ? `Snapshot ${fmtAgo(p.snapshot_at)}` : ""}${p.reference_at ? ` · Empty plate calibrated ${fmtAgo(p.reference_at)}` : " · Not calibrated"}</div>
        ${editing ? html`<p class="small"><b>Drag on the image</b> to draw the build plate area to check.</p>
          <div class="row"><button class="btn ghost sm" data-action="roi-cancel">Cancel</button><span class="spacer"></span><button class="btn primary sm" data-action="roi-save" data-id="${p.id}">Save area</button></div>`
        : html`<div class="row">
            <button class="btn ghost sm" data-action="snap" data-id="${p.id}">📷 Refresh</button>
            <button class="btn ghost sm" data-action="calibrate" data-id="${p.id}">Calibrate empty plate</button>
            <button class="btn ghost sm" data-action="roi" data-id="${p.id}">Edit plate area</button></div>`}
        ${p.auto_print_supported ? html`
          <label class="switch"><span><b>Auto-print when plate is clear</b><br><span class="small muted">${settings.auto_print_global ? "Skips manual approval only if every safety check passes." : "Global auto-print is OFF (kill switch above)."}</span></span>
            <input type="checkbox" role="switch" data-action="auto" data-id="${p.id}" ${raw(p.auto_print_enabled ? "checked" : "")}></label>
          ${pc ? html`<div class="verdict ${pc.allowed ? "ok" : "danger"}">
              <b>${pc.allowed ? "✅ Plate clear" : "⛔ Not auto-started"}</b>${pc.confidence != null ? ` · confidence ${pc.confidence.toFixed(2)}` : ""}${pc.dry_run ? " · dry run" : ""} · ${fmtAgo(pc.at)}
              <div>${pc.summary}</div>
              <details><summary>All checks</summary><ul>${pc.checks.map((c) => html`<li>${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}</li>`)}</ul></details>
            </div>` : html`<p class="small muted">No auto-print decision yet.</p>`}` : ""}` : ""}
    </article>`;
  };

  const render = () => {
    ctx.main.innerHTML = html`
      ${bridgeBanner(bridge)}
      <div class="card" style="margin-bottom:var(--space-4)">
        <label class="switch"><span><b>Auto-print (all printers)</b><br><span class="small muted">Kill switch: turn off to require manual approval everywhere.</span></span>
          <input type="checkbox" role="switch" data-action="global-auto" ${raw(settings.auto_print_global ? "checked" : "")}></label>
      </div>
      <div class="printer-grid">${printers.map(card)}</div>`.value;
  };

  // ROI drawing (pointer events: works with touch and mouse)
  let drag: { x: number; y: number; el: HTMLElement } | null = null;
  const rel = (e: PointerEvent, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const onDown = (e: PointerEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-snap]");
    if (!el || roiEdit?.id !== el.dataset.snap) return;
    el.setPointerCapture(e.pointerId);
    drag = { ...rel(e, el), el };
  };
  const onMove = (e: PointerEvent) => {
    if (!drag || !roiEdit) return;
    const p = rel(e, drag.el);
    roiEdit.roi = { x: Math.min(drag.x, p.x), y: Math.min(drag.y, p.y), w: Math.abs(p.x - drag.x), h: Math.abs(p.y - drag.y) };
    const box = drag.el.querySelector<HTMLElement>(".roi") ?? Object.assign(document.createElement("div"), { className: "roi" });
    Object.assign(box.style, { left: `${roiEdit.roi.x * 100}%`, top: `${roiEdit.roi.y * 100}%`, width: `${roiEdit.roi.w * 100}%`, height: `${roiEdit.roi.h * 100}%` });
    drag.el.append(box);
  };
  const onUp = () => { drag = null; };
  ctx.main.addEventListener("pointerdown", onDown);
  ctx.main.addEventListener("pointermove", onMove);
  ctx.main.addEventListener("pointerup", onUp);

  const nowIso = () => new Date().toISOString();
  const off = onAction(ctx.main, {
    plate: async (el) => {
      const ok = await confirmDialog({ title: "Plate clear?", body: "Only confirm after you removed the print and checked the plate is clean and empty.", confirm: "Yes, it's clear", checkbox: "I checked the plate with my own eyes" });
      if (ok !== null) void wrap(() => ctx.api.markPlateClear(el.dataset.id!), "Plate marked clear");
    },
    snap: (el) => void wrap(() => ctx.api.updatePrinter(el.dataset.id!, { snapshot_requested_at: nowIso() }), "Snapshot requested"),
    calibrate: async (el) => {
      const ok = await confirmDialog({ title: "Calibrate empty plate?", body: "Make sure the plate is clean, empty and in its normal position, with event lighting on. The camera image becomes the reference for auto-print.", confirm: "Take reference" });
      if (ok !== null) void wrap(() => ctx.api.updatePrinter(el.dataset.id!, { calibrate_requested_at: nowIso() }), "Calibration requested");
    },
    roi: (el) => { const p = printers.find((x) => x.id === el.dataset.id)!; roiEdit = { id: p.id, roi: p.plate_roi ?? { x: 0.1, y: 0.35, w: 0.8, h: 0.6 } }; render(); },
    "roi-cancel": () => { roiEdit = null; render(); },
    "roi-save": (el) => {
      const r = roiEdit!.roi;
      if (r.w < 0.05 || r.h < 0.05) return toast("Draw a bigger area", "error");
      const roi = { x: +r.x.toFixed(3), y: +r.y.toFixed(3), w: +r.w.toFixed(3), h: +r.h.toFixed(3) };
      roiEdit = null;
      void wrap(() => ctx.api.updatePrinter(el.dataset.id!, { plate_roi: roi }), "Plate area saved").then(load);
    },
    auto: (el) => {
      const on = (el as HTMLInputElement).checked;
      void wrap(() => ctx.api.updatePrinter(el.dataset.id!, { auto_print_enabled: on }), on ? "Auto-print on for this printer" : "Auto-print off");
    },
    "global-auto": (el) => {
      const on = (el as HTMLInputElement).checked;
      void wrap(() => ctx.api.updateSettings({ auto_print_global: on }), on ? "Auto-print enabled" : "Auto-print disabled everywhere");
    },
  });
  const unsub = ctx.api.subscribe(["printers", "settings", "print_requests", "bridge_status"], debounce(() => void load(), 400));
  await load();
  return () => {
    off(); unsub();
    ctx.main.removeEventListener("pointerdown", onDown);
    ctx.main.removeEventListener("pointermove", onMove);
    ctx.main.removeEventListener("pointerup", onUp);
  };
}

// ------------------------------------------------------------------ catalog
export async function mountAdminCatalog(ctx: Ctx) {
  ctx.main.innerHTML = `<div class="skel line"></div>`;
  let designs: Design[] = [];
  let settings: EventSettings;
  let models: string[] = [];

  const load = async () => {
    const printers = await ctx.api.listPrinters();
    models = [...new Set(printers.map((p) => p.model))];
    [designs, settings] = await Promise.all([ctx.api.listDesigns(), ctx.api.getSettings()]);
    render();
  };

  const maxMin = () => (settings.max_print_seconds == null ? 241 : Math.round(settings.max_print_seconds / 60));
  const render = () => {
    // main designs, each followed by its filament versions
    const mains = designs.filter((d) => !d.variant_of || !designs.some((m) => m.id === d.variant_of));
    const ordered = mains.flatMap((m) => [m, ...designs.filter((v) => v.variant_of === m.id)]);
    const vis = ordered.map((d) => [d, designVisibility(designs.find((m) => m.id === d.variant_of) ?? d, settings)] as const);
    const shown = vis.filter(([d, v]) => v === "visible" && !d.variant_of && d.enabled).length;
    const max = maxMin();
    ctx.main.innerHTML = html`
      <section class="card stack">
        <h2>Print-time filter</h2>
        <div class="presets" role="group" aria-label="Presets">${TIME_PRESETS.map((p) => html`
          <button class="btn sm ghost" data-action="preset" data-max="${p.max ?? ""}" aria-pressed="${settings.max_print_seconds === p.max && settings.min_print_seconds == null}">${p.label}</button>`)}</div>
        <label class="field">Maximum print time: <b id="maxlabel">${max > 240 ? "no limit" : fmtDuration(max * 60)}</b>
          <input type="range" min="5" max="241" step="5" value="${max}" data-range="max" aria-label="Maximum print time in minutes"></label>
        <label class="field">Minimum print time: <b id="minlabel">${settings.min_print_seconds ? fmtDuration(settings.min_print_seconds) : "none"}</b>
          <input type="range" min="0" max="120" step="5" value="${Math.round((settings.min_print_seconds ?? 0) / 60)}" data-range="min" aria-label="Minimum print time in minutes"></label>
        <p class="small muted">${shown} of ${mains.length} designs visible to makers. Changes apply instantly.</p>
      </section>
      <h2 class="section-title">Designs <span class="spacer"></span>
        <label class="btn primary sm">＋ Add sliced file<input type="file" accept=".3mf" data-upload hidden multiple></label></h2>
      <p class="small muted">Sliced .gcode.3mf files you put in the Supabase <b>designs</b> storage bucket show up here within a minute
        (the bridge reads them). Add a filament version when the same design is sliced for another filament: makers pick a filament,
        and you pick the version that matches the printer when you approve.</p>
      <div class="card">${vis.length ? vis.map(([d, v]) => html`
        <div class="list-row ${v !== "visible" || !d.enabled ? "dim" : ""}" ${raw(d.variant_of ? 'style="padding-left:var(--space-6, 32px)"' : "")}>
          ${d.thumbnail_url ? html`<img src="${assetUrl(d.thumbnail_url)}" alt="" loading="lazy">` : html`<img alt="">`}
          <div class="grow"><b>${d.variant_of ? "↳ " : ""}${d.name}</b> ${d.filament_type || d.filament_color ? filamentPill(d.filament_type, d.filament_color) : html`<span class="small muted">filament unknown</span>`}<br>
            <span class="small muted">${d.printer_model} · ${fmtDuration(d.print_seconds)} · ${fmtGrams(d.filament_grams)}</span><br>
            ${v === "hidden-by-filter" ? html`<span class="pill warn">hidden by time filter</span>` : v === "force-hidden" ? html`<span class="pill danger">always hidden</span>` : v === "disabled" ? html`<span class="pill idle">disabled</span>` : d.force_visible ? html`<span class="pill ok">always shown</span>` : ""}
          </div>
          <div class="stack catalog-ctl">
            <label class="check small"><input type="checkbox" data-toggle="${d.id}" ${raw(d.enabled ? "checked" : "")}> Enabled</label>
            ${d.variant_of ? "" : html`<select data-override="${d.id}" aria-label="Override for ${esc(d.name)}">
              <option value="" ${raw(d.force_visible == null ? "selected" : "")}>Follow filter</option>
              <option value="true" ${raw(d.force_visible === true ? "selected" : "")}>Always show</option>
              <option value="false" ${raw(d.force_visible === false ? "selected" : "")}>Always hide</option>
            </select>`}
            ${designs.some((x) => x.variant_of === d.id) ? "" : html`<select data-variant="${d.id}" aria-label="Filament version of">
              <option value="">Its own design</option>
              ${mains.filter((m) => m.id !== d.id && m.printer_model === d.printer_model).map((m) => html`<option value="${m.id}" ${raw(d.variant_of === m.id ? "selected" : "")}>Version of: ${m.name}</option>`)}
            </select>`}
            ${d.variant_of ? "" : html`<label class="btn ghost sm">＋ Filament version<input type="file" accept=".3mf" data-addversion="${d.id}" hidden></label>`}
          </div>
        </div>`) : html`<div class="empty-state"><div class="icon">📦</div><p>No designs yet. Add a sliced .gcode.3mf file.</p></div>`}</div>`.value;
  };

  const saveFilter = debounce((patch: Partial<EventSettings>) => void wrap(() => ctx.api.updateSettings(patch)), 400);
  const onInput = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.range === "max") {
      const v = Number(t.value);
      ctx.main.querySelector("#maxlabel")!.textContent = v > 240 ? "no limit" : fmtDuration(v * 60);
      settings.max_print_seconds = v > 240 ? null : v * 60;
      saveFilter({ max_print_seconds: settings.max_print_seconds, min_print_seconds: settings.min_print_seconds });
    } else if (t.dataset.range === "min") {
      const v = Number(t.value);
      ctx.main.querySelector("#minlabel")!.textContent = v ? fmtDuration(v * 60) : "none";
      settings.min_print_seconds = v ? v * 60 : null;
      if (settings.max_print_seconds != null && settings.min_print_seconds != null && settings.min_print_seconds > settings.max_print_seconds) {
        settings.max_print_seconds = settings.min_print_seconds;
      }
      saveFilter({ max_print_seconds: settings.max_print_seconds, min_print_seconds: settings.min_print_seconds });
    }
  };
  const onChange = async (e: Event) => {
    const t = e.target as HTMLInputElement & HTMLSelectElement;
    if (t.dataset.toggle) await wrap(() => ctx.api.updateDesign(Number(t.dataset.toggle), { enabled: t.checked }));
    else if (t.dataset.override !== undefined) {
      const v = t.value === "" ? null : t.value === "true";
      await wrap(() => ctx.api.updateDesign(Number(t.dataset.override), { force_visible: v }));
    } else if (t.dataset.variant !== undefined) {
      await wrap(() => ctx.api.updateDesign(Number(t.dataset.variant), { variant_of: t.value ? Number(t.value) : null }),
        t.value ? "Linked as a filament version" : "Now its own design");
      void load();
    } else if (t.dataset.addversion !== undefined && t.files?.length) {
      await uploadDialog(t.files[0], designs.find((d) => d.id === Number(t.dataset.addversion)));
      t.value = "";
    } else if (t.dataset.upload !== undefined && t.files?.length) {
      for (const f of [...t.files]) await uploadDialog(f);
      t.value = "";
    }
    if (t.dataset.range) void load();
  };

  const uploadDialog = async (file: File, main?: Design) => {
    let info;
    try { info = await readThreeMf(file); } catch (e) { return toast(`${file.name}: ${errorMessage(e)}`, "error", 6000); }
    if (main && info.printer_model && info.printer_model !== main.printer_model) {
      return toast(`${file.name} is sliced for ${info.printer_model}; ${main.name} is for ${main.printer_model}.`, "error", 6000);
    }
    const thumbUrl = info.thumbnail ? URL.createObjectURL(info.thumbnail) : "";
    await new Promise<void>((resolve) => {
      const d = sheet(html`<form class="stack">
        <h2>${main ? html`Filament version of ${main.name}` : "Add design"}</h2>
        <p>${info!.filament_type || info!.filament_color ? html`Sliced for ${filamentPill(info!.filament_type, info!.filament_color)}` : html`<span class="small error">⚠ The file doesn't say which filament it's for.</span>`}</p>
        ${thumbUrl ? html`<div class="thumb-lg"><img src="${thumbUrl}" alt=""></div>` : ""}
        ${info!.warnings.map((w) => html`<p class="small error">⚠ ${w}</p>`)}
        <label class="field">Name <input type="text" name="name" value="${main?.name ?? prettyName(file.name)}" maxlength="80" required></label>
        <label class="field">Printer model <select name="model" required>
          ${[...new Set([...(info!.printer_model ? [info!.printer_model] : []), ...models])].map((m) => html`<option ${raw(m === info!.printer_model ? "selected" : "")}>${m}</option>`)}
        </select></label>
        <div class="row">
          <label class="field grow">Print time (min) <input type="number" name="mins" min="0" value="${info!.print_seconds != null ? Math.round(info!.print_seconds / 60) : ""}"></label>
          <label class="field grow">Filament (g) <input type="number" name="grams" min="0" step="0.1" value="${info!.filament_grams ?? ""}"></label>
        </div>
        <p class="small muted">The file is uploaded to Supabase Storage; the bridge downloads it when the job starts.</p>
        <div class="row"><button type="button" class="btn ghost" data-cancel>Cancel</button><span class="spacer"></span><button class="btn primary">Add to catalog</button></div>
      </form>`);
      d.addEventListener("close", () => { URL.revokeObjectURL(thumbUrl); resolve(); });
      d.querySelector("[data-cancel]")!.addEventListener("click", () => d.close());
      d.querySelector("form")!.addEventListener("submit", async (e) => {
        e.preventDefault();
        const f = new FormData(e.target as HTMLFormElement);
        const name = String(f.get("name")).trim();
        const mins = f.get("mins") === "" ? null : Number(f.get("mins"));
        try {
          let slug = slugify(main ? `${main.slug}-${info!.filament_type ?? "v"}-${(info!.filament_color ?? "").slice(1)}` : file.name);
          for (let n = 2; main && designs.some((x) => x.slug === slug); n++) slug = slugify(`${main.slug}-${info!.filament_type ?? "v"}-${n}`);
          await ctx.api.createDesign({
            slug, name, printer_model: String(f.get("model")),
            filament_type: info!.filament_type, filament_color: info!.filament_color, variant_of: main?.id ?? null,
            print_seconds: mins == null ? null : Math.round(mins * 60),
            filament_grams: f.get("grams") === "" ? null : Number(f.get("grams")),
            plate: info!.plate, file, thumbnail: info!.thumbnail, sha256: info!.sha256,
          });
          toast(`${name} added`);
          d.close();
        } catch (ex) { toast(errorMessage(ex), "error", 6000); }
      });
    });
    void load();
  };

  const off = onAction(ctx.main, {
    preset: (el) => {
      const max = el.dataset.max ? Number(el.dataset.max) : null;
      void wrap(() => ctx.api.updateSettings({ max_print_seconds: max, min_print_seconds: null }), "Filter updated").then(load);
    },
  });
  ctx.main.addEventListener("input", onInput);
  ctx.main.addEventListener("change", onChange);
  const unsub = ctx.api.subscribe(["designs", "settings"], debounce(() => {
    if (!(document.activeElement as HTMLInputElement)?.dataset?.range) void load();
  }, 500));
  await load();
  return () => { off(); unsub(); ctx.main.removeEventListener("input", onInput); ctx.main.removeEventListener("change", onChange); };
}

// ------------------------------------------------------------------ settings
export async function mountSettings(ctx: Ctx) {
  ctx.main.innerHTML = `<div class="skel line"></div>`;
  const [settings, priv, admins, audit] = await Promise.all([
    ctx.api.getSettings(), ctx.api.getPrivateSettings(), ctx.api.listAdmins().catch(() => []), ctx.api.listAudit(100),
  ]);
  const fmtDetails = (d: Record<string, unknown>) => {
    const s = JSON.stringify(d);
    return s.length > 220 ? s.slice(0, 220) + "…" : s;
  };
  ctx.main.innerHTML = html`
    <form class="card stack" id="event">
      <h2>Event</h2>
      <label class="field">Event name <input type="text" name="event_name" value="${settings.event_name}" maxlength="60"></label>
      <label class="field">Event code <span class="hint">(makers type this; changing it asks everyone to re-enter)</span>
        <input type="text" name="event_code" class="code" value="${priv.event_code}" minlength="3" maxlength="32" required></label>
      <div class="row">
        <label class="field grow">Active requests per maker <input type="number" name="per_maker_limit" min="1" max="10" value="${settings.per_maker_limit}"></label>
        <label class="field grow">Cooldown (s) <input type="number" name="request_cooldown_seconds" min="0" max="3600" value="${settings.request_cooldown_seconds}"></label>
      </div>
      <label class="switch"><span><b>Pause all requests</b> <span class="small muted">(kiosk paused)</span></span>
        <input type="checkbox" role="switch" name="paused" ${raw(settings.paused ? "checked" : "")}></label>
      <label class="field">Message while paused <input type="text" name="paused_message" value="${settings.paused_message ?? ""}" maxlength="140"></label>
      <label class="switch"><span><b>Auto-print allowed</b> <span class="small muted">(global kill switch)</span></span>
        <input type="checkbox" role="switch" name="auto_print_global" ${raw(settings.auto_print_global ? "checked" : "")}></label>
      <h2 style="margin-top:var(--space-4)">Notifications</h2>
      <p class="small muted">Admins install the free <a href="https://ntfy.sh" target="_blank" rel="noopener">ntfy</a> app and subscribe to this topic. Use a long, hard-to-guess name.</p>
      <label class="field">ntfy topic <input type="text" name="ntfy_topic" value="${priv.ntfy_topic ?? ""}" placeholder="e.g. quickprint-7f3k29xq" maxlength="64" pattern="[A-Za-z0-9_-]*"></label>
      <label class="field">ntfy server <input type="text" name="ntfy_server" value="${priv.ntfy_server}"></label>
      <div class="row"><button type="button" class="btn ghost" data-action="test-ntfy">Send test notification</button><span class="spacer"></span>
        <button class="btn primary">Save settings</button></div>
    </form>

    <section class="card stack" style="margin-top:var(--space-4)" id="wifi">
      <h2>Venue Wi-Fi</h2>
      <p class="small muted">Makers on these networks join without the event code. Browsers can't see the Wi-Fi name, so the
        network is recognised by its <b>public IP address</b>: every phone on the venue Wi-Fi shares the router's public IP.
        Open this page on the venue Wi-Fi and tap <b>Add the network I'm on</b>. Anyone on that Wi-Fi (or a hotspot
        sharing the same internet line) can join, so change it if the venue's IP changes.</p>
      <div class="chips" id="nets"></div>
      <div class="row">
        <button type="button" class="btn primary sm" data-action="net-here">Add the network I'm on</button>
        <span class="small muted" id="myip"></span>
      </div>
      <form class="row" id="net-add"><label class="field grow">Or type an IP or range
        <input type="text" name="net" placeholder="e.g. 203.0.113.7 or 203.0.113.0/24" autocomplete="off"></label><button class="btn sm">Add</button></form>
      <label class="field">Name shown to Makers <input type="text" id="net-label" value="${priv.trusted_network_label}" maxlength="40"></label>
    </section>

    <section class="card stack" style="margin-top:var(--space-4)">
      <h2>Team</h2>
      <div>${admins.map((a) => html`<div class="list-row"><span class="grow">${a.display_name}<br><span class="small muted">${a.email}</span></span></div>`)}</div>
      <form class="row" id="promote"><label class="field grow">Make admin (they must log in once first)
        <input type="email" name="email" placeholder="name@example.org" required></label><button class="btn">Promote</button></form>
    </section>

    <section class="card" style="margin-top:var(--space-4)">
      <h2>Audit log</h2>
      <div class="audit">${audit.length ? audit.map((a) => html`<div><b>${fmtTime(a.at)}</b> ${a.actor_label} · ${a.action} ${a.target ?? ""}<br><span class="muted">${fmtDetails(a.details)}</span></div>`) : html`<p class="muted">Nothing yet.</p>`}</div>
    </section>

    <section class="card stack" style="margin-top:var(--space-4)">
      <h2>After the event</h2>
      <p class="small">Removes maker names and contact details (requests are kept anonymised for stats) and cancels anything still waiting.</p>
      <button class="btn danger" data-action="purge">Purge maker data</button>
      <button class="btn ghost" data-action="signout">Sign out</button>
    </section>`.value;

  const form = ctx.main.querySelector<HTMLFormElement>("#event")!;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const pub: Partial<EventSettings> = {
      event_name: String(f.get("event_name")).trim() || "Quick Print",
      per_maker_limit: Number(f.get("per_maker_limit")),
      request_cooldown_seconds: Number(f.get("request_cooldown_seconds")),
      paused: f.get("paused") === "on",
      paused_message: String(f.get("paused_message")),
      auto_print_global: f.get("auto_print_global") === "on",
    };
    const code = String(f.get("event_code")).trim().toUpperCase();
    if (code !== priv.event_code.toUpperCase()) {
      const ok = await confirmDialog({ title: "Change the event code?", body: "Makers who already joined must enter the new code before their next request.", confirm: "Change code" });
      if (ok === null) return;
    }
    await wrap(async () => {
      await ctx.api.updateSettings(pub);
      await ctx.api.updatePrivateSettings({ event_code: code, ntfy_topic: String(f.get("ntfy_topic")).trim() || null, ntfy_server: String(f.get("ntfy_server")).trim() || "https://ntfy.sh" });
      priv.event_code = code;
    }, "Settings saved");
  });
  ctx.main.querySelector<HTMLFormElement>("#promote")!.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = new FormData(e.target as HTMLFormElement).get("email") as string;
    await wrap(() => ctx.api.promoteAdmin(email), `${email} is now an admin`);
  });
  // ---- venue Wi-Fi
  let nets = [...(priv.trusted_networks ?? [])];
  const $nets = ctx.main.querySelector<HTMLElement>("#nets")!;
  const paintNets = () => {
    $nets.innerHTML = nets.length
      ? nets.map((n) => html`<span class="chip">${n}<button type="button" data-action="net-del" data-net="${n}" aria-label="Remove ${n}">✕</button></span>`.value).join("")
      : html`<span class="small muted">No networks yet: everyone needs the event code.</span>`.value;
  };
  const saveNets = (next: string[], msg: string) => wrap(async () => {
    const label = ctx.main.querySelector<HTMLInputElement>("#net-label")!.value.trim() || "venue Wi-Fi";
    await ctx.api.updatePrivateSettings({ trusted_networks: next, trusted_network_label: label });
    nets = next; priv.trusted_networks = next; priv.trusted_network_label = label; paintNets();
  }, msg);
  paintNets();
  void ctx.api.adminCurrentIp().then((ip) => {
    ctx.main.querySelector<HTMLElement>("#myip")!.textContent = ip ? `You're on ${ip}${ipInNetworks(ip, nets) ? " (already added)" : ""}` : "Couldn't detect your IP";
  }).catch(() => {});
  ctx.main.querySelector<HTMLFormElement>("#net-add")!.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = (e.target as HTMLFormElement).elements.namedItem("net") as HTMLInputElement;
    const n = normaliseNetwork(input.value);
    if (!n) return toast("That's not an IP address or range", "error");
    if (nets.includes(n)) return toast("Already added");
    await saveNets([...nets, n], `Added ${n}`);
    input.value = "";
  });
  ctx.main.querySelector<HTMLInputElement>("#net-label")!.addEventListener("change", () => void saveNets(nets, "Saved"));

  const off = onAction(ctx.main, {
    "net-here": async () => {
      let ip: string | null = null;
      try { ip = await ctx.api.adminCurrentIp(); } catch (ex) { return toast(errorMessage(ex), "error"); }
      if (!ip) return toast("Couldn't detect your network", "error");
      if (nets.includes(ip)) return toast("This network is already added");
      await saveNets([...nets, ip], `Added ${ip}`);
    },
    "net-del": async (el) => {
      const n = el.dataset.net!;
      await saveNets(nets.filter((x) => x !== n), `Removed ${n}`);
    },
    "test-ntfy": async () => {
      const f = new FormData(form);
      const topic = String(f.get("ntfy_topic")).trim();
      if (!topic) return toast("Enter a topic first", "error");
      try {
        await fetch(`${String(f.get("ntfy_server")).replace(/\/$/, "")}/${encodeURIComponent(topic)}`, { method: "POST", body: "Test from Quick Print 👋", headers: { Title: "Quick Print test" } });
        toast("Test sent. Check the ntfy app.");
      } catch (ex) { toast(errorMessage(ex), "error"); }
    },
    purge: async () => {
      const ok = await confirmDialog({ title: "Purge all maker data?", body: "This removes names and contact details for every maker. It can't be undone.", confirm: "Purge", danger: true, checkbox: "The event is over" });
      if (ok === null) return;
      await wrap(async () => { const r = await ctx.api.purgeMakerData(); toast(`Purged: ${JSON.stringify(r)}`, "info", 6000); });
    },
    signout: async () => { await ctx.api.signOut(); ctx.go("#/"); },
  });
  return () => off();
}
