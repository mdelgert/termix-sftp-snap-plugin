/**
 * Errors that keep restic's own words. A failed command always carries its
 * real exit code and stderr to the UI; the hint is added next to them, never
 * in their place.
 */

/** Printed by SFTP Snap's scripts on stderr when restic is not installed. */
export const RESTIC_MISSING_MARK = "SFTPSNAP:restic-missing";
/** Printed when the source host can't decode the secrets (no base64). */
export const BASE64_MISSING_MARK = "SFTPSNAP:base64-missing";
/** Printed when `sudo -n` needs a password. */
export const SUDO_MARK = "SFTPSNAP:sudo-refused";

export const RESTIC_INSTALL_HINT =
  "Install restic on that host: `sudo apt install restic` (Debian/Ubuntu), `sudo dnf install restic` (Fedora/RHEL), `sudo pacman -S restic` (Arch), `brew install restic` (macOS), or download a release from https://github.com/restic/restic/releases.";

export type ResticErrorCode =
  | "restic_missing"
  | "repo_missing"
  | "wrong_password"
  | "repo_locked"
  | "repo_exists"
  | "ssh_failed"
  | "disk_full"
  | "host_key"
  | "sudo"
  | "timeout"
  | "failed";

export interface ResticFailure {
  /** Short code for the UI and tests. */
  code: ResticErrorCode;
  /** One line explaining what went wrong. */
  message: string;
  /** What to do about it, when SFTP Snap knows. */
  hint: string | null;
  /** restic's exit code, null when it was killed or timed out. */
  exitCode: number | null;
  /** restic's stderr, as it printed it (secrets removed). */
  stderr: string;
  /** The end of restic's stdout, for commands that print errors there. */
  stdout: string;
  /** The command line that ran, without secrets. */
  command: string;
}

export class ResticError extends Error {
  readonly failure: ResticFailure;
  readonly status: number;

  constructor(failure: ResticFailure, status = 502) {
    super(failure.message);
    this.name = "ResticError";
    this.failure = failure;
    this.status = status;
  }

  toJSON(): { error: string; code: ResticErrorCode; details: ResticFailure } {
    return {
      error: this.failure.message,
      code: this.failure.code,
      details: this.failure,
    };
  }
}

const MAX_TEXT = 16 * 1024;

/** The last `max` characters, marked when cut. */
export function tail(text: string, max = MAX_TEXT): string {
  if (text.length <= max) return text;
  return `…${text.slice(text.length - max)}`;
}

/**
 * Explains a failed restic run from its exit code and stderr. restic's exit
 * codes: 1 fatal, 3 some files unreadable, 10 no repository (0.17+), 11 lock
 * failed (0.17+), 12 wrong password (0.17+), 130 interrupted.
 */
