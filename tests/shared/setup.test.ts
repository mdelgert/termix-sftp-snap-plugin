import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_REPO_PATH,
  shellWord,
  targetFolderCommand,
} from "../../src/shared/setup.js";

const PREFIX = 'sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 ';

/** What sh makes of a quoted word: the original text, or the test fails. */
function shRead(word: string): string {
  return execFileSync("sh", ["-c", `printf '%s' ${word}`]).toString();
}

describe("targetFolderCommand", () => {
  it("uses /srv/restic when the path is blank", () => {
    expect(DEFAULT_REPO_PATH).toBe("/srv/restic");
    expect(targetFolderCommand("")).toBe(`${PREFIX}/srv/restic`);
    expect(targetFolderCommand("   ")).toBe(`${PREFIX}/srv/restic`);
  });

  it("leaves a plain path unquoted and trims it", () => {
    expect(targetFolderCommand("/srv/restic")).toBe(
      'sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 /srv/restic',
    );
    expect(targetFolderCommand(" /data/backups/web-01 ")).toBe(
      `${PREFIX}/data/backups/web-01`,
    );
    expect(targetFolderCommand("restic")).toBe(`${PREFIX}restic`);
  });

  it("single quotes a path with spaces", () => {
    expect(targetFolderCommand("/srv/my backups")).toBe(
      `${PREFIX}'/srv/my backups'`,
    );
  });

  it("escapes single quotes inside the path", () => {
    expect(targetFolderCommand("/srv/bob's repo")).toBe(
      `${PREFIX}'/srv/bob'\\''s repo'`,
    );
  });

  it("keeps $, backticks, ; and globs from doing anything", () => {
    const nasty = '/srv/$(rm -rf ~)/`id`;x*?"[a]&|<>\\';
    const command = targetFolderCommand(nasty);
    expect(command.startsWith(`${PREFIX}'`)).toBe(true);
    expect(shRead(command.slice(PREFIX.length))).toBe(nasty);
  });

  it("puts -- before a path that looks like an option", () => {
    expect(targetFolderCommand("-m777")).toBe(`${PREFIX}-- -m777`);
  });
});

describe("shellWord", () => {
  it.each([
    "/srv/restic",
    "/srv/my backups",
    "it's",
    "a'b'c",
    "$HOME",
    "tab\there",
    "new\nline",
    "~/restic",
    "",
  ])("round-trips %j through sh", (value) => {
    expect(shRead(shellWord(value))).toBe(value);
  });
});
