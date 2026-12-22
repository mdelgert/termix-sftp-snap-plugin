import { describe, expect, it } from "vitest";
import {
  DEFAULT_RESTORE_DIR,
  checkJob,
  checkRestore,
  checkTarget,
  lines,
  normalizeTarget,
  restoreDirWarning,
} from "../../src/shared/validate.js";

const KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";

describe("checkTarget", () => {
  const good = {
    name: "NAS",
    user: "backup",
    host: "nas.local",
    port: 2222,
    path: "/srv/restic",
    auth: "key",
    password: "a long password",
    privateKey: KEY,
  };

  it("accepts a key target", () => {
    const r = checkTarget(good);
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({ port: 2222, acceptNewHostKey: true });
  });

  it("needs a password and key on create, not on edit", () => {
    const r = checkTarget({ ...good, password: "", privateKey: "" });
    expect(r.errors).toMatchObject({
      password: expect.any(String),
      privateKey: expect.any(String),
    });
    expect(
      checkTarget(
        { ...good, password: "", privateKey: "" },
        { hasPassword: true, hasKey: true },
      ).ok,
    ).toBe(true);
  });

  it("refuses something that is not a private key", () => {
    expect(
      checkTarget({ ...good, privateKey: "ssh-ed25519 AAAA public" }).errors
        ?.privateKey,
    ).toBeTruthy();
  });

  it("refuses the removed termix-host login and needs no key for source-default", () => {
    expect(
      checkTarget({ ...good, auth: "termix-host", privateKey: "" }).errors
        ?.auth,
    ).toBeTruthy();
    expect(
      checkTarget({ ...good, auth: "source-default", privateKey: "" }).ok,
    ).toBe(true);
  });

  it("keeps an optional Termix host for the repository and drops runnerHostId", () => {
    const r = checkTarget({ ...good, termixHostId: "7", runnerHostId: 3 });
    expect(r.value?.termixHostId).toBe(7);
    expect(r.value).not.toHaveProperty("runnerHostId");
    expect(checkTarget(good).value?.termixHostId).toBeNull();
  });

  it("refuses short passwords and unknown auth", () => {
    expect(
      checkTarget({ ...good, password: "short" }).errors?.password,
    ).toBeTruthy();
    expect(checkTarget({ ...good, auth: "rest" }).errors?.auth).toBeTruthy();
  });
});

describe("checkJob", () => {
  const good = {
    name: "etc",
    targetId: "t1",
    sourceHostId: 3,
    paths: "/etc\n/home\n",
    excludes: "*.tmp",
    preset: "weekly",
    time: "03:15",
    weekday: 2,
    timezone: "America/Denver",
    retention: { keepLast: 5, keepDaily: 7 },
  };

  it("turns presets into cron and lines into lists", () => {
    const r = checkJob(good);
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({
      cron: "15 3 * * 2",
      paths: ["/etc", "/home"],
      excludes: ["*.tmp"],
      autoInit: true,
      useSudo: false,
      retention: {
        keepLast: 5,
        keepDaily: 7,
        keepWeekly: 0,
        keepMonthly: 0,
        prune: true,
      },
    });
  });

  it("checks a custom cron and the time zone", () => {
    expect(
      checkJob({ ...good, preset: "custom", cron: "61 * * * *" }).errors?.cron,
    ).toBeTruthy();
    expect(
      checkJob({ ...good, timezone: "Mars/Olympus" }).errors?.timezone,
    ).toBeTruthy();
    expect(checkJob({ ...good, preset: "none" }).value?.cron).toBe("");
  });

  it("needs absolute paths", () => {
    expect(checkJob({ ...good, paths: "etc" }).errors?.paths).toMatch(
      /absolute/,
    );
    expect(checkJob({ ...good, paths: "" }).errors?.paths).toBeTruthy();
  });
});

describe("checkRestore", () => {
  it("accepts a restore and defaults the overwrite mode", () => {
    const r = checkRestore({
      snapshotId: "abcdef12",
      hostId: 4,
      targetDir: "/tmp/r",
      includes: ["/etc/hosts"],
    });
    expect(r.value).toMatchObject({
      overwrite: "if-changed",
      includes: ["/etc/hosts"],
    });
  });

  it("refuses a bad snapshot id or a relative folder", () => {
    expect(
      checkRestore({ snapshotId: "x; rm", hostId: 4, targetDir: "/tmp" }).errors
        ?.snapshotId,
    ).toBeTruthy();
    expect(
      checkRestore({ snapshotId: "abcdef12", hostId: 4, targetDir: "tmp" })
        .errors?.targetDir,
    ).toBeTruthy();
  });

  it("splits lines", () => {
    expect(lines(" a \n\n b")).toEqual(["a", "b"]);
    expect(lines(["x", " "])).toEqual(["x"]);
  });
});

describe("normalizeTarget (0.1.0 rows)", () => {
  it("drops runnerHostId and turns termix-host auth into source-default", () => {
    const row = normalizeTarget({
      id: "t",
      auth: "termix-host",
      termixHostId: 2,
      runnerHostId: 1,
    });
    expect(row).toEqual({ id: "t", auth: "source-default", termixHostId: 2 });
  });

  it("keeps key auth and fills a missing termixHostId", () => {
    expect(normalizeTarget({ id: "t", auth: "key" })).toEqual({
      id: "t",
      auth: "key",
      termixHostId: null,
    });
  });
});

describe("restore folder", () => {
  it("defaults to a disk-backed folder, not /tmp", () => {
    expect(DEFAULT_RESTORE_DIR).toBe("/var/tmp/sftp-snap-restore");
    expect(DEFAULT_RESTORE_DIR.startsWith("/tmp")).toBe(false);
    expect(restoreDirWarning(DEFAULT_RESTORE_DIR)).toBeNull();
    expect(restoreDirWarning("/home/me/restore")).toBeNull();
  });

  it("warns about /tmp and about restoring in place", () => {
    expect(restoreDirWarning("/tmp/sftp-snap-restore")).toMatch(
      /disk quota exceeded/,
    );
    expect(restoreDirWarning(" /tmp ")).toMatch(/tmpfs/);
    expect(restoreDirWarning("/tmpfoo")).toBeNull();
    expect(restoreDirWarning("/")).toMatch(/original path/);
  });

  it("suggests the default folder in the error for a relative one", () => {
    expect(
      checkRestore({ snapshotId: "abcdef12", hostId: 1, targetDir: "r" }).errors
        ?.targetDir,
    ).toContain(DEFAULT_RESTORE_DIR);
  });
});
