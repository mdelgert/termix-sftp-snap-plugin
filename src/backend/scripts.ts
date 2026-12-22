/**
 * Shell scripts SFTP Snap runs on the source host. Pure string building, no
 * Termix calls, so tests can read every script.
 *
 * How secrets travel: every script is sent on the ssh channel's stdin to
 * `sh -s` (the command line is only `sh -s`). The restic password and the
 * target key sit in the script base64 encoded, are decoded into 0600 files
 * in a private mktemp directory, and are passed to restic and ssh as file
 * paths (--password-file, ssh -i). They never appear in argv, in the
 * environment of a long running process, or in a log. The files are removed
 * when the command ends (trap), and right after a detached run ends.
 */
import {
  BASE64_MISSING_MARK,
  RESTIC_MISSING_MARK,
  SUDO_MARK,
  toBase64,
} from "../shared/errors.js";
import { buildSftpCommand, type SftpEndpoint } from "../shared/repo-url.js";
import type { OverwriteMode, Retention } from "../shared/types.js";

/** The command sent as argv. Everything else goes on stdin. */
export const REMOTE_SHELL = "sh -s";

/** Most lines of `restic ls` SFTP Snap reads for one folder. */
export const LS_MAX_ENTRIES = 5000;

/** Single quotes for sh, safe for any text without a NUL. */
export function q(value: string): string {
  if (value.includes("\0")) throw new Error("NUL in a shell argument");
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Everything a script needs to open the repository. */
export interface RepoAccess {
  endpoint: SftpEndpoint;
  repoUrl: string;
  password: string;
  /** OpenSSH private key text, or null to use the source host's own ssh setup. */
  privateKey: string | null;
  acceptNewHostKey: boolean;
  useSudo: boolean;
  /**
   * restic runs on the host the repository lives on and opens it as a local
   * path (endpoint.path), with no SFTP and no key. Used for a target linked
   * to a saved Termix host.
   */
  local?: boolean;
}

export interface Script {
  /** The full script, sent on stdin. Holds secrets: never log it. */
  script: string;
  /** The restic command line as shown in the UI: no secrets. */
  display: string;
}

const SNAP_HOME = '"${HOME:-/tmp}/.cache/sftp-snap"';

function checks(useSudo: boolean): string[] {
  const lines = [
    "set -u",
    "umask 077",
    `command -v base64 >/dev/null 2>&1 || { echo ${q(BASE64_MISSING_MARK)} >&2; exit 2; }`,
  ];
  if (useSudo) {
    lines.push(
      `sudo -n true 2>/dev/null || { echo ${q(SUDO_MARK)} >&2; exit 2; }`,
      `sudo -n sh -c 'command -v restic' >/dev/null 2>&1 || { echo ${q(RESTIC_MISSING_MARK)} >&2; exit 127; }`,
    );
  } else {
    lines.push(
      `command -v restic >/dev/null 2>&1 || { echo ${q(RESTIC_MISSING_MARK)} >&2; exit 127; }`,
    );
  }
  lines.push(`SNAP=${SNAP_HOME}`, 'mkdir -p "$SNAP" || exit 2');
  return lines;
}

/** Writes the secrets into "$<dirVar>/pw" and "$<dirVar>/key". */
function writeSecrets(access: RepoAccess, dirVar: string): string[] {
  const lines = [
    `printf '%s' ${q(toBase64(access.password))} | base64 -d > "$${dirVar}/pw" || exit 2`,
  ];
  if (access.privateKey) {
    const key = access.privateKey.replace(/\r\n/g, "\n").trimEnd() + "\n";
    lines.push(
      `printf '%s' ${q(toBase64(key))} | base64 -d > "$${dirVar}/key" || exit 2`,
    );
  }
  return lines;
}

/**
 * Defines R(), which runs restic against the repository. `dir` is the shell
 * expression of the folder holding pw and key.
 */
function resticFunction(access: RepoAccess, dir: string): string[] {
  const sudo = access.useSudo ? "sudo -n " : "";
  if (access.local) {
    return [
      `REPO=${q(access.repoUrl)}`,
      `R() { ${sudo}restic -r "$REPO" --password-file "${dir}/pw" "$@"; }`,
    ];
  }
  const sftp = buildSftpCommand(access.endpoint, {
    identityFile: access.privateKey ? `${dir}/key` : null,
    knownHostsFile: "$SNAP/known_hosts",
    acceptNewHostKey: access.acceptNewHostKey,
  });
  return [
    `REPO=${q(access.repoUrl)}`,
    `SSHCMD="${sftp}"`,
    `R() { ${sudo}restic -r "$REPO" --password-file "${dir}/pw" -o "sftp.command=$SSHCMD" "$@"; }`,
  ];
}

function displayCommand(access: RepoAccess, args: string[]): string {
  const extra = (a: string) => (/^[A-Za-z0-9_./:=@,+-]+$/.test(a) ? a : q(a));
  if (access.local) {
    return [
      access.useSudo ? "sudo -n restic" : "restic",
      "-r",
      q(access.repoUrl),
      "--password-file",
      "<password-file>",
      ...args.map(extra),
    ].join(" ");
  }
  const sftp = buildSftpCommand(access.endpoint, {
    identityFile: access.privateKey ? "<key-file>" : null,
    knownHostsFile: "~/.cache/sftp-snap/known_hosts",
    acceptNewHostKey: access.acceptNewHostKey,
  });
  return [
    access.useSudo ? "sudo -n restic" : "restic",
    "-r",
    q(access.repoUrl),
    "--password-file",
    "<password-file>",
    "-o",
    q(`sftp.command=${sftp}`),
    ...args.map(extra),
  ].join(" ");
}

/**
 * A short restic command whose stdout and stderr come back as restic printed
 * them, and whose exit code is restic's.
 */
function shortCommand(
  access: RepoAccess,
  args: string[],
  body?: string[],
): Script {
  const lines = [
    ...checks(access.useSudo),
    'W=$(mktemp -d "$SNAP/w.XXXXXX") || exit 2',
    "trap 'rm -rf \"$W\"' EXIT",
    "trap 'exit 130' INT TERM HUP",
    ...writeSecrets(access, "W"),
    ...resticFunction(access, "$W"),
    ...(body ?? [`R ${args.map(q).join(" ")}`]),
  ];
  return {
    script: lines.join("\n") + "\n",
    display: displayCommand(access, args),
  };
}

/** `restic version`, on its own, to see whether restic is there. */
export function versionScript(useSudo: boolean): string {
  return [
    "set -u",
    useSudo
      ? `sudo -n true 2>/dev/null || { echo ${q(SUDO_MARK)} >&2; exit 2; }`
      : ":",
    `${useSudo ? "sudo -n sh -c 'command -v restic'" : "command -v restic"} >/dev/null 2>&1 || { echo ${q(RESTIC_MISSING_MARK)} >&2; exit 127; }`,
    `${useSudo ? "sudo -n " : ""}restic version`,
  ].join("\n");
}

/** Test connection: opens the repository and prints its config. */
export function catConfigScript(access: RepoAccess): Script {
  return shortCommand(access, ["cat", "config", "--no-lock"]);
}

export function initScript(access: RepoAccess): Script {
  return shortCommand(access, ["init"]);
}

export function snapshotsScript(access: RepoAccess, tag?: string): Script {
  const args = ["snapshots", "--json", "--no-lock"];
  if (tag) args.push("--tag", tag);
  return shortCommand(access, args);
}

/**
 * Lists one folder of a snapshot. restic lists only the folder's direct
 * children when given a folder without --recursive; the output is cut at
 * LS_MAX_ENTRIES lines on the host as well (head stops restic early), so a
 * huge folder or an old restic that recurses can never fill the output cap.
 * The parser keeps only direct children either way.
 */
export function lsScript(
  access: RepoAccess,
  snapshotId: string,
  dir: string,
): Script {
  if (!/^[0-9a-f]{8,64}$|^latest$/.test(snapshotId)) {
    throw new Error("Bad snapshot id");
  }
  const args = ["ls", "--json", "--no-lock", snapshotId, dir];
  return shortCommand(access, args, [
    `{ R ${args.map(q).join(" ")} 2>"$W/err"; echo $? > "$W/rc"; } | head -n ${LS_MAX_ENTRIES + 1}`,
    'cat "$W/err" >&2',
    'rc=$(cat "$W/rc" 2>/dev/null || echo 1)',
    'exit "$rc"',
  ]);
}

export function forgetArgs(
  jobTag: string,
  retention: Retention,
): string[] | null {
  const keep: string[] = [];
  if (retention.keepLast > 0)
    keep.push("--keep-last", String(retention.keepLast));
  if (retention.keepDaily > 0)
    keep.push("--keep-daily", String(retention.keepDaily));
  if (retention.keepWeekly > 0)
    keep.push("--keep-weekly", String(retention.keepWeekly));
  if (retention.keepMonthly > 0) {
    keep.push("--keep-monthly", String(retention.keepMonthly));
  }
  if (keep.length === 0) return null;
  return [
    "forget",
    "--tag",
    jobTag,
    ...keep,
    ...(retention.prune ? ["--prune"] : []),
  ];
}

export interface BackupPlan {
  runId: string;
  jobTag: string;
  paths: string[];
  excludes: string[];
  autoInit: boolean;
  retention: Retention;
}

export function backupArgs(plan: BackupPlan): string[] {
  const args = ["backup", "--json", "--tag", "sftp-snap", "--tag", plan.jobTag];
  for (const pattern of plan.excludes) args.push("--exclude", pattern);
  return [...args, "--", ...plan.paths];
}

export interface RestorePlan {
  runId: string;
  snapshotId: string;
  target: string;
  includes: string[];
  overwrite: OverwriteMode;
}

export function restoreArgs(plan: RestorePlan): string[] {
  if (!/^[0-9a-f]{8,64}$|^latest$/.test(plan.snapshotId)) {
    throw new Error("Bad snapshot id");
  }
  const args = ["restore", plan.snapshotId, "--target", plan.target];
  for (const include of plan.includes) args.push("--include", include);
  // "always" is restic's own default; the flag only exists from 0.17 on.
  if (plan.overwrite !== "always") args.push("--overwrite", plan.overwrite);
  return args;
}

function runDir(runId: string): string {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(runId)) throw new Error("Bad run id");
  return `"$SNAP/runs/${runId}"`;
}

