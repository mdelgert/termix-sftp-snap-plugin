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
  runnerHostId: 1,
  acceptNewHostKey: true,
  createdAt: "",
  updatedAt: "",
  repoUrl: "sftp://backup@nas.local:2222//srv/restic",
  hasPassword: true,
  hasKey: true,
};

function apiWith(post: (path: string) => Promise<unknown>) {
  return {
    get: vi.fn(async (path: string) => {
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
});
