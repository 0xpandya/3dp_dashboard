// Demo mode: the whole system simulated in the browser (no Supabase, no printers).
// Used automatically when public/config.js has no Supabase URL.
//
// * State lives in localStorage, so a Maker tab and an Admin tab in the same
//   browser see each other's changes (synced with BroadcastChannel).
// * The session is per tab (sessionStorage): open one tab as a Maker and another
//   as an Admin to try the full flow.
// * A simulated bridge runs in exactly one tab (Web Locks) at 60x speed:
//   1 real second = 1 printer minute.
import type { Api, Table } from "./api";
import { passesTimeFilter } from "../logic/filter";
import { canTransition, isActive } from "../logic/status";
import { ipInNetworks } from "../logic/net";
import type {
  AuditEntry, LoadedFilament, BambuddyStatus, BridgeStatus, Design, DesignFile, EventSettings, HistoryRow, KeyInfo, NetworkStatus, NewDesign, NewPrinter,
  PlateCheck, PrintRequest, Printer, PrivateSettings, QueueEstimate, RequestStatus, Session, UploadRequest,
} from "../types";
import { uploadKind } from "../logic/printfile";

const KEY = "qp_demo_v1";
const SPEED = 60;
export const DEMO_EVENT_CODE = "MAKE2026";
/** In demo mode every browser pretends to be at this public IP (documentation range). */
export const DEMO_IP = "203.0.113.7";

interface Profile { id: string; display_name: string; role: "admin" | "maker"; joined: boolean; contact?: string | null }
interface DemoState {
  seq: number;
  settings: EventSettings;
  priv: PrivateSettings;
  printers: (Printer & { _plateObject: boolean; _reference: boolean })[];
  designs: Design[];
  requests: PrintRequest[];
  audit: AuditEntry[];
  bridge: BridgeStatus;
  profiles: Profile[];
  /** finished prints from "earlier in the event", so the dashboard has something to show */
  pastHistory: HistoryRow[];
  bambuddy: BambuddyStatus;
  bambuddyKey: string | null;
}

