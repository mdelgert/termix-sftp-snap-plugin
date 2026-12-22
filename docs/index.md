# SFTP Snap

SFTP Snap backs up folders on your Termix hosts to an SFTP server with restic's native
`sftp:` backend, and lets you browse and restore the snapshots, all from one tab. It is a
thin wrapper around restic: each button is one restic command, and any failure shows
restic's own exit code and error output.

## Turn it on

Add the custom registry
`https://raw.githubusercontent.com/mdelgert/termix-sftp-snap-plugin/registry/index.json`
under Settings → Plugins → Registries, install **SFTP Snap**, then open it from the
sidebar. restic must be installed on each host you back up.

## Use it

1. **Targets:** add the SFTP server (user, host, port, path, or pick it if it's a saved
   Termix host), the repository password and how the source host logs in (a pasted key
   or its own ssh setup). Press **Test connection** (`restic cat config`) and **Init
   repo** (`restic init`): they run on the target's Termix host, or on a job's source host.
2. **Jobs:** pick a target, the host and paths to back up, excludes, a schedule (daily,
   weekly or custom cron) and how many snapshots to keep (`restic forget --prune`).
   **Run backup now** starts one at once.
3. **Snapshots:** list them, open one, browse folder by folder, tick paths and restore
   them (or everything) into a folder on any host (default `/var/tmp/sftp-snap-restore`)
   or in place.
4. **Runs:** every backup and restore with its status, restic's output and errors.

Schedules run in the SFTP Snap backend inside Termix (checked every 30 seconds), not in
the host's crontab. Backups and restores run detached on the host and are read every 20
seconds by one background job, so long runs are fine and watching them opens no SSH
connections.

The actions `sftp-snap.run-backup`, `sftp-snap.list-snapshots`, `sftp-snap.restore` and
`sftp-snap.list-jobs` are available in Operations Center and Automations.

See the [README](https://github.com/mdelgert/termix-sftp-snap-plugin#readme) for every
field, the security notes and a step-by-step test.
