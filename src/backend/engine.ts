/**
 * Runs restic on the source host through Termix's SSH pipeline. A thin
 * wrapper: every action is one native restic command, and every failure
 * comes back with restic's real exit code and stderr (ResticError).
 */
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { ResticError, explainFailure, redact, tail } from "../shared/errors.js";
import { buildRepoUrl, type SftpEndpoint } from "../shared/repo-url.js";
import {
  normalizeDir,
  parseBackupSummary,
  parseLs,
  parseResticVersion,
  parseSnapshots,
} from "../shared/restic-json.js";
import type {
  Job,
  LsResult,
  OverwriteMode,
  Run,
  RunStatus,
  RunTrigger,
  Snapshot,
  Target,
} from "../shared/types.js";
import {
  LS_MAX_ENTRIES,
  REMOTE_SHELL,
  backupScript,
  cancelScript,
  catConfigScript,
  cleanupScript,
  initScript,
  lsScript,
  parsePoll,
  pollScript,
  restoreScript,
  snapshotsScript,
  versionScript,
  type RepoAccess,
  type Script,
} from "./scripts.js";
import type { Store } from "./store.js";

/** An error SFTP Snap answers itself, with an HTTP status and a code. */
export class SnapError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = "invalid",
    readonly hint: string | null = null,
  ) {
    super(message);
    this.name = "SnapError";
  }

  toJSON() {
    return { error: this.message, code: this.code, hint: this.hint };
  }
}

export const passwordKey = (targetId: string) => `target.${targetId}.password`;
export const privateKeyKey = (targetId: string) => `target.${targetId}.key`;

export const jobTag = (jobId: string) => `job-${jobId}`;

const SHORT_TIMEOUT = 120_000;
const LIST_TIMEOUT = 180_000;
const BIG_OUTPUT = 4 * 1024 * 1024;

export function newId(): string {
  return globalThis.crypto.randomUUID();
}

export function endpointOf(target: Target): SftpEndpoint {
  return {
    user: target.user,
    host: target.host,
    port: target.port,
    path: target.path,
  };
}

export class Engine {
  constructor(
    private readonly ctx: PluginContext,
    private readonly store: Store,
  ) {}

  /** The repository access for a target, with the acting user's secrets. */
  async access(target: Target, useSudo = false): Promise<RepoAccess> {
    const password = await this.ctx.secrets.get(passwordKey(target.id));
    if (!password) {
      throw new SnapError(
        "This target has no repository password saved",
        400,
        "password_missing",
        "Edit the target and enter the restic repository password.",
      );
    }
    let endpoint = endpointOf(target);
    let privateKey: string | null = null;
    if (target.auth === "key") {
      privateKey = await this.ctx.secrets.get(privateKeyKey(target.id));
      if (!privateKey) {
        throw new SnapError(
          "This target has no SSH private key saved",
          400,
          "key_missing",
          "Edit the target and paste the private key restic should log in with.",
        );
      }
    } else if (target.auth === "termix-host") {
      const resolved = await this.termixHostLogin(target);
      endpoint = { ...endpoint, ...resolved.endpoint };
      privateKey = resolved.privateKey;
    }
    return {
      endpoint,
      repoUrl: buildRepoUrl(endpoint),
      password,
      privateKey,
      acceptNewHostKey: target.acceptNewHostKey,
      useSudo,
    };
  }

  /** Address and key of a saved Termix host, through Termix's own resolver. */
  private async termixHostLogin(target: Target): Promise<{
    endpoint: Partial<SftpEndpoint>;
    privateKey: string;
  }> {
    const id = Number(target.termixHostId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new SnapError("Pick the Termix host to use as the target", 400);
    }
    const host = await this.ctx.ssh.resolveHost(id);
    if (!host) {
      throw new SnapError(
        "That Termix host is gone or you can't use it",
        404,
        "host_not_found",
      );
    }
    const key =
      typeof host.key === "string" && host.key.includes("PRIVATE KEY")
        ? host.key
        : typeof host.privateKey === "string" &&
            host.privateKey.includes("PRIVATE KEY")
          ? host.privateKey
          : null;
    if (!key) {
      throw new SnapError(
        `Termix host "${String(host.name ?? id)}" has no private key SFTP Snap can use (it logs in with ${String(host.authType ?? "something else")})`,
        400,
        "key_missing",
        'restic\'s sftp backend logs in with a key. Give the Termix host a key without a passphrase, or use "Paste a private key".',
      );
    }
    const passphrase = host.keyPassword ?? host.passphrase;
    if (typeof passphrase === "string" && passphrase) {
      throw new SnapError(
        "The Termix host's key has a passphrase",
        400,
        "key_passphrase",
        "restic runs ssh without a terminal, so it can't type a passphrase. Use a key without one.",
      );
    }
    return {
      endpoint: {
        host: host.ip,
        port: Number(host.port) || 22,
        user: host.username,
      },
      privateKey: key,
    };
  }

