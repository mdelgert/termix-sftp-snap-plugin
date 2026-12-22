import { describe, expect, it } from "vitest";
import {
  RESTIC_INSTALL_HINT,
  RESTIC_MISSING_MARK,
  ResticError,
  explainFailure,
  redact,
  tail,
  toBase64,
} from "../../src/shared/errors.js";

const cmd = "restic -r sftp:u@h:/r cat config";

describe("explainFailure keeps restic's own words", () => {
  it("explains a full restore folder (disk quota) and points away from /tmp", () => {
    const stderr = Array.from(
      { length: 3 },
      (_, i) =>
        `ignoring error for /etc/f${i}: open /tmp/sftp-snap-restore/etc/f${i}: disk quota exceeded`,
    ).join("\n");
    const f = explainFailure({ exitCode: 1, stderr, command: cmd });
    expect(f.code).toBe("disk_full");
    expect(f.message).toMatch(/disk quota exceeded/);
    expect(f.hint).toMatch(/\/var\/tmp\/sftp-snap-restore/);
    expect(f.stderr).toBe(stderr);
    expect(
      explainFailure({
        exitCode: 1,
        stderr: "write /data/x: no space left on device",
        command: cmd,
      }).code,
    ).toBe("disk_full");
  });

  it("names a missing restic and gives the install hint", () => {
    const f = explainFailure({
      exitCode: 127,
      stderr: `${RESTIC_MISSING_MARK}\n`,
      command: cmd,
    });
    expect(f.code).toBe("restic_missing");
    expect(f.hint).toBe(RESTIC_INSTALL_HINT);
    expect(f.exitCode).toBe(127);
  });

  it("spots a missing repository and keeps the full stderr", () => {
    const stderr =
      "Fatal: unable to open config file: Lstat: file does not exist\nIs there a repository at the following location?\nsftp:u@h:/r";
    const f = explainFailure({ exitCode: 10, stderr, command: cmd });
    expect(f.code).toBe("repo_missing");
    expect(f.stderr).toBe(stderr);
    expect(f.command).toBe(cmd);
  });

  it.each([
    ["Fatal: wrong password or no key found", 12, "wrong_password"],
    ["Fatal: wrong password or no key found", 1, "wrong_password"],
    [
      "Fatal: create repository at sftp:x failed: config file already exists",
      1,
      "repo_exists",
    ],
    [
      "unable to create lock in backend: repository is already locked by PID 1",
      11,
      "repo_locked",
    ],
    [
      "subprocess ssh: Permission denied (publickey).\nFatal: unable to open repository: ssh command exited: exit status 255",
      1,
      "ssh_failed",
    ],
    ["ssh: connect to host nas port 2222: Connection refused", 1, "ssh_failed"],
    ["Host key verification failed.", 1, "host_key"],
    ["SFTPSNAP:sudo-refused", 2, "sudo"],
  ])("%s → %s", (stderr, exitCode, code) => {
    const f = explainFailure({ exitCode, stderr, command: cmd });
    expect(f.code).toBe(code);
    expect(f.stderr).toBe(stderr);
    expect(f.exitCode).toBe(exitCode);
    expect(f.hint).toBeTruthy();
  });

  it("puts restic's first stderr line in an unknown failure, never a generic message", () => {
    const f = explainFailure({
      exitCode: 1,
      stderr: '\nFatal: invalid exclude pattern "[": syntax error in pattern\n',
      command: cmd,
    });
    expect(f.code).toBe("failed");
    expect(f.message).toBe(
      'restic failed (exit 1): Fatal: invalid exclude pattern "[": syntax error in pattern',
    );
    expect(f.message).not.toMatch(/something went wrong/i);
  });

  it("reports a timeout", () => {
    const f = explainFailure({
      exitCode: null,
      stderr: "",
      command: cmd,
      timedOut: true,
    });
    expect(f.code).toBe("timeout");
    expect(f.exitCode).toBeNull();
  });

  it("serializes with the details a UI needs", () => {
    const error = new ResticError(
      explainFailure({
        exitCode: 1,
        stderr: "Fatal: boom",
        stdout: "partial",
        command: cmd,
      }),
    );
    const json = error.toJSON();
    expect(json.error).toMatch(/Fatal: boom/);
    expect(json.details).toMatchObject({
      exitCode: 1,
      stderr: "Fatal: boom",
      stdout: "partial",
      command: cmd,
    });
    expect(error.status).toBe(502);
  });
});

describe("secret handling", () => {
  it("redacts secrets and their base64 form", () => {
    const password = "correct horse battery staple";
    const text = `pw=${password} b64=${toBase64(password)} other`;
    const out = redact(text, [password]);
    expect(out).not.toContain(password);
    expect(out).not.toContain(toBase64(password));
    expect(out).toContain("other");
  });

  it("redacts every long line of a multi-line key", () => {
    const key =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAABAQ\n-----END OPENSSH PRIVATE KEY-----";
    const out = redact("leaked: AAAAB3NzaC1yc2EAAAADAQABAAABAQ", [key]);
    expect(out).toBe("leaked: [redacted]");
  });

  it("ignores empty and tiny secrets", () => {
    expect(redact("abc", ["", null, undefined, "a"])).toBe("abc");
  });

  it("encodes UTF-8 to base64 like the host's base64 -d expects", () => {
    expect(toBase64("pässwörd")).toBe(
      Buffer.from("pässwörd", "utf8").toString("base64"),
    );
  });

  it("tails long output", () => {
    expect(tail("abcdef", 3)).toBe("…def");
    expect(tail("abc", 3)).toBe("abc");
  });
});
