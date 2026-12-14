// Admin Catalog: the print-time filter, and an editor for every design and its
// filament versions (PLA, PETG, ...): add, rename, edit details, replace the
// sliced file or picture, link versions, switch on/off, delete.
import type { Ctx } from "../main";
import type { Design, EventSettings } from "../types";
import { assetUrl, debounce, esc, html, onAction, raw } from "../lib/dom";
import { confirmDialog, errorMessage, filamentPill, refresher, sheet, toast } from "../lib/ui";
import { fmtDuration, fmtGrams } from "../logic/format";
import { designVisibility, TIME_PRESETS, type Visibility } from "../logic/filter";
import { prettyName, readThreeMf, slugify, toWebp, type ThreeMfInfo } from "../lib/threemf";
import { colorName, fmtFilament, MATERIALS } from "../logic/filament";

type StateFilter = "all" | "visible" | "hidden" | "off";

const VIS_PILL: Record<Visibility, [string, string]> = {
  visible: ["ok", "shown to makers"],
  "hidden-by-filter": ["warn", "hidden by time filter"],
  "force-hidden": ["danger", "always hidden"],
  disabled: ["idle", "off"],
};

function wrap(fn: () => Promise<unknown>, ok?: string) {
  return fn().then(() => { if (ok) toast(ok); return true; }).catch((e) => { toast(errorMessage(e), "error", 6000); return false; });
}

/** "knurled-ring-l9x2.gcode.3mf" from "storage:knurled-ring-l9x2.gcode.3mf" */
const fileName = (d: Design) => d.file_path.replace(/^(storage|local):/, "").split("/").pop() ?? d.file_path;