/**
 * Starts a backup or restore detached from the ssh session (setsid, or
 * nohup), so it can run for hours. Its output goes to files in the run's
 * folder, which poll reads. Prints "SFTPSNAP:started <pid>".
 */
function detached(access: RepoAccess, runId: string, body: string[]): string {
  const runScript = [
    'D="$1"',
    "CANCELLED=0",
    "trap 'CANCELLED=1' TERM INT HUP",
    // Secrets go the moment the run ends, however it ends.
    "trap 'rm -rf \"$D/s\"' EXIT",
    `SNAP=${SNAP_HOME}`,
    ...resticFunction(access, "$D/s"),
    ...body,
    'echo done > "$D/done"',
  ].join("\n");
  return (
    [
      ...checks(access.useSudo),
      'mkdir -p "$SNAP/runs" || exit 2',
      `D=${runDir(runId)}`,
      'mkdir "$D" "$D/s" || exit 2',
      ...writeSecrets(access, "D/s"),
      `printf '%s' ${q(toBase64(runScript + "\n"))} | base64 -d > "$D/run.sh" || exit 2`,
      "if command -v setsid >/dev/null 2>&1; then",
      '  setsid sh "$D/run.sh" "$D" </dev/null >/dev/null 2>&1 &',
      "else",
      '  nohup sh "$D/run.sh" "$D" </dev/null >/dev/null 2>&1 &',
      "fi",
      'echo $! > "$D/pid"',
      'echo "SFTPSNAP:started $!"',
    ].join("\n") + "\n"
  );
}

