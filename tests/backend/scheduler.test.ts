import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import {
  createMockCtx,
  type MockPluginContext,
} from "@termix-ssh/plugin-sdk/testing";
import type { PluginManifest } from "@termix-ssh/plugin-sdk/manifest";
import manifestJson from "../../manifest.json";
import { activate } from "../../src/backend/index.js";
import {
  Engine,
  finalStatus,
  passwordKey,
  privateKeyKey,
} from "../../src/backend/engine.js";
import { createPoller, pollerOptions } from "../../src/backend/poller.js";
import { createScheduler } from "../../src/backend/scheduler.js";
import { Store } from "../../src/backend/store.js";
import type { Job, Target } from "../../src/shared/types.js";
import {
  TEST_KEY,
  createFakeHost,
  until,
  type FakeHost,
} from "../fixtures/fake-host.js";

const manifest = manifestJson as unknown as PluginManifest;

let mock: MockPluginContext;
let host: FakeHost;

const now = new Date("2026-12-21T12:00:00Z");

const target: Target = {
  id: "t1",
  ownerId: "user-1",
  name: "NAS",
  user: "backup",
  host: "nas.local",
  port: 22,
  path: "/srv/restic",
  auth: "key",
  termixHostId: null,
  acceptNewHostKey: true,
  createdAt: now.toISOString(),
  updatedAt: now.toISOString(),
};

const job: Job = {
  id: "j1",
  ownerId: "user-1",
  name: "etc nightly",
  targetId: "t1",
  sourceHostId: 1,
  paths: ["/etc"],
  excludes: [],
  useSudo: false,
  autoInit: true,
  preset: "daily",
  cron: "0 2 * * *",
  timezone: "UTC",
  enabled: true,
  retention: {
    keepLast: 0,
    keepDaily: 0,
    keepWeekly: 0,
    keepMonthly: 0,
    prune: true,
  },
  nextRunAt: "2026-12-21T02:00:00.000Z",
  lastRunAt: null,
  lastStatus: null,
  createdAt: now.toISOString(),
  updatedAt: now.toISOString(),
};

function schedulerFor(store: Store) {
  const engine = new Engine(mock.ctx, store);
  return createScheduler(
    mock.ctx,
    store,
    engine,
    createPoller(mock.ctx, store, engine),
  );
}

beforeEach(async () => {
  pollerOptions.minGapMs = 0;
  host = createFakeHost();
  mock = createMockCtx({
    pluginId: manifest.id,
    manifest,
    sandbox: true,
    capabilities: manifest.capabilities,
    router: () => express.Router(),
    permissions: ["sftp-snap.use"],
    hosts: [
      {
        id: 1,
        userId: "user-1",
        name: "web",
        ip: "10.0.0.5",
        port: 22,
        username: "root",
        tags: null,
        folder: null,
        authType: "password",
      },
    ] as never,
  });
  (mock.ctx.ssh as { exec: unknown }).exec = vi.fn(host.exec);
  mock.setActor("user-1");
  await mock.ctx.secrets.set(passwordKey("t1"), "repo-password-1234");
  await mock.ctx.secrets.set(privateKeyKey("t1"), TEST_KEY);
});

afterEach(() => host.dispose());

describe("activate", () => {
  it("registers the declared schedules and operations", async () => {
    await activate(mock.ctx);
    expect(mock.scheduled.map((s) => s.ms).sort()).toEqual([20000, 30000]);
    expect([...mock.operationHandlers.keys()].sort()).toEqual([
      "sftp-snap.list-jobs",
      "sftp-snap.list-snapshots",
      "sftp-snap.restore",
      "sftp-snap.run-backup",
    ]);
  });
});