export async function mountAdminCatalog(ctx: Ctx) {
  ctx.main.innerHTML = `<div class="skel line"></div>`;
  let designs: Design[] = [];
  let settings: EventSettings;
  let models: string[] = [];
  let printed = new Map<number, number>();
  let q = "";
  let modelFilter = "";
  let stateFilter: StateFilter = "all";

  const load = async () => {
    const printers = await ctx.api.listPrinters();
    models = [...new Set(printers.map((p) => p.model))];
    [designs, settings] = await Promise.all([ctx.api.listDesigns(), ctx.api.getSettings()]);
    try {
      const hist = await ctx.api.listHistory(null, 2000);
      printed = new Map();
      for (const h of hist) if (h.status === "done") printed.set(h.design_id, (printed.get(h.design_id) ?? 0) + 1);
    } catch { /* history is a nice-to-have here */ }
    render();
  };

  const mains = () => designs.filter((d) => !d.variant_of || !designs.some((m) => m.id === d.variant_of));
  const versionsOf = (m: Design) => designs.filter((v) => v.variant_of === m.id);
  const mainOf = (d: Design) => designs.find((m) => m.id === d.variant_of) ?? d;
  const maxMin = () => (settings.max_print_seconds == null ? 241 : Math.round(settings.max_print_seconds / 60));

  const matches = (m: Design) => {
    const all = [m, ...versionsOf(m)];
    if (q && !all.some((d) => `${d.name} ${d.description ?? ""} ${fileName(d)} ${d.filament_type ?? ""} ${colorName(d.filament_color)}`
      .toLowerCase().includes(q))) return false;
    if (modelFilter && m.printer_model !== modelFilter) return false;
    const v = designVisibility(m, settings);
    if (stateFilter === "visible") return v === "visible";
    if (stateFilter === "hidden") return v === "hidden-by-filter" || v === "force-hidden";
    if (stateFilter === "off") return v === "disabled";
    return true;
  };

  const fileRow = (d: Design, isMain: boolean) => html`
    <div class="cat-file ${d.enabled ? "" : "dim"}">
      ${d.filament_type || d.filament_color ? filamentPill(d.filament_type, d.filament_color) : html`<span class="pill idle">filament?</span>`}
      <span class="grow small"><span class="muted">${isMain ? "main file" : "version"} ·</span> ${fmtDuration(d.print_seconds)} · ${fmtGrams(d.filament_grams)}
        <br><span class="muted mono" title="${d.file_path}">${fileName(d)}</span>${printed.get(d.id) ? html` · <span class="muted">printed ${printed.get(d.id)}×</span>` : ""}</span>
      ${isMain ? "" : html`<label class="check small"><input type="checkbox" data-toggle="${d.id}" ${raw(d.enabled ? "checked" : "")}> On</label>`}
      <button class="btn ghost sm" data-action="edit" data-id="${d.id}">Edit</button>
    </div>`;

  const card = (m: Design) => {
    const v = designVisibility(m, settings);
    const [tone, label] = VIS_PILL[v];
    const total = [m, ...versionsOf(m)].reduce((a, d) => a + (printed.get(d.id) ?? 0), 0);
    return html`<article class="card cat-item ${v === "disabled" ? "dim" : ""}">
      <div class="row" style="align-items:flex-start">
        <button class="cat-thumb" data-action="edit" data-id="${m.id}" aria-label="Edit ${m.name}">
          ${m.thumbnail_url ? html`<img src="${assetUrl(m.thumbnail_url)}" alt="" loading="lazy">` : html`<span aria-hidden="true">🧩</span>`}</button>
        <div class="grow">
          <b>${m.name}</b><br>
          <span class="small muted">${m.printer_model}${total ? ` · printed ${total}×` : ""}</span><br>
          <span class="pill ${tone}">${label}</span>${m.force_visible === true ? html` <span class="pill ok">always shown</span>` : ""}
          ${m.description ? html`<p class="small muted" style="margin:var(--space-1) 0 0">${m.description}</p>` : ""}
        </div>
        <label class="check small"><input type="checkbox" data-toggle="${m.id}" ${raw(m.enabled ? "checked" : "")}> On</label>
      </div>
      <div class="stack" style="gap:var(--space-2)">${fileRow(m, true)}${versionsOf(m).map((d) => fileRow(d, false))}</div>
      <div class="row">
        <label class="btn ghost sm">＋ Filament version<input type="file" accept=".3mf" data-addversion="${m.id}" hidden></label>
        <span class="spacer"></span>
        <select data-override="${m.id}" aria-label="Visibility of ${esc(m.name)}" class="sm">
          <option value="" ${raw(m.force_visible == null ? "selected" : "")}>Follow time filter</option>
          <option value="true" ${raw(m.force_visible === true ? "selected" : "")}>Always show</option>
          <option value="false" ${raw(m.force_visible === false ? "selected" : "")}>Always hide</option>
        </select>
      </div>
    </article>`;
  };

  const renderList = () => {
    const list = mains().filter(matches);
    const el = ctx.main.querySelector<HTMLElement>("#catlist");
    if (!el) return;
    el.innerHTML = (list.length ? html`${list.map(card)}`
      : designs.length ? html`<div class="empty-state card"><p>No design matches.</p></div>`
      : html`<div class="empty-state card"><div class="icon">📦</div><p>No designs yet. Add a sliced .gcode.3mf file, or put one in the Supabase designs bucket.</p></div>`).value;
    const count = ctx.main.querySelector<HTMLElement>("#catcount");
    if (count) count.textContent = `${list.length} of ${mains().length}`;
  };

  const render = () => {
    const vis = mains().filter((m) => designVisibility(m, settings) === "visible").length;
    const max = maxMin();
    ctx.main.innerHTML = html`
      <h1 class="sr-only">Catalog</h1>
      <section class="card stack">
        <h2>Print-time filter</h2>
        <div class="presets" role="group" aria-label="Presets">${TIME_PRESETS.map((p) => html`
          <button class="btn sm ghost" data-action="preset" data-max="${p.max ?? ""}" aria-pressed="${settings.max_print_seconds === p.max && settings.min_print_seconds == null}">${p.label}</button>`)}</div>
        <label class="field">Maximum print time: <b id="maxlabel">${max > 240 ? "no limit" : fmtDuration(max * 60)}</b>
          <input type="range" min="5" max="241" step="5" value="${max}" data-range="max" aria-label="Maximum print time in minutes"></label>
        <label class="field">Minimum print time: <b id="minlabel">${settings.min_print_seconds ? fmtDuration(settings.min_print_seconds) : "none"}</b>
          <input type="range" min="0" max="120" step="5" value="${Math.round((settings.min_print_seconds ?? 0) / 60)}" data-range="min" aria-label="Minimum print time in minutes"></label>
        <p class="small muted">${vis} of ${mains().length} designs visible to makers. Changes apply instantly.</p>
      </section>
      <h2 class="section-title">Designs <span class="small muted" id="catcount"></span><span class="spacer"></span>
        <label class="btn primary sm">＋ Add sliced file<input type="file" accept=".3mf" data-upload hidden multiple></label></h2>
      <div class="card cat-tools">
        <input type="search" data-q placeholder="Search name, file, filament…" value="${q}" aria-label="Search designs">
        <select data-model aria-label="Printer model"><option value="">All printers</option>
          ${[...new Set([...models, ...designs.map((d) => d.printer_model)])].map((m) => html`<option ${raw(m === modelFilter ? "selected" : "")}>${m}</option>`)}</select>
        <select data-state aria-label="Show">
          ${([["all", "All designs"], ["visible", "Shown to makers"], ["hidden", "Hidden"], ["off", "Switched off"]] as const)
            .map(([v, l]) => html`<option value="${v}" ${raw(v === stateFilter ? "selected" : "")}>${l}</option>`)}</select>
      </div>
      <p class="small muted">Sliced .gcode.3mf files you put in the Supabase <b>designs</b> bucket appear here within a minute.
        Slice a design once per filament (PLA, PETG…) and add the others as <b>filament versions</b>: makers pick a filament,
        and when you approve you pick the version that matches the printer's loaded spool.</p>
      <div id="catlist" class="stack"></div>`.value;
    renderList();
  };

  // ---------------------------------------------------------------- add a file (new design or filament version)
  const addDialog = async (file: File, main?: Design) => {
    let info: ThreeMfInfo;
    try { info = await readThreeMf(file); } catch (e) { toast(`${file.name}: ${errorMessage(e)}`, "error", 6000); return; }
    if (main && info.printer_model && info.printer_model !== main.printer_model) {
      toast(`${file.name} is sliced for ${info.printer_model}; ${main.name} is for ${main.printer_model}.`, "error", 6000);
      return;
    }
    const same = main ? [main, ...versionsOf(main)].find((v) => v.filament_type && v.filament_type === info.filament_type
      && v.filament_color === info.filament_color) : undefined;
    const thumbUrl = info.thumbnail ? URL.createObjectURL(info.thumbnail) : "";
    await new Promise<void>((resolve) => {
      const d = sheet(html`<form class="stack">
        <h2>${main ? html`Filament version of ${main.name}` : "Add design"}</h2>
        ${thumbUrl ? html`<div class="thumb-lg"><img src="${thumbUrl}" alt=""></div>` : ""}
        <p>${info.filament_type || info.filament_color ? html`Sliced for ${filamentPill(info.filament_type, info.filament_color)}` : html`<span class="small error">⚠ The file doesn't say which filament it's for. Set it below.</span>`}</p>
        ${same ? html`<p class="small error">⚠ ${main!.name} already has a ${fmtFilament(same.filament_type, same.filament_color)} file. To swap it, use Edit → Replace file instead.</p>` : ""}
        ${info.warnings.map((w) => html`<p class="small error">⚠ ${w}</p>`)}
        <label class="field">Name <input type="text" name="name" value="${main?.name ?? prettyName(file.name)}" maxlength="80" required></label>
        ${main ? "" : html`<label class="field">Printer model <select name="model" required>
          ${[...new Set([...(info.printer_model ? [info.printer_model] : []), ...models])].map((m) => html`<option ${raw(m === info.printer_model ? "selected" : "")}>${m}</option>`)}
        </select></label>`}
        ${filamentFields(info.filament_type, info.filament_color)}
        <div class="row">
          <label class="field grow">Print time (min) <input type="number" name="mins" min="0" value="${info.print_seconds != null ? Math.round(info.print_seconds / 60) : ""}"></label>
          <label class="field grow">Filament (g) <input type="number" name="grams" min="0" step="0.1" value="${info.filament_grams ?? ""}"></label>
        </div>
        <p class="small muted">The file is uploaded to Supabase Storage; the bridge downloads it when a job starts.</p>
        <div class="row"><button type="button" class="btn ghost" data-cancel>Cancel</button><span class="spacer"></span>
          <button class="btn primary">${main ? "Add version" : "Add to catalog"}</button></div>
      </form>`);
      wireColor(d);
      d.addEventListener("close", () => { URL.revokeObjectURL(thumbUrl); resolve(); });
      d.querySelector("[data-cancel]")!.addEventListener("click", () => d.close());
      d.querySelector("form")!.addEventListener("submit", async (e) => {
        e.preventDefault();
        const f = new FormData(e.target as HTMLFormElement);
        const name = String(f.get("name")).trim();
        const mins = f.get("mins") === "" ? null : Number(f.get("mins"));
        const fil = readFilament(f);
        const base = main ? `${main.slug}-${fil.type ?? "v"}-${(fil.color ?? "").slice(1)}` : file.name;
        let slug = slugify(base);
        for (let n = 2; designs.some((x) => x.slug === slug); n++) slug = slugify(`${base}-${n}`);
        const btn = (e.target as HTMLFormElement).querySelector<HTMLButtonElement>("button.primary")!;
        btn.disabled = true;
        btn.textContent = "Uploading…";
        try {
          await ctx.api.createDesign({
            slug, name, printer_model: main?.printer_model ?? String(f.get("model")),
            print_seconds: mins == null ? null : Math.round(mins * 60),
            filament_grams: f.get("grams") === "" ? null : Number(f.get("grams")),
            plate: info.plate, file, thumbnail: info.thumbnail, sha256: info.sha256,
            filament_type: fil.type, filament_color: fil.color, variant_of: main?.id ?? null,
          });
          toast(main ? `${fmtFilament(fil.type, fil.color)} version added` : `${name} added`);
          d.close();
        } catch (ex) {
          toast(errorMessage(ex), "error", 6000);
          btn.disabled = false;
          btn.textContent = main ? "Add version" : "Add to catalog";
        }
      });
    });
    void load();
  };

  // ---------------------------------------------------------------- edit sheet
  const editDialog = (d: Design) => {
    const isVersion = !!d.variant_of && designs.some((m) => m.id === d.variant_of);
    const hasVersions = versionsOf(d).length > 0;
    const main = mainOf(d);
    const dlg = sheet(html`<form class="stack" id="editform">
      <h2>${isVersion ? html`Edit ${fmtFilament(d.filament_type, d.filament_color)} version` : html`Edit design`}</h2>
      <div class="row" style="align-items:flex-start">
        <div class="cat-thumb lg">${d.thumbnail_url ? html`<img src="${assetUrl(d.thumbnail_url)}" alt="">` : html`<span aria-hidden="true">🧩</span>`}</div>
        <div class="stack grow" style="gap:var(--space-2)">
          <label class="btn ghost sm">🖼 Replace picture<input type="file" accept="image/png,image/jpeg,image/webp" data-pic hidden></label>
          <label class="btn ghost sm">📄 Replace sliced file<input type="file" accept=".3mf" data-file hidden></label>
          ${d.file_path.startsWith("storage:") ? html`<button type="button" class="btn ghost sm" data-download>⬇ Download file</button>` : ""}
          <span class="small muted mono" title="${d.file_path}">${fileName(d)}</span>
        </div>
      </div>
      <label class="field">Name <span class="hint">(what makers see)</span>
        <input type="text" name="name" value="${d.name}" maxlength="80" required></label>
      ${isVersion ? "" : html`<label class="field">Description <span class="hint">(optional, shown on the design)</span>
        <textarea name="description" maxlength="280" rows="2">${d.description ?? ""}</textarea></label>`}
      <label class="field">Printer model <select name="model" ${raw(isVersion ? "disabled" : "")}>
        ${[...new Set([d.printer_model, ...models])].map((m) => html`<option ${raw(m === d.printer_model ? "selected" : "")}>${m}</option>`)}</select></label>
      ${filamentFields(d.filament_type, d.filament_color)}
      <div class="row">
        <label class="field grow">Print time (min) <input type="number" name="mins" min="0" value="${d.print_seconds != null ? Math.round(d.print_seconds / 60) : ""}"></label>
        <label class="field grow">Filament (g) <input type="number" name="grams" min="0" step="0.1" value="${d.filament_grams ?? ""}"></label>
        <label class="field" style="width:80px">Plate <input type="number" name="plate" min="1" max="64" value="${d.plate}"></label>
      </div>
      ${isVersion ? "" : html`<label class="field">Order in the list <span class="hint">(lower comes first)</span>
        <input type="number" name="sort" value="${d.sort_order}"></label>`}
      ${hasVersions ? html`<p class="small muted">Has ${versionsOf(d).length} filament version(s).</p>` : html`<label class="field">This file is
        <select name="variant_of">
          <option value="">its own design</option>
          ${mains().filter((m) => m.id !== d.id && m.printer_model === d.printer_model).map((m) => html`<option value="${m.id}" ${raw(d.variant_of === m.id ? "selected" : "")}>a filament version of ${m.name}</option>`)}
        </select></label>`}
      <label class="check"><input type="checkbox" name="enabled" ${raw(d.enabled ? "checked" : "")}> On (makers can request it${isVersion ? " in this filament" : ""})</label>
      <div class="row"><button type="button" class="btn danger sm" data-delete>Delete</button><span class="spacer"></span>
        <button type="button" class="btn ghost" data-cancel>Cancel</button><button class="btn primary">Save</button></div>
    </form>`);
    wireColor(dlg);
    dlg.querySelector("[data-cancel]")!.addEventListener("click", () => dlg.close());
    dlg.querySelector("[data-download]")?.addEventListener("click", async () => {
      const url = await ctx.api.fileUrl(d).catch(() => null);
      if (url) window.open(url, "_blank", "noopener"); else toast("No download for this file", "error");
    });
    dlg.querySelector<HTMLInputElement>("[data-pic]")!.addEventListener("change", async (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      try {
        const webp = await toWebp(f, 480);
        if (await wrap(() => ctx.api.setDesignThumbnail(d.id, webp), "Picture updated")) { dlg.close(); void load(); }
      } catch (ex) { toast(`Couldn't read that picture: ${errorMessage(ex)}`, "error"); }
    });
    dlg.querySelector<HTMLInputElement>("[data-file]")!.addEventListener("change", async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      let info: ThreeMfInfo;
      try { info = await readThreeMf(file); } catch (ex) { toast(`${file.name}: ${errorMessage(ex)}`, "error", 6000); return; }
      if (info.warnings.some((w) => w.startsWith("No sliced plate"))) { toast("That file isn't sliced. Export a sliced file from Bambu Studio.", "error", 6000); return; }
      const model = info.printer_model ?? d.printer_model;
      if (isVersion && model !== main.printer_model) { toast(`That file is sliced for ${model}, not ${main.printer_model}.`, "error", 6000); return; }
      const ok = await confirmDialog({
        title: `Replace the file of ${d.name}?`,
        body: `New file: ${file.name}. ${fmtFilament(info.filament_type, info.filament_color)}, ${fmtDuration(info.print_seconds)}, ${fmtGrams(info.filament_grams)}, ${model}. Print time, weight, filament and picture follow the new file. Jobs already printing are not affected.`,
        confirm: "Replace file",
      });
      if (ok === null) return;
      const done = await wrap(() => ctx.api.replaceDesignFile(d.id, {
        file, sha256: info.sha256, plate: info.plate, print_seconds: info.print_seconds, filament_grams: info.filament_grams,
        printer_model: info.printer_model, filament_type: info.filament_type, filament_color: info.filament_color, thumbnail: info.thumbnail,
      }), "File replaced");
      if (done) { dlg.close(); void load(); }
    });
    dlg.querySelector("[data-delete]")!.addEventListener("click", async () => {
      const n = versionsOf(d).length;
      const ok = await confirmDialog({
        title: `Delete ${isVersion ? `the ${fmtFilament(d.filament_type, d.filament_color)} version of ` : ""}${d.name}?`,
        body: `${n ? `Its ${n} filament version(s) go too. ` : ""}The sliced file and picture are removed from Storage. This can't be undone. Designs that makers have already requested can't be deleted: switch those off instead.`,
        confirm: "Delete", danger: true,
      });
      if (ok === null) return;
      if (await wrap(() => ctx.api.deleteDesign(d.id), "Deleted")) { dlg.close(); void load(); }
    });
    dlg.querySelector("form")!.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = new FormData(e.target as HTMLFormElement);
      const mins = f.get("mins") === "" ? null : Number(f.get("mins"));
      const fil = readFilament(f);
      const patch: Partial<Design> = {
        name: String(f.get("name")).trim(),
        print_seconds: mins == null ? null : Math.round(mins * 60),
        filament_grams: f.get("grams") === "" ? null : Number(f.get("grams")),
        plate: Math.min(64, Math.max(1, Number(f.get("plate")) || 1)),
        filament_type: fil.type, filament_color: fil.color,
        enabled: f.get("enabled") === "on",
      };
      if (!isVersion) {
        patch.description = String(f.get("description") ?? "").trim() || null;
        patch.printer_model = String(f.get("model"));
        patch.sort_order = Number(f.get("sort")) || 0;
      }
      if (!hasVersions && f.has("variant_of")) patch.variant_of = f.get("variant_of") ? Number(f.get("variant_of")) : null;
      if (patch.variant_of) {
        const target = designs.find((m) => m.id === patch.variant_of);
        if (target && target.printer_model !== (patch.printer_model ?? d.printer_model)) {
          return toast(`A version must be for the same printer (${target.printer_model}).`, "error");
        }
      }
      if (await wrap(() => ctx.api.updateDesign(d.id, patch), "Saved")) { dlg.close(); void load(); }
    });
  };

  // ---------------------------------------------------------------- events
  const saveFilter = debounce((patch: Partial<EventSettings>) => void wrap(() => ctx.api.updateSettings(patch)), 400);
  const onInput = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.q !== undefined) { q = t.value.trim().toLowerCase(); renderList(); return; }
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
    if (t.dataset.model !== undefined) { modelFilter = t.value; renderList(); return; }
    if (t.dataset.state !== undefined) { stateFilter = t.value as StateFilter; renderList(); return; }
    if (t.dataset.toggle) await wrap(() => ctx.api.updateDesign(Number(t.dataset.toggle), { enabled: t.checked }));
    else if (t.dataset.override !== undefined) {
      const v = t.value === "" ? null : t.value === "true";
      await wrap(() => ctx.api.updateDesign(Number(t.dataset.override), { force_visible: v }));
    } else if (t.dataset.addversion !== undefined && t.files?.length) {
      const m = designs.find((d) => d.id === Number(t.dataset.addversion));
      const file = t.files[0];
      t.value = "";
      await addDialog(file, m);
    } else if (t.dataset.upload !== undefined && t.files?.length) {
      const files = [...t.files];
      t.value = "";
      for (const f of files) await addDialog(f);
    }
    if (t.dataset.range) void load();
  };

  const off = onAction(ctx.main, {
    preset: (el) => {
      const max = el.dataset.max ? Number(el.dataset.max) : null;
      void wrap(() => ctx.api.updateSettings({ max_print_seconds: max, min_print_seconds: null }), "Filter updated").then(load);
    },
    edit: (el) => { const d = designs.find((x) => x.id === Number(el.dataset.id)); if (d) editDialog(d); },
  });
  ctx.main.addEventListener("input", onInput);
  ctx.main.addEventListener("change", onChange);
  const refresh = refresher(load);
  const unsub = ctx.api.subscribe(["designs", "settings"], debounce(() => {
    const a = document.activeElement as HTMLInputElement | null;
    if (!a?.dataset?.range && a?.dataset?.q === undefined && !document.querySelector("dialog[open]")) refresh();
  }, 500));
  await load();
  return () => { off(); unsub(); ctx.main.removeEventListener("input", onInput); ctx.main.removeEventListener("change", onChange); };
}

