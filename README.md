# SFTP Snap

A proof-of-concept [Termix](https://github.com/Termix-SSH/Termix) plugin: native
[restic](https://restic.net) backups from your Termix hosts to an **SFTP** target,
driven from one simple tab.

- **SFTP only.** restic's own `sftp:` backend (`sftp:user@host:/path`, or
  `sftp://user@host:2222//path` for a custom port; IPv6 in brackets). No REST server, no
  S3, no rclone.
- **A thin wrapper around native restic.** Every button is one restic command:
  `cat config`, `init`, `backup`, `forget --prune`, `snapshots --json`, `ls --json`,
  `restore`.
- **restic's real errors.** Every failure shows restic's exit code, its stderr as it
  printed it, the command that ran, and a hint. Nothing turns into "Something went wrong".
- **Never a recursive listing.** The snapshot browser lists one folder at a time
  (`restic ls --json <snapshot> <folder>` without `--recursive`), cut at 5000 entries on
  the host itself, and keeps only that folder's direct children.

This is a separate plugin with its own id (`sftp-snap`). It is not a fix to, and does not
replace, Termix's official Backups plugin (`backups`); both can be installed side by side.

## Install (custom registry)

SFTP Snap is published to its own Termix plugin registry, not the community registry.

1. In Termix (26.11.2 or newer), open **Settings → Plugins → Registries** and add:

   ```
   https://raw.githubusercontent.com/mdelgert/termix-sftp-snap-plugin/registry/index.json
   ```

2. Open **Plugins**, find **SFTP Snap** (category Files & Transfer) and install it.
   Termix shows the capabilities it asks for (see [Capabilities](#capabilities)).
3. Open **SFTP Snap** from the sidebar rail (or the command palette).

Or install a release file by hand: download `sftp-snap-<version>.tmxplug` from
[Releases](https://github.com/mdelgert/termix-sftp-snap-plugin/releases) and use
**Plugins → Install from file**.

## What you need

- **restic on the source host** (the Termix host whose files you back up; restic runs
  there and talks to the SFTP server directly). SFTP Snap checks with `restic version`
  and, if it's missing, says so with an install hint:
  `sudo apt install restic` · `sudo dnf install restic` · `sudo pacman -S restic` ·
  `brew install restic` · or a binary from
  [restic releases](https://github.com/restic/restic/releases).
  restic 0.17+ is needed for the restore overwrite modes other than "Always overwrite".
- **`ssh`, `sh` and `base64`** on the source host (standard on Linux).
- **An SFTP login with a key** on the target. restic runs `ssh` with `BatchMode=yes`, so
  password logins and keys with a passphrase can't work.

## Setup

### Create the target folder on the SFTP server

Before **Test connection** or **Init repo**, create the repository folder on the SFTP
server, owned by the SSH user restic logs in as and readable only by it (`700`). Log in to
the SFTP server **as that user** and run:

```bash
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 /srv/restic
```

For another folder, replace `/srv/restic` with your repository path, in single quotes if
it has spaces or special characters:

```bash
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 '/srv/my backups'
```

`install -d` creates the folder (and missing parents), and `$(id -un)`/`$(id -gn)` make the
current user and group its owner. The Target form shows the same command for the path you
type, with a **Copy** button. SFTP Snap never runs `sudo` itself.

## Configure

### 1. Targets

A target is one restic repository on an SFTP server.

| Field                        | Notes                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository is on Termix host | Optional. If the SFTP server is saved in Termix, pick it: its address, port and user fill in, and Test connection, Init repo and browsing run restic **on that host**, opening the path as a local folder (restic must be installed there; its Termix login should be the SFTP user so the files belong to it). |
| User / Host / Port           | Host can be a name, IPv4 or IPv6. Port 22 gives `sftp:user@host:/path`; any other gives `sftp://user@host:PORT//path`.                                                                                                                                                                                          |
| Repository path              | Absolute (`/srv/restic`) or relative to the login's home.                                                                                                                                                                                                                                                       |
| Repository password          | restic's encryption password, stored in Termix's encrypted secrets. Lose it and the backups can't be read.                                                                                                                                                                                                      |
| How the source host logs in  | **Paste a private key** (stored in Termix's encrypted per-user secrets) or **The source host's own ssh setup** (its `~/.ssh/config`, keys and agent). Used by backups and restores, which run on a job's source host and reach the target over SFTP.                                                            |
| Trust key on first use       | `StrictHostKeyChecking=accept-new` with SFTP Snap's own `~/.cache/sftp-snap/known_hosts` on the source host. Off: the target's key must already be known there.                                                                                                                                                 |

Buttons: **Test connection** runs `restic cat config` (and reports the restic version and
repository id); **Init repo** runs `restic init`. They run on the target's Termix host when
it has one, otherwise on the source host of a job that uses the target (add the job first).

There is no "use a saved Termix host's key" login: Termix's `ctx.ssh.resolveHost` removes
every secret field (`key`, `password`, `keyPassword`, ...) from hosts it gives a plugin
unless the plugin declares the critical `credentials:read` capability, which SFTP Snap
doesn't ask for. Paste a key made for backups instead, or use the source host's ssh setup.

### 2. Jobs and schedules

A job backs up **paths** (one per line) on a **source host** to a target, with optional
**exclude patterns** (`restic --exclude`, one per line).

- **Schedule:** Daily (time), Weekly (day + time), Custom cron (5 fields:
  `minute hour day month weekday`), or only by hand. Read in the time zone shown
  (defaults to your browser's).
- **Retention:** keep last / daily / weekly / monthly. After each successful backup
  SFTP Snap runs `restic forget --tag job-<id> --keep-... --prune` (prune can be turned
  off). All zero means keep everything.
- **Create the repository on first backup:** runs `restic init` if the target has no
  repository yet.
- **Run restic with sudo:** `sudo -n restic` for paths your login can't read (needs
  passwordless sudo; the failure says so if it isn't set up).
- **Run backup now** starts it immediately.

Every snapshot is tagged `sftp-snap` and `job-<job id>`.

**Where scheduling lives:** Termix has no cron for plugins, so SFTP Snap schedules in its
own backend: a `ctx.schedule` job checks every 30 seconds for due jobs and starts them
as the job's owner (`ctx.asUser`, so their secrets and host access apply). Nothing is
written to the source host's crontab. A time missed while Termix was down runs once on
the next check. Backups and restores run **detached** on the source host (`setsid`, or
`nohup`), so they can take hours. One background job reads them every 20 seconds
(one SSH session per run, never two to the same host at once, never more often than every
15 seconds); the Runs view and operations only read what it recorded, so watching a run
opens no SSH connections. This matters on hosts that rate limit SSH, like Omarchy's
`ufw limit 22/tcp` (6 connections in 30 s). **Check now** on a running run reads it
immediately, within the same 15 second limit.

### 3. Snapshots, browse and restore

Pick a target (and optionally a job), then **List snapshots**
(`restic snapshots --json`, optionally only one job's). restic runs on the job's source
host, or the target's Termix host, or a job's source host; the view says which. Click a snapshot to browse it
folder by folder. Tick files or folders to restore only those (`--include`), or tick
nothing to restore the whole snapshot. Pick the host and folder to restore into
(`restic restore <id> --target <folder>`) and what to do with existing files
(`--overwrite always | if-changed | if-newer | never`).

### 4. Runs

Every backup and restore is listed with its status (running, success, warning, failed,
lost), restic's exit code (and `forget`'s), the snapshot id and summary, the command that
ran, and the end of restic's output and stderr. Running ones can be stopped.

### Operations and Automations

SFTP Snap declares Termix operations, so they show in **Operations Center**,
**Automations**, the CLI and the command palette:

| Action                     | What it does                                                         |
| -------------------------- | -------------------------------------------------------------------- |
| `sftp-snap.run-backup`     | Runs a job by name or id; waits for restic by default (up to 1 hour) |
| `sftp-snap.list-snapshots` | Lists a job's or a target's snapshots                                |
| `sftp-snap.restore`        | Restores a snapshot (optionally some paths) into a folder on a host  |
| `sftp-snap.list-jobs`      | Lists your jobs with their last status and next run                  |

A failed operation's error carries restic's exit code, stderr and hint.

## Manual end-to-end test

You need two machines (or containers) reachable from each other, both saved in Termix:
**source** (with restic) and **sftp** (with an SSH login for backups).

1. **Prepare the SFTP side.** On `sftp`: `sudo useradd -m backup`, then create the folder
   for that user. As [Setup](#setup) shows, run as the SSH user itself the command is
   `sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 /srv/restic`; a new `backup` user
   usually has no sudo, so run it from your admin login with the user named instead:
   `sudo install -d -o backup -g backup -m 700 /srv/restic`. Make a key pair (`ssh-keygen -t ed25519 -N '' -f sftp-snap-test`) and add
   `sftp-snap-test.pub` to `~backup/.ssh/authorized_keys`.
2. **Prepare the source.** Install restic (`sudo apt install restic`). In SFTP Snap,
   **Jobs → Add job → Check restic on this host** should say `restic X.Y.Z found`.
   (Try it on a host without restic to see the "not installed" message and hint.)
3. **Add a target.** Targets → Add target: name `test`, **Paste a private key**,
   user `backup`, host = the sftp host (try its IPv6 address or a custom port if you have
   one), path `/srv/restic`, a repository password, paste `sftp-snap-test` (the private
   key). If `sftp` is saved in Termix you can pick it under **Repository is on Termix
   host** instead of typing the address. Save. The repository line shows the restic URL.
   (Without the Termix host link, add the job from step 7 first: Test and Init run on its
   source host.)
4. **Test before init.** Press **Test connection**: it fails with
   "There is no restic repository at the target path yet", exit code 10 (or 1 on restic
   < 0.17), and restic's stderr ("Is there a repository at the following location?").
5. **Init.** Press **Init repo**: "Repository created". Press **Test connection** again:
   restic version and repository id. Press **Init repo** again: restic's "config file
   already exists".
6. **Wrong password.** Edit the target with a different password, Test connection:
   "wrong password or no key found" with restic's stderr. Put the right one back.
7. **Back up.** Jobs → Add job: target `test`, source host, paths `/etc`, exclude
   `/etc/ssl/private`, schedule Daily 02:00, keep last 3, Save, then **Run backup now**.
   The Runs view follows it to **success** with a snapshot id, files/bytes summary and the
   `forget` output. (Without sudo, unreadable files under `/etc` make it a **warning**,
   restic exit 3, which still makes the snapshot; turn on sudo to read them.)
8. **Schedule.** Set the job to Custom cron `*/2 * * * *`; within about two minutes a run
   with trigger "scheduled" appears. Set it back.
9. **Browse.** Snapshots → target `test` → List snapshots → click the snapshot → open
   `etc`, then a subfolder. Each click lists only that folder.
10. **Restore.** Tick `/etc/hostname` (or a folder), restore into the default
    `/var/tmp/sftp-snap-restore` on the source, "Overwrite if changed" → the run succeeds
    and `/var/tmp/sftp-snap-restore/etc/hostname` exists. Type a `/tmp/...` folder to see
    the tmpfs warning; **Restore in place (/)** puts files back at their original paths
    (usually needs sudo). Restore again with nothing ticked to get the whole snapshot.
11. **Errors stay real.** Stop sshd on `sftp` (or change the target's port) and run the
    backup: the run fails with "restic could not reach the target over SFTP" plus restic's
    own stderr (`ssh command exited`, `Connection refused`) and exit code.
12. **Operations.** In Operations Center, run "Run SFTP Snap backup" with the job name.

## Security notes

- The restic password and pasted keys are stored with `ctx.secrets` (encrypted, per
  user). Targets and jobs belong to the user who made them; other users can't see them.
- Secrets never go on a command line. The only command SFTP Snap runs over SSH is
  `sh -s`; the script arrives on stdin with the secrets base64 encoded, which the host
  decodes into `0600` files in a private `mktemp` folder, passed to restic as
  `--password-file` and to ssh as `-i`. They are deleted when the command ends, and as
  soon as a detached backup or restore ends. The UI and logs show `<password-file>` and
  `<key-file>` instead.
- All user values in scripts are single-quoted; users and hosts are validated so they
  can't become ssh options.

## Capabilities

| Capability           | Why                                                                  |
| -------------------- | -------------------------------------------------------------------- |
| `ui:surface`         | The SFTP Snap tab                                                    |
| `network:serve`      | Its `/plugin-api/sftp-snap/*` routes                                 |
| `hosts:read`         | Pick hosts and check the user's access to them                       |
| `ssh:connect`        | Run restic on the source host through Termix's SSH pipeline          |
| `credentials:use`    | Connect with the host's saved login; read a target Termix host's key |
| `kv:own`             | Targets, jobs and run history                                        |
| `secrets:own`        | Repository passwords and pasted keys, encrypted                      |
| `users:impersonate`  | Run scheduled backups as the job's owner (`ctx.asUser`), audited     |
| `operations:provide` | Operations Center / Automations actions                              |

## Develop

```bash
npm ci
npm test            # Vitest: shared, backend (runs the real scripts against a fake restic) and frontend
npm run typecheck
npm run build
npm run validate
npm run pack        # sftp-snap-<version>.tmxplug
```

`npx termix-plugin dev --server http://localhost:30001 --key tmx_...` installs it on a
Termix server in developer mode.

## Release and the custom registry

Releases use Termix's shared release workflow plus an `update-registry` job that
publishes `index.json` to the orphan `registry` branch, served at
`https://raw.githubusercontent.com/mdelgert/termix-sftp-snap-plugin/registry/index.json`.

```bash
git switch -c dev-0.2.0 && git push -u origin dev-0.2.0   # bump manifest, package.json, CHANGELOG first
gh workflow run release.yml --ref dev-0.2.0 -f channel=stable -f mode=release
```

The shared workflow must run from a `dev-X.Y.Z` branch (it refuses tags and `main`); a
stable release merges the dev branch into `main` and tags `vX.Y.Z`. The `.tmxplug` is
signed with the `TERMIX_PLUGIN_SIGNING_KEY` repository secret; the public half is in
`scripts/registry/config.json`. Changing the key breaks updates for everyone who installed
from this registry.

## License

Apache-2.0
