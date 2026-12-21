import { describe, expect, it } from "vitest";
import {
  checkJob,
  checkRestore,
  checkTarget,
  lines,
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

  it("needs a Termix host for termix-host auth and no key for source-default", () => {
    expect(
      checkTarget({ ...good, auth: "termix-host", privateKey: "" }).errors
        ?.termixHostId,
    ).toBeTruthy();
    expect(
      checkTarget({ ...good, auth: "source-default", privateKey: "" }).ok,
    ).toBe(true);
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
