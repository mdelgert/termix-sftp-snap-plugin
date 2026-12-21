import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Router } from "express";
import {
  createMockCtx,
  type MockPluginContext,
} from "@termix-ssh/plugin-sdk/testing";
import type { PluginManifest } from "@termix-ssh/plugin-sdk/manifest";
import manifestJson from "../../manifest.json";
import { activate } from "../../src/backend/index.js";
import { toBase64 } from "../../src/shared/errors.js";
import type { Run } from "../../src/shared/types.js";
import {
  TEST_KEY,
  createFakeHost,
  until,
  type FakeHost,
} from "../fixtures/fake-host.js";

const manifest = manifestJson as unknown as PluginManifest;
const PASSWORD = "repo-password-1234";

const HOSTS = [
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
  {
    id: 2,
    userId: "user-1",
    name: "nas",
    ip: "2001:db8::20",
    port: 2222,
    username: "backup",
    tags: null,
    folder: null,
    authType: "key",
  },
  {
    id: 3,
    userId: "user-1",
    name: "pw-only",
    ip: "10.0.0.9",
    port: 22,
    username: "bob",
    tags: null,
    folder: null,
    authType: "password",
  },
];

let mock: MockPluginContext;
let server: http.Server;
let port: number;
let host: FakeHost;
let actor = "user-1";

async function start(
  options: { permissions?: string[]; withRestic?: boolean } = {},
) {
  host = createFakeHost({ withRestic: options.withRestic });
  let router: Router | null = null;
  mock = createMockCtx({
    pluginId: manifest.id,
    manifest,
    sandbox: true,
    capabilities: manifest.capabilities,
    router: () => (router = express.Router()),
    permissions: options.permissions ?? ["sftp-snap.use"],
    hosts: HOSTS as never,
    sshHosts: [
      {
        id: 2,
        ip: "2001:db8::20",
        port: 2222,
        username: "backup",
        authType: "key",
        key: TEST_KEY,
        name: "nas",
      },
      {
        id: 3,
        ip: "10.0.0.9",
        port: 22,
        username: "bob",
        authType: "password",
        password: "x",
        name: "pw-only",
      },
    ] as never,
  });
  (mock.ctx.ssh as { exec: unknown }).exec = vi.fn(host.exec);
  await activate(mock.ctx);
  const app = express();
  app.use(express.json());
  app.use((_req, _res, next) => {
    mock.setActor(actor);
    next();
  });
  app.use((req, res, next) => router!(req, res, next));
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;
}

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  host.dispose();
  actor = "user-1";
});

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    text,
  };
}

const TARGET = {
  name: "NAS",
  auth: "key",
  user: "backup",
  host: "nas.example.com",
  port: 2222,
  path: "/srv/restic",
  runnerHostId: 1,
  password: PASSWORD,
  privateKey: TEST_KEY,
};

async function addTarget(over: Record<string, unknown> = {}) {
  const r = await call("POST", "/targets", { ...TARGET, ...over });
  expect(r.status).toBe(201);
  return r.body.target as { id: string };
}

async function waitRun(id: string): Promise<Run> {
  let run: Run | null = null;
  await until(async () => {
    run = (await call("GET", `/runs/${id}`)).body.run as Run;
    return run.status !== "running";
  });
  return run!;
}

describe("permissions and ownership", () => {
  it("refuses a user without sftp-snap.use", async () => {
    await start({ permissions: [] });
    expect((await call("GET", "/targets")).status).toBe(403);
  });

  it("hides one user's targets from another", async () => {
    await start();
    const target = await addTarget();
    actor = "user-2";
    expect((await call("GET", "/targets")).body.targets).toEqual([]);
    expect((await call("POST", `/targets/${target.id}/test`, {})).status).toBe(
      404,
    );
  });

  it("refuses a host the user can't reach", async () => {
    await start();
    const target = await addTarget();
    const r = await call("POST", `/targets/${target.id}/test`, { hostId: 99 });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe("host_not_found");
  });
});

