import { describe, expect, it } from "vitest";
import {
  buildRepoUrl,
  buildSftpCommand,
  isIpv6,
  urlHost,
  validateEndpoint,
} from "../../src/shared/repo-url.js";

const ep = (over: Partial<Parameters<typeof buildRepoUrl>[0]> = {}) => ({
  user: "backup",
  host: "nas.example.com",
  port: 22,
  path: "/srv/restic",
  ...over,
});

describe("buildRepoUrl", () => {
  it("uses the short sftp: form on port 22 with an absolute path", () => {
    expect(buildRepoUrl(ep())).toBe("sftp:backup@nas.example.com:/srv/restic");
  });

  it("keeps a relative path relative to the login's home on port 22", () => {
    expect(buildRepoUrl(ep({ path: "restic-repo" }))).toBe(
      "sftp:backup@nas.example.com:restic-repo",
    );
  });

  it("uses the sftp:// URL form with a double slash for a custom port and absolute path", () => {
    expect(buildRepoUrl(ep({ port: 2222 }))).toBe(
      "sftp://backup@nas.example.com:2222//srv/restic",
    );
  });

  it("uses a single slash for a custom port and relative path", () => {
    expect(buildRepoUrl(ep({ port: 2222, path: "repos/main" }))).toBe(
      "sftp://backup@nas.example.com:2222/repos/main",
    );
  });

  it("puts IPv6 addresses in brackets on port 22", () => {
    expect(buildRepoUrl(ep({ host: "2001:db8::10" }))).toBe(
      "sftp:backup@[2001:db8::10]:/srv/restic",
    );
  });

  it("puts IPv6 addresses in brackets with a custom port", () => {
    expect(buildRepoUrl(ep({ host: "::1", port: 2200 }))).toBe(
      "sftp://backup@[::1]:2200//srv/restic",
    );
  });

  it("does not double brackets the user already typed", () => {
    expect(buildRepoUrl(ep({ host: "[fe80::1]" }))).toBe(
      "sftp:backup@[fe80::1]:/srv/restic",
    );
  });

  it("leaves IPv4 addresses alone", () => {
    expect(buildRepoUrl(ep({ host: "192.168.1.20", port: 2022 }))).toBe(
      "sftp://backup@192.168.1.20:2022//srv/restic",
    );
  });

  it("keeps spaces and special characters in the path as restic expects", () => {
    expect(buildRepoUrl(ep({ path: "/mnt/Backup Disk/restic" }))).toBe(
      "sftp:backup@nas.example.com:/mnt/Backup Disk/restic",
    );
  });
});

describe("isIpv6 / urlHost", () => {
  it.each([
    ["::1", true],
    ["2001:db8::1", true],
    ["fe80::1%eth0", true],
    ["::ffff:192.168.1.1", true],
    ["2001:db8:0:0:0:0:0:1", true],
    ["[2001:db8::1]", true],
    ["2001:db8::1::2", false],
    ["192.168.1.1", false],
    ["nas.local", false],
    ["2001:db8:0:0:0:0:0:0:1", false],
  ])("%s is IPv6: %s", (host, expected) => {
    expect(isIpv6(host)).toBe(expected);
  });

  it("brackets only IPv6", () => {
    expect(urlHost("::1")).toBe("[::1]");
    expect(urlHost("host.example")).toBe("host.example");
  });
});

describe("validateEndpoint", () => {
  it("accepts a normal endpoint", () => {
    expect(validateEndpoint(ep())).toEqual({});
    expect(validateEndpoint(ep({ host: "2001:db8::5", port: 65535 }))).toEqual(
      {},
    );
  });

  it("refuses users and hosts that could become ssh options or shell", () => {
    const errors = validateEndpoint(
      ep({ user: "-oProxyCommand=x", host: "-oFoo" }),
    );
    expect(errors.user).toBeTruthy();
    expect(errors.host).toBeTruthy();
    expect(validateEndpoint(ep({ user: "a b" })).user).toBeTruthy();
    expect(validateEndpoint(ep({ host: "evil;rm -rf /" })).host).toBeTruthy();
  });

  it("checks the port range and path", () => {
    expect(validateEndpoint(ep({ port: 0 })).port).toBeTruthy();
    expect(validateEndpoint(ep({ port: 70000 })).port).toBeTruthy();
    expect(validateEndpoint(ep({ path: "" })).path).toBeTruthy();
    expect(validateEndpoint(ep({ path: "/a\nb" })).path).toBeTruthy();
    expect(validateEndpoint(ep({ path: " /a" })).path).toBeTruthy();
  });
});

describe("buildSftpCommand", () => {
  it("passes port, user, host, key and known_hosts as ssh options", () => {
    const cmd = buildSftpCommand(ep({ port: 2222, host: "2001:db8::1" }), {
      identityFile: "$W/key",
      knownHostsFile: "$SNAP/known_hosts",
      acceptNewHostKey: true,
    });
    expect(cmd).toBe(
      "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -o ServerAliveInterval=30 -o UserKnownHostsFile=$SNAP/known_hosts -o IdentitiesOnly=yes -i $W/key -p 2222 -l backup 2001:db8::1 -s sftp",
    );
  });

  it("uses strict host key checking when first-use trust is off, and no key for the source's own ssh", () => {
    const cmd = buildSftpCommand(ep(), {
      identityFile: null,
      knownHostsFile: null,
      acceptNewHostKey: false,
    });
    expect(cmd).toContain("StrictHostKeyChecking=yes");
    expect(cmd).not.toContain("-i ");
    expect(cmd).toContain("-p 22 -l backup nas.example.com -s sftp");
  });

  it("refuses parts restic would split wrongly", () => {
    expect(() =>
      buildSftpCommand(ep(), {
        identityFile: "/tmp/my key",
        knownHostsFile: null,
        acceptNewHostKey: true,
      }),
    ).toThrow();
  });
});