// Deterministic fake history: ~60 finished prints over the last 7 days.
function seedHistory(designs: Design[]): HistoryRow[] {
  const makers = ["Priya", "Arjun", "Meera", "Kabir", "Zoya", "Rohan", "Ishaan", "Ananya", "Dev", "Sara", "Neel", "Tara"];
  const printers = [{ id: "a1", name: "A1" }, { id: "a1mini", name: "A1 mini" }, { id: "p1s", name: "P1S" }];
  const admins = ["Ana", "Vik", null];
  let x = 7;
  const rnd = () => { x = (x * 48271) % 2147483647; return x / 2147483647; };
  const rows: HistoryRow[] = [];
  const t0 = Date.now();
  for (let i = 0; i < 60; i++) {
    const d = designs[Math.floor(rnd() * designs.length)];
    const p = printers.find((q) => q.name === d.printer_model) ?? printers[2];
    const created = t0 - Math.floor(rnd() * 7 * 86400e3) - 3600e3;
    const r = rnd();
    const status: HistoryRow["status"] = r < 0.78 ? "done" : r < 0.86 ? "failed" : r < 0.93 ? "stopped" : "rejected";
    const wait = Math.floor(120 + rnd() * 1500);
    const est = d.print_seconds ?? 1200;
    const ran = status === "done" ? Math.floor(est * (0.9 + rnd() * 0.25)) : Math.floor(est * rnd() * 0.6);
    const started = status === "rejected" ? null : created + wait * 1000;
    const auto = d.printer_model === "P1S" && rnd() < 0.4;
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    const name = makers[Math.floor(rnd() * makers.length)];
    rows.push({
      id: 1000 + i, status, maker_id: `maker-${name.toLowerCase()}`, maker_name: name,
      maker_contact: rnd() < 0.4 ? `${name.toLowerCase()}@example.org` : null,
      design_id: d.id, design_name: d.name, design_printer_model: d.printer_model, estimated_seconds: d.print_seconds,
      filament_grams: d.filament_grams, printer_id: status === "rejected" ? null : p.id, printer_name: status === "rejected" ? null : p.name,
      approved_via: status === "rejected" ? null : auto ? "auto" : "admin",
      approved_by_name: status === "rejected" || auto ? null : admins[Math.floor(rnd() * 2)],
      reason: status === "failed" ? "Spaghetti detected" : status === "stopped" ? "Stopped by admin" : status === "rejected" ? "Too long for today" : null,
      created_at: iso(created)!, approved_at: iso(started === null ? null : started - 30e3), started_at: iso(started),
      finished_at: iso(started === null ? created + 600e3 : started + ran * 1000),
      print_seconds: started === null ? null : ran, wait_seconds: started === null ? null : wait,
    });
  }
  return rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

const now = () => new Date().toISOString();
const DEMO_LOADED: Record<string, LoadedFilament[]> = {
  a1: [{ slot: "Ext", type: "PETG", color: "#A4AAAC" }],
  a1mini: [{ slot: "A1", type: "PLA", color: "#FFFFFF" }, { slot: "A2", type: "PLA", color: "#000000" }],
  p1s: [{ slot: "A1", type: "PLA", color: "#FFFFFF" }, { slot: "A2", type: "PETG", color: "#0A2989" }],
};

function seed(): DemoState {
  const d = (id: number, slug: string, name: string, secs: number, grams: number, model: string, thumb: string,
    fil: [string, string] = ["PLA", "#FFFFFF"], variant_of: number | null = null): Design => ({
    id, slug, name, description: null, file_path: `local:demo/${slug}.gcode.3mf`, thumbnail_url: `demo-thumbs/${thumb}.svg`,
    print_seconds: secs, filament_grams: grams, printer_model: model, plate: 1, enabled: true, force_visible: null, sort_order: id,
    filament_type: fil[0], filament_color: fil[1], variant_of,
  });
  const p = (id: string, name: string, model: string, cam: boolean, order: number) => ({
    id, name, model, sort_order: order, enabled: true, camera_available: cam, auto_print_supported: cam, auto_print_enabled: false,
    status: "idle" as const, gcode_state: "IDLE", progress: 0, remaining_seconds: null, nozzle_temp: 26, bed_temp: 25,
    hms_errors: [], current_request_id: null, needs_plate_clear: false, last_job_outcome: null, last_seen: now(),
    snapshot_path: cam ? "demo" : null, snapshot_at: cam ? now() : null, snapshot_requested_at: null, calibrate_requested_at: null,
    reference_path: null, reference_at: null, plate_roi: cam ? { x: 0.1, y: 0.35, w: 0.8, h: 0.6 } : null, last_plate_check: null,
    _plateObject: false, _reference: false, loaded_filaments: DEMO_LOADED[id] ?? [],
  });
  return {
    seq: 100,
    settings: {
      event_name: "Quick Print (demo)", min_print_seconds: null, max_print_seconds: null, per_maker_limit: 1,
      request_cooldown_seconds: 5, max_pending_total: 50, paused: false,
      paused_message: "Requests are paused for a moment. Please check back soon!", auto_print_global: false,
      uploads_enabled: true, upload_max_mb: 50,
    },
    priv: {
      event_code: DEMO_EVENT_CODE, ntfy_topic: null, ntfy_server: "https://ntfy.sh", trusted_networks: [], trusted_network_label: "venue Wi-Fi",
      print_backend: "lan", bambuddy_url: null, bambuddy_check_requested_at: null,
    },
    bambuddy: { checked_at: null, ok: false, error: null, printers: [] },
    bambuddyKey: null,
    printers: [p("a1", "A1", "A1", false, 1), p("a1mini", "A1 mini", "A1 mini", false, 2), p("p1s", "P1S", "P1S", true, 3)],
    designs: [
      d(1, "keychain-tag-a1mini", "Name tag keychain", 1260, 4.2, "A1 mini", "keychain"),
      d(2, "phone-stand-a1", "Phone stand", 3480, 22.5, "A1", "phone-stand"),
      d(3, "cable-clip-a1mini", "Cable clips (x4)", 900, 3.1, "A1 mini", "cable-clip"),
      d(4, "fidget-spinner-p1s", "Print-in-place spinner", 2700, 14, "P1S", "spinner"),
      d(5, "mini-vase-p1s", "Spiral mini vase", 5400, 18.7, "P1S", "vase"),
      d(6, "bookmark-a1", "Hex bookmark", 1500, 3.8, "A1", "bookmark"),
      d(7, "articulated-snake-p1s", "Articulated snake", 8400, 31, "P1S", "snake"),
      d(8, "coin-a1mini", "Lab token coin", 1080, 5, "A1 mini", "coin", ["PLA", "#FCBF15"]),
      d(9, "bookmark-a1-petg", "Hex bookmark", 1560, 4.1, "A1", "bookmark", ["PETG", "#A4AAAC"], 6),
      d(10, "keychain-tag-a1mini-black", "Name tag keychain", 1260, 4.2, "A1 mini", "keychain", ["PLA", "#000000"], 1),
    ],
    requests: [],
    pastHistory: [],
    audit: [],
    bridge: { last_seen: now(), version: "demo", mode: "mock", dry_run: false, message: "simulated in your browser" },
    profiles: [],
  };
}

function cleanWish(w: string | null | undefined): string | null {
  return (w ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || null;
}

function fail(msg: string): never {
  throw new Error(msg);
}

export class DemoApi implements Api {
  readonly mode = "demo" as const;
  private listeners = new Set<() => void>();
  private chan = "BroadcastChannel" in window ? new BroadcastChannel("qp-demo") : null;
  private authCbs: (() => void)[] = [];

  constructor() {
    if (!localStorage.getItem(KEY)) this.save(seed(), false);
    this.chan?.addEventListener("message", () => this.emit());
    window.addEventListener("storage", (e) => { if (e.key === KEY) this.emit(); });
    const run = () => setInterval(() => this.simulate(), 1000);
    // only one tab runs the simulated bridge
    if (navigator.locks) void navigator.locks.request("qp-demo-bridge", () => new Promise(() => run()));
    else run();
  }

  // ---------------------------------------------------------------- storage
  private load(): DemoState {
    const s = JSON.parse(localStorage.getItem(KEY)!) as DemoState;
    // demo data saved by an older version of the app
    s.priv.trusted_networks ??= [];
    s.priv.trusted_network_label ??= "venue Wi-Fi";
    if (!s.pastHistory?.length) s.pastHistory = seedHistory(s.designs);
    s.settings.uploads_enabled ??= true;
    s.settings.upload_max_mb ??= 50;
    s.priv.print_backend ??= "lan";
    s.priv.bambuddy_url ??= null;
    s.bambuddy ??= { checked_at: null, ok: false, error: null, printers: [] };
    s.bambuddyKey ??= null;
    for (const p of s.printers) p.loaded_filaments ??= DEMO_LOADED[p.id] ?? [];
    return s;
  }
  private save(s: DemoState, notify = true) {
    localStorage.setItem(KEY, JSON.stringify(s));
    if (notify) { this.chan?.postMessage("changed"); this.emit(); }
  }
  private mutate<T>(fn: (s: DemoState) => T): T {
    const s = this.load();
    const r = fn(s);
    this.save(s);
    return r;
  }
  private emit() { this.listeners.forEach((l) => l()); }
  private uid(): string | null { return sessionStorage.getItem("qp_demo_uid"); }
  private me(s: DemoState): Profile | null { return s.profiles.find((p) => p.id === this.uid()) ?? null; }
  private requireAdmin(s: DemoState) { if (this.me(s)?.role !== "admin") fail("Admins only"); }
  private audit(s: DemoState, action: string, target: string, details: Record<string, unknown> = {}, actor?: string) {
    s.audit.unshift({ id: ++s.seq, at: now(), actor_label: actor ?? this.me(s)?.display_name ?? "system", action, target, details });
    s.audit = s.audit.slice(0, 300);
  }
  private withDesign(s: DemoState, r: PrintRequest): PrintRequest {
    return { ...r, design: s.designs.find((d) => d.id === r.design_id) ?? null };
  }
  private visible(s: DemoState, d: Design): boolean {
    if (!d.enabled || (d.source ?? "catalog") !== "catalog") return false;
    if (d.variant_of) {
      const m = s.designs.find((x) => x.id === d.variant_of);
      return !!m && !m.variant_of && this.visible(s, m);
    }
    return passesTimeFilter(d.print_seconds, d.force_visible, s.settings.min_print_seconds, s.settings.max_print_seconds);
  }
  private setStatus(r: PrintRequest, to: RequestStatus, extra: Partial<PrintRequest> = {}) {
    if (!canTransition(r.status, to)) fail(`Invalid request status change ${r.status} -> ${to}`);
    Object.assign(r, extra, { status: to });
    if (["done", "rejected", "stopped", "failed"].includes(to)) { r.finished_at = r.finished_at ?? now(); r.control_requested = null; }
  }

  // ---------------------------------------------------------------- session
  async getSession(): Promise<Session | null> {
    const s = this.load();
    const p = this.me(s);
    return p ? { userId: p.id, role: p.role, displayName: p.display_name, joined: p.joined, email: p.role === "admin" ? "admin@demo" : null } : null;
  }
  onAuthChange(cb: () => void) { this.authCbs.push(cb); }
  async signOut() { sessionStorage.removeItem("qp_demo_uid"); this.authCbs.forEach((c) => c()); }

  async adminSignInPassword(email: string) {
    // demo: any email/password signs you in as an admin
    this.mutate((s) => {
      const id = `admin-${email.toLowerCase()}`;
      if (!s.profiles.find((p) => p.id === id)) s.profiles.push({ id, display_name: email.split("@")[0] || "Admin", role: "admin", joined: true });
      sessionStorage.setItem("qp_demo_uid", id);
    });
    this.authCbs.forEach((c) => c());
  }
  async adminMagicLink(email: string) { await this.adminSignInPassword(email); }

  // ---------------------------------------------------------------- maker
  async networkStatus(): Promise<NetworkStatus> {
    const s = this.load();
    return { trusted: ipInNetworks(DEMO_IP, s.priv.trusted_networks), label: s.priv.trusted_network_label };
  }

  async joinEvent(code: string, name: string, contact?: string) {
    const n = name.trim();
    if (!n || n.length > 40) fail("Please enter a name (1-40 characters)");
    this.mutate((s) => {
      const trusted = ipInNetworks(DEMO_IP, s.priv.trusted_networks);
      if (!trusted && code.trim().toUpperCase() !== s.priv.event_code.toUpperCase()) fail("That event code is not right");
      let id = this.uid();
      if (!id || !s.profiles.find((p) => p.id === id)) {
        id = `maker-${Math.random().toString(36).slice(2, 10)}`;
        sessionStorage.setItem("qp_demo_uid", id);
        s.profiles.push({ id, display_name: n, role: "maker", joined: true, contact: contact || null });
      } else {
        Object.assign(s.profiles.find((p) => p.id === id)!, { display_name: n, joined: true, contact: contact || null });
      }
    });
    this.authCbs.forEach((c) => c());
  }

  async listDesigns() {
    const s = this.load();
    const admin = this.me(s)?.role === "admin";
    return s.designs.filter((d) => (d.source ?? "catalog") === "catalog" && (admin || this.visible(s, d))).sort((a, b) => a.sort_order - b.sort_order);
  }

  async requestPrint(designId: number, filament?: string | null) {
    return this.mutate((s) => {
      const me = this.me(s);
      if (!me?.joined) fail("Please enter the event code again");
      if (s.settings.paused) fail(s.settings.paused_message || "Requests are paused");
      let d = s.designs.find((x) => x.id === designId);
      if (!d || !this.visible(s, d)) fail("That design is not available right now");
      if (d.variant_of) d = s.designs.find((x) => x.id === d!.variant_of)!;
      const mine = s.requests.filter((r) => r.maker_id === me.id);
      const active = mine.filter((r) => isActive(r.status)).length;
      if (active >= s.settings.per_maker_limit) fail(`You already have ${active} active request(s). Wait until it is done.`);
      const last = mine.map((r) => Date.parse(r.created_at)).sort().pop();
      if (last && Date.now() - last < s.settings.request_cooldown_seconds * 1000) fail("Please wait a few seconds before requesting again");
      const r: PrintRequest = {
        id: ++s.seq, maker_id: me.id, maker_name: me.display_name, design_id: d.id, printer_id: null, status: "pending",
        created_at: now(), approved_at: null, approved_via: null, started_at: null, finished_at: null, progress: 0,
        remaining_seconds: null, reason: null, control_requested: null, filament_wish: cleanWish(filament),
      };
      s.requests.push(r);
      return r;
    });
  }

  async uploadAndRequest(u: UploadRequest) {
    return this.mutate((s) => {
      const me = this.me(s) ?? fail("Not signed in");
      const admin = me.role === "admin";
      if (!admin) {
        if (!me.joined) fail("Please enter the event code again");
        if (s.settings.paused) fail(s.settings.paused_message || "Requests are paused");
        if (!s.settings.uploads_enabled) fail("Uploading your own files is turned off right now");
        const active = s.requests.filter((r) => r.maker_id === me.id && isActive(r.status)).length;
        if (active >= s.settings.per_maker_limit) fail(`You already have ${active} active request(s). Wait until it is done.`);
      }
      const kind = uploadKind(u.file.name) ?? fail("Upload a .gcode, .gcode.3mf, .3mf, .stl, .obj or .step file");
      if (!s.printers.some((p) => p.enabled && p.model === u.printer_model)) fail(`No ${u.printer_model} printer here.`);
      const d: Design = {
        id: ++s.seq, slug: `upload-${s.seq}`, name: u.name.slice(0, 80), description: null, file_path: `demo-upload:${u.file.name}`,
        thumbnail_url: null, print_seconds: u.print_seconds ?? 1200, filament_grams: u.filament_grams, printer_model: u.printer_model,
        plate: u.plate, enabled: true, force_visible: null, sort_order: 0, source: "upload", uploaded_by: me.id,
        original_name: u.file.name, needs_slicing: kind === "model" && !u.sliced,
        filament_type: u.filament_type ?? null, filament_color: u.filament_color ?? null,
      };
      s.designs.push(d);
      const r: PrintRequest = {
        id: ++s.seq, maker_id: me.id, maker_name: me.display_name, design_id: d.id, printer_id: null, status: "pending",
        created_at: now(), approved_at: null, approved_via: null, started_at: null, finished_at: null, progress: 0,
        remaining_seconds: null, reason: null, control_requested: null, filament_wish: cleanWish(u.filament),
      };
      s.requests.push(r);
      return r;
    });
  }

  async cancelMyRequest(id: number) {
    this.mutate((s) => {
      const r = s.requests.find((x) => x.id === id && x.maker_id === this.uid());
      if (!r || (r.status !== "pending" && r.status !== "queued")) fail("Only requests that are still waiting can be cancelled");
      this.setStatus(r, "stopped", { reason: "Cancelled by maker" });
    });
  }

  async myRequests() {
    const s = this.load();
    return s.requests.filter((r) => r.maker_id === this.uid()).sort((a, b) => b.id - a.id).slice(0, 20).map((r) => this.withDesign(s, r));
  }

  async myQueueEstimate(): Promise<QueueEstimate | null> {
    const s = this.load();
    const r = s.requests.filter((x) => x.maker_id === this.uid() && ["pending", "approved", "queued"].includes(x.status)).sort((a, b) => b.id - a.id)[0];
    if (!r) return null;
    const model = s.designs.find((d) => d.id === r.design_id)?.printer_model;
    const ahead = s.requests.filter((x) => ["pending", "approved", "queued"].includes(x.status) && x.id < r.id &&
      s.designs.find((d) => d.id === x.design_id)?.printer_model === model);
    const aheadSecs = ahead.reduce((a, x) => a + (s.designs.find((d) => d.id === x.design_id)?.print_seconds ?? 1800), 0);
    const printers = s.printers.filter((p) => p.enabled && p.model === model);
    const running = printers.reduce((a, p) => a + (p.remaining_seconds ?? 0), 0);
    return { request_id: r.id, position: ahead.length + 1, estimated_wait_seconds: Math.round((aheadSecs + running) / Math.max(1, printers.length)) };
  }

  async getSettings() { return this.load().settings; }
  async listPrinters() { return this.load().printers.filter((p) => p.enabled).sort((a, b) => a.sort_order - b.sort_order); }

  // ---------------------------------------------------------------- admin
  async listRequests(statuses: RequestStatus[], limit = 100) {
    const s = this.load();
    this.requireAdmin(s);
    return s.requests.filter((r) => statuses.includes(r.status)).sort((a, b) => b.id - a.id).slice(0, limit).map((r) => this.withDesign(s, r));
  }
  async getBridgeStatus() { return this.load().bridge; }

  async approve(id: number, printerId: string, plateConfirmed: boolean, designId?: number | null) {
    this.mutate((s) => {
      this.requireAdmin(s);
      const r = s.requests.find((x) => x.id === id) ?? fail("Request not found");
      if (r.status === "approved" && r.printer_id === printerId && (!designId || designId === r.design_id)) return;
      if (!["pending", "queued"].includes(r.status)) fail(`Request is already ${r.status}`);
      const p = s.printers.find((x) => x.id === printerId) ?? fail("Printer not available");
      const cur = s.designs.find((x) => x.id === r.design_id)!;
      let d = cur;
      if (designId && designId !== cur.id) {
        d = s.designs.find((x) => x.id === designId) ?? fail("Pick a version of the requested design");
        if ((d.source ?? "catalog") !== "catalog" || (cur.source ?? "catalog") !== "catalog"
          || (d.variant_of ?? d.id) !== (cur.variant_of ?? cur.id)) fail("Pick a version of the requested design");
      }
      if (d.needs_slicing) fail("This file still needs slicing: attach a sliced file first");
      if (p.model !== d.printer_model) fail(`This design is sliced for ${d.printer_model}, not ${p.model}`);
      if (s.requests.some((x) => x.printer_id === p.id && ["approved", "printing"].includes(x.status)) || ["printing", "paused"].includes(p.status))
        fail(`${p.name} is busy`);
      if (p.needs_plate_clear && !plateConfirmed) fail(`Confirm the build plate on ${p.name} is clear first`);
      if (plateConfirmed) { p.needs_plate_clear = false; p.last_job_outcome = null; p._plateObject = false; }
      this.setStatus(r, "approved", { printer_id: p.id, approved_at: now(), approved_via: "admin", reason: null, design_id: d.id });
      this.audit(s, "request.approve", `request:${r.id}`, { printer: p.id, design: d.slug, maker: r.maker_name, plate_confirmed: plateConfirmed });
    });
  }

  async reject(id: number, reason: string) {
    this.mutate((s) => {
      this.requireAdmin(s);
      const r = s.requests.find((x) => x.id === id) ?? fail("Request not found");
      if (r.status === "rejected") return;
      if (!["pending", "queued"].includes(r.status)) fail(`Cannot reject a ${r.status} request; use Stop instead`);
      this.setStatus(r, "rejected", { reason: reason || "Not possible right now" });
      this.audit(s, "request.reject", `request:${r.id}`, { reason: r.reason, maker: r.maker_name });
    });
  }

  async stop(id: number, reason: string) {
    this.mutate((s) => {
      this.requireAdmin(s);
      const r = s.requests.find((x) => x.id === id) ?? fail("Request not found");
      if (!isActive(r.status)) return;
      const why = reason || "Stopped by the team";
      if (r.status === "printing") { r.control_requested = "stop"; r.reason = why; }
      else this.setStatus(r, "stopped", { reason: why });
      this.audit(s, "request.stop", `request:${r.id}`, { reason: why, printer: r.printer_id });
    });
  }

  async control(id: number, action: "pause" | "resume") {
    this.mutate((s) => {
      this.requireAdmin(s);
      const r = s.requests.find((x) => x.id === id && x.status === "printing") ?? fail("Request is not printing");
      r.control_requested = action;
      this.audit(s, `request.${action}`, `request:${r.id}`, { printer: r.printer_id });
    });
  }

  async markPlateClear(printerId: string) {
    this.mutate((s) => {
      this.requireAdmin(s);
      const p = s.printers.find((x) => x.id === printerId)!;
      p.needs_plate_clear = false; p.last_job_outcome = null; p._plateObject = false;
      if (p.status === "finished") { p.status = "idle"; p.gcode_state = "IDLE"; }
      this.audit(s, "printer.plate_clear", `printer:${printerId}`);
    });
  }

  async updatePrinter(id: string, patch: Partial<Printer>) {
    this.mutate((s) => {
      this.requireAdmin(s);
      const p = s.printers.find((x) => x.id === id)!;
      Object.assign(p, patch);
      const keys = Object.keys(patch).filter((k) => !k.endsWith("_requested_at"));
      if (keys.length) this.audit(s, "printers.update", `printers:${id}`, patch as Record<string, unknown>);
    });
  }

  async updateDesign(id: number, patch: Partial<Design>) {
    this.mutate((s) => {
      this.requireAdmin(s);
      Object.assign(s.designs.find((d) => d.id === id)!, patch);
      this.audit(s, "designs.update", `designs:${id}`, patch as Record<string, unknown>);
    });
  }

  async createDesign(d: NewDesign) {
    const thumb = d.thumbnail ? await blobToDataUrl(d.thumbnail) : null;
    this.mutate((s) => {
      this.requireAdmin(s);
      const existing = s.designs.find((x) => x.slug === d.slug);
      const row: Design = {
        id: existing?.id ?? ++s.seq, slug: d.slug, name: d.name, description: null, file_path: `storage:${d.slug}.gcode.3mf`,
        thumbnail_url: thumb, print_seconds: d.print_seconds, filament_grams: d.filament_grams, printer_model: d.printer_model,
        plate: d.plate, enabled: true, force_visible: null, sort_order: existing?.sort_order ?? s.designs.length + 1,
        filament_type: d.filament_type ?? null, filament_color: d.filament_color ?? null, variant_of: d.variant_of ?? null,
      };
      if (existing) Object.assign(existing, row); else s.designs.push(row);
      this.audit(s, "designs.create", `designs:${row.id}`, { slug: d.slug });
    });
  }

  async updateSettings(patch: Partial<EventSettings>) {
    this.mutate((s) => { this.requireAdmin(s); Object.assign(s.settings, patch); this.audit(s, "settings.update", "settings:1", patch as Record<string, unknown>); });
  }
  async getPrivateSettings() { const s = this.load(); this.requireAdmin(s); return s.priv; }
  async updatePrivateSettings(patch: Partial<PrivateSettings>) {
    this.mutate((s) => {
      this.requireAdmin(s);
      if (patch.event_code && patch.event_code !== s.priv.event_code) s.profiles.forEach((p) => { if (p.role === "maker") p.joined = false; });
      Object.assign(s.priv, patch);
      this.audit(s, "settings_private.update", "settings_private:1", { ...patch, event_code: patch.event_code ? "***" : undefined });
    });
  }

  async deleteDesign(id: number) {
    this.mutate((s) => {
      this.requireAdmin(s);
      const ids = s.designs.filter((d) => d.id === id || d.variant_of === id).map((d) => d.id);
      if (s.requests.some((r) => ids.includes(r.design_id)) || s.pastHistory.some((h) => ids.includes(h.design_id))) {
        fail("Makers have requested this design (or one of its versions), so it stays in the history. Switch it off instead.");
      }
      s.designs = s.designs.filter((d) => !ids.includes(d.id));
      this.audit(s, "designs.delete", `designs:${id}`, { ids });
    });
  }
  async replaceDesignFile(id: number, f: DesignFile) {
    const thumb = f.thumbnail ? await blobToDataUrl(f.thumbnail) : null;
    this.mutate((s) => {
      this.requireAdmin(s);
      const d = s.designs.find((x) => x.id === id) ?? fail("Design not found");
      Object.assign(d, {
        file_path: `storage:${d.slug}-${Date.now().toString(36)}.gcode.3mf`, plate: f.plate, print_seconds: f.print_seconds,
        filament_grams: f.filament_grams, filament_type: f.filament_type, filament_color: f.filament_color,
        ...(f.printer_model ? { printer_model: f.printer_model } : {}), ...(thumb ? { thumbnail_url: thumb } : {}),
      });
      this.audit(s, "designs.file_replaced", `designs:${id}`, { file: f.file.name });
    });
  }
  async setDesignThumbnail(id: number, image: Blob) {
    const thumb = await blobToDataUrl(image);
    this.mutate((s) => {
      this.requireAdmin(s);
      (s.designs.find((x) => x.id === id) ?? fail("Design not found")).thumbnail_url = thumb;
    });
  }

  async fileUrl() { return null; }   // demo uploads keep no file contents
  async attachSlicedFile(requestId: number, u: UploadRequest) {
    this.mutate((s) => {
      this.requireAdmin(s);
      const r = s.requests.find((x) => x.id === requestId) ?? fail("Request not found");
      const d = s.designs.find((x) => x.id === r.design_id)!;
      Object.assign(d, { needs_slicing: false, printer_model: u.printer_model, print_seconds: u.print_seconds ?? d.print_seconds, plate: u.plate,
        file_path: `demo-upload:${u.file.name}` });
      this.audit(s, "request.attach_sliced", `request:${r.id}`, { file: u.file.name });
    });
  }
  async listAllPrinters() { const s = this.load(); this.requireAdmin(s); return [...s.printers].sort((a, b) => a.sort_order - b.sort_order); }
  async createPrinter(p: NewPrinter) {
    this.mutate((s) => {
      this.requireAdmin(s);
      if (!/^[a-z0-9_-]{1,32}$/.test(p.id)) fail("Printer id: lowercase letters, digits, - or _ (max 32)");
      if (s.printers.some((x) => x.id === p.id)) fail(`A printer called ${p.id} already exists`);
      s.printers.push({
        sort_order: s.printers.length + 1, enabled: true, camera_available: false, auto_print_supported: false, auto_print_enabled: false,
        status: "offline", gcode_state: null, progress: null, remaining_seconds: null, nozzle_temp: null, bed_temp: null, hms_errors: [],
        current_request_id: null, needs_plate_clear: false, last_job_outcome: null, last_seen: null, snapshot_path: null, snapshot_at: null,
        snapshot_requested_at: null, calibrate_requested_at: null, reference_path: null, reference_at: null, plate_roi: null,
        last_plate_check: null, bambuddy_printer_id: null, ...p, _plateObject: false, _reference: false,
      });
      this.audit(s, "printers.create", `printers:${p.id}`, { name: p.name, model: p.model });
    });
  }
  async deletePrinter(id: string) {
    this.mutate((s) => {
      this.requireAdmin(s);
      if (s.requests.some((r) => r.printer_id === id)) fail("This printer has print history: turn it off instead of deleting it");
      s.printers = s.printers.filter((p) => p.id !== id);
      this.audit(s, "printers.delete", `printers:${id}`);
    });
  }
  async getBambuddyStatus() { const s = this.load(); this.requireAdmin(s); return s.bambuddy; }
  async getBambuddyKeyInfo(): Promise<KeyInfo> {
    const s = this.load(); this.requireAdmin(s);
    return { set: !!s.bambuddyKey, hint: s.bambuddyKey ? `…${s.bambuddyKey.slice(-4)}` : null, updated_at: null };
  }
  async setBambuddyKey(key: string | null) {
    this.mutate((s) => {
      this.requireAdmin(s);
      s.bambuddyKey = key?.trim() || null;
      s.priv.bambuddy_check_requested_at = now();
      this.audit(s, s.bambuddyKey ? "bambuddy.key_set" : "bambuddy.key_cleared", "settings_private:1");
    });
  }

  async snapshotUrl(path: string | null): Promise<string | null> {
    if (!path) return null;
    const s = this.load();
    const id = path.startsWith("printers/") ? path.split("/")[1] : path.startsWith("plate-checks/") ? path.split("/")[1] : "p1s";
    const p = s.printers.find((x) => x.id === id) ?? s.printers.find((x) => x.camera_available);
    return plateSvg(!!p?._plateObject, p?.status === "printing");
  }

  async listHistory(since: string | null, limit = 2000): Promise<HistoryRow[]> {
    const s = this.load();
    this.requireAdmin(s);
    const live: HistoryRow[] = s.requests.map((r) => {
      const d = s.designs.find((x) => x.id === r.design_id);
      const p = s.printers.find((x) => x.id === r.printer_id);
      const prof = s.profiles.find((x) => x.id === r.maker_id);
      const secs = (a: string | null, b: string | null) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 1000) : null);
      return {
        id: r.id, status: r.status, maker_id: r.maker_id, maker_name: r.maker_name, maker_contact: prof?.contact ?? null,
        design_id: r.design_id, design_name: d?.name ?? null, design_printer_model: d?.printer_model ?? null,
        estimated_seconds: d?.print_seconds ?? null, filament_grams: d?.filament_grams ?? null,
        printer_id: r.printer_id, printer_name: p?.name ?? null, approved_via: r.approved_via,
        approved_by_name: r.approved_via === "admin" ? "Demo admin" : null, reason: r.reason,
        created_at: r.created_at, approved_at: r.approved_at, started_at: r.started_at, finished_at: r.finished_at,
        print_seconds: r.finished_at ? secs(r.started_at, r.finished_at) : null, wait_seconds: secs(r.created_at, r.started_at),
      };
    });
    return [...live, ...s.pastHistory]
      .filter((h) => !since || h.created_at >= since)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }
  async adminCurrentIp() { const s = this.load(); this.requireAdmin(s); return DEMO_IP; }

  async listAudit(limit = 100) { const s = this.load(); this.requireAdmin(s); return s.audit.slice(0, limit); }
  async listAdmins() {
    const s = this.load();
    return s.profiles.filter((p) => p.role === "admin").map((p) => ({ id: p.id, display_name: p.display_name, email: p.id.replace("admin-", "") }));
  }
  async promoteAdmin(email: string) {
    this.mutate((s) => {
      this.requireAdmin(s);
      const id = `admin-${email.toLowerCase()}`;
      if (!s.profiles.find((p) => p.id === id)) s.profiles.push({ id, display_name: email.split("@")[0], role: "admin", joined: true });
      this.audit(s, "admin.promote", `user:${id}`, { email });
    });
  }
  async purgeMakerData() {
    return this.mutate((s) => {
      this.requireAdmin(s);
      s.requests.forEach((r) => { if (["pending", "queued"].includes(r.status)) this.setStatus(r, "stopped", { reason: "Event closed" }); r.maker_name = "Maker"; });
      s.pastHistory.forEach((h) => { h.maker_name = "Maker"; h.maker_contact = null; });
      const n = s.profiles.filter((p) => p.role === "maker").length;
      s.profiles = s.profiles.filter((p) => p.role !== "maker");
      this.audit(s, "event.purge", "makers", { profiles_purged: n });
      return { requests_anonymised: s.requests.length, profiles_purged: n };
    });
  }

  subscribe(_tables: Table[], cb: () => void) {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /** Reset the demo to its initial state. */
  reset() { this.save(seed()); sessionStorage.removeItem("qp_demo_uid"); this.authCbs.forEach((c) => c()); }

  // ---------------------------------------------------------------- simulated bridge
  private simulate() {
    const s = this.load();
    let changed = false;
    s.bridge.last_seen = now();
    const want = s.priv.print_backend === "bambuddy";
    if (want && (s.priv.bambuddy_check_requested_at ?? "") > (s.bambuddy.checked_at ?? "")) {
      s.bambuddy = !s.priv.bambuddy_url ? { checked_at: now(), ok: false, error: "Set the Bambuddy address first.", printers: [] }
        : !s.bambuddyKey ? { checked_at: now(), ok: false, error: "No Bambuddy API key set. Add one in Configuration.", printers: [] }
        : { checked_at: now(), ok: true, error: null, printers: [
          { id: 1, name: "A1 (Bambuddy)", model: "A1", serial: "03900A0000", connected: true, state: "IDLE" },
          { id: 2, name: "A1 mini (Bambuddy)", model: "A1 mini", serial: "0300AA0000", connected: true, state: "IDLE" },
          { id: 3, name: "P1S (Bambuddy)", model: "P1S", serial: "01P00A0000", connected: true, state: "IDLE" },
        ] };
      changed = true;
    }
    s.bridge.mode = want && s.bambuddy.ok ? (s.printers.every((p) => p.bambuddy_printer_id != null) ? "bambuddy" : "mixed") : "mock";
    for (const p of s.printers) {
      const job = s.requests.find((r) => r.printer_id === p.id && r.status === "printing");
      const heating = !!job && p.status === "printing";
      p.bed_temp = Math.round(((p.bed_temp ?? 25) + ((heating ? 60 : 25) - (p.bed_temp ?? 25)) * 0.3) * 10) / 10;
      p.nozzle_temp = Math.round(((p.nozzle_temp ?? 25) + ((heating ? 220 : 25) - (p.nozzle_temp ?? 25)) * 0.3) * 10) / 10;
      p.last_seen = now();
      if (job) {
        const d = s.designs.find((x) => x.id === job.design_id)!;
        if (job.control_requested === "stop") {
          this.setStatus(job, "stopped");
          Object.assign(p, { status: "idle", gcode_state: "IDLE", needs_plate_clear: true, last_job_outcome: "stopped", current_request_id: null, progress: 0, remaining_seconds: null, _plateObject: true });
          this.audit(s, "printer.stop_sent", `request:${job.id}`, { printer: p.id }, "bridge");
        } else if (job.control_requested === "pause" || job.control_requested === "resume") {
          Object.assign(p, job.control_requested === "pause" ? { status: "paused", gcode_state: "PAUSE" } : { status: "printing", gcode_state: "RUNNING" });
          job.control_requested = null;
        } else if (p.status === "printing") {
          const total = d.print_seconds ?? 1200;
          const elapsed = ((Date.now() - Date.parse(job.started_at!)) / 1000) * SPEED;
          job.progress = Math.min(100, Math.floor((elapsed / total) * 100));
          job.remaining_seconds = Math.max(0, Math.round(total - elapsed));
          Object.assign(p, { progress: job.progress, remaining_seconds: job.remaining_seconds });
          if (elapsed >= total) {
            this.setStatus(job, "done", { progress: 100, remaining_seconds: 0 });
            Object.assign(p, { status: "finished", gcode_state: "FINISH", needs_plate_clear: true, last_job_outcome: "done", current_request_id: null, _plateObject: true, remaining_seconds: 0 });
            this.audit(s, "printer.job_done", `printer:${p.id}`, {}, "bridge");
          }
        }
        changed = true;
      }
      // start approved jobs
      const approved = s.requests.find((r) => r.printer_id === p.id && r.status === "approved");
      if (approved && !job) {
        if (p.needs_plate_clear || !["idle", "finished"].includes(p.status)) {
          this.setStatus(approved, "queued", { reason: p.needs_plate_clear ? "build plate not confirmed clear" : `printer is ${p.status}` });
        } else {
          this.setStatus(approved, "printing", { started_at: now(), progress: 0 });
          Object.assign(p, { status: "printing", gcode_state: "RUNNING", current_request_id: approved.id, needs_plate_clear: true, last_job_outcome: null });
          this.audit(s, "printer.start_sent", `request:${approved.id}`, { printer: p.id, via: approved.approved_via }, "bridge");
        }
        changed = true;
      }
      // camera tasks
      if (p.camera_available) {
        if (p.calibrate_requested_at && (!p.reference_at || p.calibrate_requested_at > p.reference_at)) {
          p.reference_at = now(); p.reference_path = "reference/p1s.jpg"; p._reference = true;
          this.audit(s, "autoprint.calibrated", `printer:${p.id}`, {}, "bridge");
          changed = true;
        }
        if (p.snapshot_requested_at && (!p.snapshot_at || p.snapshot_requested_at > p.snapshot_at)) { p.snapshot_at = now(); p.snapshot_path = `printers/${p.id}/latest.jpg`; changed = true; }
      }
      // auto-print (P1S)
      if (s.settings.auto_print_global && p.auto_print_enabled && !job && !approved && ["idle", "finished"].includes(p.status)) {
        const cand = s.requests.filter((r) => ["pending", "queued"].includes(r.status) && s.designs.find((d) => d.id === r.design_id)?.printer_model === p.model).sort((a, b) => a.id - b.id)[0];
        const lastAt = p.last_plate_check ? Date.parse(p.last_plate_check.at) : 0;
        if (cand && Date.now() - lastAt > 8000) {
          const d = s.designs.find((x) => x.id === cand.design_id)!;
          const checks: PlateCheck["checks"] = [
            { name: "enabled", ok: !s.settings.paused, detail: s.settings.paused ? "kiosk is paused" : "on" },
            { name: "printer_state", ok: (p.bed_temp ?? 99) < 35, detail: `${p.gcode_state}, bed ${Math.round(p.bed_temp ?? 0)}°C` },
            { name: "job", ok: this.visible(s, d), detail: d.name },
            { name: "previous_job", ok: !["failed", "stopped"].includes(p.last_job_outcome ?? ""), detail: p.last_job_outcome ?? "none" },
          ];
          let confidence: number | null = null;
          if (checks.every((c) => c.ok)) {
            if (!p._reference) checks.push({ name: "plate_check", ok: false, detail: "no empty-plate reference: tap 'Calibrate empty plate'" });
            else {
              confidence = p._plateObject ? 0.03 : 0.93 + Math.random() * 0.06;
              checks.push({ name: "plate_check", ok: confidence >= 0.9, detail: `confidence ${confidence.toFixed(2)} (needs ≥ 0.90); ${p._plateObject ? "4.8% of the plate area differs from the empty reference" : "matches the empty-plate reference"}` });
              if (!p._plateObject) checks.push({ name: "confirm_check", ok: true, detail: `confidence ${(confidence - 0.01).toFixed(2)}; matches the empty-plate reference` });
            }
          }
          const allowed = checks.every((c) => c.ok);
          p.last_plate_check = {
            at: now(), verdict: allowed ? "clear" : "blocked", allowed, dry_run: false, confidence,
            summary: allowed ? "plate clear, auto-print allowed" : checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; "),
            checks, snapshot_paths: [`plate-checks/${p.id}/demo.jpg`],
          };
          p.snapshot_at = now();
          this.audit(s, "autoprint.decision", `printer:${p.id}`, { verdict: p.last_plate_check.verdict, confidence, summary: p.last_plate_check.summary }, "auto-print");
          if (allowed) {
            this.setStatus(cand, "approved", { printer_id: p.id, approved_at: now(), approved_via: "auto", reason: null });
            p.needs_plate_clear = false;
            this.audit(s, "request.approve", `request:${cand.id}`, { printer: p.id, via: "auto", confidence }, "auto-print");
          }
          changed = true;
        }
      }
    }
    this.save(s, changed);
    if (!changed) this.emitBridgeOnly();
  }

  private lastBridgeEmit = 0;
  private emitBridgeOnly() {
    // refresh "last seen" style info every few seconds without hammering re-renders
    if (Date.now() - this.lastBridgeEmit > 5000) { this.lastBridgeEmit = Date.now(); this.chan?.postMessage("tick"); this.emit(); }
  }
}

function blobToDataUrl(b: Blob): Promise<string> {
  return new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(b); });
}

/** Simulated camera image (SVG) of a build plate, with or without a part on it. */
function plateSvg(object: boolean, printing: boolean): string {
  const part = object || printing
    ? `<ellipse cx="330" cy="300" rx="55" ry="38" fill="#d9483b"/><rect x="310" y="232" width="40" height="70" fill="#c43d31"/>` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480"><rect width="640" height="480" fill="#1e1e22"/>
    <polygon points="77,144 563,144 614,456 26,456" fill="#968c78"/><g stroke="#8a8170" stroke-width="2">
    <line x1="160" y1="144" x2="130" y2="456"/><line x1="320" y1="144" x2="320" y2="456"/><line x1="480" y1="144" x2="510" y2="456"/></g>
    ${part}<text x="16" y="28" fill="#aaa" font-family="monospace" font-size="16">P1S camera (demo)</text></svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}