describe("targets", () => {
  beforeEach(() => start());

  it("stores the password and key as secrets and never sends them back", async () => {
    const target = await addTarget();
    const list = await call("GET", "/targets");
    expect(list.body.targets[0]).toMatchObject({
      id: target.id,
      repoUrl: "sftp://backup@nas.example.com:2222//srv/restic",
      hasPassword: true,
      hasKey: true,
    });
    expect(list.text).not.toContain(PASSWORD);
    expect(list.text).not.toContain("PRIVATE KEY");
    expect([...mock.secretStore.values()]).toEqual(
      expect.arrayContaining([PASSWORD, TEST_KEY]),
    );
    expect(JSON.stringify([...mock.kv.values()])).not.toContain(PASSWORD);
  });

  it("answers field errors with 400", async () => {
    const r = await call("POST", "/targets", {
      ...TARGET,
      host: "-oProxyCommand=sh",
      port: 0,
    });
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.errors)).toEqual(
      expect.arrayContaining(["host", "port"]),
    );
  });

  it("keeps the stored secrets when an edit leaves them blank", async () => {
    const target = await addTarget();
    const r = await call("PUT", `/targets/${target.id}`, {
      ...TARGET,
      name: "NAS 2",
      password: "",
      privateKey: "",
    });
    expect(r.status).toBe(200);
    expect(r.body.target).toMatchObject({
      name: "NAS 2",
      hasPassword: true,
      hasKey: true,
    });
  });

  it("shows restic's real error when the repository does not exist, then inits and tests", async () => {
    const target = await addTarget();
    const before = await call("POST", `/targets/${target.id}/test`, {});
    expect(before.status).toBe(502);
    expect(before.body.code).toBe("repo_missing");
    expect(before.body.details.exitCode).toBe(10);
    expect(before.body.details.stderr).toContain(
      "Is there a repository at the following location?",
    );
    expect(before.body.details.command).toContain("cat config");
    expect(before.text).not.toMatch(/something went wrong/i);

    const init = await call("POST", `/targets/${target.id}/init`, {});
    expect(init.status).toBe(200);
    expect(init.body.output).toContain("created restic repository");

    const test = await call("POST", `/targets/${target.id}/test`, {});
    expect(test.status).toBe(200);
    expect(test.body).toMatchObject({
      ok: true,
      resticVersion: "0.17.3",
      repositoryVersion: 2,
    });
    expect(test.body.repositoryId).toMatch(/^5f1e3c0b/);

    const again = await call("POST", `/targets/${target.id}/init`, {});
    expect(again.status).toBe(502);
    expect(again.body.code).toBe("repo_exists");
    expect(again.body.details.stderr).toContain("config file already exists");
  });

  it("sends secrets only on stdin, never in the ssh command line", async () => {
    const target = await addTarget();
    await call("POST", `/targets/${target.id}/init`, {});
    expect(host.commands.every((c) => c === "sh -s")).toBe(true);
    expect(host.commands.join("\n")).not.toContain(PASSWORD);
    expect(host.stdins.join("\n")).not.toContain(PASSWORD);
    expect(host.stdins.join("\n")).toContain(toBase64(PASSWORD));
    expect(host.calls().join("\n")).not.toContain(PASSWORD);
    expect(host.file("pw_seen")).toBe(PASSWORD);
  });

  it("surfaces a wrong password with restic's stderr and exit code", async () => {
    const target = await addTarget();
    host.write("fail_cat", "Fatal: wrong password or no key found\n");
    host.write("fail_cat_code", "12");
    const r = await call("POST", `/targets/${target.id}/test`, {});
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({
      code: "wrong_password",
      details: {
        exitCode: 12,
        stderr: "Fatal: wrong password or no key found\n",
      },
    });
  });

  it("refuses to delete a target a job uses", async () => {
    const target = await addTarget();
    await call("POST", "/jobs", {
      name: "etc",
      targetId: target.id,
      sourceHostId: 1,
      paths: "/etc",
    });
    const r = await call("DELETE", `/targets/${target.id}`);
    expect(r.status).toBe(409);
    expect(r.body.error).toContain("etc");
  });

  it("uses a saved Termix host's address and key", async () => {
    const target = await addTarget({
      auth: "termix-host",
      termixHostId: 2,
      user: "",
      host: "",
      privateKey: "",
    });
    const list = await call("GET", "/targets");
    expect(list.body.targets[0].repoUrl).toBe(
      "sftp://backup@[2001:db8::20]:2222//srv/restic",
    );
    await call("POST", `/targets/${target.id}/test`, {});
    expect(host.file("key_seen")?.trim()).toBe(TEST_KEY);
    expect(host.calls().at(-1)).toContain(
      "-p 2222 -l backup 2001:db8::20 -s sftp",
    );
  });

  it("explains a Termix host that logs in with a password", async () => {
    const target = await addTarget({
      auth: "termix-host",
      termixHostId: 3,
      user: "",
      host: "",
      privateKey: "",
    });
    const r = await call("POST", `/targets/${target.id}/test`, {});
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("key_missing");
    expect(r.body.hint).toBeTruthy();
  });
});

