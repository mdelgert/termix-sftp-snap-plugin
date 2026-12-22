import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RESTIC_MISSING_MARK, toBase64 } from "../../src/shared/errors.js";
import {
  LS_MAX_ENTRIES,
  REMOTE_SHELL,
  backupArgs,
  backupScript,
  catConfigScript,
  forgetArgs,
  lsScript,
  parsePoll,
  pollScript,
  q,
  restoreArgs,
  restoreScript,
  type RepoAccess,
} from "../../src/backend/scripts.js";
import {
  TEST_KEY,
  createFakeHost,
  until,
  type FakeHost,
} from "../fixtures/fake-host.js";
import { KEY_BEGIN } from "../fixtures/fake-key.js";

const PASSWORD = "s3cret-Repo-P@ss 'with quotes' $HOME";

const access = (over: Partial<RepoAccess> = {}): RepoAccess => ({
  endpoint: {
    user: "backup",
    host: "nas.example.com",
    port: 2222,
    path: "/srv/restic",
  },
  repoUrl: "sftp://backup@nas.example.com:2222//srv/restic",
  password: PASSWORD,
  privateKey: TEST_KEY,
  acceptNewHostKey: true,
  useSudo: false,
  ...over,
});

const RETENTION = {
  keepLast: 3,
  keepDaily: 7,
  keepWeekly: 0,
  keepMonthly: 0,
  prune: true,
};

let host: FakeHost;
beforeEach(() => {
  host = createFakeHost();
});
afterEach(() => host.dispose());

describe("quoting", () => {
  it("single quotes anything for sh", () => {
    expect(q("a'b")).toBe(`'a'\\''b'`);
    expect(q("$(rm -rf /)")).toBe(`'$(rm -rf /)'`);
    expect(() => q("a\0b")).toThrow();
  });
});

describe("secrets never reach argv or the display command", () => {
  it("sends only `sh -s` as the command; secrets travel base64 encoded on stdin", () => {
    const script = catConfigScript(access());
    expect(REMOTE_SHELL).toBe("sh -s");
    expect(script.script).not.toContain(PASSWORD);
    expect(script.script).not.toContain(KEY_BEGIN);
    expect(script.script).toContain(toBase64(PASSWORD));
    expect(script.display).not.toContain(PASSWORD);
    expect(script.display).not.toContain(toBase64(PASSWORD));
    expect(script.display).toContain("<password-file>");
    expect(script.display).toContain("<key-file>");
  });

  it("hands restic the password as a 0600 file, and ssh the key as a file, then removes them", async () => {
    const script = catConfigScript(access());
    host.write("placeholder", "");
    const result = await host.exec(1, REMOTE_SHELL, { stdin: script.script });
    expect(result.code).toBe(10); // no repository yet
    expect(host.file("pw_seen")).toBe(PASSWORD);
    expect(host.file("pw_mode")?.trim()).toBe("-rw-------");
    expect(host.file("key_seen")?.trim()).toBe(TEST_KEY);
    const call = host.calls()[0];
    expect(call).toContain("CALL cat [config] [--no-lock]");
    expect(call).not.toContain(PASSWORD);
    expect(call).toContain(
      "REPO=[sftp://backup@nas.example.com:2222//srv/restic]",
    );
    expect(call).toMatch(
      /OPT=\[sftp\.command=ssh .* -i \S+\/key -p 2222 -l backup nas\.example\.com -s sftp\]/,
    );
    // The temp folder is gone after the command.
    const { stdout } = await host.exec(1, 'ls -a "$HOME/.cache/sftp-snap"');
    expect(stdout).not.toMatch(/w\./);
  });

  it("uses the source host's own ssh setup when there is no key", async () => {
    const script = catConfigScript(access({ privateKey: null }));
    expect(script.script).not.toContain("/key");
    await host.exec(1, REMOTE_SHELL, { stdin: script.script });
    expect(host.calls()[0]).not.toContain(" -i ");
  });
});

describe("restic's exit code and stderr come back unchanged", () => {
  it("passes restic's stderr and exit code through", async () => {
    host.write("fail_snapshots", "Fatal: wrong password or no key found\n");
    host.write("fail_snapshots_code", "12");
    const result = await host.exec(1, REMOTE_SHELL, {
      stdin: catConfigScript(access()).script.replace(
        "'cat' 'config' '--no-lock'",
        "'snapshots'",
      ),
    });
    expect(result.code).toBe(12);
    expect(result.stderr).toBe("Fatal: wrong password or no key found\n");
  });

  it("marks a missing restic with exit 127", async () => {
    const bare = createFakeHost({ withRestic: false });
    try {
      const result = await bare.exec(1, REMOTE_SHELL, {
        stdin: catConfigScript(access()).script,
      });
      expect(result.code).toBe(127);
      expect(result.stderr).toContain(RESTIC_MISSING_MARK);
    } finally {
      bare.dispose();
    }
  });
});

