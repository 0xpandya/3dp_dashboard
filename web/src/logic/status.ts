// Request state machine + display helpers.
// TRANSITIONS must match supabase/schema.sql (request_transition_allowed) and
// bridge/quickprint_bridge/state_machine.py.
import type { PrinterStatus, RequestStatus } from "../types";

export const TRANSITIONS: Record<RequestStatus, RequestStatus[]> = {
  pending: ["approved", "rejected", "stopped"],
  approved: ["printing", "queued", "failed", "stopped"],
  queued: ["approved", "rejected", "stopped"],
  printing: ["done", "failed", "stopped"],
  done: [],
  rejected: [],
  stopped: [],
  failed: [],
};

export const ACTIVE: RequestStatus[] = ["pending", "approved", "queued", "printing"];

export function canTransition(from: RequestStatus, to: RequestStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

export function isActive(s: RequestStatus): boolean {
  return ACTIVE.includes(s);
}

type Tone = "ok" | "warn" | "danger" | "info" | "idle";

// COPY: what Makers see for each status (tone of voice lives here).
export const MAKER_STATUS: Record<RequestStatus, { label: string; icon: string; tone: Tone; text: string }> = {
  pending: { label: "Waiting for approval", icon: "⏳", tone: "warn", text: "A team member will check it shortly." },
  approved: { label: "Approved", icon: "👍", tone: "info", text: "Your print is being sent to the printer." },
  queued: { label: "In the queue", icon: "🕒", tone: "info", text: "Approved, waiting for a free printer." },
  printing: { label: "Printing", icon: "🖨️", tone: "info", text: "Your print is on the printer right now." },
  done: { label: "Done!", icon: "🎉", tone: "ok", text: "Collect your print from the counter." },
  rejected: { label: "Not printed", icon: "🙅", tone: "danger", text: "The team couldn't print this one." },
  stopped: { label: "Stopped", icon: "⏹️", tone: "danger", text: "This print was stopped." },
  failed: { label: "Print failed", icon: "⚠️", tone: "danger", text: "Something went wrong on the printer. Ask at the counter." },
};

export const ADMIN_STATUS_TONE: Record<RequestStatus, Tone> = {
  pending: "warn", approved: "info", queued: "warn", printing: "info",
  done: "ok", rejected: "idle", stopped: "danger", failed: "danger",
};

export function printerTone(status: PrinterStatus, needsPlateClear: boolean): Tone {
  if (status === "offline" || status === "error") return "danger";
  if (status === "printing") return "info";
  if (status === "paused" || needsPlateClear || status === "busy") return "warn";
  if (status === "idle" || status === "finished") return "ok";
  return "idle";
}

export function printerLabel(status: PrinterStatus, needsPlateClear: boolean): string {
  if (status === "offline") return "Offline";
  if (status === "error") return "Error";
  if (status === "printing") return "Printing";
  if (status === "paused") return "Paused";
  if (needsPlateClear) return "Clear the plate";
  if (status === "busy") return "Busy";
  return "Ready";
}

/** Bridge counts as offline if it hasn't reported for this long. */
export const BRIDGE_OFFLINE_AFTER_MS = 45_000;
export function bridgeOnline(lastSeen: string | null, now = Date.now()): boolean {
  return !!lastSeen && now - Date.parse(lastSeen) < BRIDGE_OFFLINE_AFTER_MS;
}

/** A standby bridge (docs/fallback.md) that reported recently and isn't the active one: it takes over
 *  by itself when the active bridge stops. Returns its name, or null. */
export function standbyBridge(b: { host?: string | null; standby_host?: string | null; standby_seen?: string | null } | null,
                              now = Date.now()): string | null {
  if (!b?.standby_host || b.standby_host === b.host || !bridgeOnline(b.standby_seen ?? null, now)) return null;
  return b.standby_host;
}
