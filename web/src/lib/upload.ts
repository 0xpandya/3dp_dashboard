// Browser side of own-file uploads: read what we can from the file and show
// the "print your own file" form (shared by the maker screen, the admin
// Requests page and "attach sliced file").
import type { UploadRequest } from "../types";
import { html, raw } from "./dom";
import { errorMessage, sheet, toast } from "./ui";
import { readThreeMf } from "./threemf";
import { fileTitle, parseGcodeHeader, UPLOAD_ACCEPT, uploadKind, type UploadKind } from "../logic/printfile";
import { fmtDuration } from "../logic/format";
import { filamentChooser, readFilamentWish, wireFilamentChooser } from "./filament_ui";

export interface Inspected {
  kind: UploadKind;
  title: string;
  printer_model: string | null;
  print_seconds: number | null;
  filament_grams: number | null;
  plate: number;
  sha256: string | null;
  sliced: boolean;
  thumbnail: Blob | null;
  warnings: string[];
  filament_type: string | null;
  filament_color: string | null;
}

async function sha256(file: File): Promise<string | null> {
  if (file.size > 200 * 1024 * 1024 || !crypto?.subtle) return null;
  const d = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function inspectUpload(file: File): Promise<Inspected> {
  const kind = uploadKind(file.name);
  if (!kind) throw new Error("Pick a .gcode, .gcode.3mf, .3mf, .stl, .obj or .step file");
  const base: Inspected = {
    kind, title: fileTitle(file.name), printer_model: null, print_seconds: null, filament_grams: null, plate: 1,
    sha256: null, sliced: kind === "sliced", thumbnail: null, warnings: [], filament_type: null, filament_color: null,
  };
  const low = file.name.toLowerCase();
  if (low.endsWith(".3mf")) {
    try {
      const i = await readThreeMf(file);
      const hasGcode = !i.warnings.some((w) => w.startsWith("No sliced plate"));
      return {
        ...base, printer_model: i.printer_model, print_seconds: i.print_seconds, filament_grams: i.filament_grams,
        plate: i.plate, sha256: i.sha256, thumbnail: i.thumbnail, sliced: hasGcode,
        filament_type: hasGcode ? i.filament_type : null, filament_color: hasGcode ? i.filament_color : null,
        warnings: hasGcode ? i.warnings.filter((w) => !/thumbnail/i.test(w)) : [],
      };
    } catch (e) {
      base.warnings.push(`Couldn't read the 3MF: ${errorMessage(e)}`);
      base.sliced = false;
    }
  } else if (low.endsWith(".gcode")) {
    const head = await file.slice(0, 65536).text();
    const tail = file.size > 65536 ? await file.slice(Math.max(65536, file.size - 65536)).text() : "";
    const g = parseGcodeHeader(head + "\n" + tail);
    Object.assign(base, g);
    if (!g.printer_model) base.warnings.push("Couldn't tell which printer this G-code is for: pick it below.");
  }
  base.sha256 = base.sha256 ?? await sha256(file);
  return base;
}

/**
 * The upload form. Resolves with the finished UploadRequest, or null if cancelled.
 * models = printer models at this event (first one is the default).
 */
export function uploadForm(opts: {
  title: string; models: string[]; maxMb: number; submit: string; slicedOnly?: boolean; note?: string;
  onSubmit: (u: UploadRequest) => Promise<void>;
}): void {
  const d = sheet(html`<form class="stack" id="upform">
      <h2>${opts.title}</h2>
      ${opts.note ? html`<p class="small muted">${opts.note}</p>` : ""}
      <label class="btn primary block big">📁 Choose a file
        <input type="file" name="file" accept="${opts.slicedOnly ? ".gcode,.3mf" : UPLOAD_ACCEPT}" hidden></label>
      <p class="small muted center">${opts.slicedOnly ? "Sliced .gcode.3mf or .gcode" : "G-code (.gcode, .gcode.3mf) prints right away. .3mf projects, .stl, .obj and .step files are sliced by the team first."}
        Max ${opts.maxMb} MB.</p>
      <div id="details" class="stack" hidden></div>
      <p class="error" id="uperr" role="alert" hidden></p>
      <div class="row"><button type="button" class="btn ghost" data-cancel>Cancel</button><span class="spacer"></span>
        <button class="btn primary big" id="upgo" disabled>${opts.submit}</button></div>
    </form>`);
  const form = d.querySelector<HTMLFormElement>("form")!;
  const err = d.querySelector<HTMLElement>("#uperr")!;
  const details = d.querySelector<HTMLElement>("#details")!;
  const go = d.querySelector<HTMLButtonElement>("#upgo")!;
  let file: File | null = null;
  let info: Inspected | null = null;
  let thumbUrl = "";
  const showErr = (m: string) => { err.textContent = m; err.hidden = false; };
  d.querySelector("[data-cancel]")!.addEventListener("click", () => d.close());
  d.addEventListener("close", () => { if (thumbUrl) URL.revokeObjectURL(thumbUrl); });

  form.querySelector<HTMLInputElement>('input[type="file"]')!.addEventListener("change", async (e) => {
    err.hidden = true;
    file = (e.target as HTMLInputElement).files?.[0] ?? null;
    info = null;
    go.disabled = true;
    details.hidden = true;
    if (!file) return;
    if (file.size > opts.maxMb * 1024 * 1024) return showErr(`${file.name} is ${(file.size / 1048576).toFixed(1)} MB; the limit is ${opts.maxMb} MB.`);
    try { info = await inspectUpload(file); } catch (ex) { return showErr(errorMessage(ex)); }
    if (opts.slicedOnly && !info.sliced) return showErr("That file isn't sliced. Export a sliced file (.gcode.3mf or .gcode) from Bambu Studio.");
    if (thumbUrl) URL.revokeObjectURL(thumbUrl);
    thumbUrl = info.thumbnail ? URL.createObjectURL(info.thumbnail) : "";
    const models = [...new Set([...(info.printer_model && opts.models.includes(info.printer_model) ? [info.printer_model] : []), ...opts.models])];
    const wrong = info.printer_model && !opts.models.includes(info.printer_model);
    details.innerHTML = html`
      ${thumbUrl ? html`<div class="thumb-lg"><img src="${thumbUrl}" alt=""></div>` : ""}
      <p><b>${file.name}</b> · ${(file.size / 1048576).toFixed(1)} MB ·
        ${info.sliced ? html`<span class="pill ok">ready to print</span>` : html`<span class="pill warn">needs slicing</span>`}</p>
      ${info.sliced ? (info.print_seconds ? html`<p class="small">About ${fmtDuration(info.print_seconds)}${info.filament_grams ? ` · ${info.filament_grams} g` : ""}</p>` : "")
        : html`<p class="small muted">The team slices this file for you, so it waits a bit longer for approval.</p>`}
      ${wrong ? html`<p class="small error">⚠ This file was sliced for ${info.printer_model}, which isn't here. It needs re-slicing for one of our printers.</p>` : ""}
      ${info.warnings.map((w) => html`<p class="small error">⚠ ${w}</p>`)}
      ${opts.slicedOnly ? "" : html`<label class="field">Name <input type="text" name="name" value="${info.title}" maxlength="80" required></label>`}
      <label class="field">Printer <select name="model" required>${models.map((m) => html`<option ${raw(m === info!.printer_model ? "selected" : "")}>${m}</option>`)}</select></label>
      ${opts.slicedOnly ? "" : filamentChooser(info.sliced ? [info] : [], { asSliced: info.sliced })}`.value;
    wireFilamentChooser(details);
    details.hidden = false;
    go.disabled = !models.length;
    if (!models.length) showErr("No printers are set up yet.");
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!file || !info) return;
    const f = new FormData(form);
    go.disabled = true;
    const label = go.textContent;
    go.textContent = "Uploading…";
    try {
      const model = String(f.get("model"));
      await opts.onSubmit({
        file, name: String(f.get("name") ?? info.title).trim() || info.title, printer_model: model,
        // a time/weight read from a file sliced for another model is meaningless
        print_seconds: info.printer_model && info.printer_model !== model ? null : info.print_seconds,
        filament_grams: info.filament_grams, plate: info.plate, sha256: info.sha256, sliced: info.sliced,
        filament: opts.slicedOnly ? null : readFilamentWish(form),
        filament_type: info.filament_type, filament_color: info.filament_color,
      });
      d.close();
    } catch (ex) {
      showErr(errorMessage(ex));
      go.disabled = false;
      go.textContent = label;
    }
  });
}

export function toastUploaded(sliced: boolean) {
  toast(sliced ? "File sent! 🎉" : "File sent! The team will slice it for you.");
}