describe("scheduler", () => {
  it("starts a due job as its owner, moves nextRunAt first, and polls it to the end", async () => {
    const store = new Store(mock.ctx.kv);
    await store.saveTarget(target);
    await store.saveJob(job);
    const scheduler = schedulerFor(store);
    mock.setActor(undefined as never);

    const started = await scheduler.tick(now);
    expect(started).toEqual(["j1"]);
    const saved = await store.job("j1");
    expect(saved?.nextRunAt).toBe("2026-12-22T02:00:00.000Z");
    expect(saved?.lastStatus).toBe("running");

    // Not due again on the next tick.
    expect(await scheduler.tick(now)).toEqual([]);

    await until(async () => {
      await scheduler.poll();
      return (await store.runningRuns()).length === 0;
    });
    const [run] = await store.runs();
    expect(run).toMatchObject({
      trigger: "schedule",
      status: "success",
      exitCode: 0,
    });
    expect((await store.job("j1"))?.lastStatus).toBe("success");
  });

  it("skips disabled and manual jobs and fills in a missing nextRunAt", async () => {
    const store = new Store(mock.ctx.kv);
    await store.saveTarget(target);
    await store.saveJob({ ...job, id: "off", enabled: false });
    await store.saveJob({ ...job, id: "manual", cron: "", preset: "none" });
    await store.saveJob({ ...job, id: "new", nextRunAt: null });
    const scheduler = schedulerFor(store);
    expect(await scheduler.tick(now)).toEqual([]);
    expect((await store.job("new"))?.nextRunAt).toBe(
      "2026-12-22T02:00:00.000Z",
    );
  });

  it("records a job that could not start", async () => {
    const store = new Store(mock.ctx.kv);
    await store.saveJob({ ...job, targetId: "gone" });
    const scheduler = schedulerFor(store);
    expect(await scheduler.tick(now)).toEqual([]);
    expect((await store.job("j1"))?.lastStatus).toBe("failed");
  });
});

describe("operations", () => {
  const opContext = () => ({
    runId: "op-1",
    dryRun: false,
    signal: new AbortController().signal,
    log: vi.fn(),
  });

  it("runs a backup by job name and waits for restic", async () => {
    await activate(mock.ctx);
    const store = new Store(mock.ctx.kv);
    await store.saveTarget(target);
    // Manual only, so the schedule tick run below can't start it first.
    await store.saveJob({ ...job, cron: "", preset: "none", nextRunAt: null });
    {
      // The operation only reads the store; the background poll schedule
      // reads the host, so run it while the operation waits.
      let waiting = true;
      const ticking = (async () => {
        while (waiting) {
          await mock.runScheduled();
          await new Promise((r) => setTimeout(r, 50));
        }
      })();
      const result = await Promise.resolve(
        mock.operationHandlers
          .get("sftp-snap.run-backup")!
          .run({ job: "etc nightly" }, opContext()),
      ).finally(() => {
        waiting = false;
      });
      await ticking;
      expect(result).toMatchObject({
        changed: true,
        data: { status: "success" },
      });
      expect(result.summary).toMatch(/Backup success, snapshot 01234567/);
    }
  }, 60_000);

  it("describes the dry run and lists jobs", async () => {
    await activate(mock.ctx);
    const store = new Store(mock.ctx.kv);
    await store.saveTarget(target);
    await store.saveJob(job);
    const describe = await mock.operationHandlers.get("sftp-snap.run-backup")!
      .describe!({ job: "j1" }, opContext());
    expect(describe).toContain("etc nightly");
    const list = await mock.operationHandlers
      .get("sftp-snap.list-jobs")!
      .run({}, opContext());
    expect(list.data).toEqual({
      rows: [expect.objectContaining({ id: "j1", name: "etc nightly" })],
    });
  });

  it("puts restic's stderr in the operation's error", async () => {
    await activate(mock.ctx);
    const store = new Store(mock.ctx.kv);
    await store.saveTarget(target);
    await store.saveJob(job);
    host.write("fail_snapshots", "Fatal: wrong password or no key found\n");
    host.write("fail_snapshots_code", "12");
    await expect(
      mock.operationHandlers
        .get("sftp-snap.list-snapshots")!
        .run({ target: "NAS" }, opContext()),
    ).rejects.toThrow(
      /with this password \(exit 12\)\nFatal: wrong password or no key found[\s\S]*Hint:/,
    );
  });
});

describe("finalStatus", () => {
  it("maps restic exit codes to run states", () => {
    expect(finalStatus("done", 0, null, "backup")).toBe("success");
    expect(finalStatus("done", 0, 1, "backup")).toBe("warning");
    expect(finalStatus("done", 3, null, "backup")).toBe("warning");
    expect(finalStatus("done", 3, null, "restore")).toBe("failed");
    expect(finalStatus("done", 1, null, "backup")).toBe("failed");
    expect(finalStatus("lost", null, null, "backup")).toBe("lost");
    expect(finalStatus("gone", null, null, "restore")).toBe("lost");
  });
});