describe("ls never dumps a recursive tree", () => {
  it("asks restic for one folder without --recursive", () => {
    const script = lsScript(access(), "abcdef12", "/etc");
    expect(script.display).toContain("ls --json --no-lock abcdef12 /etc");
    expect(script.script).not.toContain("--recursive");
    expect(script.script).toContain(`head -n ${LS_MAX_ENTRIES + 1}`);
  });

  it("cuts the output on the host and keeps restic's exit code", async () => {
    const lines = Array.from({ length: LS_MAX_ENTRIES + 50 }, (_, i) =>
      JSON.stringify({
        name: `f${i}`,
        type: "file",
        path: `/big/f${i}`,
        message_type: "node",
      }),
    );
    host.write("ls.jsonl", `${lines.join("\n")}\n`);
    const result = await host.exec(1, REMOTE_SHELL, {
      stdin: lsScript(access(), "abcdef12", "/big").script,
      maxOutputBytes: 4 * 1024 * 1024,
    });
    expect(result.stdout.trim().split("\n")).toHaveLength(LS_MAX_ENTRIES + 1);
  });

  it("refuses an odd snapshot id", () => {
    expect(() => lsScript(access(), "abc; rm -rf /", "/")).toThrow();
  });
});

describe("restic arguments", () => {
  it("builds backup args with tags, excludes and a -- before paths", () => {
    expect(
      backupArgs({
        runId: "r",
        jobTag: "job-1",
        paths: ["/etc", "/-odd"],
        excludes: ["*.tmp"],
        autoInit: false,
        retention: RETENTION,
      }),
    ).toEqual([
      "backup",
      "--json",
      "--tag",
      "sftp-snap",
      "--tag",
      "job-1",
      "--exclude",
      "*.tmp",
      "--",
      "/etc",
      "/-odd",
    ]);
  });

  it("builds forget args, or none when nothing is kept", () => {
    expect(forgetArgs("job-1", RETENTION)).toEqual([
      "forget",
      "--tag",
      "job-1",
      "--keep-last",
      "3",
      "--keep-daily",
      "7",
      "--prune",
    ]);
    expect(
      forgetArgs("job-1", { ...RETENTION, keepLast: 0, keepDaily: 0 }),
    ).toBeNull();
    expect(forgetArgs("job-1", { ...RETENTION, prune: false })).not.toContain(
      "--prune",
    );
  });

  it("builds restore args and leaves --overwrite out for restic's default", () => {
    const base = {
      runId: "r",
      snapshotId: "abcdef12",
      target: "/tmp/r",
      includes: ["/etc/hosts"],
    };
    expect(restoreArgs({ ...base, overwrite: "always" })).toEqual([
      "restore",
      "abcdef12",
      "--target",
      "/tmp/r",
      "--include",
      "/etc/hosts",
    ]);
    expect(restoreArgs({ ...base, overwrite: "if-newer" })).toContain(
      "--overwrite",
    );
    expect(() =>
      restoreArgs({ ...base, snapshotId: "$(x)", overwrite: "never" }),
    ).toThrow();
  });
});

