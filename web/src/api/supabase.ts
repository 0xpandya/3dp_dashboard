// Supabase implementation. Uses ONLY the public anon key; Row Level Security and the
// SECURITY DEFINER functions in supabase/schema.sql decide what each user may do.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Api, Table } from "./api";
import type {
  AuditEntry, BambuddyStatus, BridgeStatus, Design, DesignFile, EventSettings, HistoryRow, KeyInfo, NetworkStatus, NewDesign, NewPrinter,
  PrintRequest, Printer, PrivateSettings, QueueEstimate, RequestStatus, Session, UploadRequest,
} from "../types";
import { storageName } from "../logic/printfile";

const PRIVATE_COLS = "event_code, ntfy_topic, ntfy_server, trusted_networks, trusted_network_label, print_backend, bambuddy_url, bambuddy_check_requested_at";
const rand = () => crypto.getRandomValues(new Uint32Array(2)).reduce((a, n) => a + n.toString(36), "");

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
    return check(await this.sb.from("designs").select("*").eq("source", "catalog").order("sort_order").order("name")) as Design[];
  }

  async requestPrint(designId: number, filament?: string | null): Promise<PrintRequest> {
    return check(await this.sb.rpc("request_print", { p_design_id: designId, p_filament: filament ?? null })) as PrintRequest;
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

  /** Uploads to the private 'designs' bucket under uploads/<my user id>/. */
  private async putUpload(file: File): Promise<string> {
    const { data: s } = await this.sb.auth.getSession();
    if (!s.session) throw new Error("Not signed in");
    const path = `uploads/${s.session.user.id}/${storageName(file.name, rand())}`;
    const res = await this.sb.storage.from("designs").upload(path, file, { upsert: false, contentType: "application/octet-stream" });
    if (res.error) {
      // Storage's own wording is technical: say what the maker can do instead
      const msg = res.error.message || "";
      if (/row-level security|violates/i.test(msg)) {
        throw new Error("Couldn't upload: you already have several files waiting. Ask the team, or try again in an hour.");
      }
      if (/maximum allowed size|too large|413/i.test(msg)) throw new Error("That file is too big to upload here.");
      throw res.error;
    }
    return path;
  }

  async uploadAndRequest(u: UploadRequest): Promise<PrintRequest> {
    const path = await this.putUpload(u.file);
    return check(await this.sb.rpc("request_upload_print", {
      p_path: path, p_name: u.name, p_printer_model: u.printer_model, p_print_seconds: u.print_seconds,
      p_filament_grams: u.filament_grams, p_plate: u.plate, p_sha256: u.sha256, p_sliced: u.sliced,
      p_filament: u.filament ?? null, p_filament_type: u.filament_type ?? null, p_filament_color: u.filament_color ?? null,
    })) as PrintRequest;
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

  async approve(id: number, printerId: string, plateConfirmed: boolean, designId?: number | null) {
    check(await this.sb.rpc("approve_request", { p_request_id: id, p_printer_id: printerId, p_plate_confirmed: plateConfirmed,
      p_design_id: designId ?? null }));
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
      thumbnail_url, filament_type: d.filament_type ?? null, filament_color: d.filament_color ?? null,
      variant_of: d.variant_of ?? null,
    }, { onConflict: "slug" }));
  }

  /** Remove catalog files (root of the designs bucket) that no design uses any more. */
  private async removeUnusedFiles(paths: string[], thumbs: string[]) {
    const roots = paths.filter((p) => p.startsWith("storage:") && !p.slice(8).includes("/")).map((p) => p.slice(8));
    if (roots.length) {
      const still = check(await this.sb.from("designs").select("file_path").in("file_path", roots.map((r) => `storage:${r}`))) as { file_path: string }[];
      const gone = roots.filter((r) => !still.some((x) => x.file_path === `storage:${r}`));
      if (gone.length) await this.sb.storage.from("designs").remove(gone);
    }
    if (thumbs.length) await this.sb.storage.from("thumbnails").remove(thumbs);
  }

  async deleteDesign(id: number) {
    const rows = check(await this.sb.from("designs").select("id, slug, file_path, thumbnail_url, variant_of")
      .or(`id.eq.${id},variant_of.eq.${id}`)) as Design[];
    const res = await this.sb.from("designs").delete().eq("id", id);
    if (res.error) {
      if (/foreign key|23503/i.test(res.error.message)) {
        throw new Error("Makers have requested this design (or one of its versions), so it stays in the history. Switch it off instead.");
      }
      throw new Error(res.error.message);
    }
    const thumbs = rows.filter((r) => r.thumbnail_url?.includes("/thumbnails/")).map((r) => r.thumbnail_url!.split("/thumbnails/")[1].split("?")[0]);
    await this.removeUnusedFiles(rows.map((r) => r.file_path), thumbs);
  }

  async replaceDesignFile(id: number, f: DesignFile) {
    const d = check(await this.sb.from("designs").select("*").eq("id", id).single()) as Design;
    const path = `${d.slug}-${Date.now().toString(36)}.gcode.3mf`;
    check(await this.sb.storage.from("designs").upload(path, f.file, { contentType: "application/octet-stream" }));
    const patch: Partial<Design> & { file_sha256: string } = {
      file_path: `storage:${path}`, file_sha256: f.sha256, plate: f.plate,
      print_seconds: f.print_seconds, filament_grams: f.filament_grams,
      filament_type: f.filament_type, filament_color: f.filament_color,
      ...(f.printer_model ? { printer_model: f.printer_model } : {}),
    };
    if (f.thumbnail) patch.thumbnail_url = await this.putThumbnail(d.slug, f.thumbnail);
    const upd = await this.sb.from("designs").update(patch).eq("id", id);
    if (upd.error) { await this.sb.storage.from("designs").remove([path]); throw new Error(upd.error.message); }
    await this.removeUnusedFiles([d.file_path], []);
  }

  private async putThumbnail(slug: string, image: Blob): Promise<string> {
    const ext = image.type === "image/png" ? "png" : image.type === "image/jpeg" ? "jpg" : "webp";
    const path = `${slug}.${ext}`;
    check(await this.sb.storage.from("thumbnails").upload(path, image, { upsert: true, contentType: image.type || "image/webp" }));
    // cache-buster: the public URL stays the same when the picture changes
    return `${this.sb.storage.from("thumbnails").getPublicUrl(path).data.publicUrl}?v=${Date.now().toString(36)}`;
  }

  async setDesignThumbnail(id: number, image: Blob) {
    const d = check(await this.sb.from("designs").select("slug").eq("id", id).single()) as { slug: string };
    const url = await this.putThumbnail(d.slug, image);
    check(await this.sb.from("designs").update({ thumbnail_url: url }).eq("id", id));
  }

  async updateSettings(patch: Partial<EventSettings>) {
    check(await this.sb.from("settings").update(patch).eq("id", 1));
  }
  async getPrivateSettings(): Promise<PrivateSettings> {
    return check(await this.sb.from("settings_private").select(PRIVATE_COLS).eq("id", 1).single()) as PrivateSettings;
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
  async fileUrl(design: Design) {
    if (!design.file_path.startsWith("storage:")) return null;
    const { data, error } = await this.sb.storage.from("designs")
      .createSignedUrl(design.file_path.slice(8), 600, { download: design.original_name || true });
    return error ? null : data.signedUrl;
  }
  async attachSlicedFile(requestId: number, u: UploadRequest) {
    const path = await this.putUpload(u.file);
    check(await this.sb.rpc("admin_attach_sliced_file", {
      p_request_id: requestId, p_path: path, p_printer_model: u.printer_model, p_print_seconds: u.print_seconds,
      p_filament_grams: u.filament_grams, p_plate: u.plate, p_sha256: u.sha256,
    }));
  }
  async listAllPrinters(): Promise<Printer[]> {
    return check(await this.sb.from("printers").select("*").order("sort_order").order("id")) as Printer[];
  }
  async createPrinter(p: NewPrinter) {
    check(await this.sb.from("printers").insert(p));
  }
  async deletePrinter(id: string) {
    check(await this.sb.from("printers").delete().eq("id", id));
  }
  async getBambuddyStatus() {
    return check(await this.sb.from("bambuddy_status").select("*").eq("id", 1).maybeSingle()) as BambuddyStatus | null;
  }
  async getBambuddyKeyInfo() {
    return check(await this.sb.rpc("admin_bambuddy_key_info")) as KeyInfo;
  }
  async setBambuddyKey(key: string | null) {
    check(await this.sb.rpc("admin_set_bambuddy_key", { p_key: key }));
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
