import { FIELDS, type Settings } from "@/lib/settings";

export type Access = "locked" | "editable" | "flex";
export type Backup = { file: string; stamp: string; kind: string; size: number };
export type World = {
  name: string;
  state: string;
  substate: string;
  port: number | null;
  version: string | null;
  difficulty: string | null;
  hardcore: boolean | null;
  players: string[];
  access: Access;
  open: boolean;
  allow_updates: boolean;
  allow_backups: boolean;
  settings?: Settings;
  backups?: Backup[];
  memory_mb: number | null;
  uptime_s: number | null;
  last_backup: string | null;
  cloud?: { versions: number; pending: boolean; error: string | null; restore_blocked: string | null } | null;
};
export type OneDriveStatus = {
  linked: boolean;
  account: string;
  folder: string;
  login: { code: string; url: string } | null;
};
export type ModeInfo = {
  mode: "shared" | "single";
  max_running: number;
  heap_mb: number;
  shared_heap_mb: number;
  single_heap_mb: number;
  mem_total_mb: number;
  cores: number;
};
export type Activity = { key: string; label: string; status: "running" | "done" | "failed"; error?: string };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Resp = { ok: boolean; status: number; data: any };
export type Run = (label: string, path: string, body?: object) => Promise<boolean>;

export async function api(path: string, init?: RequestInit): Promise<Resp> {
  const res = await fetch(`/api/mc/${path}`, {
    ...init,
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
  });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("signed out");
  }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const isUp = (w: World) => w.state === "active" || w.state === "activating";

export function stateLabel(w: World) {
  switch (w.state) {
    case "active": return "Running";
    case "activating": return "Starting";
    case "deactivating": return "Stopping";
    case "failed": return "Crashed";
    default: return "Stopped";
  }
}

export const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");
export const fmtStamp = (s: string) =>
  fmtDate(s.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
export const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
export function fmtUptime(s: number | null) {
  if (s === null) return "-";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

export function changedSettings(s: Settings = {}) {
  return FIELDS.filter((f) => f.key in s && s[f.key] !== f.def).map((f) => {
    const v = s[f.key];
    return `${f.label}: ${v === true ? "on" : v === false ? "off" : v}`;
  });
}
