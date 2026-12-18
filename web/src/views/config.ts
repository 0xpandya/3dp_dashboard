// Admin Configuration dashboard: change how the bridge prints, which printers
// exist, and own-file uploads, on the fly. Everything is stored in Supabase and
// picked up by the bridge on its next tick (a few seconds), no restart needed.
//
// The Bambuddy server is on the LAN (usually plain HTTP). This page never talks
// to it: the bridge does, and reports back through the bambuddy_status table.
// That keeps the Bambuddy API key out of the browser and avoids mixed content.
import type { Ctx } from "../main";
import type { BambuddyStatus, BridgeStatus, EventSettings, KeyInfo, Printer, PrivateSettings } from "../types";
import { debounce, html, onAction, raw } from "../lib/dom";
import { confirmDialog, errorMessage, refresher, toast } from "../lib/ui";
import { fmtAgo } from "../logic/format";
import { bridgeOnline } from "../logic/status";
import { normaliseBambuddyUrl, PRINTER_ID_RE, sameModel, unlinkedBambuddy } from "../logic/bambuddy";

const KNOWN_MODELS = ["A1", "A1 mini", "P1S", "P1P", "X1C", "X1E", "P2S", "H2D"];

function wrap(fn: () => Promise<unknown>, ok?: string) {
  return fn().then(() => { if (ok) toast(ok); return true; }).catch((e) => { toast(errorMessage(e), "error", 6000); return false; });
}

