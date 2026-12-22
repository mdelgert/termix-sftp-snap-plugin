import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import {
  renderWithApp,
  type RenderedPluginApp,
} from "@termix-ssh/plugin-sdk/testing";
import type { PluginManifest } from "@termix-ssh/plugin-sdk/manifest";
import * as plugin from "../../src/frontend/index";
import manifestJson from "../../manifest.json";
import locales from "../../locales/en.json";

const manifest = manifestJson as unknown as PluginManifest;

let rendered: RenderedPluginApp | null = null;

afterEach(async () => {
  await rendered?.deactivate();
  rendered = null;
});

const TARGET = {
  id: "t1",
  ownerId: "user-1",
  name: "Office NAS",
  user: "backup",
  host: "nas.local",
  port: 2222,
  path: "/srv/restic",
  auth: "key",
  termixHostId: null,
  acceptNewHostKey: true,
  createdAt: "",
  updatedAt: "",
  repoUrl: "sftp://backup@nas.local:2222//srv/restic",
  hasPassword: true,
  hasKey: true,
};

const JOB = {
  id: "j1",
  ownerId: "user-1",
  name: "etc",
  targetId: "t1",
  sourceHostId: 1,
  paths: ["/etc"],
  excludes: [],
  useSudo: false,
  autoInit: true,
  preset: "none",
  cron: "",
  timezone: "UTC",
  enabled: true,
  retention: {
    keepLast: 0,
    keepDaily: 0,
    keepWeekly: 0,
    keepMonthly: 0,
    prune: true,
  },
  nextRunAt: null,
  lastRunAt: null,
  lastStatus: null,
  createdAt: "",
  updatedAt: "",
};

const RUNNING = {
  id: "r1",
  ownerId: "user-1",
  kind: "backup",
  trigger: "manual",
  jobId: "j1",
  targetId: "t1",
  hostId: 1,
  status: "running",
  startedAt: "2026-12-21T10:00:00Z",
  finishedAt: null,
  exitCode: null,
  forgetExitCode: null,
  snapshotId: null,
  summary: null,
  stdoutTail:
    '{"message_type":"status","percent_done":0.42}\nusing parent snapshot 1234abcd',
  stderrTail: "",
  error: null,
  hint: null,
  command: "restic -r sftp:backup@nas.local:/srv/restic backup --json -- /etc",
  progress: {
    percent: 0.42,
    secondsElapsed: 75,
    secondsRemaining: 100,
    totalFiles: 1000,
    filesDone: 420,
    totalBytes: 1048576,
    bytesDone: 440401,
    errorCount: 0,
    currentFiles: ["/etc/ssl/certs/ca.pem"],
  },
  polledAt: "2026-12-21T10:01:00Z",
};

function apiWith(
  post: (path: string) => Promise<unknown>,
  extra: Record<string, unknown> = {},
) {
  return {
    get: vi.fn(async (path: string) => {
      if (path in extra) return { data: extra[path] };
      if (path === "/targets") return { data: { targets: [TARGET] } };
      if (path === "/jobs") return { data: { jobs: [] } };
      if (path === "/runs") return { data: { runs: [] } };
      return { data: {} };
    }),
    post: vi.fn(post),
    put: vi.fn(),
    delete: vi.fn(),
    patch: vi.fn(),
  };
}

