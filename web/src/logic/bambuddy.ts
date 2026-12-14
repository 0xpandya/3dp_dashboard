// Small pure helpers for the Bambuddy part of the Configuration page.

/** "http://192.168.1.20:8000/" -> "http://192.168.1.20:8000"; null if not an http(s) URL. Same rule as the SQL check. */
export function normaliseBambuddyUrl(input: string): string | null {
  const s = input.trim().replace(/\/+$/, "");
  if (!s) return null;
  const withScheme = /^[a-z]+:\/\//i.test(s) ? s : `http://${s}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname) return null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

const norm = (m: string | null | undefined) => (m ?? "").toLowerCase().replace(/bambu\s*lab/g, "").replace(/[\s_-]+/g, "");

/** Do a Quick Print printer model and a Bambuddy printer model name the same machine? Unknown counts as yes. */
export function sameModel(qp: string, bambuddy: string | null | undefined): boolean {
  const b = norm(bambuddy);
  return !b || norm(qp) === b;
}

/** Valid Quick Print printer id (same rule as the printers.id check in schema.sql). */
export const PRINTER_ID_RE = /^[a-z0-9_-]{1,32}$/;

/**
 * Bambuddy printers that no Quick Print printer is linked to. Their prints never
 * show on the dashboard. suggest = an unlinked Quick Print printer of the same model.
 */
export function unlinkedBambuddy<P extends { id: string; model: string; enabled: boolean; bambuddy_printer_id?: number | null }>(
  printers: P[], bambuddy: { id: number; name: string; model: string | null; state: string | null; connected: boolean | null }[],
): { printer: (typeof bambuddy)[number]; suggest: P | null }[] {
  const linked = new Set(printers.map((p) => p.bambuddy_printer_id).filter((x) => x != null));
  return bambuddy.filter((b) => !linked.has(b.id)).map((b) => ({
    printer: b,
    suggest: printers.find((p) => p.bambuddy_printer_id == null && p.enabled && !!b.model && sameModel(p.model, b.model)) ?? null,
  }));
}
