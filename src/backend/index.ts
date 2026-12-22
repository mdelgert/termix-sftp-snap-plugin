import type { Router } from "express";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { Engine } from "./engine.js";
import { registerOperations } from "./operations.js";
import { createPoller } from "./poller.js";
import { registerRoutes } from "./routes.js";
import { createScheduler } from "./scheduler.js";
import { Store } from "./store.js";

export async function activate(ctx: PluginContext) {
  const store = new Store(ctx.kv);
  const engine = new Engine(ctx, store);
  const poller = createPoller(ctx, store, engine);
  registerRoutes(ctx.http.router<Router>(), ctx, store, engine, poller);
  registerOperations(ctx, store, engine);
  const scheduler = createScheduler(ctx, store, engine, poller);
  scheduler.start();
  await scheduler.updateAwake();
  if (typeof ctx.diagnostics?.provide === "function") {
    ctx.diagnostics.provide({
      title: "SFTP Snap",
      collect: async () => ({
        targets: (await store.targets()).length,
        jobs: (await store.jobs()).length,
        scheduledJobs: (await store.jobs()).filter((j) => j.enabled && j.cron)
          .length,
        runningRuns: (await store.runningRuns()).length,
      }),
    });
  }
}

export async function deactivate() {
  // Timers, routes and operations registered through ctx are disposed by core.
}
