// Read metadata from a Bambu Studio sliced .gcode.3mf in the browser, so admins can
// add designs from the Catalog page without running tools/ingest_catalog.py.
// Same rules as the Python ingester (keep them in sync):
//   time + weight  <- Metadata/slice_info.config
//   printer model  <- Metadata/project_settings.config "printer_model",
//                     else slice_info printer_model_id, else filename prefix (A1mini_x.gcode.3mf)
//   thumbnail      <- Metadata/plate_<n>.png, re-encoded to WebP

interface ZipEntry { name: string; method: number; compSize: number; offset: number }

function readEntries(buf: ArrayBuffer): ZipEntry[] {
  const v = new DataView(buf);
  // find End Of Central Directory record (scan back from the end)
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid .3mf (zip) file");
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error("Corrupt zip directory");
    const method = v.getUint16(p + 10, true);
    const compSize = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const offset = v.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
    out.push({ name, method, compSize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function readFile(buf: ArrayBuffer, e: ZipEntry): Promise<Uint8Array> {
  const v = new DataView(buf);
  const nameLen = v.getUint16(e.offset + 26, true);
  const extraLen = v.getUint16(e.offset + 28, true);
  const start = e.offset + 30 + nameLen + extraLen;
  const data = new Uint8Array(buf, start, e.compSize);
  if (e.method === 0) return data;
  if (e.method !== 8) throw new Error(`Unsupported zip compression ${e.method}`);
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const MODEL_IDS: Record<string, string> = {
  N1: "A1 mini", N2S: "A1", C11: "P1P", C12: "P1S", "BL-P001": "X1C", "BL-P002": "X1", C13: "X1E",
};
const PREFIXES: [string, string][] = [
  ["a1mini", "A1 mini"], ["a1-mini", "A1 mini"], ["a1m", "A1 mini"], ["p1s", "P1S"], ["p1p", "P1P"],
  ["x1c", "X1C"], ["x1e", "X1E"], ["a1", "A1"], ["x1", "X1"],
];

export function modelFromFilename(name: string): string | null {
  const n = name.toLowerCase();
  for (const [p, m] of PREFIXES) if (n.startsWith(p + "_") || n.startsWith(p + "-") || n.startsWith(p + " ")) return m;
  return null;
}

function canonicalModel(raw: string): string | null {
  const s = raw.toLowerCase().replace("bambu lab", "").replace(/\s+/g, "");
  return PREFIXES.find(([p]) => p === s)?.[1] ?? null;
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/\.gcode\.3mf$|\.3mf$/i, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "design";
}

export function prettyName(filename: string): string {
  let stem = filename.replace(/\.gcode\.3mf$|\.3mf$/i, "");
  if (modelFromFilename(stem) && /[_\- ]/.test(stem)) stem = stem.split(/[_\- ]/).slice(1).join(" ");
  const s = stem.replace(/[_-]+/g, " ").trim();
  return (s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()).slice(0, 80) || "Design";
}

export interface ThreeMfInfo {
  printer_model: string | null;
  print_seconds: number | null;
  filament_grams: number | null;
  plate: number;
  thumbnail: Blob | null;
  warnings: string[];
  sha256: string;
  /** "PLA" (or "PLA+PETG"), and the colour used most */
  filament_type: string | null;
  filament_color: string | null;
}

/** slice_info <filament type="PLA" color="#DDC8F2" used_g="5.1"/> list -> type + main colour. */
export function filamentOf(fils: { type: string; color: string; used_g: number }[]): { type: string | null; color: string | null } {
  let used = fils.some((f) => f.used_g > 0) ? fils.filter((f) => f.used_g > 0) : fils;
  used = [...used].sort((a, b) => b.used_g - a.used_g);
  const types = [...new Set(used.map((f) => f.type.trim()).filter(Boolean))];
  const color = used.map((f) => f.color.trim()).find((c) => /^#[0-9a-f]{6}/i.test(c))?.slice(0, 7).toUpperCase() ?? null;
  return { type: types.join("+").slice(0, 40) || null, color };
}

export async function readThreeMf(file: File): Promise<ThreeMfInfo> {
  const buf = await file.arrayBuffer();
  const entries = readEntries(buf);
  const byName = new Map(entries.map((e) => [e.name, e]));
  const warnings: string[] = [];
  const plates = entries.map((e) => /^Metadata\/plate_(\d+)\.gcode$/.exec(e.name)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
  const plate = plates[0] ?? 1;
  if (!plates.length) warnings.push("No sliced plate found. Export it from Bambu Studio as a sliced file.");

  let print_seconds: number | null = null;
  let filament_grams: number | null = null;
  let printer_model: string | null = null;
  let filament: { type: string | null; color: string | null } = { type: null, color: null };
  const si = byName.get("Metadata/slice_info.config");
  if (si) {
    const xml = new DOMParser().parseFromString(new TextDecoder().decode(await readFile(buf, si)), "application/xml");
    const plateEls = [...xml.querySelectorAll("plate")];
    const meta = (el: Element) => Object.fromEntries([...el.querySelectorAll(":scope > metadata")].map((m) => [m.getAttribute("key"), m.getAttribute("value")]));
    const chosen = plateEls.find((p) => meta(p).index === String(plate)) ?? plateEls[0];
    if (chosen) {
      const m = meta(chosen);
      if (m.prediction) print_seconds = Math.round(Number(m.prediction));
      if (m.weight) filament_grams = Math.round(Number(m.weight) * 100) / 100;
      else {
        const g = [...chosen.querySelectorAll("filament")].reduce((a, f) => a + Number(f.getAttribute("used_g") || 0), 0);
        if (g > 0) filament_grams = Math.round(g * 100) / 100;
      }
      if (m.printer_model_id && MODEL_IDS[m.printer_model_id]) printer_model = MODEL_IDS[m.printer_model_id];
      filament = filamentOf([...chosen.querySelectorAll(":scope > filament")].map((f) => ({
        type: f.getAttribute("type") ?? "", color: f.getAttribute("color") ?? "", used_g: Number(f.getAttribute("used_g") || 0) })));
    }
  } else warnings.push("No slice info: print time unknown.");

  const ps = byName.get("Metadata/project_settings.config");
  if (ps) {
    try {
      const j = JSON.parse(new TextDecoder().decode(await readFile(buf, ps)));
      const m = j.printer_model ? canonicalModel(String(j.printer_model)) : null;
      if (m) printer_model = m;
    } catch { warnings.push("project_settings.config unreadable"); }
  }
  printer_model = printer_model ?? modelFromFilename(file.name);
  if (!printer_model) warnings.push("Printer model unknown: pick it below or rename the file like A1mini_name.gcode.3mf");

  let thumbnail: Blob | null = null;
  const thumbEntry = byName.get(`Metadata/plate_${plate}.png`) ?? entries.find((e) => /^Metadata\/plate_\d+\.png$/.test(e.name));
  if (thumbEntry) {
    try {
      const png = new Blob([(await readFile(buf, thumbEntry)) as BlobPart], { type: "image/png" });
      thumbnail = await toWebp(png, 480);
    } catch { warnings.push("Thumbnail could not be read"); }
  } else warnings.push("No plate thumbnail");

  const digest = await crypto.subtle.digest("SHA-256", buf);
  const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { printer_model, print_seconds, filament_grams, plate, thumbnail, warnings, sha256,
    filament_type: filament.type, filament_color: filament.color };
}

export async function toWebp(png: Blob, max: number): Promise<Blob> {
  const bmp = await createImageBitmap(png);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("encode failed"))), "image/webp", 0.82));
}
