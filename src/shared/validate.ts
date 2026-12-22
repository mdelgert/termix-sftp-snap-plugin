/**
 * Checks request bodies for targets, jobs and restores. Returns clean values
 * or field errors; never throws on bad input.
 */
import { cronError, isValidTimeZone, nextCronRun, presetCron } from "./cron.js";
import { validateEndpoint } from "./repo-url.js";
import type {
  OverwriteMode,
  Retention,
  SchedulePreset,
  TargetAuth,
} from "./types.js";

export type Checked<T> =
  | { ok: true; value: T; errors?: undefined }
  | { ok: false; errors: Record<string, string>; value?: undefined };

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function hostId(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Lines of a textarea, trimmed, without blanks. */
export function lines(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value.map(String)
    : text(value).split("\n");
  return raw.map((l) => l.trim()).filter(Boolean);
}

export interface TargetInput {
  name: string;
  user: string;
  host: string;
  port: number;
  path: string;
  auth: TargetAuth;
  termixHostId: number | null;
  acceptNewHostKey: boolean;
  /** Empty means "keep the stored one". */
  password: string;
  /** Empty means "keep the stored one". */
  privateKey: string;
}

const AUTHS: TargetAuth[] = ["key", "source-default"];

export function checkTarget(
  body: Record<string, unknown>,
  existing: { hasPassword: boolean; hasKey: boolean } = {
    hasPassword: false,
    hasKey: false,
  },
): Checked<TargetInput> {
  const auth = AUTHS.includes(body.auth as TargetAuth)
    ? (body.auth as TargetAuth)
    : null;
  const value: TargetInput = {
    name: text(body.name).trim(),
    user: text(body.user).trim(),
    host: text(body.host).trim(),
    port: body.port === undefined || body.port === "" ? 22 : Number(body.port),
    path: text(body.path),
    auth: auth ?? "key",
    termixHostId: hostId(body.termixHostId),
    acceptNewHostKey: body.acceptNewHostKey !== false,
    password: text(body.password),
    privateKey: text(body.privateKey),
  };
  const errors: Record<string, string> = {};
  if (!value.name) errors.name = "Give the target a name";
  if (value.name.length > 80) errors.name = "Keep the name under 80 characters";
  if (!auth) errors.auth = "Pick how restic logs in to the target";
  Object.assign(errors, validateEndpoint(value));
  if (value.auth === "key") {
    if (!value.privateKey && !existing.hasKey) {
      errors.privateKey = "Paste the private key restic logs in with";
    } else if (
      value.privateKey &&
      !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value.privateKey)
    ) {
      errors.privateKey =
        "This doesn't look like an OpenSSH or PEM private key";
    }
  }
  if (!value.password && !existing.hasPassword) {
    errors.password = "Enter the restic repository password";
  }
  if (value.password && value.password.length < 8) {
    errors.password = "Use at least 8 characters";
  }
  return Object.keys(errors).length
    ? { ok: false, errors }
    : { ok: true, value };
}

export interface JobInput {
  name: string;
  targetId: string;
  sourceHostId: number;
  paths: string[];
  excludes: string[];
  useSudo: boolean;
  autoInit: boolean;
  preset: SchedulePreset;
  cron: string;
  timezone: string;
  enabled: boolean;
  retention: Retention;
}

const PRESETS: SchedulePreset[] = ["none", "daily", "weekly", "custom"];

function count(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isInteger(n) && n >= 0 && n <= 10_000 ? n : -1;
}

export function checkJob(body: Record<string, unknown>): Checked<JobInput> {
  const errors: Record<string, string> = {};
  const preset = PRESETS.includes(body.preset as SchedulePreset)
    ? (body.preset as SchedulePreset)
    : "none";
  const timezone = text(body.timezone).trim() || "UTC";
  let cron = "";
  try {
    if (preset === "daily" || preset === "weekly") {
      cron = presetCron(
        preset,
        text(body.time) || "02:00",
        Number(body.weekday ?? 0),
      );
    } else if (preset === "custom") {
      cron = text(body.cron).trim();
      const problem = cronError(cron);
      if (problem) errors.cron = problem;
    }
  } catch (error) {
    errors.time = (error as Error).message;
  }
  if (!isValidTimeZone(timezone)) errors.timezone = "Unknown time zone";
  const retentionBody = (body.retention ?? {}) as Record<string, unknown>;
  const retention: Retention = {
    keepLast: count(retentionBody.keepLast),
    keepDaily: count(retentionBody.keepDaily),
    keepWeekly: count(retentionBody.keepWeekly),
    keepMonthly: count(retentionBody.keepMonthly),
    prune: retentionBody.prune !== false,
  };
  for (const key of [
    "keepLast",
    "keepDaily",
    "keepWeekly",
    "keepMonthly",
  ] as const) {
    if (retention[key] < 0)
      errors[`retention.${key}`] = "Use a whole number from 0";
  }
  const value: JobInput = {
    name: text(body.name).trim(),
    targetId: text(body.targetId),
    sourceHostId: hostId(body.sourceHostId) ?? 0,
    paths: lines(body.paths),
    excludes: lines(body.excludes),
    useSudo: body.useSudo === true,
    autoInit: body.autoInit !== false,
    preset,
    cron,
    timezone,
    enabled: body.enabled !== false,
    retention,
  };
  if (!value.name) errors.name = "Give the job a name";
  if (!value.targetId) errors.targetId = "Pick a target";
  if (!value.sourceHostId) errors.sourceHostId = "Pick the host to back up";
  if (value.paths.length === 0)
    errors.paths = "Add at least one path to back up";
  for (const path of value.paths) {
    if (!path.startsWith("/")) {
      errors.paths = `Use absolute paths ("${path}" is relative)`;
    }
  }
  return Object.keys(errors).length
    ? { ok: false, errors }
    : { ok: true, value };
}

