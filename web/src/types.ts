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
}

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
}

export interface PrivateSettings {
  event_code: string;
  ntfy_topic: string | null;
  ntfy_server: string;
  /** public IPs / CIDR ranges of the venue Wi-Fi: Makers there join without the code */
  trusted_networks: string[];
  trusted_network_label: string;
}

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
}
