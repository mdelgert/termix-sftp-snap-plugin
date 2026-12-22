import { describe, expect, it } from "vitest";
import {
  isDirectChild,
  normalizeDir,
  parentDir,
  isStatusLine,
  parseBackupSummary,
  parseLs,
  parseProgress,
  parseResticVersion,
  parseSnapshots,
  readableOutput,
} from "../../src/shared/restic-json.js";

const node = (
  path: string,
  type = "file",
  extra: Record<string, unknown> = {},
) =>
  JSON.stringify({
    name: path.slice(path.lastIndexOf("/") + 1),
    type,
    path,
    size: type === "file" ? 100 : 0,
    mtime: "2026-12-01T10:00:00Z",
    message_type: "node",
    struct_type: "node",
    ...extra,
  });

const SNAPSHOT_LINE = JSON.stringify({
  time: "2026-12-01T10:00:00Z",
  paths: ["/etc"],
  id: "aaaaaaaa11111111",
  short_id: "aaaaaaaa",
  message_type: "snapshot",
  struct_type: "snapshot",
});

describe("parseSnapshots", () => {
  it("reads restic's array, newest first", () => {
    const out = JSON.stringify([
      {
        time: "2026-12-01T10:00:00Z",
        id: "a".repeat(64),
        short_id: "aaaaaaaa",
        hostname: "web",
        username: "root",
        paths: ["/etc"],
        tags: ["sftp-snap"],
      },
      {
        time: "2026-12-02T10:00:00Z",
        id: "b".repeat(64),
        short_id: "bbbbbbbb",
        hostname: "web",
        paths: ["/etc", "/home"],
      },
    ]);
    const snaps = parseSnapshots(out);
    expect(snaps.map((s) => s.shortId)).toEqual(["bbbbbbbb", "aaaaaaaa"]);
    expect(snaps[1]).toMatchObject({
      hostname: "web",
      username: "root",
      tags: ["sftp-snap"],
      paths: ["/etc"],
    });
    expect(snaps[0].tags).toEqual([]);
  });

  it("skips rows without a hex id and survives a warning before the array", () => {
    const out = `warning: something\n${JSON.stringify([{ id: "not-hex" }, { id: "c".repeat(64), time: "x" }])}`;
    expect(parseSnapshots(out).map((s) => s.id)).toEqual(["c".repeat(64)]);
  });

  it("is empty for no output and throws for non-JSON", () => {
    expect(parseSnapshots("")).toEqual([]);
    expect(() => parseSnapshots("Fatal: oops")).toThrow();
  });
});

describe("paths", () => {
  it("normalizes snapshot folders", () => {
    expect(normalizeDir("")).toBe("/");
    expect(normalizeDir("/etc/")).toBe("/etc");
    expect(normalizeDir("etc//nginx/./")).toBe("/etc/nginx");
    expect(normalizeDir("/etc/../var")).toBe("/var");
    expect(normalizeDir("/../..")).toBe("/");
  });

  it("finds the parent", () => {
    expect(parentDir("/etc/nginx")).toBe("/etc");
    expect(parentDir("/etc")).toBe("/");
    expect(parentDir("/")).toBe("/");
  });

  it("knows direct children", () => {
    expect(isDirectChild("/etc", "/")).toBe(true);
    expect(isDirectChild("/etc/nginx", "/")).toBe(false);
    expect(isDirectChild("/etc/nginx", "/etc")).toBe(true);
    expect(isDirectChild("/etc/nginx/conf.d", "/etc")).toBe(false);
    expect(isDirectChild("/etc", "/etc")).toBe(false);
    expect(isDirectChild("/etcetera/x", "/etc")).toBe(false);
  });
});