export async function mountConfig(ctx: Ctx) {
  ctx.main.innerHTML = `<div class="skel line"></div>`;
  let priv: PrivateSettings;
  let settings: EventSettings;
  let printers: Printer[] = [];
  let status: BambuddyStatus | null = null;
  let key: KeyInfo = { set: false, hint: null, updated_at: null };
  let bridge: BridgeStatus | null = null;

  const load = async () => {
    [priv, settings, printers, status, key, bridge] = await Promise.all([
      ctx.api.getPrivateSettings(), ctx.api.getSettings(), ctx.api.listAllPrinters(),
      ctx.api.getBambuddyStatus().catch(() => null), ctx.api.getBambuddyKeyInfo().catch(() => key), ctx.api.getBridgeStatus(),
    ]);
  };

  // ---------------------------------------------------------------- pieces
  const statusBox = () => {
    const online = bridgeOnline(bridge?.last_seen ?? null);
    if (priv.print_backend !== "bambuddy") {
      return html`<p class="small muted">The bridge sends jobs straight to the printers listed in its printers.toml (Bambu LAN mode).</p>`;
    }
    const waiting = priv.bambuddy_check_requested_at && (!status?.checked_at || priv.bambuddy_check_requested_at > status.checked_at);
    return html`
      ${!online ? html`<div class="banner warn">⚠️ The print bridge is offline (last seen ${fmtAgo(bridge?.last_seen)}): nothing checks Bambuddy until it's back.</div>` : ""}
      ${waiting && online ? html`<p class="small muted">⏳ Asking the bridge to check Bambuddy…</p>` : ""}
      ${status?.checked_at ? (status.ok
        ? html`<div class="verdict ok"><b>✅ Connected to Bambuddy</b> · checked ${fmtAgo(status.checked_at)} · ${status.printers.length} printer${status.printers.length === 1 ? "" : "s"}
            <ul>${status.printers.map((p) => html`<li>#${p.id} <b>${p.name}</b> · ${p.model ?? "?"} · ${p.connected ? p.state ?? "connected" : "offline"}</li>`)}</ul></div>`
        : html`<div class="verdict danger"><b>⛔ Bambuddy problem</b> · checked ${fmtAgo(status.checked_at)}<div>${status.error ?? "unknown error"}</div></div>`)
        : html`<p class="small muted">Not checked yet.</p>`}`;
  };

  const bambuddyOptions = (p: Printer) => {
    const list = status?.printers ?? [];
    const linked = p.bambuddy_printer_id;
    const known = list.some((b) => b.id === linked);
    return html`<option value="">Not linked${priv.print_backend === "bambuddy" ? " (uses printers.toml)" : ""}</option>
      ${linked != null && !known ? html`<option value="${linked}" selected>Bambuddy #${linked}</option>` : ""}
      ${list.map((b) => html`<option value="${b.id}" ${raw(b.id === linked ? "selected" : "")}>#${b.id} ${b.name} (${b.model ?? "?"})${sameModel(p.model, b.model) ? "" : " ⚠ different model"}</option>`)}`;
  };

  const printerCard = (p: Printer) => {
    const b = status?.printers.find((x) => x.id === p.bambuddy_printer_id);
    const mismatch = b && !sameModel(p.model, b.model);
    return html`<form class="card stack" data-printer="${p.id}">
      <div class="row"><h3 style="margin:0" class="grow">${p.name} <span class="small muted">· id ${p.id}</span></h3>
        <span class="pill ${p.enabled ? "ok" : "idle"}">${p.enabled ? "on" : "off"}</span></div>
      <div class="row">
        <label class="field grow">Name <input type="text" name="name" value="${p.name}" maxlength="40" required></label>
        <label class="field grow">Model <input type="text" name="model" value="${p.model}" list="qp-models" maxlength="32" required></label>
        <label class="field" style="width:90px">Order <input type="number" name="sort_order" value="${p.sort_order}" min="0" max="999"></label>
      </div>
      <label class="field">Bambuddy printer <select name="bambuddy_printer_id">${bambuddyOptions(p)}</select></label>
      ${mismatch ? html`<p class="small error">⚠ Bambuddy says this is a ${b!.model}. Jobs are sliced for ${p.model}; make sure the models match.</p>` : ""}
      <label class="check"><input type="checkbox" name="enabled" ${raw(p.enabled ? "checked" : "")}> Available for printing</label>
      <label class="check"><input type="checkbox" name="camera_available" ${raw(p.camera_available ? "checked" : "")}> Has a camera (snapshots, plate check)</label>
      <label class="check"><input type="checkbox" name="auto_print_supported" ${raw(p.auto_print_supported ? "checked" : "")}> Offer auto-print (needs a camera)</label>
      <div class="row"><button type="button" class="btn danger sm" data-action="del-printer" data-id="${p.id}">Delete</button>
        <span class="spacer"></span><button class="btn primary sm">Save printer</button></div>
    </form>`;
  };

  const printerHints = () => {
    if (priv.print_backend !== "bambuddy") return html``;
    const loose = status?.ok ? unlinkedBambuddy(printers, status.printers) : [];
    return html`${status?.ok ? "" : html`<p class="small muted">Connect Bambuddy first to pick its printers from a list.</p>`}
      ${loose.map(({ printer: b, suggest }) => html`<div class="banner warn row" style="margin-bottom:var(--space-2)">
        <span class="grow">⚠️ Bambuddy's <b>${b.name}</b> (${b.model ?? "?"}${b.connected ? `, ${b.state ?? "connected"}` : ", offline"}) isn't linked to a printer here,
          so the dashboard can't show what it's doing.${suggest ? "" : " Add a printer of that model below, or link an existing one."}</span>
        ${suggest ? html`<button type="button" class="btn primary sm" data-action="link" data-printer="${suggest.id}" data-bambuddy="${b.id}">Link to ${suggest.name}</button>` : ""}
      </div>`)}
      <p class="small muted">Linked printers print through Bambuddy, and the dashboard shows their live state (including prints started in Bambuddy).
        Unlinked ones keep using the bridge's printers.toml.</p>`;
  };

  const render = () => {
    const isB = priv.print_backend === "bambuddy";
    ctx.main.innerHTML = html`
      <h1>Configuration</h1>
      <p class="small muted">Changes apply within a few seconds: the bridge re-reads them on every check. Event name, code and
        notifications are on <a href="#/admin/settings">Settings</a>; the design list is on <a href="#/admin/catalog">Catalog</a>.</p>

      <form class="card stack" id="backend">
        <h2>How jobs reach the printers</h2>
        <label class="check card" style="padding:var(--space-3)"><input type="radio" name="print_backend" value="lan" ${raw(isB ? "" : "checked")}>
          <span><b>Bridge → printers directly</b><br><span class="small muted">Bambu LAN mode, printers set up in the bridge's printers.toml.</span></span></label>
        <label class="check card" style="padding:var(--space-3)"><input type="radio" name="print_backend" value="bambuddy" ${raw(isB ? "checked" : "")}>
          <span><b>Bridge → Bambuddy</b><br><span class="small muted">Jobs go into your Bambuddy server's library and print queue. Bambuddy talks to the printers.</span></span></label>
        <label class="field">Bambuddy address <span class="hint">(as the bridge computer reaches it: http://127.0.0.1:8000 if Bambuddy runs on the bridge Pi, or its LAN / Tailscale address. Public addresses are refused.)</span>
          <input type="text" name="bambuddy_url" value="${priv.bambuddy_url ?? ""}" placeholder="http://192.168.1.20:8000" autocomplete="off" inputmode="url"></label>
        <p class="small muted">The bridge sends the API key to this address, so keep it on the lab's own network (plain http is fine there) or use https.</p>
        <div class="row"><span class="grow"></span><button class="btn primary">Save</button></div>
      </form>

      <section class="card stack" style="margin-top:var(--space-4)" id="keybox">
        <h2>Bambuddy API key</h2>
        <p class="small">${key.set ? html`🔑 A key is set (${key.hint ?? "hidden"})${key.updated_at ? `, saved ${fmtAgo(key.updated_at)}` : ""}.` : "No key set yet."}
          <span class="muted">Keys are write-only here: only the bridge can read them back.</span></p>
        <form class="row" id="keyform"><label class="field grow">${key.set ? "Replace key" : "Paste key"}
          <input type="password" name="key" autocomplete="off" placeholder="bb_…" maxlength="200" required></label><button class="btn sm">Save key</button></form>
        ${key.set ? html`<div><button type="button" class="btn ghost sm" data-action="clear-key">Remove key</button></div>` : ""}
        <details><summary class="small">How to make a key</summary>
          <ol class="small"><li>In Bambuddy, open <b>Settings → API Keys</b> and create a key for Quick Print.</li>
            <li>Tick <b>Read status</b>, <b>Queue</b>, <b>Control printer</b> and <b>Manage library</b>. Limit it to the event's printers if you like.</li>
            <li>If Bambuddy has user accounts, make the key's owner someone who may print without review, or jobs wait in Bambuddy for approval.</li>
            <li>Paste the key above. It starts with <code>bb_</code>.</li></ol></details>
      </section>

      <section class="card stack" style="margin-top:var(--space-4)">
        <div class="row"><h2 class="grow" style="margin:0">Connection</h2>
          <button type="button" class="btn ghost sm" data-action="test" ${raw(isB ? "" : "disabled")}>Test connection</button></div>
        <div id="status">${statusBox()}</div>
      </section>

      <h2 class="section-title">Printers</h2>
      <div id="printer-hints">${printerHints()}</div>
      <datalist id="qp-models">${KNOWN_MODELS.map((m) => html`<option value="${m}">`)}</datalist>
      <div class="printer-grid" id="printers">${printers.map(printerCard)}</div>
      <form class="card stack" id="addprinter" style="margin-top:var(--space-3)">
        <h3 style="margin:0">Add a printer</h3>
        <div class="row">
          <label class="field grow">Id <input type="text" name="id" placeholder="e.g. p1s-2" pattern="[a-z0-9_-]{1,32}" maxlength="32" required></label>
          <label class="field grow">Name <input type="text" name="name" placeholder="P1S #2" maxlength="40" required></label>
          <label class="field grow">Model <input type="text" name="model" list="qp-models" placeholder="P1S" maxlength="32" required></label>
        </div>
        <p class="small muted">The id is permanent and must match a [printers.&lt;id&gt;] table if the printer is in printers.toml.</p>
        <div class="row"><span class="grow"></span><button class="btn primary sm">Add printer</button></div>
      </form>

      <form class="card stack" id="uploads" style="margin-top:var(--space-4)">
        <h2>Own-file uploads</h2>
        <label class="switch"><span><b>Makers can upload their own files</b><br><span class="small muted">G-code prints after approval; .3mf, .stl, .obj and .step need slicing by the team first. Admins can always upload.</span></span>
          <input type="checkbox" role="switch" name="uploads_enabled" ${raw(settings.uploads_enabled ? "checked" : "")}></label>
        <label class="field">Largest file (MB) <input type="number" name="upload_max_mb" min="1" max="500" value="${settings.upload_max_mb ?? 50}"></label>
        <p class="small muted">Supabase's free plan caps uploads at 50 MB per file (Storage settings).</p>
        <div class="row"><span class="grow"></span><button class="btn primary">Save</button></div>
      </form>`.value;
  };

  // ---------------------------------------------------------------- events
  const onSubmit = async (e: Event) => {
    const form = e.target as HTMLFormElement;
    e.preventDefault();
    const f = new FormData(form);
    if (form.id === "backend") {
      const backend = String(f.get("print_backend")) as PrivateSettings["print_backend"];
      const rawUrl = String(f.get("bambuddy_url") ?? "");
      const url = rawUrl.trim() ? normaliseBambuddyUrl(rawUrl) : null;
      if (rawUrl.trim() && !url) return toast("That isn't a valid http(s) address", "error");
      if (backend === "bambuddy" && !url) return toast("Enter the Bambuddy address first", "error");
      if (backend !== priv.print_backend) {
        const ok = await confirmDialog({
          title: backend === "bambuddy" ? "Print through Bambuddy?" : "Print straight to the printers?",
          body: "New jobs use the new route. A printer that is busy switches when its current job ends.",
          confirm: "Switch",
        });
        if (ok === null) return;
      }
      if (await wrap(() => ctx.api.updatePrivateSettings({ print_backend: backend, bambuddy_url: url, bambuddy_check_requested_at: new Date().toISOString() }), "Saved")) {
        await load(); render();
      }
    } else if (form.id === "keyform") {
      const k = String(f.get("key") ?? "").trim();
      if (!k) return;
      if (await wrap(() => ctx.api.setBambuddyKey(k), "Key saved. The bridge is checking it…")) { await load(); render(); }
    } else if (form.id === "uploads") {
      const mb = Math.round(Number(f.get("upload_max_mb")));
      if (!(mb >= 1 && mb <= 500)) return toast("Pick 1 to 500 MB", "error");
      await wrap(() => ctx.api.updateSettings({ uploads_enabled: f.get("uploads_enabled") === "on", upload_max_mb: mb }), "Saved");
    } else if (form.id === "addprinter") {
      const id = String(f.get("id")).trim();
      if (!PRINTER_ID_RE.test(id)) return toast("Id: lowercase letters, digits, - or _ (max 32)", "error");
      if (await wrap(() => ctx.api.createPrinter({ id, name: String(f.get("name")).trim(), model: String(f.get("model")).trim(),
        sort_order: printers.length + 1 }), `${id} added`)) { await load(); render(); }
    } else if (form.dataset.printer) {
      const id = form.dataset.printer;
      const bid = String(f.get("bambuddy_printer_id") ?? "");
      const patch: Partial<Printer> = {
        name: String(f.get("name")).trim(), model: String(f.get("model")).trim(), sort_order: Number(f.get("sort_order")) || 0,
        enabled: f.get("enabled") === "on", camera_available: f.get("camera_available") === "on",
        auto_print_supported: f.get("auto_print_supported") === "on" && f.get("camera_available") === "on",
        bambuddy_printer_id: bid === "" ? null : Number(bid),
      };
      if (!patch.auto_print_supported) patch.auto_print_enabled = false;
      const dup = patch.bambuddy_printer_id != null && printers.find((p) => p.id !== id && p.bambuddy_printer_id === patch.bambuddy_printer_id);
      if (dup) return toast(`That Bambuddy printer is already linked to ${dup.name}`, "error");
      if (await wrap(() => ctx.api.updatePrinter(id, patch), "Printer saved")) { await load(); render(); }
    }
  };

  const off = onAction(ctx.main, {
    link: async (el) => {
      const id = el.dataset.printer!;
      const bid = Number(el.dataset.bambuddy);
      if (await wrap(() => ctx.api.updatePrinter(id, { bambuddy_printer_id: bid }), "Linked: the dashboard follows it within a few seconds")) { await load(); render(); }
    },
    test: () => void wrap(() => ctx.api.updatePrivateSettings({ bambuddy_check_requested_at: new Date().toISOString() }), "Asked the bridge to check Bambuddy")
      .then(async () => { await load(); refreshStatus(); }),
    "clear-key": async () => {
      const ok = await confirmDialog({ title: "Remove the Bambuddy key?", body: "Printing through Bambuddy stops until a new key is saved.", confirm: "Remove", danger: true });
      if (ok !== null && await wrap(() => ctx.api.setBambuddyKey(null), "Key removed")) { await load(); render(); }
    },
    "del-printer": async (el) => {
      const id = el.dataset.id!;
      const ok = await confirmDialog({ title: `Delete printer ${id}?`, body: "Printers with print history can't be deleted: untick “Available for printing” instead.", confirm: "Delete", danger: true });
      if (ok === null) return;
      if (await wrap(async () => {
        try { await ctx.api.deletePrinter(id); } catch (e) {
          throw /foreign key|violates|history/i.test(errorMessage(e)) ? new Error("This printer has print history: turn it off instead of deleting it") : e;
        }
      }, `${id} deleted`)) { await load(); render(); }
    },
  });

  const refreshStatus = () => {
    const box = ctx.main.querySelector<HTMLElement>("#status");
    if (box) box.innerHTML = statusBox().value;
    const hints = ctx.main.querySelector<HTMLElement>("#printer-hints");
    if (hints) hints.innerHTML = printerHints().value;
    // refresh the printer link dropdowns unless someone is editing them
    const list = ctx.main.querySelector<HTMLElement>("#printers");
    if (list && !list.contains(document.activeElement)) list.innerHTML = printers.map((p) => printerCard(p).value).join("");
  };

  ctx.main.addEventListener("submit", onSubmit);
  const unsub = ctx.api.subscribe(["bambuddy_status", "bridge_status", "printers", "settings_private"],
    debounce(refresher(async () => { await load(); refreshStatus(); }), 400));
  await load();
  render();
  return () => { off(); unsub(); ctx.main.removeEventListener("submit", onSubmit); };
}
