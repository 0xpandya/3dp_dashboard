// The maker's "which filament?" question, shared by the design sheet and the upload form.
import type { Design } from "../types";
import { html, raw } from "./dom";
import { fmtFilament, wishFor } from "../logic/filament";

/** Radio chips: one per filament version, "Any", and "Something else" with a text box. */
export function filamentChooser(versions: Pick<Design, "filament_type" | "filament_color">[], opts: { asSliced?: boolean } = {}) {
  const seen = new Set<string>();
  const choices = versions.filter((v) => v.filament_type || v.filament_color)
    .map((v) => ({ value: wishFor(v.filament_type, v.filament_color), label: fmtFilament(v.filament_type, v.filament_color), color: v.filament_color }))
    .filter((c) => !seen.has(c.value) && seen.add(c.value));
  const dot = (c: string | null | undefined) => raw(`<span class="dot" style="--dot:${c && /^#[0-9a-f]{6}$/i.test(c) ? c : "transparent"}"></span>`);
  return html`<fieldset class="stack" style="border:0;padding:0;margin:0">
    <legend class="field" style="padding:0">Filament <span class="hint">(${opts.asSliced ? "the team checks it before printing" : "pick one; the team checks what's loaded"})</span></legend>
    <div class="fil-picks">
      ${choices.map((c, i) => html`<label><input type="radio" name="fil" value="${c.value}" ${raw(i === 0 ? "checked" : "")}>${dot(c.color)}${c.label}${opts.asSliced && i === 0 ? " (as sliced)" : ""}</label>`)}
      <label><input type="radio" name="fil" value="Any" ${raw(choices.length ? "" : "checked")}>Any colour</label>
      <label><input type="radio" name="fil" value="other">Something else</label>
    </div>
    <input type="text" name="fil_other" maxlength="70" placeholder="e.g. red PLA, or glow in the dark" hidden aria-label="Which filament?">
  </fieldset>`;
}

/** Wire the "Something else" text box; call once after the chooser is in the DOM. */
export function wireFilamentChooser(root: ParentNode) {
  const other = root.querySelector<HTMLInputElement>('input[name="fil_other"]');
  root.querySelectorAll<HTMLInputElement>('input[name="fil"]').forEach((r) => r.addEventListener("change", () => {
    if (!other) return;
    other.hidden = r.value !== "other" || !r.checked;
    if (!other.hidden) other.focus();
  }));
}

/** The wish to send, or null. */
export function readFilamentWish(root: ParentNode): string | null {
  const v = root.querySelector<HTMLInputElement>('input[name="fil"]:checked')?.value ?? null;
  if (v === "other") return root.querySelector<HTMLInputElement>('input[name="fil_other"]')?.value.trim() || null;
  return v;
}
