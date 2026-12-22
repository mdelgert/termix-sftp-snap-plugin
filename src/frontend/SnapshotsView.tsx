import { useEffect, useState } from "react";
import { useHosts, useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import {
  Button,
  DataTable,
  DataTableRow,
  EmptyState,
  FieldPair,
  LoadingState,
  PANEL,
  SelectField,
  SwitchRow,
  TextField,
} from "@termix-ssh/plugin-sdk/ui";
import {
  ArchiveRestore,
  ChevronRight,
  File,
  Folder,
  FolderUp,
  History,
  Link2,
  TriangleAlert,
} from "lucide-react";
import { normalizeDir, parentDir } from "../shared/restic-json.js";
import type {
  Job,
  LsResult,
  OverwriteMode,
  Snapshot,
  TargetView,
} from "../shared/types.js";
import {
  DEFAULT_RESTORE_DIR,
  IN_PLACE_RESTORE_DIR,
  restoreDirWarning,
} from "../shared/validate.js";
import { get, post, toFailure, type ApiFailure } from "./api.js";
import { ErrorBox, HostSelect, formatBytes, formatTime } from "./common.js";

/**
 * Where restic runs for a target's listings, as the backend picks it: the
 * job's source host, else the target's Termix host, else the source host of
 * a job that uses the target.
 */
export function runnerHostFor(
  target: TargetView | null,
  jobs: Job[],
  jobId: string,
): number | null {
  if (!target) return null;
  const job = jobs.find((j) => j.id === jobId && j.targetId === target.id);
  if (job) return job.sourceHostId;
  if (target.termixHostId) return target.termixHostId;
  return jobs.find((j) => j.targetId === target.id)?.sourceHostId ?? null;
}

function Browser({
  target,
  jobId,
  defaultHostId,
  snapshot,
  onRestoreStarted,
}: {
  target: TargetView;
  jobId: string;
  defaultHostId: string;
  snapshot: Snapshot;
  onRestoreStarted: (runId: string) => void;
}) {
  const { t } = useTranslation();
  const [dir, setDir] = useState("/");
  const [listing, setListing] = useState<LsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [restoreHost, setRestoreHost] = useState(defaultHostId);
  const [targetDir, setTargetDir] = useState(DEFAULT_RESTORE_DIR);
  const dirWarning = restoreDirWarning(targetDir);
  const [overwrite, setOverwrite] = useState<OverwriteMode>("if-changed");
  const [useSudo, setUseSudo] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const open = async (next: string) => {
    const folder = normalizeDir(next);
    setLoading(true);
    setFailure(null);
    try {
      const data = await get<LsResult>(`/targets/${target.id}/ls`, {
        snapshot: snapshot.id,
        dir: folder,
        ...(jobId ? { jobId } : {}),
      });
      setListing(data);
      setDir(folder);
    } catch (error) {
      setFailure(toFailure(error));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void open("/");
    // Only when another snapshot opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.id]);

  const toggle = (path: string) =>
    setSelected((s) =>
      s.includes(path) ? s.filter((p) => p !== path) : [...s, path],
    );

  const restore = async () => {
    setRestoring(true);
    setFailure(null);
    try {
      const data = await post<{ run: { id: string } }>(
        `/targets/${target.id}/restore`,
        {
          snapshotId: snapshot.id,
          hostId: Number(restoreHost),
          targetDir,
          includes: selected,
          overwrite,
          useSudo,
        },
      );
      onRestoreStarted(data.run.id);
    } catch (error) {
      setFailure(toFailure(error));
    } finally {
      setRestoring(false);
    }
  };

  const crumbs = dir === "/" ? [] : dir.slice(1).split("/");

  return (
    <div className="flex flex-col">
      <div
        className={`${PANEL.band} flex flex-wrap items-center gap-1 text-xs`}
      >
        <span className="font-semibold">{snapshot.shortId}</span>
        <ChevronRight className="size-3" />
        <button
          type="button"
          className="font-mono hover:underline"
          onClick={() => open("/")}
        >
          /
        </button>
        {crumbs.map((part, i) => (
          <span key={i} className="flex items-center gap-1">
            <button
              type="button"
              className="font-mono hover:underline"
              onClick={() => open(`/${crumbs.slice(0, i + 1).join("/")}`)}
            >
              {part}
            </button>
            {i < crumbs.length - 1 && <span>/</span>}
          </span>
        ))}
      </div>
      {failure && (
        <div className={PANEL.body}>
          <ErrorBox failure={failure} />
        </div>
      )}
      {loading && <LoadingState compact label={t("snapshots.loadingFolder")} />}
      {listing && !loading && (
        <>
          {listing.truncated && (
            <p className={`${PANEL.body} text-xs text-destructive`}>
              {t("snapshots.truncated")}
            </p>
          )}
          <DataTable>
            <thead>
              <tr>
                <th className="w-8" />
                <th className="text-left">{t("snapshots.name")}</th>
                <th className="text-right">{t("snapshots.size")}</th>
                <th className="text-left">{t("snapshots.modified")}</th>
              </tr>
            </thead>
            <tbody>
              {dir !== "/" && (
                <DataTableRow onClick={() => open(parentDir(dir))}>
                  <td />
                  <td className="flex items-center gap-2">
                    <FolderUp className="size-3.5" /> ..
                  </td>
                  <td />
                  <td />
                </DataTableRow>
              )}
              {listing.entries.map((entry) => (
                <DataTableRow key={entry.path}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={t("snapshots.select", { name: entry.name })}
                      checked={selected.includes(entry.path)}
                      onChange={() => toggle(entry.path)}
                    />
                  </td>
                  <td>
                    {entry.type === "dir" ? (
                      <button
                        type="button"
                        className="flex items-center gap-2 hover:underline"
                        onClick={() => open(entry.path)}
                      >
                        <Folder className="size-3.5" /> {entry.name}
                      </button>
                    ) : (
                      <span className="flex items-center gap-2">
                        {entry.type === "symlink" ? (
                          <Link2 className="size-3.5" />
                        ) : (
                          <File className="size-3.5" />
                        )}{" "}
                        {entry.name}
                      </span>
                    )}
                  </td>
                  <td className="text-right font-mono">
                    {entry.type === "dir" ? "" : formatBytes(entry.size)}
                  </td>
                  <td>{formatTime(entry.mtime)}</td>
                </DataTableRow>
              ))}
            </tbody>
          </DataTable>
          {listing.entries.length === 0 && (
            <EmptyState title={t("snapshots.emptyFolder")} />
          )}
        </>
      )}
      <div
        className={`${PANEL.body} flex flex-col gap-3 border-t border-border`}
      >
        <div className="text-xs font-semibold">
          {selected.length
            ? t("snapshots.restoreSelected", { count: selected.length })
            : t("snapshots.restoreAll")}
        </div>
        {selected.length > 0 && (
          <p className="font-mono text-[11px] text-muted-foreground">
            {selected.join("  ")}
          </p>
        )}
        <FieldPair>
          <HostSelect
            label={t("snapshots.restoreHost")}
            value={restoreHost}
            onChange={setRestoreHost}
          />
          <TextField
            label={t("snapshots.targetDir")}
            value={targetDir}
            onChange={setTargetDir}
            mono
            hint={t("snapshots.targetDirHint")}
          />
        </FieldPair>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => setTargetDir(DEFAULT_RESTORE_DIR)}
          >
            {t("snapshots.useDefaultDir")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setTargetDir(IN_PLACE_RESTORE_DIR)}
          >
            {t("snapshots.restoreInPlace")}
          </Button>
        </div>
        {dirWarning && (
          <p
            className="flex items-start gap-2 text-xs text-warning"
            data-testid="restore-dir-warning"
          >
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
            {dirWarning}
          </p>
        )}
        <SelectField<OverwriteMode>
          label={t("snapshots.overwrite")}
          value={overwrite}
          onChange={setOverwrite}
          options={[
            { value: "always", label: t("overwrite.always") },
            { value: "if-changed", label: t("overwrite.ifChanged") },
            { value: "if-newer", label: t("overwrite.ifNewer") },
            { value: "never", label: t("overwrite.never") },
          ]}
          hint={t("snapshots.overwriteHint")}
        />
        <SwitchRow
          label={t("jobs.useSudo")}
          description={t("snapshots.sudoHint")}
          checked={useSudo}
          onChange={setUseSudo}
        />
        <div>
          <Button
            size="sm"
            disabled={restoring || !restoreHost}
            onClick={restore}
          >
            <ArchiveRestore className="size-3.5" />{" "}
            {restoring ? t("common.working") : t("snapshots.restore")}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function SnapshotsView({
  targets,
  jobs,
  onRunStarted,
}: {
  targets: TargetView[];
  jobs: Job[];
  onRunStarted: (runId: string) => void;
}) {
  const { t } = useTranslation();
  const { hosts } = useHosts();
  const [targetId, setTargetId] = useState(targets[0]?.id ?? "");
  const target = targets.find((tg) => tg.id === targetId) ?? null;
  const [jobId, setJobId] = useState("");
  const runner = runnerHostFor(target, jobs, jobId);
  const runnerHost = hosts.find((h) => String(h.id) === String(runner));
  const runnerName = runnerHost
    ? runnerHost.name || runnerHost.ip
    : runner
      ? `#${runner}`
      : null;
  const [snapshots, setSnapshots] = useState<Snapshot[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [open, setOpen] = useState<Snapshot | null>(null);

  if (targets.length === 0) {
    return <EmptyState icon={History} title={t("snapshots.needTarget")} />;
  }

  const load = async () => {
    setLoading(true);
    setFailure(null);
    setOpen(null);
    try {
      const data = await get<{ snapshots: Snapshot[] }>(
        `/targets/${targetId}/snapshots`,
        jobId ? { jobId } : {},
      );
      setSnapshots(data.snapshots);
    } catch (error) {
      setFailure(toFailure(error));
      setSnapshots(null);
    } finally {
      setLoading(false);
    }
  };

  if (open && target) {
    return (
      <div className="flex flex-col">
        <div className={PANEL.band}>
          <Button size="sm" variant="ghost" onClick={() => setOpen(null)}>
            ← {t("snapshots.back")}
          </Button>
        </div>
        <Browser
          target={target}
          jobId={jobId}
          defaultHostId={runner ? String(runner) : ""}
          snapshot={open}
          onRestoreStarted={onRunStarted}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <div className={`${PANEL.body} flex flex-col gap-3`}>
        <FieldPair>
          <SelectField
            label={t("snapshots.target")}
            value={targetId}
            onChange={(v) => {
              setTargetId(v);
              setJobId("");
              setSnapshots(null);
            }}
            options={targets.map((tg) => ({ value: tg.id, label: tg.name }))}
          />
          <SelectField
            label={t("snapshots.job")}
            value={jobId}
            onChange={(v) => {
              setJobId(v);
              setSnapshots(null);
            }}
            options={[
              { value: "", label: t("snapshots.allJobs") },
              ...jobs
                .filter((j) => j.targetId === targetId)
                .map((j) => ({ value: j.id, label: j.name })),
            ]}
          />
        </FieldPair>
        <p className="text-xs text-muted-foreground" data-testid="runs-on">
          {runnerName
            ? t("snapshots.runsOn", {
                host: runnerName,
                how:
                  target?.termixHostId === runner
                    ? t("snapshots.runsOnLocal")
                    : t("snapshots.runsOnSftp"),
              })
            : t("snapshots.noRunner")}
        </p>
        <div>
          <Button size="sm" disabled={!runner || loading} onClick={load}>
            <History className="size-3.5" />{" "}
            {loading ? t("common.working") : t("snapshots.load")}
          </Button>
        </div>
        {failure && <ErrorBox failure={failure} />}
      </div>
      {snapshots && snapshots.length === 0 && (
        <EmptyState title={t("snapshots.none")} />
      )}
      {snapshots && snapshots.length > 0 && (
        <DataTable>
          <thead>
            <tr>
              <th className="text-left">{t("snapshots.id")}</th>
              <th className="text-left">{t("snapshots.time")}</th>
              <th className="text-left">{t("snapshots.host")}</th>
              <th className="text-left">{t("snapshots.paths")}</th>
              <th className="text-left">{t("snapshots.tags")}</th>
            </tr>
          </thead>
          <tbody>
            {snapshots.map((s) => (
              <DataTableRow key={s.id} onClick={() => setOpen(s)}>
                <td className="font-mono">{s.shortId}</td>
                <td>{formatTime(s.time)}</td>
                <td>{s.hostname}</td>
                <td className="font-mono">{s.paths.join(" ")}</td>
                <td>{s.tags.join(", ")}</td>
              </DataTableRow>
            ))}
          </tbody>
        </DataTable>
      )}
    </div>
  );
}
