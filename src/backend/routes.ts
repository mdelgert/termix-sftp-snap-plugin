import type { Request, Response, Router } from "express";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { ResticError } from "../shared/errors.js";
import { buildRepoUrl } from "../shared/repo-url.js";
import type { Job, Target, TargetView } from "../shared/types.js";
import {
  checkJob,
  checkRestore,
  checkTarget,
  jobNextRun,
} from "../shared/validate.js";
import {
  Engine,
  SnapError,
  endpointOf,
  jobTag,
  newId,
  passwordKey,
  privateKeyKey,
} from "./engine.js";
import type { Poller } from "./poller.js";
import type { Store } from "./store.js";

type Handler = (req: Request, res: Response) => Promise<unknown>;

/**
 * Answers every failure itself, so nothing reaches Termix's generic error
 * handler ("Something went wrong") or counts against the error budget.
 * restic failures keep their exit code and stderr.
 */
export function sendError(
  ctx: PluginContext,
  res: Response,
  error: unknown,
): void {
  if (error instanceof ResticError) {
    res.status(error.status).json(error.toJSON());
    return;
  }
  if (error instanceof SnapError) {
    res.status(error.status).json(error.toJSON());
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  ctx.log.error(`sftp-snap: ${message}`);
  res
    .status(500)
    .json({ error: message || "Unknown error", code: "internal", hint: null });
}

function wrap(ctx: PluginContext, fn: Handler) {
  return (req: Request, res: Response) => {
    fn(req, res).catch((error) => sendError(ctx, res, error));
  };
}

function actor(ctx: PluginContext): string {
  const id = ctx.currentActor();
  if (!id) throw new SnapError("Not signed in", 401, "unauthenticated");
  return id;
}

function intParam(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function targetView(
  ctx: PluginContext,
  target: Target,
): Promise<TargetView> {
  const [password, key] = await Promise.all([
    ctx.secrets.get(passwordKey(target.id)),
    ctx.secrets.get(privateKeyKey(target.id)),
  ]);
  return {
    ...target,
    repoUrl: buildRepoUrl(endpointOf(target)),
    hasPassword: Boolean(password),
    hasKey: Boolean(key),
  };
}

export function registerRoutes(
  router: Router,
  ctx: PluginContext,
  store: Store,
  engine: Engine,
  poller: Poller,
): void {
  router.use(ctx.rbac.require("use") as never);

  async function ownTarget(id: string): Promise<Target> {
    const target = await store.target(id);
    if (!target || target.ownerId !== actor(ctx)) {
      throw new SnapError("Target not found", 404, "not_found");
    }
    return target;
  }

  async function ownJob(id: string): Promise<Job> {
    const job = await store.job(id);
    if (!job || job.ownerId !== actor(ctx)) {
      throw new SnapError("Job not found", 404, "not_found");
    }
    return job;
  }

  async function requireHost(
    hostId: number | null,
    level: "connect" | "edit",
  ): Promise<number> {
    if (!hostId)
      throw new SnapError("Pick a host to run restic on", 400, "host_required");
    const access = await ctx.hosts.checkAccess(hostId, level);
    if (!access.hasAccess) {
      throw new SnapError(
        "Host not found or you can't use it",
        404,
        "host_not_found",
      );
    }
    return hostId;
  }

  /**
   * The host a target's own commands run on: the one the request names, else
   * the source host of the job it names, else the target's Termix host or a
   * job's source host (Engine.defaultHost).
   */
  async function runnerHost(
    target: Target,
    from: { hostId?: unknown; jobId?: unknown },
    level: "connect" | "edit",
  ): Promise<number> {
    const explicit = intParam(from.hostId);
    if (explicit) return requireHost(explicit, level);
    const jobId = typeof from.jobId === "string" ? from.jobId : "";
    if (jobId) {
      const job = await ownJob(jobId);
      if (job.targetId !== target.id) {
        throw new SnapError("That job uses another target", 400, "invalid");
      }
      return requireHost(job.sourceHostId, level);
    }
    return requireHost(await engine.defaultHost(target), level);
  }

  /**
   * @openapi
   * /plugin-api/sftp-snap/targets:
   *   get:
   *     summary: List your SFTP targets (secrets reduced to hasPassword/hasKey)
   *     tags: [SFTP Snap]
   *     responses:
   *       200: { description: The targets }
   */
  router.get(
    "/targets",
    wrap(ctx, async (_req, res) => {
      const targets = await store.targets(actor(ctx));
      res.json({
        targets: await Promise.all(targets.map((t) => targetView(ctx, t))),
      });
    }),
  );

  async function saveTarget(
    req: Request,
    res: Response,
    existing: Target | null,
  ) {
    const body = { ...(req.body ?? {}) } as Record<string, unknown>;
    const linked = intParam(body.termixHostId);
    if (linked) {
      // Blank address fields come from the saved Termix host.
      await requireHost(linked, "connect");
      const host = await ctx.hosts.get(linked);
      if (host) {
        if (!String(body.host ?? "").trim()) body.host = host.ip;
        if (body.port === undefined || body.port === "" || body.port === null)
          body.port = host.port;
        if (!String(body.user ?? "").trim()) body.user = host.username;
      }
    }
    const view = existing ? await targetView(ctx, existing) : null;
    const checked = checkTarget(body, {
      hasPassword: view?.hasPassword ?? false,
      hasKey: view?.hasKey ?? false,
    });
    if (!checked.ok) {
      res.status(400).json({
        error: "Check the highlighted fields",
        code: "invalid",
        errors: checked.errors,
      });
      return;
    }
    const input = checked.value;
    const now = new Date().toISOString();
    const target: Target = {
      id: existing?.id ?? newId(),
      ownerId: actor(ctx),
      name: input.name,
      user: input.user,
      host: input.host,
      port: input.port,
      path: input.path,
      auth: input.auth,
      termixHostId: input.termixHostId,
      acceptNewHostKey: input.acceptNewHostKey,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (input.password)
      await ctx.secrets.set(passwordKey(target.id), input.password);
    if (input.auth === "key" && input.privateKey) {
      await ctx.secrets.set(privateKeyKey(target.id), input.privateKey);
    } else if (input.auth !== "key") {
      await ctx.secrets.set(privateKeyKey(target.id), null);
    }
    await store.saveTarget(target);
    res
      .status(existing ? 200 : 201)
      .json({ target: await targetView(ctx, target) });
  }

  /**
   * @openapi
   * /plugin-api/sftp-snap/targets:
   *   post:
   *     summary: Add an SFTP target. The password and key go to Termix's encrypted secrets.
   *     tags: [SFTP Snap]
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               name: { type: string }
   *               user: { type: string }
   *               host: { type: string }
   *               port: { type: integer }
   *               path: { type: string }
   *               auth: { type: string, enum: [key, source-default] }
   *               termixHostId: { type: integer, description: The saved Termix host the repository is on (optional) }
   *               acceptNewHostKey: { type: boolean }
   *               password: { type: string }
   *               privateKey: { type: string }
   *     responses:
   *       201: { description: Created }
   *       400: { description: Field errors }
   */
  router.post(
    "/targets",
    wrap(ctx, (req, res) => saveTarget(req, res, null)),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/targets/{id}:
   *   put:
   *     summary: Change a target. Empty password or key keeps the stored one.
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     responses:
   *       200: { description: Saved }
   *       400: { description: Field errors }
   *       404: { description: Not yours or gone }
   */
  router.put(
    "/targets/:id",
    wrap(ctx, async (req, res) =>
      saveTarget(req, res, await ownTarget(String(req.params.id))),
    ),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/targets/{id}:
   *   delete:
   *     summary: Remove a target from SFTP Snap (the repository on the target is left alone)
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     responses:
   *       200: { description: Removed }
   *       404: { description: Not yours or gone }
   *       409: { description: Jobs still use it }
   */
  router.delete(
    "/targets/:id",
    wrap(ctx, async (req, res) => {
      const target = await ownTarget(String(req.params.id));
      const jobs = (await store.jobs(target.ownerId)).filter(
        (j) => j.targetId === target.id,
      );
      if (jobs.length) {
        throw new SnapError(
          `Jobs still use this target: ${jobs.map((j) => j.name).join(", ")}`,
          409,
          "in_use",
        );
      }
      await store.deleteTarget(target.id);
      await ctx.secrets.set(passwordKey(target.id), null);
      await ctx.secrets.set(privateKeyKey(target.id), null);
      res.json({ success: true });
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/targets/{id}/test:
   *   post:
   *     summary: Test connection with `restic cat config` from a source host
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     requestBody:
   *       content:
   *         application/json:
   *           schema: { type: object, properties: { hostId: { type: integer }, jobId: { type: string } } }
   *     responses:
   *       200: { description: The repository opened }
   *       502: { description: restic failed; body has exit code and stderr }
   */
  router.post(
    "/targets/:id/test",
    wrap(ctx, async (req, res) => {
      const target = await ownTarget(String(req.params.id));
      const hostId = await runnerHost(target, req.body ?? {}, "connect");
      res.json(await engine.testConnection(target, hostId));
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/targets/{id}/init:
   *   post:
   *     summary: Init repo with `restic init`
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     requestBody:
   *       content:
   *         application/json:
   *           schema: { type: object, properties: { hostId: { type: integer }, jobId: { type: string } } }
   *     responses:
   *       200: { description: Created }
   *       502: { description: restic failed; body has exit code and stderr }
   */
  router.post(
    "/targets/:id/init",
    wrap(ctx, async (req, res) => {
      const target = await ownTarget(String(req.params.id));
      const hostId = await runnerHost(target, req.body ?? {}, "edit");
      res.json(await engine.init(target, hostId));
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/targets/{id}/snapshots:
   *   get:
   *     summary: List snapshots with `restic snapshots --json`
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *       - { in: query, name: hostId, schema: { type: integer } }
   *       - { in: query, name: jobId, schema: { type: string } }
   *     responses:
   *       200: { description: Snapshots, newest first }
   *       502: { description: restic failed; body has exit code and stderr }
   */
  router.get(
    "/targets/:id/snapshots",
    wrap(ctx, async (req, res) => {
      const target = await ownTarget(String(req.params.id));
      const hostId = await runnerHost(target, req.query, "connect");
      const jobId = typeof req.query.jobId === "string" ? req.query.jobId : "";
      res.json(
        await engine.snapshots(
          target,
          hostId,
          jobId ? jobTag(jobId) : undefined,
        ),
      );
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/targets/{id}/ls:
   *   get:
   *     summary: Direct children of one folder in a snapshot (`restic ls --json`, never recursive)
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *       - { in: query, name: snapshot, required: true, schema: { type: string } }
   *       - { in: query, name: dir, schema: { type: string } }
   *       - { in: query, name: hostId, schema: { type: integer } }
   *       - { in: query, name: jobId, schema: { type: string }, description: Run restic on this job's source host }
   *     responses:
   *       200: { description: The folder's entries }
   *       502: { description: restic failed; body has exit code and stderr }
   */
  router.get(
    "/targets/:id/ls",
    wrap(ctx, async (req, res) => {
      const target = await ownTarget(String(req.params.id));
      const hostId = await runnerHost(target, req.query, "connect");
      const snapshot = String(req.query.snapshot ?? "");
      if (!/^[0-9a-f]{8,64}$|^latest$/.test(snapshot)) {
        throw new SnapError("Pick a snapshot", 400, "invalid");
      }
      const dir =
        typeof req.query.dir === "string" && req.query.dir
          ? req.query.dir
          : "/";
      res.json(await engine.ls(target, hostId, snapshot, dir));
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/targets/{id}/restore:
   *   post:
   *     summary: Restore a snapshot, or chosen paths, with `restic restore --target`
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               snapshotId: { type: string }
   *               hostId: { type: integer }
   *               targetDir: { type: string }
   *               includes: { type: array, items: { type: string } }
   *               overwrite: { type: string, enum: [always, if-changed, if-newer, never] }
   *               useSudo: { type: boolean }
   *     responses:
   *       202: { description: The restore started; poll the run }
   *       400: { description: Field errors }
   *       502: { description: restic failed to start; body has exit code and stderr }
   */
  router.post(
    "/targets/:id/restore",
    wrap(ctx, async (req, res) => {
      const target = await ownTarget(String(req.params.id));
      const checked = checkRestore((req.body ?? {}) as Record<string, unknown>);
      if (!checked.ok) {
        res.status(400).json({
          error: "Check the highlighted fields",
          code: "invalid",
          errors: checked.errors,
        });
        return;
      }
      const input = checked.value;
      await requireHost(input.hostId, "edit");
      const run = await engine.startRestore({
        ownerId: actor(ctx),
        target,
        hostId: input.hostId,
        snapshotId: input.snapshotId,
        targetDir: input.targetDir,
        includes: input.includes,
        overwrite: input.overwrite,
        useSudo: input.useSudo,
        trigger: "manual",
      });
      res.status(202).json({ run });
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/hosts/{hostId}/restic:
   *   get:
   *     summary: Whether restic is installed on a host (`restic version`)
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: hostId, required: true, schema: { type: integer } }
   *       - { in: query, name: sudo, schema: { type: boolean } }
   *     responses:
   *       200: { description: installed, version and, when missing, the error with an install hint }
   *       404: { description: No access to the host }
   */
  router.get(
    "/hosts/:hostId/restic",
    wrap(ctx, async (req, res) => {
      const hostId = await requireHost(intParam(req.params.hostId), "connect");
      res.json(
        await engine.checkRestic(
          hostId,
          req.query.sudo === "true" || req.query.sudo === "1",
        ),
      );
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/jobs:
   *   get:
   *     summary: List your backup jobs
   *     tags: [SFTP Snap]
   *     responses:
   *       200: { description: The jobs }
   */
  router.get(
    "/jobs",
    wrap(ctx, async (_req, res) => {
      res.json({ jobs: await store.jobs(actor(ctx)) });
    }),
  );

  async function saveJob(req: Request, res: Response, existing: Job | null) {
    const checked = checkJob((req.body ?? {}) as Record<string, unknown>);
    if (!checked.ok) {
      res.status(400).json({
        error: "Check the highlighted fields",
        code: "invalid",
        errors: checked.errors,
      });
      return;
    }
    const input = checked.value;
    await ownTarget(input.targetId);
    await requireHost(input.sourceHostId, "edit");
    const now = new Date();
    const job: Job = {
      id: existing?.id ?? newId(),
      ownerId: actor(ctx),
      ...input,
      nextRunAt: null,
      lastRunAt: existing?.lastRunAt ?? null,
      lastStatus: existing?.lastStatus ?? null,
      createdAt: existing?.createdAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
    };
    job.nextRunAt = jobNextRun(job, now);
    await store.saveJob(job);
    res.status(existing ? 200 : 201).json({ job });
  }

  /**
   * @openapi
   * /plugin-api/sftp-snap/jobs:
   *   post:
   *     summary: Add a backup job (source host, paths, excludes, schedule, retention)
   *     tags: [SFTP Snap]
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               name: { type: string }
   *               targetId: { type: string }
   *               sourceHostId: { type: integer }
   *               paths: { type: array, items: { type: string } }
   *               excludes: { type: array, items: { type: string } }
   *               preset: { type: string, enum: [none, daily, weekly, custom] }
   *               time: { type: string }
   *               weekday: { type: integer }
   *               cron: { type: string }
   *               timezone: { type: string }
   *               useSudo: { type: boolean }
   *               autoInit: { type: boolean }
   *               enabled: { type: boolean }
   *               retention: { type: object }
   *     responses:
   *       201: { description: Created }
   *       400: { description: Field errors }
   */
  router.post(
    "/jobs",
    wrap(ctx, (req, res) => saveJob(req, res, null)),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/jobs/{id}:
   *   put:
   *     summary: Change a backup job
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     responses:
   *       200: { description: Saved }
   *       400: { description: Field errors }
   *       404: { description: Not yours or gone }
   */
  router.put(
    "/jobs/:id",
    wrap(ctx, async (req, res) =>
      saveJob(req, res, await ownJob(String(req.params.id))),
    ),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/jobs/{id}:
   *   delete:
   *     summary: Remove a backup job (its snapshots stay in the repository)
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     responses:
   *       200: { description: Removed }
   *       404: { description: Not yours or gone }
   */
  router.delete(
    "/jobs/:id",
    wrap(ctx, async (req, res) => {
      const job = await ownJob(String(req.params.id));
      await store.deleteJob(job.id);
      res.json({ success: true });
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/jobs/{id}/run:
   *   post:
   *     summary: Run backup now (`restic backup`, then `restic forget --prune` for retention)
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     responses:
   *       202: { description: Started; poll the run }
   *       409: { description: Already running }
   *       502: { description: restic failed to start; body has exit code and stderr }
   */
  router.post(
    "/jobs/:id/run",
    wrap(ctx, async (req, res) => {
      const job = await ownJob(String(req.params.id));
      await requireHost(job.sourceHostId, "edit");
      const run = await engine.startBackup(job, "manual");
      res.status(202).json({ run });
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/runs:
   *   get:
   *     summary: Run history, newest first
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: query, name: jobId, schema: { type: string } }
   *     responses:
   *       200: { description: The runs }
   */
  router.get(
    "/runs",
    wrap(ctx, async (req, res) => {
      const jobId = typeof req.query.jobId === "string" ? req.query.jobId : "";
      const runs = (await store.runs(actor(ctx))).filter(
        (r) => !jobId || r.jobId === jobId,
      );
      res.json({ runs });
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/runs/{id}:
   *   get:
   *     summary: One run as last recorded (never opens SSH; the background poller updates it every 20 s)
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     responses:
   *       200: { description: The run }
   *       404: { description: Not yours or gone }
   */
  router.get(
    "/runs/:id",
    wrap(ctx, async (req, res) => {
      const run = await store.run(String(req.params.id));
      if (!run || run.ownerId !== actor(ctx))
        throw new SnapError("Run not found", 404, "not_found");
      // Straight from the store: the UI polls this, so it must never open
      // an SSH session (the background poller reads the host).
      res.json({ run });
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/runs/{id}/refresh:
   *   post:
   *     summary: Read a running run on its host now, at most once per 15 s per run and never alongside another read of the same host
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     responses:
   *       200: { description: "The run, with polled: true, or polled: false with reason (cooldown, in_flight, finished) and retryAfterMs" }
   *       404: { description: Not found }
   */
  router.post(
    "/runs/:id/refresh",
    wrap(ctx, async (req, res) => {
      const run = await store.run(String(req.params.id));
      if (!run || run.ownerId !== actor(ctx))
        throw new SnapError("Run not found", 404, "not_found");
      await requireHost(run.hostId, "connect");
      res.json(await poller.pollRun(run));
    }),
  );

  /**
   * @openapi
   * /plugin-api/sftp-snap/runs/{id}/cancel:
   *   post:
   *     summary: Stop a running backup or restore
   *     tags: [SFTP Snap]
   *     parameters:
   *       - { in: path, name: id, required: true, schema: { type: string } }
   *     responses:
   *       200: { description: Asked restic to stop }
   *       404: { description: Not yours or gone }
   */
  router.post(
    "/runs/:id/cancel",
    wrap(ctx, async (req, res) => {
      const run = await store.run(String(req.params.id));
      if (!run || run.ownerId !== actor(ctx))
        throw new SnapError("Run not found", 404, "not_found");
      await requireHost(run.hostId, "edit");
      await engine.cancel(run);
      res.json({ success: true });
    }),
  );
}