describe("parseLs", () => {
  // What an old restic, or ls without a folder, prints: the whole tree.
  const recursive = [
    SNAPSHOT_LINE,
    node("/etc", "dir"),
    node("/etc/hosts"),
    node("/etc/nginx", "dir"),
    node("/etc/nginx/nginx.conf"),
    node("/etc/nginx/conf.d", "dir"),
    node("/etc/nginx/conf.d/site.conf"),
    node("/etc/localtime", "symlink"),
    node("/home", "dir"),
    node("/home/alice/.bashrc"),
  ].join("\n");

  it("keeps only the root's direct children from a recursive listing", () => {
    const result = parseLs(recursive, "/");
    expect(result.entries.map((e) => e.path)).toEqual(["/etc", "/home"]);
    expect(result.dir).toBe("/");
  });

  it("keeps only a folder's direct children, folders first then by name", () => {
    const result = parseLs(recursive, "/etc/");
    expect(result.entries.map((e) => [e.name, e.type])).toEqual([
      ["nginx", "dir"],
      ["hosts", "file"],
      ["localtime", "symlink"],
    ]);
    expect(result.entries[1]).toMatchObject({
      size: 100,
      mtime: "2026-12-01T10:00:00Z",
    });
  });

  it("reads restic's non-recursive output for a folder (the folder itself is skipped)", () => {
    const out = [
      SNAPSHOT_LINE,
      node("/etc/nginx", "dir"),
      node("/etc/nginx/nginx.conf"),
      node("/etc/nginx/conf.d", "dir"),
    ].join("\n");
    expect(parseLs(out, "/etc/nginx").entries.map((e) => e.name)).toEqual([
      "conf.d",
      "nginx.conf",
    ]);
  });

  it("reads the older struct_type-only format and skips junk and duplicates", () => {
    const old = JSON.stringify({
      name: "a",
      type: "file",
      path: "/a",
      size: 5,
      struct_type: "node",
    });
    const out = [
      "not json",
      "{broken",
      old,
      old,
      '{"message_type":"summary"}',
    ].join("\n");
    const result = parseLs(out, "/");
    expect(result.entries).toEqual([
      { name: "a", path: "/a", type: "file", size: 5, mtime: null },
    ]);
  });

  it("passes the truncated flag through", () => {
    expect(parseLs("", "/", { truncated: true }).truncated).toBe(true);
    expect(parseLs("", "/").truncated).toBe(false);
  });
});

describe("parseBackupSummary", () => {
  it("finds the summary among status lines", () => {
    const out = [
      '{"message_type":"status","percent_done":0.1}',
      '{"message_type":"summary","files_new":2,"files_changed":1,"files_unmodified":5,"data_added":2048,"total_files_processed":8,"total_bytes_processed":9000,"total_duration":3.2,"snapshot_id":"abc123abc123"}',
    ].join("\n");
    expect(parseBackupSummary(out)).toEqual({
      filesNew: 2,
      filesChanged: 1,
      filesUnmodified: 5,
      dataAdded: 2048,
      totalFilesProcessed: 8,
      totalBytesProcessed: 9000,
      totalDuration: 3.2,
      snapshotId: "abc123abc123",
    });
  });

  it("is null without a summary", () => {
    expect(
      parseBackupSummary('{"message_type":"status"}\nFatal: nope'),
    ).toBeNull();
  });
});

describe("parseResticVersion", () => {
  it("reads the version line", () => {
    expect(
      parseResticVersion("restic 0.16.4 compiled with go1.21.6 on linux/amd64"),
    ).toBe("0.16.4");
    expect(parseResticVersion("nothing")).toBeNull();
  });
});

describe("backup progress", () => {
  const status = (pct: number, extra = "") =>
    `{"message_type":"status","seconds_elapsed":10,"seconds_remaining":30,"percent_done":${pct},"total_files":100,"files_done":25,"total_bytes":1048576,"bytes_done":262144,"error_count":0,"current_files":["/etc/a","/etc/b"]${extra}}`;
  const summary =
    '{"message_type":"summary","files_new":1,"total_files_processed":100,"snapshot_id":"abc"}';

  it("reads the newest status line", () => {
    const out = [status(0.1), status(0.25), summary].join("\n");
    expect(parseProgress(out)).toEqual({
      percent: 0.25,
      secondsElapsed: 10,
      secondsRemaining: 30,
      totalFiles: 100,
      filesDone: 25,
      totalBytes: 1048576,
      bytesDone: 262144,
      errorCount: 0,
      currentFiles: ["/etc/a", "/etc/b"],
    });
  });

  it("skips a status line cut by tail and clamps odd values", () => {
    const out = [status(1.7), status(0.3).slice(0, 40)].join("\n");
    expect(parseProgress(out)?.percent).toBe(1);
    expect(parseProgress("plain text\n")).toBeNull();
    expect(
      parseProgress(
        '{"message_type":"status","percent_done":0.5,"seconds_remaining":null}',
      ),
    ).toMatchObject({ percent: 0.5, secondsRemaining: null, currentFiles: [] });
  });

  it("drops status and summary JSON from the readable output, keeping the rest", () => {
    const err =
      '{"message_type":"error","error":{"message":"permission denied"},"item":"/var/data/unreadable.txt"}';
    const out = [
      status(0.1),
      "using parent snapshot abc",
      status(0.9),
      err,
      summary,
    ].join("\n");
    expect(isStatusLine(status(0.1))).toBe(true);
    expect(isStatusLine(err)).toBe(false);
    expect(readableOutput(out)).toBe(`using parent snapshot abc\n${err}`);
  });
});
