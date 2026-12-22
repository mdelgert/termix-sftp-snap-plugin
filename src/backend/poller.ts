/**
 * The only code that opens SSH sessions to read running backups and
 * restores. Routes and operations answer from the store.
 *
 * Why: hosts often rate limit SSH (Omarchy and many Ubuntu setups use
 * `ufw limit 22/tcp`: 6 new connections in 30 s, then refused). 0.1.0 polled
 * the host on every UI refresh as well as in the background and got the
 * Termix server locked out. Now:
 *
 * - one background tick every POLL_TICK_MS, never two at once;
 * - one session per run per tick, never two to the same host at once;
 * - no run is read more often than POLL_MIN_GAP_MS, whoever asks (the
 *   "Check now" button goes through the same gate).
 */
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import type { Run } from "../shared/types.js";
import type { Engine } from "./engine.js";
import type { Store } from "./store.js";

export const POLL_TICK_MS = 20_000;
export const POLL_MIN_GAP_MS = 15_000;

/** Tunables, changed only by tests (a 15 s gap would make them slow). */
export const pollerOptions = { minGapMs: POLL_MIN_GAP_MS };

export type PollOutcome =
  | { polled: true; run: Run }
  | {
      polled: false;
      run: Run;
      reason: "finished" | "in_flight" | "cooldown";
      retryAfterMs: number;
    };

export function createPoller(
  ctx: PluginContext,
  store: Store,
  engine: Engine,
  now: () => number = Date.now,
) {
  const busyHosts = new Set<number>();
  const lastAttempt = new Map<string, number>();
  let ticking = false;

  /** Reads one run on its host, unless that would be too soon. */
  async function pollRun(run: Run): Promise<PollOutcome> {
    if (run.status !== "running") {
      return { polled: false, run, reason: "finished", retryAfterMs: 0 };
    }
    if (busyHosts.has(run.hostId)) {
      return {
        polled: false,
        run,
        reason: "in_flight",
        retryAfterMs: pollerOptions.minGapMs,
      };
    }
    const last = Math.max(
      lastAttempt.get(run.id) ?? 0,
      run.polledAt ? Date.parse(run.polledAt) || 0 : 0,
    );
    const wait = last + pollerOptions.minGapMs - now();
    if (wait > 0) {
      return { polled: false, run, reason: "cooldown", retryAfterMs: wait };
    }
    busyHosts.add(run.hostId);
    lastAttempt.set(run.id, now());
    try {
      const updated = await ctx.asUser(run.ownerId, () => engine.poll(run));
      if (updated.status !== "running") lastAttempt.delete(run.id);
      return { polled: true, run: updated };
    } finally {
      busyHosts.delete(run.hostId);
    }
  }

  /** The background tick: every running run, one after another. */
  async function tick(): Promise<number> {
    if (ticking) return 0;
    ticking = true;
    let polled = 0;
    try {
      for (const run of await store.runningRuns()) {
        try {
          const outcome = await pollRun(run);
          if (outcome.polled) polled++;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          ctx.log.warn(`sftp-snap: could not poll run ${run.id}: ${message}`);
        }
      }
    } finally {
      ticking = false;
    }
    return polled;
  }

  return { pollRun, tick };
}

export type Poller = ReturnType<typeof createPoller>;
