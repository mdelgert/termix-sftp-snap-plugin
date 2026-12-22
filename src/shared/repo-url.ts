/**
 * restic's native sftp backend: repository URLs and the ssh command restic
 * starts. Pure functions, no Termix imports.
 *
 * restic accepts two forms (restic manual, "Preparing a new repository", SFTP):
 *   sftp:user@host:/srv/repo         port 22, absolute path
 *   sftp:user@host:repo              port 22, relative to the login's home
 *   sftp://user@host:2222//srv/repo  custom port, absolute path
 *   sftp://user@host:2222/repo       custom port, relative path
 * IPv6 addresses go in brackets in both forms.
 */

export interface SftpEndpoint {
  user: string;
  host: string;
  port: number;
  path: string;
}

const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const HOSTNAME_RE =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;
const IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** True for an IPv6 literal (with or without brackets, optional %zone). */
export function isIpv6(host: string): boolean {
  const bare = stripBrackets(host);
  if (!bare.includes(":")) return false;
  const [addr, zone] = bare.split("%", 2);
  if (zone !== undefined && !/^[A-Za-z0-9._-]+$/.test(zone)) return false;
  if (!/^[0-9A-Fa-f:.]+$/.test(addr)) return false;
  const doubleColons = addr.split("::").length - 1;
  if (doubleColons > 1) return false;
  const groups = addr.split(":").filter((g) => g !== "");
  const last = groups[groups.length - 1] ?? "";
  const hasV4Tail = IPV4_RE.test(last);
  const hexGroups = hasV4Tail ? groups.slice(0, -1) : groups;
  if (!hexGroups.every((g) => /^[0-9A-Fa-f]{1,4}$/.test(g))) return false;
  const count = hexGroups.length + (hasV4Tail ? 2 : 0);
  return doubleColons === 1 ? count < 8 : count === 8;
}

export function stripBrackets(host: string): string {
  const trimmed = host.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1)
    : trimmed;
}

/** The host as it goes in a URL: IPv6 in brackets, everything else as is. */
export function urlHost(host: string): string {
  const bare = stripBrackets(host);
  return isIpv6(bare) ? `[${bare}]` : bare;
}

/** Field name to message, empty when the endpoint is usable. */
export function validateEndpoint(
  endpoint: Partial<SftpEndpoint>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  const user = String(endpoint.user ?? "").trim();
  const host = stripBrackets(String(endpoint.host ?? ""));
  const port = Number(endpoint.port);
  const path = String(endpoint.path ?? "");
  if (!USER_RE.test(user)) {
    errors.user = "Use letters, digits, dots, dashes and underscores only";
  }
  if (!host) {
    errors.host = "Enter the target host";
  } else if (
    !(IPV4_RE.test(host) || isIpv6(host) || HOSTNAME_RE.test(host)) ||
    host.startsWith("-")
  ) {
    errors.host = "Enter a host name, IPv4 or IPv6 address";
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.port = "Port must be 1 to 65535";
  }
  if (!path.trim()) {
    errors.path = "Enter the repository path on the target";
  } else if (/[\0\r\n]/.test(path)) {
    errors.path = "The path can't hold line breaks";
  } else if (path.trim() !== path) {
    errors.path = "Remove spaces at the start or end";
  }
  return errors;
}

/** restic's repository string for an SFTP target. */
export function buildRepoUrl(endpoint: SftpEndpoint): string {
  const host = urlHost(endpoint.host);
  const user = endpoint.user.trim();
  const path = endpoint.path;
  if (endpoint.port === 22) {
    return `sftp:${user}@${host}:${path}`;
  }
  // The URL form puts one "/" after the port; an absolute path brings its
  // own, giving restic's "//srv/repo".
  return `sftp://${user}@${host}:${endpoint.port}/${path}`;
}

export interface SshCommandOptions {
  /** Path of the private key file on the source host, or null for ssh's defaults. */
  identityFile: string | null;
  /** Path of SFTP Snap's own known_hosts file, or null for ssh's default. */
  knownHostsFile: string | null;
  acceptNewHostKey: boolean;
  connectTimeoutSec?: number;
}

/**
 * The ssh command restic runs for its sftp backend (`-o sftp.command=...`).
 * restic splits this string on spaces itself, so every part is checked to
 * hold no spaces or quotes: user and host are validated, and the file paths
 * are SFTP Snap's own (mktemp under the login's home).
 */
export function buildSftpCommand(
  endpoint: SftpEndpoint,
  options: SshCommandOptions,
): string {
  const parts = [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    `StrictHostKeyChecking=${options.acceptNewHostKey ? "accept-new" : "yes"}`,
    "-o",
    `ConnectTimeout=${options.connectTimeoutSec ?? 20}`,
    "-o",
    "ServerAliveInterval=30",
  ];
  if (options.knownHostsFile) {
    parts.push("-o", `UserKnownHostsFile=${options.knownHostsFile}`);
  }
  if (options.identityFile) {
    parts.push("-o", "IdentitiesOnly=yes", "-i", options.identityFile);
  }
  parts.push(
    "-p",
    String(endpoint.port),
    "-l",
    endpoint.user.trim(),
    stripBrackets(endpoint.host),
    "-s",
    "sftp",
  );
  for (const part of parts) {
    if (/[\s'"\\]/.test(part.replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, ""))) {
      throw new Error(`Can't put "${part}" in the ssh command`);
    }
  }
  return parts.join(" ");
}
