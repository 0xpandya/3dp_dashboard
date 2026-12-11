// Supabase implementation. Uses ONLY the public anon key; Row Level Security and the
// SECURITY DEFINER functions in supabase/schema.sql decide what each user may do.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Api, Table } from "./api";
import type {
  AuditEntry, BridgeStatus, Design, EventSettings, HistoryRow, NetworkStatus, NewDesign, PrintRequest, Printer, PrivateSettings,
  QueueEstimate, RequestStatus, Session,
} from "../types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function check(res: { data: any; error: { message: string } | null }): any {
  if (res.error) throw new Error(res.error.message);
  return res.data;
}

export class SupabaseApi implements Api {
  readonly mode = "supabase" as const;
  private sb: SupabaseClient;
  private channelSeq = 0;

  constructor(url: string, anonKey: string) {
    this.sb = createClient(url, anonKey, {
      // PKCE puts the magic-link code in ?code= (not #access_token=), so it doesn't clash with hash routing
      auth: { flowType: "pkce", persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
  }

  // ---------------------------------------------------------------- session
  async getSession(): Promise<Session | null> {
    const { data } = await this.sb.auth.getSession();
    const user = data.session?.user;
    if (!user) return null;
    const prof = check(await this.sb.from("profiles").select("display_name, role, joined_at").eq("id", user.id).maybeSingle());
    return {
      userId: user.id,
      role: (prof?.role as Session["role"]) ?? "maker",
      displayName: prof?.display_name ?? "Maker",
      joined: !!prof?.joined_at,
      email: user.email,
    };
  }

  onAuthChange(cb: () => void) {
    this.sb.auth.onAuthStateChange(() => cb());
  }

  async signOut() {
    await this.sb.auth.signOut();
  }

  // ---------------------------------------------------------------- maker
  async networkStatus(): Promise<NetworkStatus> {
    const r = await this.sb.rpc("network_status");
    if (r.error) return { trusted: false, label: null };   // older database: fall back to the code
    return r.data as NetworkStatus;
  }

  async joinEvent(code: string, name: string, contact?: string) {
    const { data } = await this.sb.auth.getSession();
    if (!data.session) {
      // Makers are anonymous Supabase users (enable "Anonymous sign-ins" in Auth settings).
      check(await this.sb.auth.signInAnonymously());
    }
    check(await this.sb.rpc("join_event", { p_code: code, p_display_name: name, p_contact: contact || null }));
  }

  async listDesigns(): Promise<Design[]> {
    return check(await this.sb.from("designs").select("*").order("sort_order").order("name")) as Design[];
  }

  async requestPrint(designId: number): Promise<PrintRequest> {
    return check(await this.sb.rpc("request_print", { p_design_id: designId })) as PrintRequest;
  }

  async cancelMyRequest(id: number) {
    check(await this.sb.rpc("cancel_my_request", { p_request_id: id }));
  }

  async myRequests(): Promise<PrintRequest[]> {
    const { data: s } = await this.sb.auth.getSession();
    if (!s.session) return [];
    return check(await this.sb.from("print_requests").select("*, design:designs(*)")
      .eq("maker_id", s.session.user.id).order("created_at", { ascending: false }).limit(20)) as PrintRequest[];
  }

  async myQueueEstimate(): Promise<QueueEstimate | null> {
    return check(await this.sb.rpc("my_queue_estimate")) as QueueEstimate | null;
  }

  async getSettings(): Promise<EventSettings> {
    return check(await this.sb.from("settings").select("*").eq("id", 1).single()) as EventSettings;
  }

  async listPrinters(): Promise<Printer[]> {
    return check(await this.sb.from("printers").select("*").eq("enabled", true).order("sort_order")) as Printer[];
  }

  // ---------------------------------------------------------------- admin
  async adminSignInPassword(email: string, password: string) {
    check(await this.sb.auth.signInWithPassword({ email, password }));
  }

  async adminMagicLink(email: string) {
    const redirect = location.origin + location.pathname;   // app root; the app routes admins to #/admin
    localStorage.setItem("qp_admin_login", "1");
    check(await this.sb.auth.signInWithOtp({ email, options: { emailRedirectTo: redirect, shouldCreateUser: true } }));
  }

  async listRequests(statuses: RequestStatus[], limit = 100): Promise<PrintRequest[]> {
    return check(await this.sb.from("print_requests").select("*, design:designs(*)")
      .in("status", statuses).order("created_at", { ascending: false }).limit(limit)) as PrintRequest[];
  }

  async getBridgeStatus(): Promise<BridgeStatus | null> {
    return check(await this.sb.from("bridge_status").select("*").eq("id", 1).maybeSingle()) as BridgeStatus | null;
  }

  async approve(id: number, printerId: string, plateConfirmed: boolean) {
    check(await this.sb.rpc("approve_request", { p_request_id: id, p_printer_id: printerId, p_plate_confirmed: plateConfirmed }));
  }
  async reject(id: number, reason: string) {
    check(await this.sb.rpc("reject_request", { p_request_id: id, p_reason: reason }));
  }
  async stop(id: number, reason: string) {
    check(await this.sb.rpc("stop_request", { p_request_id: id, p_reason: reason }));
  }
  async control(id: number, action: "pause" | "resume") {
    check(await this.sb.rpc("control_request", { p_request_id: id, p_action: action }));
  }
  async markPlateClear(printerId: string) {
    check(await this.sb.rpc("mark_plate_clear", { p_printer_id: printerId }));
  }
  async updatePrinter(id: string, patch: Partial<Printer>) {
    check(await this.sb.from("printers").update(patch).eq("id", id));
  }
  async updateDesign(id: number, patch: Partial<Design>) {
    check(await this.sb.from("designs").update(patch).eq("id", id));
  }

  async createDesign(d: NewDesign) {
    const filePath = `${d.slug}.gcode.3mf`;
    check(await this.sb.storage.from("designs").upload(filePath, d.file, { upsert: true, contentType: "application/octet-stream" }));
    let thumbnail_url: string | null = null;
    if (d.thumbnail) {
      check(await this.sb.storage.from("thumbnails").upload(`${d.slug}.webp`, d.thumbnail, { upsert: true, contentType: "image/webp" }));
      thumbnail_url = this.sb.storage.from("thumbnails").getPublicUrl(`${d.slug}.webp`).data.publicUrl;
    }
    check(await this.sb.from("designs").upsert({
      slug: d.slug, name: d.name, printer_model: d.printer_model, print_seconds: d.print_seconds,
      filament_grams: d.filament_grams, plate: d.plate, file_path: `storage:${filePath}`, file_sha256: d.sha256,
      thumbnail_url,
    }, { onConflict: "slug" }));
  }

  async updateSettings(patch: Partial<EventSettings>) {
    check(await this.sb.from("settings").update(patch).eq("id", 1));
  }
  async getPrivateSettings(): Promise<PrivateSettings> {
    return check(await this.sb.from("settings_private").select("event_code, ntfy_topic, ntfy_server, trusted_networks, trusted_network_label").eq("id", 1).single()) as PrivateSettings;
  }
  async updatePrivateSettings(patch: Partial<PrivateSettings>) {
    check(await this.sb.from("settings_private").update(patch).eq("id", 1));
  }

  async snapshotUrl(path: string | null): Promise<string | null> {
    if (!path) return null;
    const { data, error } = await this.sb.storage.from("snapshots").createSignedUrl(path, 120);
    return error ? null : data.signedUrl;
  }

  async listAudit(limit = 100): Promise<AuditEntry[]> {
    return check(await this.sb.from("audit_log").select("*").order("at", { ascending: false }).limit(limit)) as AuditEntry[];
  }
  async listAdmins() {
    return check(await this.sb.rpc("admin_list_admins")) as { id: string; display_name: string; email: string }[];
  }
  async promoteAdmin(email: string) {
    check(await this.sb.rpc("promote_to_admin", { p_email: email }));
  }
  async listHistory(since: string | null, limit = 2000): Promise<HistoryRow[]> {
    let q = this.sb.from("print_history").select("*").order("created_at", { ascending: false }).limit(limit);
    if (since) q = q.gte("created_at", since);
    return check(await q) as HistoryRow[];
  }
  async adminCurrentIp() {
    return check(await this.sb.rpc("admin_current_ip")) as string | null;
  }
  async purgeMakerData() {
    return check(await this.sb.rpc("purge_maker_data")) as Record<string, number>;
  }

  subscribe(tables: Table[], cb: () => void): () => void {
    const ch = this.sb.channel(`qp-${++this.channelSeq}`);
    for (const t of tables) ch.on("postgres_changes", { event: "*", schema: "public", table: t }, () => cb());
    ch.subscribe();
    return () => { void this.sb.removeChannel(ch); };
  }
}
