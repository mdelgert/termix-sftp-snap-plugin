/**
 * Parsers for restic's --json output. Pure functions; every field is
 * checked, since the output comes from a program on someone else's host.
 */
import type {
  BackupProgress,
  BackupSummary,
  LsEntry,
  LsEntryType,
  LsResult,
  Snapshot,
} from "./types.js";

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

/**
 * `restic snapshots --json`: one JSON array. Newest first, as the UI lists
 * them.
 */
export function parseSnapshots(stdout: string): Snapshot[] {
  const text = stdout.trim();
  if (!text) return [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Some restic versions print a warning line before the array.
    const start = text.indexOf("[");
    if (start < 0) throw new Error("restic did not print a snapshot list");
    data = JSON.parse(text.slice(start));
  }
  if (!Array.isArray(data)) {
    throw new Error("restic did not print a snapshot list");
  }
  const snapshots: Snapshot[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = str(row.id);
    if (!/^[0-9a-f]{8,64}$/.test(id)) continue;
    snapshots.push({
      id,
      shortId: str(row.short_id, id.slice(0, 8)),
      time: str(row.time),
      hostname: str(row.hostname),
      username: str(row.username),
      paths: strings(row.paths),
      tags: strings(row.tags),
    });
  }
  return snapshots.sort((a, b) => (a.time < b.time ? 1 : -1));
}

/**
 * A snapshot path as restic shows it: absolute, "/" separated, no trailing
 * slash except for the root.
 */
export function normalizeDir(dir: string): string {
  const parts: string[] = [];
  for (const part of String(dir ?? "")
    .replace(/\\/g, "/")
    .split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** The directory holding `path`, or "/" at the top. */
export function parentDir(path: string): string {
  const dir = normalizeDir(path);
  if (dir === "/") return "/";
  return normalizeDir(dir.slice(0, dir.lastIndexOf("/")));
}

function entryType(value: unknown): LsEntryType {
  return value === "dir" || value === "file" || value === "symlink"
    ? value
    : "other";
}

/** Whether `path` sits directly in `dir`, not deeper and not `dir` itself. */
export function isDirectChild(path: string, dir: string): boolean {
  const child = normalizeDir(path);
  const parent = normalizeDir(dir);
  if (child === parent) return false;
  const prefix = parent === "/" ? "/" : `${parent}/`;
  return child.startsWith(prefix) && !child.slice(prefix.length).includes("/");
}

/**
 * `restic ls --json <snapshot> <dir>` prints the snapshot first, then one
 * node per line. restic 0.10+ lists only `dir`'s direct children when given a
 * dir without --recursive, but older ones and some layouts can print more,
 * so this keeps only the direct children of `dir`, whatever restic sent.
 * Lines that are not nodes (the snapshot line, warnings) are skipped.
 */
export function parseLs(
  stdout: string,
  dir: string,
  options: { truncated?: boolean } = {},
): LsResult {
  const target = normalizeDir(dir);
  const seen = new Set<string>();
  const entries: LsEntry[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const kind = row.message_type ?? row.struct_type;
    if (kind !== "node") continue;
    const path = str(row.path);
    if (!path || !isDirectChild(path, target)) continue;
    const normalized = normalizeDir(path);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    entries.push({
      name: str(row.name, normalized.slice(normalized.lastIndexOf("/") + 1)),
      path: normalized,
      type: entryType(row.type),
      size: num(row.size),
      mtime: typeof row.mtime === "string" ? row.mtime : null,
    });
  }
  entries.sort((a, b) => {
    if ((a.type === "dir") !== (b.type === "dir")) {
      return a.type === "dir" ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });
  return { dir: target, entries, truncated: Boolean(options.truncated) };
}

/**
 * The summary line of `restic backup --json` (message_type "summary"), from
 * a log that also holds status lines. The last summary wins.
 */
export function parseBackupSummary(stdout: string): BackupSummary | null {
  let found: BackupSummary | null = null;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes('"summary"')) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row.message_type !== "summary") continue;
    found = {
      filesNew: num(row.files_new),
      filesChanged: num(row.files_changed),
      filesUnmodified: num(row.files_unmodified),
      dataAdded: num(row.data_added),
      totalFilesProcessed: num(row.total_files_processed),
      totalBytesProcessed: num(row.total_bytes_processed),
      totalDuration: num(row.total_duration),
      snapshotId: typeof row.snapshot_id === "string" ? row.snapshot_id : null,
    };
  }
  return found;
}

/** restic's version line ("restic 0.16.4 compiled with go1.21 on linux/amd64"). */
export function parseResticVersion(text: string): string | null {
  const match = /restic\s+v?(\d+\.\d+\.\d+)/.exec(text);
  return match ? match[1] : null;
}

/** Whether a stdout line is one of restic's `--json` progress lines. */
export function isStatusLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.startsWith("{") && /"message_type"\s*:\s*"status"/.test(trimmed)
  );
}

/** The newest `{"message_type":"status",...}` line, or null. */
export function parseProgress(stdout: string): BackupProgress | null {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!isStatusLine(lines[i])) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(lines[i].trim()) as Record<string, unknown>;
    } catch {
      continue; // a line cut by tail -c
    }
    const remaining = row.seconds_remaining;
    return {
      percent: Math.min(1, Math.max(0, num(row.percent_done))),
      secondsElapsed: num(row.seconds_elapsed),
      secondsRemaining:
        typeof remaining === "number" && Number.isFinite(remaining)
          ? remaining
          : null,
      totalFiles: num(row.total_files),
      filesDone: num(row.files_done),
      totalBytes: num(row.total_bytes),
      bytesDone: num(row.bytes_done),
      errorCount: num(row.error_count),
      currentFiles: Array.isArray(row.current_files)
        ? row.current_files.filter((f): f is string => typeof f === "string")
        : [],
    };
  }
  return null;
}

/**
 * restic's stdout without the progress and summary lines (the Runs view
 * draws those itself). Other lines, like JSON error messages, stay as is.
 */
export function readableOutput(stdout: string): string {
  return stdout
    .split("\n")
    .filter(
      (line) =>
        !isStatusLine(line) &&
        !/^\s*\{.*"message_type"\s*:\s*"summary"/.test(line),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
