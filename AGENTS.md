# AGENTS.md

This repo is a [Termix](https://github.com/Termix-SSH/Termix) plugin (plugin API 2). Notes for AI coding tools.

## Read first

`node_modules/@termix-ssh/plugin-sdk/PLUGIN-GUIDE.md` (matches the installed SDK). If the guide and the
SDK's `dist/*.d.ts` disagree, the types are right.

## Commands

```bash
npm test             # Vitest: tests/shared (node), tests/backend (node), tests/frontend (jsdom)
npm run typecheck
npm run build
npm run validate     # needs dist/ from build
npm run format:check
npm run pack         # sftp-snap-<version>.tmxplug
```

## Done means

`npm test`, `npm run typecheck`, `npm run build`, `npm run validate` and `npm run format:check` pass; new UI
text is in `locales/en.json`; new routes have an `@openapi` block, a test and an `authz.json` entry; user
facing changes are in `CHANGELOG.md`; manifest, package.json and the newest CHANGELOG section share a version.

## About this plugin

- What it does (1.0.0): restic backups to an SFTP target with restic's native `sftp:` backend. One tab
  (`sftp-snap`) with Targets, Jobs, Snapshots and Runs views. Id `sftp-snap`; it is not the official
  `backups` plugin and must never take that id.
- Layout: `src/shared/` pure code (repo URL + ssh command, cron, restic JSON parsing, errors/redaction,
  validation) tested in `tests/shared/`; `src/backend/` (`scripts.ts` builds every shell script, `engine.ts`
  runs them through `ctx.ssh.exec`, `store.ts` keeps targets/jobs/runs in `ctx.kv`, `routes.ts`,
  `scheduler.ts`, `operations.ts`); `src/frontend/` (one tab, a view per file).
- Secrets: repository password and pasted key in `ctx.secrets` under `target.<id>.password` / `.key`.
  The only argv ever sent is `sh -s`; scripts arrive on stdin with secrets base64 encoded, decoded into 0600
  files in a mktemp folder, passed as `--password-file` and `ssh -i`, removed by trap. Never log a script.
- restic gets `-o sftp.command="ssh ... -p PORT -l USER HOST -s sftp"` (works on any restic, unlike
  `sftp.args`), so the repo URL's host/port only name the repository; `buildSftpCommand` refuses parts with
  spaces or quotes because restic splits that string itself.
- Errors: `ResticError` carries exit code, stderr, stdout tail, command and a hint (`explainFailure`); routes
  answer every failure themselves (`sendError`) so nothing reaches Termix's generic handler or the error
  budget. Keep restic's stderr verbatim.
- `restic ls` is never recursive: one folder per call, `head -n 5001` on the host, and `parseLs` keeps only
  direct children whatever restic printed.
- Backups and restores run detached on the host (`setsid`/`nohup`) in `~/.cache/sftp-snap/runs/<runId>`;
  only `poller.ts` opens SSH to read them (20 s `poll` schedule, plus `POST /runs/:id/refresh`), one session
  per run, never two to one host at once, at most every 15 s per run. The poll script removes a finished
  run's folder in the same session. `GET /runs[/:id]` and operations read the store only: never add host
  polling to a route (ufw `limit 22/tcp` locks Termix out).
- Where restic runs: a backup on the job's source host over SFTP; a target's own commands on
  `target.termixHostId` (repository opened as a local path, `RepoAccess.local`) or a job's source host
  (`Engine.defaultHost`). There is no "run restic from" field and no saved-host-key login: `ctx.ssh.resolveHost`
  redacts `key`/`password` without `credentials:read`. 0.1.0 rows are read through `normalizeTarget`.
- The 30 s `schedule` job starts due cron jobs via `ctx.asUser(owner)` (needs `users:impersonate`). `keepAwake` keeps the process up while jobs are scheduled or runs are running.
- Tests run the real scripts in a local `sh` against a fake `restic` (`tests/fixtures/fake-host.ts`), so
  route → engine → script → restic is exercised end to end.
- Custom registry: `.github/workflows/release.yml` keeps the shared `release` job and adds `update-registry`
  (as termix-gliff-plugin does). Signing key: public half in `scripts/registry/config.json`, private half
  only in the `TERMIX_PLUGIN_SIGNING_KEY` secret. Release runs from a `dev-X.Y.Z` branch.

## Never commit secrets

No `.env`, Termix API keys, signing keys (`termix-plugin-signing.key`), SSH private keys or `.tmxplug` output.
