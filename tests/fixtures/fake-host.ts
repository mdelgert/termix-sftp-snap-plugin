/**
 * A stand-in source host for tests: runs SFTP Snap's real scripts in a local
 * `sh`, with a fake `restic` first on PATH. The fake records its argv and the
 * password file it was given, and answers like restic does, so the tests run
 * the same scripts the plugin sends to a host, end to end.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FAKE_RESTIC = String.raw`#!/bin/sh
# Fake restic for SFTP Snap's tests.
S="$FAKE_STATE"
pwfile=""
sftpcmd=""
repo=""
while [ $# -gt 0 ]; do
  case "$1" in
    -r) repo="$2"; shift 2 ;;
    --password-file) pwfile="$2"; shift 2 ;;
    -o) sftpcmd="$2"; shift 2 ;;
    *) break ;;
  esac
done
cmd="$1"; [ $# -gt 0 ] && shift
{
  printf 'CALL %s' "$cmd"
  for a in "$@"; do printf ' [%s]' "$a"; done
  printf ' REPO=[%s] OPT=[%s]\n' "$repo" "$sftpcmd"
} >> "$S/calls.log"
if [ -n "$pwfile" ]; then
  cat "$pwfile" > "$S/pw_seen"
  ls -l "$pwfile" | cut -c1-10 > "$S/pw_mode"
fi
case "$sftpcmd" in
  *"-i "*) k=$(printf '%s' "$sftpcmd" | sed -n 's/.* -i \([^ ]*\) .*/\1/p'); cat "$k" > "$S/key_seen" 2>/dev/null ;;
esac
if [ -f "$S/fail_$cmd" ]; then
  cat "$S/fail_$cmd" >&2
  exit "$(cat "$S/fail_$cmd""_code" 2>/dev/null || echo 1)"
fi
case "$cmd" in
  version) echo "restic 0.17.3 compiled with go1.23.1 on linux/amd64" ;;
  cat)
    if [ -d "$S/repo" ]; then echo '{"version":2,"id":"5f1e3c0b9a8d7c6b5a4f3e2d1c0b9a8d7c6b5a4f3e2d1c0b9a8d7c6b5a4f3e2d","chunker_polynomial":"3dea"}'
    else
      echo "Fatal: unable to open config file: Lstat: file does not exist" >&2
      echo "Is there a repository at the following location?" >&2
      echo "$repo" >&2
      exit 10
    fi ;;
  init)
    if [ -d "$S/repo" ]; then echo "Fatal: create repository at $repo failed: config file already exists" >&2; exit 1; fi
    mkdir -p "$S/repo"; echo "created restic repository 5f1e3c0b9a at $repo" ;;
  snapshots) cat "$S/snapshots.json" 2>/dev/null || echo "[]" ;;
  ls) cat "$S/ls.jsonl" ;;
  backup)
    echo '{"message_type":"status","seconds_elapsed":4,"seconds_remaining":4,"percent_done":0.5,"total_files":3,"files_done":1,"total_bytes":4096,"bytes_done":2048,"current_files":["/etc/hosts"]}'
    [ -f "$S/backup_sleep" ] && sleep "$(cat "$S/backup_sleep")"
    echo '{"message_type":"summary","files_new":2,"files_changed":1,"files_unmodified":0,"data_added":2048,"total_files_processed":3,"total_bytes_processed":4096,"total_duration":1.5,"snapshot_id":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}' ;;
  forget) echo "Applying Policy: keep 7 latest snapshots"; echo "keep 1 snapshots" ;;
  restore) echo "restoring snapshot $1 to $3"; echo "Summary: Restored 3 files" ;;
  *) echo "unknown command $cmd" >&2; exit 1 ;;
esac
`;

export interface FakeHost {
  root: string;
  home: string;
  state: string;
  /** What ctx.ssh.exec does on this host. */
  exec: (
    host: unknown,
    command: string,
    options?: { stdin?: string; timeoutMs?: number; maxOutputBytes?: number },
  ) => Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
    truncated: boolean;
    timedOut: boolean;
  }>;
  /** Every argv the fake ssh exec was given, to check no secret is in it. */
  commands: string[];
  /** Every stdin (script) sent. */
  stdins: string[];
  calls: () => string[];
  file: (name: string) => string | null;
  write: (name: string, text: string) => void;
  dispose: () => void;
}

export function createFakeHost(
  options: { withRestic?: boolean } = {},
): FakeHost {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sftp-snap-test-"));
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  fs.mkdirSync(home);
  fs.mkdirSync(state);
  fs.mkdirSync(bin);
  if (options.withRestic !== false) {
    fs.writeFileSync(path.join(bin, "restic"), FAKE_RESTIC, { mode: 0o755 });
  }
  const commands: string[] = [];
  const stdins: string[] = [];
  const exec: FakeHost["exec"] = (_host, command, opts = {}) => {
    commands.push(command);
    stdins.push(opts.stdin ?? "");
    const max = opts.maxOutputBytes ?? 256 * 1024;
    return new Promise((resolve) => {
      const child = spawn("/bin/sh", ["-c", command], {
        env: {
          HOME: home,
          PATH: `${bin}:/usr/bin:/bin`,
          FAKE_STATE: state,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let truncated = false;
      child.stdout.on("data", (d: Buffer) => {
        if (stdout.length + d.length > max) truncated = true;
        stdout = (stdout + d.toString()).slice(0, max);
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr = (stderr + d.toString()).slice(0, max);
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, opts.timeoutMs ?? 30_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          stdout,
          stderr,
          code: timedOut ? null : code,
          truncated,
          timedOut,
        });
      });
      child.stdin.end(opts.stdin ?? "");
    });
  };
  return {
    root,
    home,
    state,
    exec,
    commands,
    stdins,
    calls: () => {
      const file = path.join(state, "calls.log");
      return fs.existsSync(file)
        ? fs.readFileSync(file, "utf8").trim().split("\n")
        : [];
    },
    file: (name) => {
      const file = path.join(state, name);
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    },
    write: (name, text) => fs.writeFileSync(path.join(state, name), text),
    dispose: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** Waits until `check` is true, polling every 50 ms. */
export async function until(
  check: () => boolean | Promise<boolean>,
  ms = 10_000,
): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out waiting");
}

export const TEST_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACBVeryS3cretTestKeyMaterialNotARealKeyAtAll00000000000000AAA
-----END OPENSSH PRIVATE KEY-----`;
