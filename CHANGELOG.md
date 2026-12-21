# Changelog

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
