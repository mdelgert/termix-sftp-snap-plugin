# Changelog

## 1.0.1

### Changed

- The SSH key field's placeholder now reads "Paste your OpenSSH private key here" instead of showing a key header.
- Test fixtures no longer contain anything that looks like a real private key or a system credential file path, so automated secret scanners don't flag the source. No behaviour changes.

## 1.0.0

### Added

- "Create target folder on server" in the Target form: the one-line `sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 700 <path>` for the repository path you type (default `/srv/restic`, quoted for the shell when needed) with a Copy button, to run on the SFTP server as the SSH user before Test connection or Init repo. SFTP Snap never runs sudo itself.
- README Setup section with the same command.

### Changed

- First stable release; no other changes from 0.1.1.

## 0.1.1

### Fixed

- Watching a run no longer opens SSH connections: the Runs view and operations read the stored run, and one background poller reads the host every 20 seconds, never two sessions to one host at once and at most once per 15 seconds per run. 0.1.0 could open about 16 connections a minute and trip `ufw limit 22/tcp` (`connect ECONNREFUSED ...:22`). A finished run's folder is now removed in the same session, and a run that ends just as it is polled is reported as finished instead of "lost".
- Removed "Use a saved Termix host's key": Termix removes keys and passwords from hosts it gives a plugin without the critical `credentials:read` capability, so it always failed with "has no private key SFTP Snap can use". Existing targets with it switch to the source host's own ssh setup.
- Restores default to `/var/tmp/sftp-snap-restore` instead of `/tmp`, which is often a small tmpfs (`disk quota exceeded`). `disk quota exceeded` and `no space left on device` now get their own message and hint.

### Changed

- The target form has no "Run restic from" host. Pick the Termix host the repository is on (optional): Test connection, Init repo and browsing then run restic there against the local path; otherwise they run on a job's source host.
- The Snapshots view picks where restic runs from the job or target, and says which.

### Added

- Backup progress in the Runs view (percent, files and bytes done, time left, current file) instead of restic's raw JSON status lines; the raw stderr and command stay visible.
- "Check now" for a running run, held to the same 15 second limit.
- "Restore in place (/)" and a warning for `/tmp` and `/` restore folders.

## 0.1.0

### Added

- SFTP targets for restic's native `sftp:` backend, with custom ports and IPv6, logging in with a pasted key, a saved Termix host's key or the source host's own ssh setup
- Repository password and SSH key kept in Termix's encrypted secrets and handed to restic as private temporary files, never on a command line
- Test connection (`restic cat config`) and Init repo (`restic init`)
- Backup jobs: source host, paths, excludes, daily, weekly or custom cron schedules, retention with `restic forget --prune`, sudo and create-on-first-backup options
- Run backup now; backups and restores run detached on the source host and are polled, with run history and logs
- Snapshot list (`restic snapshots --json`) and a folder by folder browser (`restic ls --json` without recursion, capped at 5000 entries)
- Restore a whole snapshot or chosen paths into a folder, with restic's overwrite modes
- restic's real exit code, stderr and command on every failure, with a hint
- Operations `sftp-snap.run-backup`, `sftp-snap.list-snapshots`, `sftp-snap.restore` and `sftp-snap.list-jobs` for Automations and Operations Center