export function explainFailure(input: {
  exitCode: number | null;
  stderr: string;
  stdout?: string;
  command: string;
  timedOut?: boolean;
}): ResticFailure {
  const stderr = tail(input.stderr ?? "");
  const stdout = tail(input.stdout ?? "", 4096);
  const text = `${input.stderr}\n${input.stdout ?? ""}`;
  const base = {
    exitCode: input.exitCode,
    stderr,
    stdout,
    command: input.command,
  };
  const lower = text.toLowerCase();

  if (input.timedOut) {
    return {
      ...base,
      code: "timeout",
      message: "The command did not finish in time",
      hint: "The target may be slow or unreachable. Long backups and restores run detached, so this is a short command (check, list or browse) that hung.",
    };
  }
  if (
    text.includes(RESTIC_MISSING_MARK) ||
    (input.exitCode === 127 && /restic: (command )?not found/.test(text))
  ) {
    return {
      ...base,
      code: "restic_missing",
      message: "restic is not installed on the host SFTP Snap ran it on",
      hint: RESTIC_INSTALL_HINT,
    };
  }
  if (text.includes(SUDO_MARK) || /sudo: a password is required/.test(text)) {
    return {
      ...base,
      code: "sudo",
      message: "sudo on the source host asked for a password",
      hint: 'Allow passwordless sudo for restic on the source host, or turn off "Run restic with sudo" for this job.',
    };
  }
  if (text.includes(BASE64_MISSING_MARK)) {
    return {
      ...base,
      code: "failed",
      message: "The source host has no base64 command",
      hint: "Install coreutils (base64) on the source host.",
    };
  }
  if (
    lower.includes("host key verification failed") ||
    lower.includes("remote host identification has changed")
  ) {
    return {
      ...base,
      code: "host_key",
      message: "ssh refused the target's host key",
      hint: "The target's key changed or is unknown. Check it, then remove the old line from ~/.cache/sftp-snap/known_hosts on the source host, or turn on \"Trust the target's key on first connect\".",
    };
  }
  if (
    input.exitCode === 10 ||
    lower.includes("is there a repository at the following location") ||
    lower.includes("repository does not exist") ||
    /unable to open config file: .*(no such file|does not exist)/.test(lower)
  ) {
    return {
      ...base,
      code: "repo_missing",
      message: "There is no restic repository at the target path yet",
      hint: 'Press Init repo, or turn on "Create the repository on first backup" for the job.',
    };
  }
  if (
    input.exitCode === 12 ||
    lower.includes("wrong password or no key found")
  ) {
    return {
      ...base,
      code: "wrong_password",
      message: "restic could not open the repository with this password",
      hint: "Check the repository password saved for this target.",
    };
  }
  if (
    lower.includes("config file already exists") ||
    lower.includes("repository master key and config already initialized")
  ) {
    return {
      ...base,
      code: "repo_exists",
      message: "A restic repository already exists at the target path",
      hint: "Use Test connection to check it opens with this password.",
    };
  }
  if (input.exitCode === 11 || lower.includes("repository is already locked")) {
    return {
      ...base,
      code: "repo_locked",
      message: "The repository is locked by another restic process",
      hint: "Wait for the other run to finish. If none is running, run `restic unlock` against the repository.",
    };
  }
  if (
    lower.includes("disk quota exceeded") ||
    lower.includes("no space left on device")
  ) {
    return {
      ...base,
      code: "disk_full",
      message: lower.includes("disk quota exceeded")
        ? "The restore folder ran out of space (disk quota exceeded)"
        : "The disk ran out of space (no space left on device)",
      hint: "/tmp is often a small in-memory tmpfs. Restore into a folder on disk, like /var/tmp/sftp-snap-restore or your home folder, and remove what the failed run left behind.",
    };
  }
  if (
    lower.includes("ssh command exited") ||
    lower.includes("permission denied (publickey") ||
    lower.includes("connection refused") ||
    lower.includes("could not resolve hostname") ||
    lower.includes("connection timed out") ||
    lower.includes("no route to host") ||
    lower.includes("subsystem request failed")
  ) {
    return {
      ...base,
      code: "ssh_failed",
      message: "restic could not reach the target over SFTP",
      hint: "Check the target host, port, user and key, and that the source host can reach it (ssh -p PORT USER@HOST from the source host).",
    };
  }
  const firstLine =
    input.stderr
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("SFTPSNAP:")) ?? "";
  return {
    ...base,
    code: "failed",
    message: firstLine
      ? `restic failed (exit ${input.exitCode ?? "none"}): ${firstLine.slice(0, 300)}`
      : `restic failed with exit code ${input.exitCode ?? "none"}`,
    hint: null,
  };
}

/**
 * Removes secret values from text before it is logged or sent anywhere.
 * Also catches their base64 form, which is how secrets travel to the host.
 */
export function redact(
  text: string,
  secrets: Array<string | null | undefined>,
): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    const forms = new Set([secret, toBase64(secret)]);
    for (const line of secret.split("\n")) {
      if (line.trim().length >= 16) forms.add(line.trim());
    }
    for (const form of forms) {
      if (form) out = out.split(form).join("[redacted]");
    }
  }
  return out;
}

export function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