export function backupScript(access: RepoAccess, plan: BackupPlan): Script {
  const args = backupArgs(plan);
  const forget = forgetArgs(plan.jobTag, plan.retention);
  const body: string[] = [];
  if (plan.autoInit) {
    body.push(
      'if ! R cat config --no-lock >/dev/null 2>"$D/check.err"; then',
      "  if grep -qi -e 'is there a repository' -e 'does not exist' -e 'no such file' \"$D/check.err\"; then",
      '    R init >"$D/init.out" 2>"$D/err"; irc=$?',
      '    if [ "$irc" -ne 0 ]; then echo "$irc" > "$D/rc.main"; echo done > "$D/done"; exit 0; fi',
      "  fi",
      "fi",
    );
  }
  body.push(
    `R ${args.map(q).join(" ")} >"$D/out" 2>>"$D/err"; rc=$?`,
    'echo "$rc" > "$D/rc.main"',
  );
  if (forget) {
    body.push(
      'if [ "$CANCELLED" = 0 ] && { [ "$rc" -eq 0 ] || [ "$rc" -eq 3 ]; }; then',
      `  R ${forget.map(q).join(" ")} >"$D/forget.out" 2>&1; echo $? > "$D/rc.forget"`,
      "fi",
    );
  }
  const display = [displayCommand(access, args)];
  if (forget) display.push(displayCommand(access, forget));
  return {
    script: detached(access, plan.runId, body),
    display: display.join("\n"),
  };
}