describe("detached runs", () => {
  async function waitDone(runId: string) {
    let poll = parsePoll("");
    await until(async () => {
      const r = await host.exec(1, REMOTE_SHELL, { stdin: pollScript(runId) });
      poll = parsePoll(r.stdout);
      return poll.state === "done";
    });
    return poll;
  }

  it("runs init when needed, backs up, forgets, and removes the secrets", async () => {
    const runId = "11111111-2222-3333-4444-555555555555";
    const script = backupScript(access(), {
      runId,
      jobTag: "job-j1",
      paths: ["/etc"],
      excludes: [],
      autoInit: true,
      retention: RETENTION,
    });
    expect(script.display).toContain(
      "backup --json --tag sftp-snap --tag job-j1 -- /etc",
    );
    expect(script.display).toContain("forget --tag job-j1 --keep-last 3");
    const started = await host.exec(1, REMOTE_SHELL, { stdin: script.script });
    expect(started.code).toBe(0);
    expect(started.stdout).toMatch(/SFTPSNAP:started \d+/);
    const poll = await waitDone(runId);
    expect(poll.exitCode).toBe(0);
    expect(poll.forgetExitCode).toBe(0);
    expect(poll.init).toContain("created restic repository");
    expect(poll.out).toContain('"message_type":"summary"');
    expect(poll.forget).toContain("keep 1 snapshots");
    const calls = host.calls().map((c) => c.split(" ")[1]);
    expect(calls).toEqual(["cat", "init", "backup", "forget"]);
    const { stdout } = await host.exec(
      1,
      `ls "$HOME/.cache/sftp-snap/runs/${runId}"`,
    );
    expect(stdout.split("\n")).not.toContain("s");
    expect(host.file("pw_seen")).toBe(PASSWORD);
  });

  it("keeps restic's failure exit code and stderr, and skips forget", async () => {
    const runId = "aaaaaaaa-2222-3333-4444-555555555555";
    host.write(
      "fail_backup",
      "Fatal: unable to save snapshot: ssh command exited: exit status 255\n",
    );
    host.write("fail_backup_code", "1");
    await host.exec(1, REMOTE_SHELL, {
      stdin: backupScript(access(), {
        runId,
        jobTag: "job-j1",
        paths: ["/etc"],
        excludes: [],
        autoInit: false,
        retention: RETENTION,
      }).script,
    });
    const poll = await waitDone(runId);
    expect(poll.exitCode).toBe(1);
    expect(poll.forgetExitCode).toBeNull();
    expect(poll.err).toContain("ssh command exited: exit status 255");
  });

  it("runs a restore", async () => {
    const runId = "bbbbbbbb-2222-3333-4444-555555555555";
    const script = restoreScript(access(), {
      runId,
      snapshotId: "abcdef12",
      target: `${host.root}/restore`,
      includes: [],
      overwrite: "if-changed",
    });
    await host.exec(1, REMOTE_SHELL, { stdin: script.script });
    const poll = await waitDone(runId);
    expect(poll.exitCode).toBe(0);
    expect(poll.out).toContain("restoring snapshot abcdef12");
    expect(host.calls()[0]).toContain("[--overwrite] [if-changed]");
  });

  it("removes a finished run's folder in the same poll session", async () => {
    const runId = "dddddddd-2222-3333-4444-555555555555";
    await host.exec(1, REMOTE_SHELL, {
      stdin: restoreScript(access(), {
        runId,
        snapshotId: "abcdef12",
        target: `${host.root}/restore`,
        includes: [],
        overwrite: "if-changed",
      }).script,
    });
    const poll = await waitDone(runId);
    expect(poll.exitCode).toBe(0);
    const { code } = await host.exec(
      1,
      `test -d "$HOME/.cache/sftp-snap/runs/${runId}"`,
    );
    expect(code).not.toBe(0);
    const again = await host.exec(1, REMOTE_SHELL, {
      stdin: pollScript(runId),
    });
    expect(parsePoll(again.stdout).state).toBe("gone");
  });

  it("keeps the folder of a run it reports as lost", async () => {
    const runId = "eeeeeeee-2222-3333-4444-555555555555";
    const dir = `$HOME/.cache/sftp-snap/runs/${runId}`;
    // A pid that is not running and no done file: restic was killed.
    await host.exec(1, `mkdir -p "${dir}" && echo 999999 > "${dir}/pid"`);
    const r = await host.exec(1, REMOTE_SHELL, { stdin: pollScript(runId) });
    expect(parsePoll(r.stdout).state).toBe("lost");
    expect((await host.exec(1, `test -d "${dir}"`)).code).toBe(0);
  });

  it("reports a run whose folder is gone", async () => {
    const r = await host.exec(1, REMOTE_SHELL, {
      stdin: pollScript("cccccccc-2222-3333-4444-555555555555"),
    });
    expect(parsePoll(r.stdout).state).toBe("gone");
  });
});

describe("local repository (target's own Termix host)", () => {
  it("opens the path directly: no sftp.command, no key file", async () => {
    const local = access({
      local: true,
      repoUrl: "/srv/restic",
      privateKey: null,
    });
    const script = catConfigScript(local);
    expect(script.display).toBe(
      "restic -r '/srv/restic' --password-file <password-file> cat config --no-lock",
    );
    expect(script.script).not.toContain("sftp.command");
    expect(script.script).not.toContain("/key");
    const r = await host.exec(1, REMOTE_SHELL, { stdin: script.script });
    expect(r.code).toBe(10);
    expect(host.calls()[0]).toContain("REPO=[/srv/restic] OPT=[]");
    expect(host.file("pw_seen")).toBe(PASSWORD);
  });
});

describe("parsePoll", () => {
  it("splits state, exit codes and sections", () => {
    const poll = parsePoll(
      [
        "SFTPSNAP:state=done",
        "SFTPSNAP:rc.main=3",
        "SFTPSNAP:rc.forget=0",
        "SFTPSNAP:section=out",
        "line1",
        "SFTPSNAP:section=err",
        "warn: unreadable /var/data/unreadable.txt",
        "SFTPSNAP:section=forget",
        "",
        "SFTPSNAP:section=init",
        "SFTPSNAP:section=end",
      ].join("\n"),
    );
    expect(poll).toEqual({
      state: "done",
      exitCode: 3,
      forgetExitCode: 0,
      out: "line1",
      err: "warn: unreadable /var/data/unreadable.txt",
      forget: "",
      init: "",
    });
  });
});