// ---------------------------------------------------------------- filament fields
function filamentFields(type: string | null | undefined, color: string | null | undefined) {
  const known = color && /^#[0-9a-f]{6}$/i.test(color);
  return html`<div class="row" style="align-items:flex-end">
    <label class="field grow">Filament <input type="text" name="ftype" list="qp-materials" maxlength="40" value="${type ?? ""}" placeholder="PLA, PETG…"></label>
    <datalist id="qp-materials">${MATERIALS.map((m) => html`<option value="${m}"></option>`)}</datalist>
    <label class="field">Colour <span class="row" style="gap:6px">
      <input type="color" name="fcolor" value="${known ? color!.toLowerCase() : "#ffffff"}" ${raw(known ? "" : "disabled")} aria-label="Filament colour">
      <span class="small" data-colorname>${known ? colorName(color) : ""}</span></span></label>
    <label class="check small" style="padding-bottom:10px"><input type="checkbox" name="fnocolor" ${raw(known ? "" : "checked")}> any colour</label>
  </div>`;
}

function wireColor(root: ParentNode) {
  const c = root.querySelector<HTMLInputElement>('input[name="fcolor"]');
  const none = root.querySelector<HTMLInputElement>('input[name="fnocolor"]');
  const name = root.querySelector<HTMLElement>("[data-colorname]");
  const upd = () => { if (c && name) name.textContent = c.disabled ? "" : colorName(c.value); };
  c?.addEventListener("input", upd);
  none?.addEventListener("change", () => { if (c) c.disabled = none.checked; upd(); });
}

function readFilament(f: FormData): { type: string | null; color: string | null } {
  const type = String(f.get("ftype") ?? "").trim().toUpperCase() || null;
  const raw = f.get("fnocolor") === "on" ? null : String(f.get("fcolor") ?? "");
  return { type: type ? type.slice(0, 40) : null, color: raw && /^#[0-9a-f]{6}$/i.test(raw) ? raw.toUpperCase() : null };
}
