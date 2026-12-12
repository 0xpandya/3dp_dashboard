// The data layer interface. Two implementations:
//   SupabaseApi (api/supabase.ts) - the real thing
//   DemoApi     (api/demo.ts)     - in-browser simulation with mock printers, used when
//                                   no Supabase URL is configured (e.g. a fresh GitHub Pages deploy)
import type {
  AuditEntry, BambuddyStatus, BridgeStatus, Design, DesignFile, EventSettings, HistoryRow, KeyInfo, NetworkStatus, NewDesign, NewPrinter,
  PrintRequest, Printer, PrivateSettings, QueueEstimate, RequestStatus, Session, UploadRequest,
} from "../types";

export type Table = "print_requests" | "printers" | "designs" | "settings" | "bridge_status" | "audit_log"
  | "settings_private" | "bambuddy_status";

export interface Api {
  readonly mode: "demo" | "supabase";

  // session
  getSession(): Promise<Session | null>;
  onAuthChange(cb: () => void): void;
  signOut(): Promise<void>;

  // maker
  /** Is this browser on the venue Wi-Fi (no event code needed)? Works before sign-in. */
  networkStatus(): Promise<NetworkStatus>;
  joinEvent(code: string, name: string, contact?: string): Promise<void>;
  listDesigns(): Promise<Design[]>;               // makers: visible only (RLS); admins: all
  /** filament = the maker's wish ("PLA · #DDC8F2", "Any" or their own words) */
  requestPrint(designId: number, filament?: string | null): Promise<PrintRequest>;
  cancelMyRequest(id: number): Promise<void>;
  myRequests(): Promise<PrintRequest[]>;
  myQueueEstimate(): Promise<QueueEstimate | null>;
  getSettings(): Promise<EventSettings>;
  listPrinters(): Promise<Printer[]>;
  /** Upload an own file (to storage) and request a print of it. Admins can use it too. */
  uploadAndRequest(u: UploadRequest): Promise<PrintRequest>;

  // admin
  adminSignInPassword(email: string, password: string): Promise<void>;
  adminMagicLink(email: string): Promise<void>;
  listRequests(statuses: RequestStatus[], limit?: number): Promise<PrintRequest[]>;
  getBridgeStatus(): Promise<BridgeStatus | null>;
  /** designId = the filament version to print (a version of the requested design) */
  approve(id: number, printerId: string, plateConfirmed: boolean, designId?: number | null): Promise<void>;
  reject(id: number, reason: string): Promise<void>;
  stop(id: number, reason: string): Promise<void>;
  control(id: number, action: "pause" | "resume"): Promise<void>;
  markPlateClear(printerId: string): Promise<void>;
  updatePrinter(id: string, patch: Partial<Printer>): Promise<void>;
  updateDesign(id: number, patch: Partial<Design>): Promise<void>;
  createDesign(d: NewDesign): Promise<void>;
  /** Delete a design and its filament versions (and their files). Refused while print requests point at it. */
  deleteDesign(id: number): Promise<void>;
  /** Swap a design's sliced file; time, weight, filament and picture follow the new file. */
  replaceDesignFile(id: number, f: DesignFile): Promise<void>;
  /** Replace a design's picture (WebP/PNG/JPEG). */
  setDesignThumbnail(id: number, image: Blob): Promise<void>;
  updateSettings(patch: Partial<EventSettings>): Promise<void>;
  getPrivateSettings(): Promise<PrivateSettings>;
  updatePrivateSettings(patch: Partial<PrivateSettings>): Promise<void>;
  snapshotUrl(path: string | null): Promise<string | null>;
  listAudit(limit?: number): Promise<AuditEntry[]>;
  listAdmins(): Promise<{ id: string; display_name: string; email: string }[]>;
  promoteAdmin(email: string): Promise<void>;
  purgeMakerData(): Promise<Record<string, number>>;
  /** Print history for the dashboard, newest first. since = ISO time or null for all. */
  listHistory(since: string | null, limit?: number): Promise<HistoryRow[]>;
  /** The public IP the server sees for this admin (to add the venue Wi-Fi). */
  adminCurrentIp(): Promise<string | null>;

  // admin: uploads
  /** Signed download link for an uploaded file (to slice it), or null. */
  fileUrl(design: Design): Promise<string | null>;
  /** Replace an uploaded request's file with a sliced one. */
  attachSlicedFile(requestId: number, u: UploadRequest): Promise<void>;

  // admin: configuration dashboard
  listAllPrinters(): Promise<Printer[]>;
  createPrinter(p: NewPrinter): Promise<void>;
  deletePrinter(id: string): Promise<void>;
  getBambuddyStatus(): Promise<BambuddyStatus | null>;
  getBambuddyKeyInfo(): Promise<KeyInfo>;
  /** null clears the key */
  setBambuddyKey(key: string | null): Promise<void>;

  // realtime: cb fires (debounced by the caller) when any listed table changes
  subscribe(tables: Table[], cb: () => void): () => void;
}
