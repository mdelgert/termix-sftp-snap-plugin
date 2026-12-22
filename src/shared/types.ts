/**
 * Data shapes shared by the backend, the frontend and the tests. No Termix or
 * DOM imports here, so these modules stay pure and unit testable.
 */

/**
 * How restic on the source host logs in to the SFTP target.
 *
 * 0.1.0 also had "termix-host" (log in with a saved Termix host's key). Termix
 * never hands a host's private key to a plugin without the critical
 * credentials:read capability, so that option could not work; stored rows
 * with it are read as "source-default" (see normalizeTarget).
 */
export type TargetAuth =
  /** A private key pasted into SFTP Snap, kept in ctx.secrets. */
  | "key"
  /** Whatever the source host's own ~/.ssh config and agent offer. */
  | "source-default";

/** An SFTP backup target: one restic repository reached over SFTP. */
export interface Target {
  id: string;
  ownerId: string;
  name: string;
  /** SSH user on the target. */
  user: string;
  /** Host name, IPv4 or IPv6 address of the target (no brackets). */
  host: string;
  port: number;
  /** Repository path on the target. Absolute ("/srv/restic") or relative to the login's home. */
  path: string;
  auth: TargetAuth;
  /**
   * The saved Termix host the repository lives on, if any. Test connection,
   * Init repo and browsing then run restic on that host against the local
   * path, with no second host involved. Backups still go over SFTP from the
   * job's source host.
   */
  termixHostId: number | null;
  /** Accept a target host key the first time it is seen (ssh StrictHostKeyChecking=accept-new). */
  acceptNewHostKey: boolean;
  createdAt: string;
  updatedAt: string;
}

/** What a client sees of a target: the stored secrets reduced to flags. */
export interface TargetView extends Target {
  repoUrl: string;
  hasPassword: boolean;
  hasKey: boolean;
}

export type SchedulePreset = "none" | "daily" | "weekly" | "custom";

export interface Retention {
  keepLast: number;
  keepDaily: number;
  keepWeekly: number;
  keepMonthly: number;
  /** Run `restic forget --prune` after each successful backup. */
  prune: boolean;
}

export interface Job {
  id: string;
  ownerId: string;
  name: string;
  targetId: string;
  /** Termix host that runs restic and holds the files. */
  sourceHostId: number;
  paths: string[];
  excludes: string[];
  /** Run restic through `sudo -n` on the source host. */
  useSudo: boolean;
  /** Create the repository on the first backup when it does not exist yet. */
  autoInit: boolean;
  preset: SchedulePreset;
  /** Five field cron expression, empty when the job only runs by hand. */
  cron: string;
  /** IANA time zone the cron is read in, like "America/Denver". */
  timezone: string;
  enabled: boolean;
  retention: Retention;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: RunStatus | null;
  createdAt: string;
  updatedAt: string;
}

export type RunKind = "backup" | "restore";
export type RunTrigger = "manual" | "schedule" | "operation";
export type RunStatus = "running" | "success" | "warning" | "failed" | "lost";

/** One backup or restore, run detached on the source host and polled. */
export interface Run {
  id: string;
  ownerId: string;
  kind: RunKind;
  trigger: RunTrigger;
  jobId: string | null;
  targetId: string;
  hostId: number;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  /** restic's exit code for the main command (backup or restore). */
  exitCode: number | null;
  /** Exit code of `restic forget --prune`, when retention ran. */
  forgetExitCode: number | null;
  /** The snapshot a backup made, from restic's JSON summary. */
  snapshotId: string | null;
  summary: BackupSummary | null;
  /** Last part of restic's stdout. */
  stdoutTail: string;
  /** Last part of restic's stderr, shown as is. */
  stderrTail: string;
  /** Plain explanation of a failure, next to the real stderr. */
  error: string | null;
  /** What to do about the failure, when SFTP Snap knows. */
  hint: string | null;
  /** The restic command line, without secrets, for the log view. */
  command: string;
  /** Latest backup progress from restic's JSON status lines, while running. */
  progress?: BackupProgress | null;
  /** When the background poller last read this run on its host. */
  polledAt?: string | null;
}

/** One restic `--json` status line, reduced to what the Runs view shows. */
export interface BackupProgress {
  /** 0 to 1. */
  percent: number;
  secondsElapsed: number;
  secondsRemaining: number | null;
  totalFiles: number;
  filesDone: number;
  totalBytes: number;
  bytesDone: number;
  errorCount: number;
  currentFiles: string[];
}

export interface BackupSummary {
  filesNew: number;
  filesChanged: number;
  filesUnmodified: number;
  dataAdded: number;
  totalFilesProcessed: number;
  totalBytesProcessed: number;
  totalDuration: number;
  snapshotId: string | null;
}

export interface Snapshot {
  id: string;
  shortId: string;
  time: string;
  hostname: string;
  username: string;
  paths: string[];
  tags: string[];
}

export type LsEntryType = "dir" | "file" | "symlink" | "other";

export interface LsEntry {
  name: string;
  path: string;
  type: LsEntryType;
  size: number;
  mtime: string | null;
}

export interface LsResult {
  dir: string;
  entries: LsEntry[];
  /** restic printed more lines than SFTP Snap reads; the list is incomplete. */
  truncated: boolean;
}

export type OverwriteMode = "always" | "if-changed" | "if-newer" | "never";