export function restoreScript(access: RepoAccess, plan: RestorePlan): Script {
  const args = restoreArgs(plan);
  const body = [
    `${access.useSudo ? "sudo -n " : ""}mkdir -p ${q(plan.target)} 2>>"$D/err" || true`,
    `R ${args.map(q).join(" ")} >"$D/out" 2>>"$D/err"; rc=$?`,
    'echo "$rc" > "$D/rc.main"',
  ];
  return {
    script: detached(access, plan.runId, body),
    display: displayCommand(access, args),
  };
}

export const SECTION = "SFTPSNAP:section=";

/** Reads a detached run's state and the end of its output. No secrets. */
export function pollScript(runId: string): string {
  const d = runDir(runId);
  return (
    [
      `SNAP=${SNAP_HOME}`,
      `D=${d}`,
      "[ -d \"$D\" ] || { echo 'SFTPSNAP:state=gone'; exit 0; }",
      // The state is decided once and every later step uses it. A run that
      // ends between the done check and the pid check is "done", not "lost":
      // the runner writes done before it exits, so look again.
      "st=lost",
      'if [ -f "$D/done" ]; then st=done',
      'else pid=$(cat "$D/pid" 2>/dev/null)',
      '  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then st=running',
      '  elif [ -f "$D/done" ]; then st=done; fi',
      "fi",
      'echo "SFTPSNAP:state=$st"',
      'for f in rc.main rc.forget; do [ -f "$D/$f" ] && echo "SFTPSNAP:$f=$(cat "$D/$f")"; done',
      `echo '${SECTION}out'; tail -c 65536 "$D/out" 2>/dev/null; echo`,
      `echo '${SECTION}err'; tail -c 32768 "$D/err" 2>/dev/null; echo`,
      `echo '${SECTION}forget'; tail -c 16384 "$D/forget.out" 2>/dev/null; echo`,
      `echo '${SECTION}init'; tail -c 4096 "$D/init.out" 2>/dev/null; echo`,
      `echo '${SECTION}end'`,
      // A finished run's folder goes in the same session: no second login.
      // Only when this poll reported "done", so nothing it did not read is lost.
      'if [ "$st" = done ]; then rm -rf "$D"; fi',
    ].join("\n") + "\n"
  );
}

/** Stops a detached run: its whole process group when setsid made one. */
export function cancelScript(runId: string): string {
  return (
    [
      `SNAP=${SNAP_HOME}`,
      `D=${runDir(runId)}`,
      'pid=$(cat "$D/pid" 2>/dev/null) || exit 0',
      'kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true',
    ].join("\n") + "\n"
  );
}

/** Removes a finished run's folder. */
export function cleanupScript(runId: string): string {
  return [`SNAP=${SNAP_HOME}`, `rm -rf ${runDir(runId)}`].join("\n") + "\n";
}

export interface PollResult {
  state: "running" | "done" | "lost" | "gone";
  exitCode: number | null;
  forgetExitCode: number | null;
  out: string;
  err: string;
  forget: string;
  init: string;
}

export function parsePoll(stdout: string): PollResult {
  const result: PollResult = {
    state: "gone",
    exitCode: null,
    forgetExitCode: null,
    out: "",
    err: "",
    forget: "",
    init: "",
  };
  let section: "out" | "err" | "forget" | "init" | null = null;
  const buffers: Record<string, string[]> = {
    out: [],
    err: [],
    forget: [],
    init: [],
  };
  for (const line of stdout.split("\n")) {
    if (line.startsWith(SECTION)) {
      const name = line.slice(SECTION.length);
      section = name === "end" ? null : (name as typeof section);
      continue;
    }
    if (section) {
      buffers[section].push(line);
      continue;
    }
    const state = /^SFTPSNAP:state=(running|done|lost|gone)$/.exec(line);
    if (state) result.state = state[1] as PollResult["state"];
    const rc = /^SFTPSNAP:rc\.(main|forget)=(-?\d+)$/.exec(line);
    if (rc) {
      if (rc[1] === "main") result.exitCode = Number(rc[2]);
      else result.forgetExitCode = Number(rc[2]);
    }
  }
  result.out = buffers.out.join("\n").trim();
  result.err = buffers.err.join("\n").trim();
  result.forget = buffers.forget.join("\n").trim();
  result.init = buffers.init.join("\n").trim();
  return result;
}
