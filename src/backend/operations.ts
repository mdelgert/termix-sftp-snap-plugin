/**
 * The actions in contributes.operations, so SFTP Snap shows up in Termix's
 * Operations Center, Automations, the CLI and the command palette. Each one
 * wraps the same engine calls as the REST routes.
 */
import type {
  PluginContext,
  PluginOperationContext,
} from "@termix-ssh/plugin-sdk/backend";
import { ResticError } from "../shared/errors.js";
import type { Job, Run, Target } from "../shared/types.js";
import { checkRestore } from "../shared/validate.js";
import { Engine, SnapError, jobTag } from "./engine.js";
import type { Store } from "./store.js";

/**
 * How often a waiting operation re-reads the run from the store. It never
 * opens SSH itself: the background poller (poller.ts) reads the host.
 */
const WAIT_STEPS_MS = [500, 1_000, 2_000, 5_000];

function owner(ctx: PluginContext): string {
  const id = ctx.currentActor();
  if (!id) throw new Error("No acting user");
  return id;
}

/** Throws with restic's own words, so the run history shows them. */
function rethrow(error: unknown): never {
  if (error instanceof ResticError) {
    const f = error.failure;
    throw new Error(
      `${f.message} (exit ${f.exitCode ?? "none"})${f.stderr ? `\n${f.stderr}` : ""}${f.hint ? `\nHint: ${f.hint}` : ""}`,
    );
  }
  if (error instanceof SnapError) {
    throw new Error(
      error.hint ? `${error.message}\nHint: ${error.hint}` : error.message,
    );
  }
  throw error;
}

async function findJob(
  store: Store,
  userId: string,
  ref: unknown,
): Promise<Job> {
  const key = String(ref ?? "").trim();
  const jobs = await store.jobs(userId);
  const job =
    jobs.find((j) => j.id === key) ?? jobs.find((j) => j.name === key);
  if (!job) throw new Error(`No SFTP Snap job called "${key}"`);
  return job;
}

async function findTarget(
  store: Store,
  userId: string,
  ref: unknown,
): Promise<Target> {
  const key = String(ref ?? "").trim();
  const targets = await store.targets(userId);
  const target =
    targets.find((t) => t.id === key) ?? targets.find((t) => t.name === key);
  if (!target) throw new Error(`No SFTP Snap target called "${key}"`);
  return target;
}

/**
 * Waits for a detached run to end, reading the store the background poller
 * updates, until it ends or the operation is cancelled.
 */
async function waitForRun(
  engine: Engine,
  store: Store,
  run: Run,
  op: PluginOperationContext,
): Promise<Run> {
  let current = run;
  let step = 0;
  while (current.status === "running" && !op.signal.aborted) {
    const wait = WAIT_STEPS_MS[Math.min(step++, WAIT_STEPS_MS.length - 1)];
    await new Promise((resolve) => setTimeout(resolve, wait));
    current = (await store.run(current.id)) ?? current;
  }
  if (current.status === "running")
    await engine.cancel(current).catch(() => undefined);
  return current;
}

function runResult(run: Run) {
  const ok = run.status === "success" || run.status === "warning";
  if (!ok) {
    throw new Error(
      `${run.error ?? `restic ${run.kind} ${run.status}`} (exit ${run.exitCode ?? "none"})${run.stderrTail ? `\n${run.stderrTail}` : ""}`,
    );
  }
  return {
    summary:
      run.kind === "backup"
        ? `Backup ${run.status}${run.snapshotId ? `, snapshot ${run.snapshotId.slice(0, 8)}` : ""}`
        : `Restore ${run.status}`,
    changed: true,
    data: {
      runId: run.id,
      status: run.status,
      snapshotId: run.snapshotId,
      exitCode: run.exitCode,
      summary: run.summary,
    },
  };
}

