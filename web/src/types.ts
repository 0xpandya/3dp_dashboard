// Domain types. Field names match the Supabase tables in supabase/schema.sql.

export type Role = "admin" | "maker";
export type RequestStatus =
  | "pending" | "approved" | "queued" | "printing" | "done" | "rejected" | "stopped" | "failed";
export type PrinterStatus = "offline" | "idle" | "printing" | "paused" | "finished" | "error" | "busy";

export interface Session {
  userId: string;
  role: Role;
  displayName: string;
  joined: boolean; // maker entered a valid event code (still valid)
  email?: string | null;
}

export interface Design {
  id: number;
  slug: string;
  name: string;
  description?: string | null;
  file_path: string;
  thumbnail_url: string | null;
  print_seconds: number | null;
  filament_grams: number | null;
  printer_model: string;
  plate: number;
  enabled: boolean;
  force_visible: boolean | null;
  sort_order: number;
  /** 'upload' = a Maker's or admin's own file (never shown in the catalog) */
  source?: "catalog" | "upload";
  uploaded_by?: string | null;
  original_name?: string | null;
  /** unsliced upload (.3mf project / .stl / .step / .obj): an admin attaches a sliced file first */
  needs_slicing?: boolean;
  /** filament the file was sliced for ("PLA", "#DDC8F2") */
  filament_type?: string | null;
  filament_color?: string | null;
  /** set on a filament version: the main design's id */
  variant_of?: number | null;
}

/** One spool a printer reports: slot "Ext" (external) or "A1".."D4" (AMS). */
export interface LoadedFilament { slot: string; type: string; color: string | null }

export interface PrintRequest {
  id: number;
  maker_id: string;
  maker_name: string;
  design_id: number;
  printer_id: string | null;
  status: RequestStatus;
  created_at: string;
  approved_at: string | null;
  approved_via: "admin" | "auto" | null;
  started_at: string | null;
  finished_at: string | null;
  progress: number;
  remaining_seconds: number | null;
  reason: string | null;
  control_requested: "stop" | "pause" | "resume" | null;
  /** filament the maker asked for: "PLA · #DDC8F2", "Any" or their own words */
  filament_wish?: string | null;
  design?: Design | null;
}

export interface PlateCheck {
  at: string;
  verdict: "clear" | "blocked";
  allowed: boolean;
  dry_run: boolean;
  summary: string;
  confidence: number | null;
  checks: { name: string; ok: boolean; detail: string }[];
  snapshot_paths: string[];
}

export interface Roi { x: number; y: number; w: number; h: number }

export interface Printer {
  id: string;
  name: string;
  model: string;
  sort_order: number;
  enabled: boolean;
  camera_available: boolean;
  auto_print_supported: boolean;
  auto_print_enabled: boolean;
  status: PrinterStatus;
  gcode_state: string | null;
  progress: number | null;
  remaining_seconds: number | null;
  nozzle_temp: number | null;
  bed_temp: number | null;
  hms_errors: unknown[];
  current_request_id: number | null;
  needs_plate_clear: boolean;
  last_job_outcome: "done" | "failed" | "stopped" | null;
  last_seen: string | null;
  snapshot_path: string | null;
  snapshot_at: string | null;
  snapshot_requested_at: string | null;
  calibrate_requested_at: string | null;
  reference_path: string | null;
  reference_at: string | null;
  plate_roi: Roi | null;
  last_plate_check: PlateCheck | null;
  /** Bambuddy's printer id, when the print backend is Bambuddy */
  bambuddy_printer_id?: number | null;
  /** file the printer is printing (also for jobs started outside Quick Print) */
  current_file?: string | null;
  /** filament loaded right now, as the bridge last saw it */
  loaded_filaments?: LoadedFilament[];
}

export interface EventSettings {
  event_name: string;
  min_print_seconds: number | null;
  max_print_seconds: number | null;
  per_maker_limit: number;
  request_cooldown_seconds: number;
  max_pending_total: number;
  paused: boolean;
  paused_message: string | null;
  auto_print_global: boolean;
  /** Makers may upload their own files */
  uploads_enabled: boolean;
  upload_max_mb: number;
}

export interface PrivateSettings {
  event_code: string;
  ntfy_topic: string | null;
  ntfy_server: string;
  /** public IPs / CIDR ranges of the venue Wi-Fi: Makers there join without the code */
  trusted_networks: string[];
  trusted_network_label: string;
  /** 'lan' = bridge talks to the printers; 'bambuddy' = bridge prints through a Bambuddy server */
  print_backend: "lan" | "bambuddy";
  bambuddy_url: string | null;
  bambuddy_check_requested_at: string | null;
}

export interface BambuddyPrinter { id: number; name: string; model: string | null; serial: string | null; connected: boolean | null; state: string | null }
/** What the bridge last saw on the Bambuddy server (admins only). */
export interface BambuddyStatus { checked_at: string | null; ok: boolean; error: string | null; printers: BambuddyPrinter[] }
/** The Bambuddy API key is write-only: admins only learn whether one is set. */
export interface KeyInfo { set: boolean; hint: string | null; updated_at: string | null }

/** An own file to print (Maker or admin), already inspected in the browser. */
export interface UploadRequest {
  file: File;
  name: string;
  printer_model: string;
  print_seconds: number | null;
  filament_grams: number | null;
  plate: number;
  sha256: string | null;
  /** the browser found G-code inside (sliced) */
  sliced: boolean;
  /** filament the maker wants (wish), and what the file was sliced for */
  filament?: string | null;
  filament_type?: string | null;
  filament_color?: string | null;
}

/** A new sliced file for an existing design (Catalog → Edit → Replace file). */
export interface DesignFile {
  file: File;
  sha256: string;
  plate: number;
  print_seconds: number | null;
  filament_grams: number | null;
  printer_model: string | null;
  filament_type: string | null;
  filament_color: string | null;
  thumbnail: Blob | null;
}

export type NewPrinter = Pick<Printer, "id" | "name" | "model"> & Partial<Printer>;

export interface NetworkStatus { trusted: boolean; label: string | null }

/** One row of the admin print history (supabase view public.print_history). */
export interface HistoryRow {
  id: number;
  status: RequestStatus;
  maker_id: string;
  maker_name: string;
  maker_contact: string | null;
  design_id: number;
  design_name: string | null;
  design_printer_model: string | null;
  estimated_seconds: number | null;
  filament_grams: number | null;
  printer_id: string | null;
  printer_name: string | null;
  approved_via: "admin" | "auto" | null;
  approved_by_name: string | null;
  reason: string | null;
  created_at: string;
  approved_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  print_seconds: number | null;
  wait_seconds: number | null;
}

export interface BridgeStatus {
  last_seen: string | null;
  version: string | null;
  mode: string | null;
  dry_run: boolean;
  message: string | null;
  /** failover (docs/fallback.md): which machine is active, and the standby waiting to take over */
  host?: string | null;
  standby_host?: string | null;
  standby_seen?: string | null;
}

export interface QueueEstimate {
  request_id: number;
  position: number;
  estimated_wait_seconds: number;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor_label: string;
  action: string;
  target: string | null;
  details: Record<string, unknown>;
}

export interface NewDesign {
  slug: string;
  name: string;
  printer_model: string;
  print_seconds: number | null;
  filament_grams: number | null;
  plate: number;
  file: File;
  thumbnail: Blob | null;
  sha256: string;
  filament_type?: string | null;
  filament_color?: string | null;
  /** add as a filament version of this design */
  variant_of?: number | null;
}
