import { invoke } from "@tauri-apps/api/core";
import type { Language } from "./i18n";

export type Theme = "light" | "dark" | "system";
export type Settings = {
  executable: string;
  configPath: string;
  downloadDirectory: string;
  theme: Theme;
  language: Language;
  autoShowTransfers: boolean;
  concurrency: number;
  filesPerJob: number;
  bandwidthKib: number;
  retries: number;
  timeoutSeconds: number;
  driveChunkMib: number;
  notifications: boolean;
};
export type EngineInfo = { version: string; executable: string; configPath: string; appVersion: string };
export type Remote = { name: string; type: string; source: string; description: string };
export type Identity = { name: string | null; email: string | null; photo: string | null };
export type Quota = { total: number | null; used: number | null; free: number | null; other: number | null };
export type Account = {
  identity: Identity | null;
  quota: Quota | null;
  identityError: string | null;
  quotaError: string | null;
  unlimited: boolean;
};
export type SharedDrive = { id: string; name: string };
export type Location = { remote: string; path: string; driveId?: string };
export type FileItem = { Path: string; Name: string; Size: number; IsDir: boolean; ModTime: string; MimeType: string; ID: string };
export type LocalItem = { path: string; name: string; directory: boolean };
export type Preview = { mime: string; data: string };
export type Endpoint = { kind: "local"; path: string } | { kind: "remote"; location: Location };
export type Conflict = "skip" | "overwrite" | "rename" | "fail";
export type Action = "copy" | "move";
export type Request = { source: Endpoint; destination: Endpoint; directory: boolean; action: Action; conflict: Conflict };
export type Status = "queued" | "preparing" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export type FileProgress = { name: string; bytes: number; size: number; percentage: number; speed: number; eta: number | null };
export type Progress = {
  bytes: number;
  totalBytes: number;
  speed: number;
  eta: number | null;
  transfers: number;
  totalTransfers: number;
  errors: number;
  transferring: FileProgress[] | null;
};
export type Job = {
  id: number;
  status: Status;
  request: Request;
  created: number;
  ended: number | null;
  elapsedSeconds?: number;
  progress: Progress;
  failedFiles: number;
  logs: string[];
  output: string | null;
  resolvedDestination?: Endpoint;
};
export type Clipboard = { items: { location: Location; name: string; directory: boolean }[]; action: Action };
export type Picker = "files" | "folders" | "folder" | "executable" | "config";

export const call = invoke;
export const pick = (kind: Picker, indonesian: boolean) => call<string[]>("pick_paths", { kind, indonesian });
export const remoteEndpoint = (location: Location): Endpoint => ({ kind: "remote", location });
export const localEndpoint = (path: string): Endpoint => ({ kind: "local", path });
export const join = (...parts: string[]) => parts.filter(Boolean).join("/");
export const localJoin = (folder: string, name: string) => folder.replace(/[\\/]+$/, "") + "\\" + name;
export const isActive = (job: Job) => job.status === "queued" || job.status === "preparing" || job.status === "running";
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function accountLabel(remote: Remote | undefined, account: Account | undefined, fallback: string) {
  return remote?.description || account?.identity?.name || account?.identity?.email ||
    (remote?.type !== "drive" ? remote?.name : undefined) || fallback;
}
export function endpointName(endpoint: Endpoint) {
  if (endpoint.kind === "local") return endpoint.path.split(/[\\/]/).at(-1) || endpoint.path;
  return endpoint.location.path.split("/").at(-1) || endpoint.location.remote;
}
