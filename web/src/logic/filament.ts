// Filament: what a sliced file needs, what a printer has loaded, what a maker asked for,
// and which filament version of a design fits a printer best.
import type { Design, LoadedFilament } from "../types";

export const MATERIALS = ["PLA", "PETG", "TPU", "ABS", "ASA", "PLA-CF", "PETG-CF", "PA"];

/** A rough name for a colour, so makers don't see hex codes. */
const NAMED: [string, string][] = [
  ["White", "#FFFFFF"], ["Black", "#000000"], ["Grey", "#8E9089"], ["Silver", "#A6A9AA"], ["Red", "#C12E1F"],
  ["Orange", "#FF6A13"], ["Yellow", "#F4EE2A"], ["Green", "#00AE42"], ["Blue", "#0A2989"], ["Light blue", "#5EC4E8"],
  ["Purple", "#5E43B7"], ["Pink", "#F55A74"], ["Brown", "#7C4B00"], ["Beige", "#F7E6DE"], ["Gold", "#E4BD68"],
  ["Lilac", "#DDC8F2"],
];

function rgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 0 = same colour, ~1 = very different (weighted RGB distance, good enough for spools). */
export function colorDistance(a: string, b: string): number {
  const x = rgb(a), y = rgb(b);
  if (!x || !y) return 1;
  const r = (x[0] + y[0]) / 2;
  const d = Math.sqrt((2 + r / 256) * (x[0] - y[0]) ** 2 + 4 * (x[1] - y[1]) ** 2 + (2 + (255 - r) / 256) * (x[2] - y[2]) ** 2);
  return Math.min(1, d / 765);
}

export function colorName(hex: string | null | undefined): string {
  if (!hex || !rgb(hex)) return "";
  return NAMED.reduce((best, [n, h]) => (colorDistance(hex, h) < colorDistance(hex, best[1]) ? [n, h] : best), NAMED[0])[0];
}

/** "PLA · Lilac" */
export function fmtFilament(type: string | null | undefined, color: string | null | undefined): string {
  return [type, colorName(color)].filter(Boolean).join(" · ") || "Any filament";
}

/** The wish stored on a request: "PLA · #DDC8F2", "Any", or the maker's own words. */
export function wishFor(type: string | null | undefined, color: string | null | undefined): string {
  return [type, color].filter(Boolean).join(" · ") || "Any";
}

export interface Wish { any: boolean; type: string | null; color: string | null; text: string }

export function parseWish(raw: string | null | undefined): Wish | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  if (/^any\b/i.test(text)) return { any: true, type: null, color: null, text };
  const color = /#[0-9a-f]{6}\b/i.exec(text)?.[0]?.toUpperCase() ?? null;
  const type = MATERIALS.slice().sort((a, b) => b.length - a.length)
    .find((m) => new RegExp(`(^|[^A-Z])${m.replace("-", "\\-")}([^A-Z]|$)`, "i").test(text)) ?? null;
  return { any: false, type, color, text };
}

/** Human text for a wish: hex codes become colour names. */
export function fmtWish(raw: string | null | undefined): string {
  const w = parseWish(raw);
  if (!w) return "";
  if (w.any) return "Any filament";
  if (w.type || w.color) {
    const rest = w.text.replace(/#[0-9a-f]{6}\b/ig, "").replace(new RegExp(w.type ?? "^$", "i"), "").replace(/[·\s]+/g, " ").trim();
    return [w.type, colorName(w.color), rest].filter(Boolean).join(" · ");
  }
  return w.text;
}

const sameType = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.split("+")[0].trim().toUpperCase() === b.split("+")[0].trim().toUpperCase();

export interface VersionScore {
  design: Design;
  /** a loaded spool with the same material (and a close colour if the file names one) */
  loaded: LoadedFilament | null;
  colorOk: boolean;
  matchesWish: boolean;
  score: number;
}

/**
 * Rank filament versions for a printer: the loaded filament matters most (Bambuddy
 * and the printer refuse files whose filament isn't loaded), then the maker's wish.
 */
export function rankVersions(versions: Design[], loaded: LoadedFilament[], wish: string | null | undefined): VersionScore[] {
  const w = parseWish(wish);
  return versions.map((d) => {
    let best: LoadedFilament | null = null;
    let bestDist = 2;
    for (const l of loaded) {
      if (!sameType(l.type, d.filament_type)) continue;
      const dist = d.filament_color && l.color ? colorDistance(d.filament_color, l.color) : 0.5;
      if (dist < bestDist) { best = l; bestDist = dist; }
    }
    const colorOk = !!best && (!d.filament_color || !best.color || bestDist < 0.12);
    const matchesWish = !w || w.any || ((!w.type || sameType(w.type, d.filament_type))
      && (!w.color || !d.filament_color || colorDistance(w.color, d.filament_color) < 0.12)
      && (!!w.type || !!w.color));
    const score = (best ? 4 : 0) + (colorOk ? 2 : 0) + (matchesWish ? 1 : 0) - (best ? bestDist : 1);
    return { design: d, loaded: best, colorOk, matchesWish, score };
  }).sort((a, b) => b.score - a.score);
}

/** The version to preselect, and why. */
export function recommend(versions: Design[], loaded: LoadedFilament[], wish: string | null | undefined):
  { pick: VersionScore | null; reason: string } {
  const ranked = rankVersions(versions, loaded, wish);
  const top = ranked[0] ?? null;
  if (!top) return { pick: null, reason: "" };
  if (!loaded.length) return { pick: top, reason: "The printer hasn't reported its filament." };
  if (top.loaded && top.colorOk) return { pick: top, reason: `Matches the loaded ${fmtFilament(top.loaded.type, top.loaded.color)} (${top.loaded.slot}).` };
  if (top.loaded) return { pick: top, reason: `Same material as the loaded ${fmtFilament(top.loaded.type, top.loaded.color)}, different colour.` };
  return { pick: top, reason: "No version matches the loaded filament: load the right spool or Bambuddy will refuse the job." };
}

/** Main design + its filament versions (for a request's design or a catalog card). */
export function versionsOf(d: Design, all: Design[]): Design[] {
  const mainId = d.variant_of ?? d.id;
  const main = all.find((x) => x.id === mainId) ?? d;
  return [main, ...all.filter((x) => x.variant_of === mainId && x.id !== main.id)];
}
