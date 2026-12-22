/**
 * The one-line command the Target form shows for creating the repository
 * folder on the SFTP server. SFTP Snap never runs it: the user runs it on the
 * server, as the SSH user restic logs in with, so the folder belongs to that
 * user and only that user can read it (700).
 */

/** The repository path the form starts with, and the one used when blank. */
export const DEFAULT_REPO_PATH = "/srv/restic";

/** Characters that need no quoting in sh. */
const SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/;

/** A word for sh: as is when safe, else single quoted ('\'' for a quote). */
export function shellWord(value: string): string {
  if (value !== "" && SAFE.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * `sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 <path>`, with the
 * path quoted for sh. A blank path gives the default /srv/restic. A path
 * starting with "-" gets "--" first, so install can't read it as an option.
 */
export function targetFolderCommand(path: string): string {
  const folder = path.trim() || DEFAULT_REPO_PATH;
  const word = shellWord(folder);
  return `sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 ${
    folder.startsWith("-") ? "-- " : ""
  }${word}`;
}