export function registerOperations(
  ctx: PluginContext,
  store: Store,
  engine: Engine,
): void {
  if (typeof ctx.operations?.register !== "function") return;

  ctx.operations.register("sftp-snap.list-jobs", {
    run: async () => {
      const jobs = await store.jobs(owner(ctx));
      return {
        summary: `${jobs.length} SFTP Snap job${jobs.length === 1 ? "" : "s"}`,
        data: {
          rows: jobs.map((j) => ({
            id: j.id,
            name: j.name,
            status: j.lastStatus ?? "never",
            lastRun: j.lastRunAt,
            nextRun: j.nextRunAt,
          })),
        },
      };
    },
  });

  ctx.operations.register("sftp-snap.run-backup", {
    describe: async (input) => {
      const job = await findJob(store, owner(ctx), input.job);
      return `Would run restic backup for "${job.name}" (${job.paths.join(", ")})`;
    },
    run: async (input, op) => {
      try {
        const job = await findJob(store, owner(ctx), input.job);
        const access = await ctx.hosts.checkAccess(job.sourceHostId, "edit");
        if (!access.hasAccess)
          throw new SnapError("You can't edit the job's source host", 403);
        op.log(`Starting restic backup for ${job.name}`);
        const run = await engine.startBackup(job, "operation");
        if (input.wait === false) {
          return {
            summary: `Backup started (run ${run.id})`,
            changed: true,
            data: { runId: run.id },
          };
        }
        return runResult(await waitForRun(engine, store, run, op));
      } catch (error) {
        rethrow(error);
      }
    },
  });

  ctx.operations.register("sftp-snap.list-snapshots", {
    run: async (input) => {
      try {
        const userId = owner(ctx);
        let target: Target;
        let tag: string | undefined;
        let hostId: number;
        if (input.job) {
          const job = await findJob(store, userId, input.job);
          target = await findTarget(store, userId, job.targetId);
          tag = jobTag(job.id);
          hostId = job.sourceHostId;
        } else {
          target = await findTarget(store, userId, input.target);
          hostId = await engine.defaultHost(target);
        }
        const access = await ctx.hosts.checkAccess(hostId, "connect");
        if (!access.hasAccess)
          throw new SnapError("You can't use that host", 403);
        const { snapshots } = await engine.snapshots(target, hostId, tag);
        return {
          summary: `${snapshots.length} snapshot${snapshots.length === 1 ? "" : "s"} in ${target.name}`,
          data: {
            rows: snapshots.map((s) => ({
              id: s.shortId,
              time: s.time,
              host: s.hostname,
              paths: s.paths.join(", "),
            })),
          },
        };
      } catch (error) {
        rethrow(error);
      }
    },
  });

  ctx.operations.register("sftp-snap.restore", {
    describe: async (input) => {
      const target = await findTarget(store, owner(ctx), input.target);
      return `Would restore snapshot ${String(input.snapshot)} from "${target.name}" into ${String(input.targetDir)} on host ${String(input.host)}`;
    },
    run: async (input, op) => {
      try {
        const userId = owner(ctx);
        const target = await findTarget(store, userId, input.target);
        const checked = checkRestore({
          snapshotId: input.snapshot,
          hostId: input.host,
          targetDir: input.targetDir,
          includes: input.include,
          overwrite: input.overwrite,
          useSudo: input.useSudo === true,
        });
        if (!checked.ok) {
          throw new SnapError(Object.values(checked.errors).join("; "));
        }
        const access = await ctx.hosts.checkAccess(
          checked.value.hostId,
          "edit",
        );
        if (!access.hasAccess)
          throw new SnapError("You can't edit that host", 403);
        op.log(`Starting restic restore of ${checked.value.snapshotId}`);
        const run = await engine.startRestore({
          ownerId: userId,
          target,
          ...checked.value,
          trigger: "operation",
        });
        return runResult(await waitForRun(engine, store, run, op));
      } catch (error) {
        rethrow(error);
      }
    },
  });
}