describe("restic missing", () => {
  it("says restic is not installed, with an install hint", async () => {
    await start({ withRestic: false });
    const target = await addTarget();
    const r = await call("POST", `/targets/${target.id}/test`, {});
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("restic_missing");
    expect(r.body.details.hint).toMatch(/apt install restic/);
    const check = await call("GET", "/hosts/1/restic");
    expect(check.body).toMatchObject({
      installed: false,
      error: { code: "restic_missing" },
    });
  });
});

describe("snapshots and browsing", () => {
  beforeEach(() => start());

  it("lists snapshots", async () => {
    const target = await addTarget();
    host.write(
      "snapshots.json",
      JSON.stringify([
        {
          id: "a".repeat(64),
          short_id: "aaaaaaaa",
          time: "2026-12-01T00:00:00Z",
          hostname: "web",
          paths: ["/etc"],
          tags: ["sftp-snap"],
        },
      ]),
    );
    const r = await call("GET", `/targets/${target.id}/snapshots`);
    expect(r.status).toBe(200);
    expect(r.body.snapshots).toEqual([
      expect.objectContaining({ shortId: "aaaaaaaa", paths: ["/etc"] }),
    ]);
  });

  it("browses one folder, keeping only direct children even if restic recursed", async () => {
    const target = await addTarget();
    const node = (path: string, type = "file") =>
      JSON.stringify({
        name: path.split("/").pop(),
        type,
        path,
        size: 1,
        message_type: "node",
      });
    host.write(
      "ls.jsonl",
      [
        node("/etc", "dir"),
        node("/etc/hosts"),
        node("/etc/ssh", "dir"),
        node("/etc/ssh/sshd_config"),
        node("/var", "dir"),
      ].join("\n") + "\n",
    );
    const r = await call(
      "GET",
      `/targets/${target.id}/ls?snapshot=aaaaaaaa&dir=/etc`,
    );
    expect(r.status).toBe(200);
    expect(r.body.entries.map((e: { path: string }) => e.path)).toEqual([
      "/etc/ssh",
      "/etc/hosts",
    ]);
    expect(r.body.truncated).toBe(false);
    expect(host.calls()[0]).toContain(
      "CALL ls [--json] [--no-lock] [aaaaaaaa] [/etc]",
    );
  });

  it("refuses an odd snapshot id", async () => {
    const target = await addTarget();
    expect(
      (await call("GET", `/targets/${target.id}/ls?snapshot=$(id)`)).status,
    ).toBe(400);
  });
});

