/**
 * Targets, jobs and runs in ctx.kv (kv:own). Three lists, each read and
 * written whole under one lock, which is plenty for a handful of targets and
 * jobs. Secrets are never stored here: they live in ctx.secrets per user.
 */
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import type { Job, Run, Target } from "../shared/types.js";
import { normalizeTarget } from "../shared/validate.js";

export const MAX_RUNS = 200;

type Kv = PluginContext["kv"];

export class Store {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(private readonly kv: Kv) {}

  private async read<T>(key: string): Promise<T[]> {
    const value = await this.kv.get(key);
    return Array.isArray(value) ? (value as T[]) : [];
  }

  /** Runs `fn` on the list under the lock and saves what it returns. */
  private update<T, R>(
    key: string,
    fn: (items: T[]) => { items: T[]; result: R },
  ): Promise<R> {
    const next = this.lock.then(async () => {
      const { items, result } = fn(await this.read<T>(key));
      await this.kv.set(key, items);
      return result;
    });
    this.lock = next.catch(() => undefined);
    return next;
  }

  async targets(ownerId?: string): Promise<Target[]> {
    // Rows from 0.1.0 are read in the current shape (see normalizeTarget).
    const all = (await this.read<Record<string, unknown>>("targets")).map(
      (row) => normalizeTarget(row) as unknown as Target,
    );
    return ownerId ? all.filter((t) => t.ownerId === ownerId) : all;
  }

  async target(id: string): Promise<Target | null> {
    return (await this.targets()).find((t) => t.id === id) ?? null;
  }

  saveTarget(target: Target): Promise<Target> {
    return this.update<Target, Target>("targets", (items) => ({
      items: [...items.filter((t) => t.id !== target.id), target],
      result: target,
    }));
  }

  deleteTarget(id: string): Promise<boolean> {
    return this.update<Target, boolean>("targets", (items) => ({
      items: items.filter((t) => t.id !== id),
      result: items.some((t) => t.id === id),
    }));
  }

  async jobs(ownerId?: string): Promise<Job[]> {
    const all = await this.read<Job>("jobs");
    return ownerId ? all.filter((j) => j.ownerId === ownerId) : all;
  }

  async job(id: string): Promise<Job | null> {
    return (await this.jobs()).find((j) => j.id === id) ?? null;
  }

  saveJob(job: Job): Promise<Job> {
    return this.update<Job, Job>("jobs", (items) => ({
      items: [...items.filter((j) => j.id !== job.id), job],
      result: job,
    }));
  }

  patchJob(id: string, patch: Partial<Job>): Promise<Job | null> {
    return this.update<Job, Job | null>("jobs", (items) => {
      const found = items.find((j) => j.id === id);
      if (!found) return { items, result: null };
      const updated = { ...found, ...patch };
      return {
        items: items.map((j) => (j.id === id ? updated : j)),
        result: updated,
      };
    });
  }

  deleteJob(id: string): Promise<boolean> {
    return this.update<Job, boolean>("jobs", (items) => ({
      items: items.filter((j) => j.id !== id),
      result: items.some((j) => j.id === id),
    }));
  }

  async runs(ownerId?: string): Promise<Run[]> {
    const all = await this.read<Run>("runs");
    const mine = ownerId ? all.filter((r) => r.ownerId === ownerId) : all;
    return mine.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  }

  async run(id: string): Promise<Run | null> {
    return (await this.runs()).find((r) => r.id === id) ?? null;
  }

  /** Adds or replaces a run, keeping the newest MAX_RUNS (running ones always stay). */
  saveRun(run: Run): Promise<Run> {
    return this.update<Run, Run>("runs", (items) => {
      const rest = items.filter((r) => r.id !== run.id);
      const all = [run, ...rest].sort((a, b) =>
        a.startedAt < b.startedAt ? 1 : -1,
      );
      const kept = all.filter(
        (r, index) => index < MAX_RUNS || r.status === "running",
      );
      return { items: kept, result: run };
    });
  }

  async runningRuns(): Promise<Run[]> {
    return (await this.runs()).filter((r) => r.status === "running");
  }
}