/** When a job runs next, or null for a manual or disabled job. */
export function jobNextRun(
  job: { cron: string; timezone: string; enabled: boolean },
  from: Date,
): string | null {
  if (!job.enabled || !job.cron) return null;
  try {
    return nextCronRun(job.cron, from, job.timezone)?.toISOString() ?? null;
  } catch {
    return null;
  }
}

export interface RestoreInput {
  snapshotId: string;
  hostId: number;
  targetDir: string;
  includes: string[];
  overwrite: OverwriteMode;
  useSudo: boolean;
}

const OVERWRITE: OverwriteMode[] = [
  "always",
  "if-changed",
  "if-newer",
  "never",
];

export function checkRestore(
  body: Record<string, unknown>,
): Checked<RestoreInput> {
  const errors: Record<string, string> = {};
  const value: RestoreInput = {
    snapshotId: text(body.snapshotId).trim(),
    hostId: hostId(body.hostId) ?? 0,
    targetDir: text(body.targetDir).trim(),
    includes: lines(body.includes),
    overwrite: OVERWRITE.includes(body.overwrite as OverwriteMode)
      ? (body.overwrite as OverwriteMode)
      : "if-changed",
    useSudo: body.useSudo === true,
  };
  if (!/^[0-9a-f]{8,64}$|^latest$/.test(value.snapshotId)) {
    errors.snapshotId = "Pick a snapshot";
  }
  if (!value.hostId) errors.hostId = "Pick the host to restore to";
  if (!value.targetDir.startsWith("/")) {
    errors.targetDir = `Use an absolute folder, like ${DEFAULT_RESTORE_DIR}`;
  }
  if (/[\0\r\n]/.test(value.targetDir)) errors.targetDir = "No line breaks";
  return Object.keys(errors).length
    ? { ok: false, errors }
    : { ok: true, value };
}

/**
 * Where a restore goes unless the user picks another folder. Not /tmp: on
 * Arch and many other systems /tmp is a small tmpfs, and a restore that fills
 * it fails with "disk quota exceeded" for every remaining file.
 */
export const DEFAULT_RESTORE_DIR = "/var/tmp/sftp-snap-restore";

/** The folder for "restore in place": every file back at its original path. */
export const IN_PLACE_RESTORE_DIR = "/";

/** A warning to show next to the restore folder, or null. */
export function restoreDirWarning(dir: string): string | null {
  const folder = dir.trim();
  if (folder === "/tmp" || folder.startsWith("/tmp/")) {
    return '/tmp is often a small in-memory tmpfs, so a big restore can fail with "disk quota exceeded". Use a folder on disk, like /var/tmp/sftp-snap-restore or your home folder.';
  }
  if (folder === IN_PLACE_RESTORE_DIR) {
    return 'Restoring to / puts every file back at its original path and replaces what is there (per the overwrite mode). System folders usually need "Run restic with sudo".';
  }
  return null;
}

/**
 * A target as stored by any version. 0.1.0 rows can have runnerHostId (now
 * gone) and auth "termix-host" (could never work: Termix redacts host keys
 * from plugins without credentials:read). Those become "source-default",
 * keeping termixHostId as the host the repository lives on.
 */
export function normalizeTarget<T extends Record<string, unknown>>(
  row: T,
): Omit<T, "runnerHostId"> & { auth: TargetAuth; termixHostId: number | null } {
  const { runnerHostId: _runner, ...rest } = row;
  const auth: TargetAuth = row.auth === "key" ? "key" : "source-default";
  const termixHostId = hostId(row.termixHostId);
  return { ...rest, auth, termixHostId };
}