describe("jobs, backups and restores", () => {
  beforeEach(() => start());

  it("runs a backup detached, polls it, and records the snapshot", async () => {
    const target = await addTarget();
    const job = (
      await call("POST", "/jobs", {
        name: "etc",
        targetId: target.id,
        sourceHostId: 1,
        paths: "/etc",
        preset: "daily",
        time: "02:00",
        timezone: "UTC",
        retention: { keepLast: 3 },
      })
    ).body.job;
    expect(job.cron).toBe("0 2 * * *");
    expect(job.nextRunAt).toBeTruthy();

    const started = await call("POST", `/jobs/${job.id}/run`);
    expect(started.status).toBe(202);
    const run = await waitRun(started.body.run.id);
    expect(run).toMatchObject({
      status: "success",
      exitCode: 0,
      forgetExitCode: 0,
      snapshotId:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      summary: { filesNew: 2, dataAdded: 2048 },
    });
    expect(run.stdoutTail).not.toContain('"message_type":"status"');
    expect(run.stdoutTail).toContain("keep 1 snapshots");
    const jobs = (await call("GET", "/jobs")).body.jobs;
    expect(jobs[0].lastStatus).toBe("success");
    expect((await call("GET", "/runs")).body.runs).toHaveLength(1);
  });

  it("keeps restic's stderr when a backup fails", async () => {
    const target = await addTarget();
    const job = (
      await call("POST", "/jobs", {
        name: "etc",
        targetId: target.id,
        sourceHostId: 1,
        paths: "/etc",
        autoInit: false,
      })
    ).body.job;
    host.write(
      "fail_backup",
      "Fatal: unable to open repository at sftp://x: ssh command exited: exit status 255\n",
    );
    const run = await waitRun(
      (await call("POST", `/jobs/${job.id}/run`)).body.run.id,
    );
    expect(run.status).toBe("failed");
    expect(run.exitCode).toBe(1);
    expect(run.stderrTail).toContain("ssh command exited: exit status 255");
    expect(run.error).toBe("restic could not reach the target over SFTP");
    expect(run.hint).toBeTruthy();
  });

  it("refuses a second run of a running job", async () => {
    const target = await addTarget();
    const job = (
      await call("POST", "/jobs", {
        name: "etc",
        targetId: target.id,
        sourceHostId: 1,
        paths: "/etc",
      })
    ).body.job;
    host.write("backup_sleep", "2");
    const first = await call("POST", `/jobs/${job.id}/run`);
    const second = await call("POST", `/jobs/${job.id}/run`);
    expect(second.status).toBe(409);
    await waitRun(first.body.run.id);
  });

  it("restores chosen paths into a folder", async () => {
    const target = await addTarget();
    const r = await call("POST", `/targets/${target.id}/restore`, {
      snapshotId: "abcdef12",
      hostId: 1,
      targetDir: `${host.root}/restore`,
      includes: ["/etc/hosts"],
      overwrite: "never",
    });
    expect(r.status).toBe(202);
    const run = await waitRun(r.body.run.id);
    expect(run.status).toBe("success");
    expect(host.calls().at(-1)).toContain("CALL restore [abcdef12] [--target]");
    expect(host.calls().at(-1)).toContain(
      "[--include] [/etc/hosts] [--overwrite] [never]",
    );
  });

  it("answers a Termix connection failure with its own message, not a generic one", async () => {
    const target = await addTarget();
    (mock.ctx.ssh as { exec: unknown }).exec = vi.fn(async () => {
      throw Object.assign(new Error("Host key for web is not trusted yet"), {
        code: "HOST_KEY_UNVERIFIED",
      });
    });
    const r = await call("POST", `/targets/${target.id}/test`, {});
    expect(r.status).toBe(502);
    expect(r.body.error).toContain("Host key for web is not trusted yet");
    expect(r.body.code).toBe("host_key_unverified");
    expect(r.body.hint).toMatch(/terminal/);
  });
});
