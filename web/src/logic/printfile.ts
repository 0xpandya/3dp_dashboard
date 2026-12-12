// Own-file uploads: which files we accept, which ones print as they are, and the
// metadata we can read from a G-code header. Pure functions (unit tested); the
// .3mf reader lives in lib/threemf.ts.
//
// Sliced (print as they are):      .gcode, .gcode.3mf  (and a .3mf that contains G-code)
// Need slicing by the team first:  .3mf project, .stl, .obj, .step/.stp
// Same list as public.upload_file_kind() in supabase/schema.sql and Bambuddy's library.

export const UPLOAD_ACCEPT = ".gcode,.3mf,.stl,.obj,.step,.stp";
export type UploadKind = "sliced" | "model";

export function uploadKind(name: string): UploadKind | null {
  const n = name.toLowerCase();
  if (/\.(gcode\.3mf|gcode)$/.test(n)) return "sliced";
  if (/\.(3mf|stl|obj|step|stp)$/.test(n)) return "model";
  return null;
}

/** File extension we keep in storage ('.gcode.3mf' counts as one). */
export function uploadExt(name: string): string {
  const n = name.toLowerCase();
  return /\.gcode\.3mf$/.test(n) ? ".gcode.3mf" : (/\.[a-z0-9]+$/.exec(n)?.[0] ?? "");
}

/** Storage-safe object name: random prefix + cleaned file name, same extension. */
export function storageName(name: string, rand: string): string {
  const ext = uploadExt(name);
  const stem = name.slice(0, name.length - ext.length)
    .normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60) || "file";
  return `${rand}-${stem}${ext}`;
}

/** Human file name without extension, for a default title. */
export function fileTitle(name: string): string {
  const ext = uploadExt(name);
  const s = name.slice(0, name.length - ext.length).replace(/[_-]+/g, " ").trim();
  return (s.charAt(0).toUpperCase() + s.slice(1)).slice(0, 80) || "My file";
}

/** "1d 2h 3m 4s" / "2h 5m" / "45s" -> seconds. */
export function parseDuration(s: string): number | null {
  let total = 0;
  let any = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) {
    any = true;
    total += Number(m[1]) * ({ d: 86400, h: 3600, m: 60, s: 1 } as Record<string, number>)[m[2].toLowerCase()];
  }
  return any ? Math.round(total) : null;
}

const MODEL_NAMES: [RegExp, string][] = [
  [/a1\s*mini/i, "A1 mini"], [/\bp1s\b/i, "P1S"], [/\bp1p\b/i, "P1P"], [/\bx1\s*c\b|x1-carbon/i, "X1C"], [/\bx1e\b/i, "X1E"],
  [/\bp2s\b/i, "P2S"], [/\bh2d\b/i, "H2D"], [/\ba1\b/i, "A1"],
];

export interface GcodeInfo {
  printer_model: string | null; print_seconds: number | null; filament_grams: number | null;
  filament_type: string | null; filament_color: string | null;
}

/**
 * Read print time, filament and printer model from the comment header/footer that
 * Bambu Studio and OrcaSlicer write into G-code. Pass the first and last ~64 KB.
 */
export function parseGcodeHeader(text: string): GcodeInfo {
  const line = (re: RegExp) => re.exec(text)?.[1]?.trim() ?? null;
  const time = line(/^;\s*total estimated time:\s*([^\n;]+)/mi)
    ?? line(/^;\s*model printing time:[^;\n]*;\s*total estimated time:\s*([^\n;]+)/mi)
    ?? line(/^;\s*estimated printing time \(normal mode\)\s*=\s*([^\n]+)/mi)
    ?? line(/^;\s*model printing time:\s*([^\n;]+)/mi);
  const grams = line(/^;\s*total filament weight \[g\]\s*[:=]\s*([\d.]+)/mi)
    ?? line(/^;\s*total filament used \[g\]\s*[:=]\s*([\d.]+)/mi)
    ?? line(/^;\s*filament used \[g\]\s*=\s*([\d.,\s]+)/mi);
  const model = line(/^;\s*printer_model\s*=\s*([^\n]+)/mi) ?? line(/^;\s*printer_settings_id\s*=\s*([^\n]+)/mi);
  let gramsN: number | null = null;
  if (grams) {
    const sum = grams.split(",").map(Number).filter((n) => !Number.isNaN(n)).reduce((a, b) => a + b, 0);
    gramsN = sum > 0 ? Math.round(sum * 100) / 100 : null;
  }
  // Bambu Studio / Orca: "; filament_type = PLA;PETG" and "; filament_colour = #DDC8F2;#000000"
  const ftype = line(/^;\s*filament_type\s*=\s*([^\n]+)/mi)?.split(";")[0]?.trim() || null;
  const fcolor = line(/^;\s*filament_colou?r\s*=\s*([^\n]+)/mi)?.split(";")[0]?.trim() ?? "";
  return {
    print_seconds: time ? parseDuration(time) : null,
    filament_grams: gramsN,
    printer_model: model ? (MODEL_NAMES.find(([re]) => re.test(model))?.[1] ?? null) : null,
    filament_type: ftype ? ftype.slice(0, 40) : null,
    filament_color: /^#[0-9a-f]{6}/i.test(fcolor) ? fcolor.slice(0, 7).toUpperCase() : null,
  };
}