  /** Runs a script on the host. Termix connection errors become SnapErrors. */
  private async exec(
    hostId: number,
    script: string,
    options: { timeoutMs?: number; maxOutputBytes?: number } = {},
  ) {
    try {
      return await this.ctx.ssh.exec(hostId, REMOTE_SHELL, {
        stdin: script,
        purpose: "sftp-snap",
        timeoutMs: options.timeoutMs ?? SHORT_TIMEOUT,
        maxOutputBytes: options.maxOutputBytes ?? 256 * 1024,
      });
    } catch (error) {
      const err = error as { message?: string; code?: string };
      throw new SnapError(
        `Termix could not run the command on the source host: ${err?.message ?? String(error)}`,
        502,
        typeof err?.code === "string" ? err.code.toLowerCase() : "ssh_failed",
        err?.code === "HOST_KEY_UNVERIFIED" || err?.code === "HOST_KEY_CHANGED"
          ? "Open a terminal to the source host in Termix once to trust its key."
          : null,
      );
    }
  }

  /** A short restic command; throws ResticError with restic's stderr on failure. */
  private async runShort(
    hostId: number,
    script: Script,
    access: RepoAccess,
    options: {
      timeoutMs?: number;
      maxOutputBytes?: number;
      okCodes?: number[];
    } = {},
  ): Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
    truncated: boolean;
  }> {
    const result = await this.exec(hostId, script.script, options);
    const secrets = [access.password, access.privateKey];
    const stdout = redact(result.stdout, secrets);
    const stderr = redact(result.stderr, secrets);
    const ok =
      result.code === 0 || (options.okCodes ?? []).includes(result.code ?? -1);
    if (!ok || result.timedOut) {
      throw new ResticError(
        explainFailure({
          exitCode: result.code,
          stderr,
          stdout,
          command: script.display,
          timedOut: result.timedOut,
        }),
      );
    }
    return { stdout, stderr, code: result.code, truncated: result.truncated };
  }

  /** Whether restic is on the host, and which version. */
  async checkRestic(
    hostId: number,
    useSudo = false,
  ): Promise<{
    installed: boolean;
    version: string | null;
    output: string;
    error: ReturnType<ResticError["toJSON"]> | null;
  }> {
    const result = await this.exec(hostId, versionScript(useSudo));
    if (result.code === 0) {
      return {
        installed: true,
        version: parseResticVersion(result.stdout),
        output: result.stdout.trim(),
        error: null,
      };
    }
    const failure = explainFailure({
      exitCode: result.code,
      stderr: result.stderr,
      stdout: result.stdout,
      command: useSudo ? "sudo -n restic version" : "restic version",
      timedOut: result.timedOut,
    });
    return {
      installed: false,
      version: null,
      output: result.stdout.trim(),
      error: new ResticError(failure).toJSON(),
    };
  }

  /** Test connection: `restic cat config`. */
  async testConnection(target: Target, hostId: number) {
    const access = await this.access(target);
    const restic = await this.checkRestic(hostId);
    if (!restic.installed && restic.error) {
      throw new ResticError(restic.error.details);
    }
    const script = catConfigScript(access);
    const { stdout } = await this.runShort(hostId, script, access);
    let config: { id?: string; version?: number } = {};
    try {
      config = JSON.parse(stdout) as typeof config;
    } catch {
      // restic printed something else; the raw output is still returned.
    }
    return {
      ok: true,
      repoUrl: access.repoUrl,
      resticVersion: restic.version,
      repositoryId: typeof config.id === "string" ? config.id : null,
      repositoryVersion:
        typeof config.version === "number" ? config.version : null,
      command: script.display,
    };
  }

  /** Init repo: `restic init`. */
  async init(target: Target, hostId: number) {
    const access = await this.access(target);
    const script = initScript(access);
    const { stdout, stderr } = await this.runShort(hostId, script, access);
    return {
      ok: true,
      repoUrl: access.repoUrl,
      output: tail(`${stdout}\n${stderr}`.trim(), 4096),
      command: script.display,
    };
  }

  async snapshots(
    target: Target,
    hostId: number,
    tag?: string,
  ): Promise<{ snapshots: Snapshot[]; command: string }> {
    const access = await this.access(target);
    const script = snapshotsScript(access, tag);
    const { stdout, truncated } = await this.runShort(hostId, script, access, {
      timeoutMs: LIST_TIMEOUT,
      maxOutputBytes: BIG_OUTPUT,
    });
    if (truncated) {
      throw new SnapError(
        "The snapshot list is bigger than 4 MB, so it was cut off",
        502,
        "too_big",
        "Forget old snapshots with a retention policy, or filter by job.",
      );
    }
    try {
      return { snapshots: parseSnapshots(stdout), command: script.display };
    } catch (error) {
      throw new SnapError(
        `restic's snapshot list could not be read: ${(error as Error).message}`,
        502,
        "bad_output",
      );
    }
  }

  /** One folder of a snapshot, direct children only. */
  async ls(
    target: Target,
    hostId: number,
    snapshotId: string,
    dir: string,
  ): Promise<LsResult & { command: string }> {
    const access = await this.access(target);
    const folder = normalizeDir(dir);
    const script = lsScript(access, snapshotId, folder);
    const result = await this.exec(hostId, script.script, {
      timeoutMs: LIST_TIMEOUT,
      maxOutputBytes: BIG_OUTPUT,
    });
    const secrets = [access.password, access.privateKey];
    const stdout = redact(result.stdout, secrets);
    const stderr = redact(result.stderr, secrets);
    const lines = stdout.split("\n").filter((l) => l.trim());
    const cut = lines.length > LS_MAX_ENTRIES || result.truncated;
    // When the host cut the list (head), restic may die of SIGPIPE: that is fine.
    if ((result.code !== 0 && !cut) || result.timedOut) {
      throw new ResticError(
        explainFailure({
          exitCode: result.code,
          stderr,
          stdout,
          command: script.display,
          timedOut: result.timedOut,
        }),
      );
    }
    return {
      ...parseLs(lines.slice(0, LS_MAX_ENTRIES).join("\n"), folder, {
        truncated: cut,
      }),
      command: script.display,
    };
  }

  private newRun(
    base: Pick<
      Run,
      | "ownerId"
      | "kind"
      | "trigger"
      | "jobId"
      | "targetId"
      | "hostId"
      | "command"
    >,
  ): Run {
    return {
      id: newId(),
      ...base,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      exitCode: null,
      forgetExitCode: null,
      snapshotId: null,
      summary: null,
      stdoutTail: "",
      stderrTail: "",
      error: null,
      hint: null,
    };
  }

  /** Starts a backup detached on the source host and records the run. */
  async startBackup(job: Job, trigger: RunTrigger): Promise<Run> {
    const target = await this.store.target(job.targetId);
    if (!target)
      throw new SnapError("The job's target is gone", 404, "target_not_found");
    const running = (await this.store.runningRuns()).find(
      (r) => r.jobId === job.id,
    );
    if (running) {
      throw new SnapError(
        "This job is already running",
        409,
        "already_running",
      );
    }
    const access = await this.access(target, job.useSudo);
    const runId = newId();
    const script = backupScript(access, {
      runId,
      jobTag: jobTag(job.id),
      paths: job.paths,
      excludes: job.excludes,
      autoInit: job.autoInit,
      retention: job.retention,
    });
    const run = {
      ...this.newRun({
        ownerId: job.ownerId,
        kind: "backup",
        trigger,
        jobId: job.id,
        targetId: target.id,
        hostId: job.sourceHostId,
        command: script.display,
      }),
      id: runId,
    };
    await this.startDetached(run, script, access);
    await this.store.patchJob(job.id, {
      lastRunAt: run.startedAt,
      lastStatus: "running",
    });
    return run;
  }

  async startRestore(input: {
    ownerId: string;
    target: Target;
    hostId: number;
    snapshotId: string;
    targetDir: string;
    includes: string[];
    overwrite: OverwriteMode;
    useSudo: boolean;
    trigger: RunTrigger;
  }): Promise<Run> {
    const access = await this.access(input.target, input.useSudo);
    const runId = newId();
    const script = restoreScript(access, {
      runId,
      snapshotId: input.snapshotId,
      target: input.targetDir,
      includes: input.includes,
      overwrite: input.overwrite,
    });
    const run = {
      ...this.newRun({
        ownerId: input.ownerId,
        kind: "restore",
        trigger: input.trigger,
        jobId: null,
        targetId: input.target.id,
        hostId: input.hostId,
        command: script.display,
      }),
      id: runId,
    };
    await this.startDetached(run, script, access);
    return run;
  }

  private async startDetached(
    run: Run,
    script: Script,
    access: RepoAccess,
  ): Promise<void> {
    const result = await this.exec(run.hostId, script.script, {
      timeoutMs: 60_000,
    });
    const secrets = [access.password, access.privateKey];
    if (result.code !== 0 || !/SFTPSNAP:started \d+/.test(result.stdout)) {
      throw new ResticError(
        explainFailure({
          exitCode: result.code,
          stderr: redact(result.stderr, secrets),
          stdout: redact(result.stdout, secrets),
          command: script.display,
          timedOut: result.timedOut,
        }),
      );
    }
    await this.store.saveRun(run);
  }

  /** Reads a running run's state from the host and records it. */
  async poll(run: Run): Promise<Run> {
    if (run.status !== "running") return run;
    const result = await this.exec(run.hostId, pollScript(run.id), {
      timeoutMs: 30_000,
    });
    if (result.code !== 0) return run;
    const poll = parsePoll(result.stdout);
    const updated: Run = {
      ...run,
      stdoutTail: tail(poll.out, 16 * 1024),
      stderrTail: tail(
        [poll.init, poll.err].filter(Boolean).join("\n"),
        16 * 1024,
      ),
    };
    if (poll.state === "running") {
      await this.store.saveRun(updated);
      return updated;
    }
    updated.finishedAt = new Date().toISOString();
    updated.exitCode = poll.exitCode;
    updated.forgetExitCode = poll.forgetExitCode;
    if (run.kind === "backup") {
      updated.summary = parseBackupSummary(poll.out);
      updated.snapshotId = updated.summary?.snapshotId ?? null;
      // Keep the readable part: the summary replaces restic's status lines.
      updated.stdoutTail = tail(
        poll.out
          .split("\n")
          .filter((line) => !line.includes('"message_type":"status"'))
          .join("\n"),
        16 * 1024,
      );
      if (poll.forget) {
        updated.stdoutTail =
          `${updated.stdoutTail}\n\n# restic forget\n${tail(poll.forget, 8 * 1024)}`.trim();
      }
    }
    updated.status = finalStatus(
      poll.state,
      poll.exitCode,
      poll.forgetExitCode,
      run.kind,
    );
    if (updated.status === "failed" || updated.status === "lost") {
      if (poll.state === "lost" || poll.state === "gone") {
        updated.error =
          "The run stopped without finishing: the host may have rebooted or restic was killed";
      } else {
        const failure = explainFailure({
          exitCode: poll.exitCode,
          stderr: [poll.init, poll.err].filter(Boolean).join("\n"),
          stdout: poll.out,
          command: run.command,
        });
        updated.error = failure.message;
        updated.hint = failure.hint;
      }
    } else if (updated.status === "warning") {
      updated.error =
        poll.exitCode === 3
          ? "restic made the snapshot but could not read some files (exit 3)"
          : `The backup worked but restic forget failed (exit ${poll.forgetExitCode})`;
    }
    await this.store.saveRun(updated);
    if (updated.jobId) {
      await this.store.patchJob(updated.jobId, { lastStatus: updated.status });
    }
    if (poll.state === "done") {
      await this.exec(run.hostId, cleanupScript(run.id), {
        timeoutMs: 30_000,
      }).catch(() => undefined);
    }
    return updated;
  }

  async cancel(run: Run): Promise<void> {
    if (run.status !== "running") return;
    await this.exec(run.hostId, cancelScript(run.id), { timeoutMs: 30_000 });
  }
}

export function finalStatus(
  state: "done" | "lost" | "gone" | "running",
  exitCode: number | null,
  forgetExitCode: number | null,
  kind: Run["kind"],
): RunStatus {
  if (state === "running") return "running";
  if (state !== "done") return "lost";
  if (exitCode === 0) {
    return forgetExitCode !== null && forgetExitCode !== 0
      ? "warning"
      : "success";
  }
  if (exitCode === 3 && kind === "backup") return "warning";
  return "failed";
}