describe("sftp-snap frontend", () => {
  it("registers the rail item and tab", async () => {
    rendered = await renderWithApp(plugin, { manifest, locales });
    expect(rendered.registered.tabs()).toEqual(["sftp-snap"]);
    expect(rendered.registered.railItems()).toEqual([
      expect.objectContaining({ id: "sftp-snap", permission: "sftp-snap.use" }),
    ]);
  });

  it("lists targets with their restic repository URL", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: apiWith(async () => ({ data: {} })) as never,
    });
    rendered.renderTab("sftp-snap", { isVisible: true });
    expect(await screen.findByText("Office NAS")).toBeTruthy();
    expect(
      screen.getByText("sftp://backup@nas.local:2222//srv/restic"),
    ).toBeTruthy();
  });

  it("shows restic's real stderr and exit code when Test connection fails", async () => {
    const failure = {
      response: {
        status: 502,
        data: {
          error: "There is no restic repository at the target path yet",
          code: "repo_missing",
          details: {
            exitCode: 10,
            stderr:
              "Fatal: unable to open config file: Lstat: file does not exist\nIs there a repository at the following location?",
            stdout: "",
            command:
              "restic -r sftp://backup@nas.local:2222//srv/restic cat config",
            hint: "Press Init repo",
          },
        },
      },
    };
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: apiWith(async () => {
        throw failure;
      }) as never,
    });
    rendered.renderTab("sftp-snap", { isVisible: true });
    await screen.findByText("Office NAS");
    fireEvent.click(screen.getByText(locales.targets.test));
    expect(
      await screen.findByText(
        "There is no restic repository at the target path yet",
      ),
    ).toBeTruthy();
    const box = screen.getByTestId("error-box");
    expect(box.textContent).toContain(
      "Is there a repository at the following location?",
    );
    expect(box.textContent).toContain("restic exit code: 10");
    expect(box.textContent).toContain("Press Init repo");
    expect(box.textContent).not.toMatch(/something went wrong/i);
  });

  it("shows the repository details when Test connection works", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: apiWith(async () => ({
        data: {
          ok: true,
          repoUrl: TARGET.repoUrl,
          resticVersion: "0.17.3",
          repositoryId: "5f1e3c0b",
        },
      })) as never,
    });
    rendered.renderTab("sftp-snap", { isVisible: true });
    await screen.findByText("Office NAS");
    fireEvent.click(screen.getByText(locales.targets.test));
    const outcome = await screen.findByTestId("target-outcome");
    expect(outcome.textContent).toContain(locales.targets.testOk);
    expect(outcome.textContent).toContain("0.17.3");
  });

  it("has no 'Run restic from' field and no saved-host-key login on the target form", async () => {
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: apiWith(async () => ({ data: {} })) as never,
    });
    rendered.renderTab("sftp-snap", { isVisible: true });
    await screen.findByText("Office NAS");
    fireEvent.click(screen.getByText(locales.targets.add));
    expect(await screen.findByText(locales.targets.termixHost)).toBeTruthy();
    expect(screen.queryByText("Run restic from")).toBeNull();
    expect(screen.queryByText("Use a saved Termix host's key")).toBeNull();
    expect(JSON.stringify(locales)).not.toContain("Run restic from");
  });

  it("restores into a disk-backed folder by default and warns about /tmp and /", async () => {
    const snapshot = {
      id: "a".repeat(64),
      short_id: "aaaaaaaa",
    };
    const api = apiWith(async () => ({ data: {} }), {
      "/jobs": { jobs: [JOB] },
      "/targets/t1/snapshots": {
        snapshots: [
          {
            id: snapshot.id,
            shortId: "aaaaaaaa",
            time: "2026-12-01T00:00:00Z",
            hostname: "web",
            username: "root",
            paths: ["/etc"],
            tags: ["sftp-snap"],
          },
        ],
      },
      "/targets/t1/ls": { dir: "/", entries: [], truncated: false },
    });
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api as never,
    });
    rendered.renderTab("sftp-snap", { isVisible: true });
    await screen.findByText("Office NAS");
    fireEvent.click(screen.getByText(locales.views.snapshots));
    fireEvent.click(await screen.findByText(locales.snapshots.load));
    fireEvent.click(await screen.findByText("aaaaaaaa"));
    const dir = (await screen.findByDisplayValue(
      "/var/tmp/sftp-snap-restore",
    )) as HTMLInputElement;
    expect(screen.queryByTestId("restore-dir-warning")).toBeNull();
    fireEvent.change(dir, { target: { value: "/tmp/restore" } });
    expect(
      (await screen.findByTestId("restore-dir-warning")).textContent,
    ).toMatch(/disk quota exceeded/);
    fireEvent.click(screen.getByText(locales.snapshots.restoreInPlace));
    expect(screen.getByDisplayValue("/")).toBeTruthy();
    expect(screen.getByTestId("restore-dir-warning").textContent).toMatch(
      /original path/,
    );
    // Browsing ran without naming a separate "run from" host.
    const lsCall = (api.get.mock.calls as unknown as unknown[][]).find(
      (c) => c[0] === "/targets/t1/ls",
    );
    expect(lsCall).toBeTruthy();
    expect(lsCall?.[1]).not.toHaveProperty("hostId");
  });

  it("shows backup progress instead of raw restic JSON, and never asks the host on its own", async () => {
    const api = apiWith(async () => ({ data: {} }), {
      "/jobs": { jobs: [JOB] },
      "/runs": { runs: [RUNNING] },
      "/runs/r1": { run: RUNNING },
    });
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: api as never,
    });
    rendered.renderTab("sftp-snap", { isVisible: true });
    await screen.findByText("Office NAS");
    fireEvent.click(screen.getByText(locales.views.runs, { exact: false }));
    fireEvent.click(await screen.findByText(/etc/, { selector: "*" }));
    const progress = await screen.findByTestId("run-progress");
    expect(progress.textContent).toContain("42.0%");
    expect(progress.textContent).toContain("420 of 1,000 files");
    expect(progress.textContent).toContain("about 1m 40s left");
    expect(progress.textContent).toContain("/etc/ssl/certs/ca.pem");
    const detail = screen.getByTestId("run-detail");
    expect(detail.textContent).toContain("using parent snapshot 1234abcd");
    expect(detail.textContent).not.toContain("message_type");
    expect(detail.textContent).toContain(RUNNING.command);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("shows a copyable folder setup command for the typed repository path", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    rendered = await renderWithApp(plugin, {
      manifest,
      locales,
      api: apiWith(async () => ({ data: {} })) as never,
    });
    rendered.renderTab("sftp-snap", { isVisible: true });
    await screen.findByText("Office NAS");
    fireEvent.click(screen.getByText(locales.targets.add));
    expect(
      await screen.findByText(locales.targets.folderHelper.title),
    ).toBeTruthy();
    expect(screen.getByText(locales.targets.folderHelper.note)).toBeTruthy();
    const command = () =>
      screen.getByTestId("target-folder-command").textContent;
    expect(command()).toBe(
      'sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 /srv/restic',
    );
    fireEvent.change(screen.getByDisplayValue("/srv/restic"), {
      target: { value: "/srv/my backups" },
    });
    expect(command()).toBe(
      'sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 \'/srv/my backups\'',
    );
    fireEvent.change(screen.getByDisplayValue("/srv/my backups"), {
      target: { value: "" },
    });
    expect(command()).toMatch(/ \/srv\/restic$/);
    fireEvent.click(
      screen.getByRole("button", { name: locales.targets.folderHelper.copy }),
    );
    expect(writeText).toHaveBeenCalledWith(
      'sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 /srv/restic',
    );
    expect(
      await screen.findByText(locales.targets.folderHelper.copied),
    ).toBeTruthy();
  });
});
