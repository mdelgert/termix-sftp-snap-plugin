/**
 * Scheduling lives in the plugin backend: Termix has no cron for plugins, so
 * a 30 second ctx.schedule job starts due jobs, and a 15 second one polls
 * running backups and restores on their hosts. Both run as the job's owner
 * (ctx.asUser), so the owner's secrets and host access apply.
 *
 * A job's next time is saved before it starts, so a crash can't start it
 * twice, and a time missed while Termix was down runs once on the next tick.
 */
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { jobNextRun } from "../shared/validate.js";
import type { Engine } from "./engine.js";
import type { Store } from "./store.js";

export const SCHEDULE_TICK_MS = 30_000;
export const POLL_TICK_MS = 15_000;

type KeepAwake = (reason: string, awake: boolean) => void;

function keepAwake(ctx: PluginContext, reason: string, awake: boolean): void {
  const schedule = ctx.schedule as { keepAwake?: KeepAwake };
  schedule.keepAwake?.call(ctx.schedule, reason, awake);
}

export function createScheduler(
  ctx: PluginContext,
  store: Store,
  engine: Engine,
) {
  async function tick(now = new Date()): Promise<string[]> {
    const started: string[] = [];
    const nowIso = now.toISOString();
    for (const job of await store.jobs()) {
      if (!job.enabled || !job.cron) continue;
      if (!job.nextRunAt) {
        await store.patchJob(job.id, { nextRunAt: jobNextRun(job, now) });
        continue;
      }
      if (job.nextRunAt > nowIso) continue;
      await store.patchJob(job.id, { nextRunAt: jobNextRun(job, now) });
      try {
        await ctx.asUser(job.ownerId, async () => {
          if (!(await ctx.rbac.hasFor(job.ownerId, "use"))) {
            throw new Error("the job's owner can no longer use SFTP Snap");
          }
          const access = await ctx.hosts.checkAccess(job.sourceHostId, "edit");
          if (!access.hasAccess) {
            throw new Error(
              "the job's owner can no longer edit the source host",
            );
          }
          await engine.startBackup(job, "schedule");
          started.push(job.id);
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.log.warn(
          `sftp-snap: scheduled job ${job.id} did not start: ${message}`,
        );
        await store.patchJob(job.id, {
          lastStatus: "failed",
          lastRunAt: nowIso,
        });
      }
    }
    await updateAwake();
    return started;
  }

  async function poll(): Promise<void> {
    for (const run of await store.runningRuns()) {
      try {
        await ctx.asUser(run.ownerId, () => engine.poll(run));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.log.warn(`sftp-snap: could not poll run ${run.id}: ${message}`);
      }
    }
    await updateAwake();
  }

  async function updateAwake(): Promise<void> {
    const scheduled = (await store.jobs()).some((j) => j.enabled && j.cron);
    const running = (await store.runningRuns()).length > 0;
    keepAwake(ctx, "schedule", scheduled);
    keepAwake(ctx, "runs", running);
  }

  function start(): void {
    ctx.schedule.every(SCHEDULE_TICK_MS, () => tick().then(() => undefined), {
      id: "schedule",
      jitterMs: 2_000,
    });
    ctx.schedule.every(POLL_TICK_MS, () => poll(), {
      id: "poll",
      jitterMs: 2_000,
    });
  }

  return { tick, poll, start, updateAwake };
}
