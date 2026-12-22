import { useEffect, useState } from "react";
import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import {
  Button,
  EmptyState,
  InfoGrid,
  ListBadge,
  ListRow,
  PANEL,
  PanelList,
} from "@termix-ssh/plugin-sdk/ui";
import { RefreshCw, ScrollText, Square } from "lucide-react";
import { readableOutput } from "../shared/restic-json.js";
import type { BackupProgress, Job, Run } from "../shared/types.js";
import { get, post, toFailure, type ApiFailure } from "./api.js";
import {
  ErrorBox,
  formatBytes,
  formatDuration,
  formatTime,
  statusTone,
} from "./common.js";

/**
 * How often the open run is re-read. GET /runs/:id only reads the store (the
 * background poller reads the host every 20 s), so this never opens SSH.
 */
export const POLL_MS = 10_000;

/** "Check now" waits this long between presses, like the backend does. */
export const CHECK_COOLDOWN_MS = 15_000;

interface CheckAnswer {
  polled: boolean;
  run: Run;
  reason?: "finished" | "in_flight" | "cooldown";
  retryAfterMs?: number;
}

export function Progress({ progress }: { progress: BackupProgress }) {
  const { t } = useTranslation();
  const pct = Math.round(progress.percent * 1000) / 10;
  return (
    <div className="flex flex-col gap-1.5" data-testid="run-progress">
      <div className="flex items-center justify-between text-xs">
        <span className="font-semibold">{t("runs.progress")}</span>
        <span className="font-mono">{pct.toFixed(1)}%</span>
      </div>
      <div className="h-2 w-full overflow-hidden bg-muted">
        <div
          className="h-full bg-accent-brand transition-all"
          style={{ width: `${Math.min(100, pct)}%` }}
        />
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>
          {t("runs.filesDone", {
            done: progress.filesDone.toLocaleString(),
            total: progress.totalFiles.toLocaleString(),
          })}
        </span>
        <span>
          {t("runs.bytesDone", {
            done: formatBytes(progress.bytesDone),
            total: formatBytes(progress.totalBytes),
          })}
        </span>
        <span>
          {t("runs.elapsed", { time: formatDuration(progress.secondsElapsed) })}
        </span>
        {progress.secondsRemaining !== null && (
          <span>
            {t("runs.eta", { time: formatDuration(progress.secondsRemaining) })}
          </span>
        )}
        {progress.errorCount > 0 && (
          <span className="text-warning">
            {t("runs.errorCount", { count: progress.errorCount })}
          </span>
        )}
      </div>
      {progress.currentFiles.length > 0 && (
        <div className="truncate font-mono text-[11px] text-muted-foreground">
          {progress.currentFiles.join("  ")}
        </div>
      )}
    </div>
  );
}

function RunDetail({ runId, onBack }: { runId: string; onBack: () => void }) {
  const { t } = useTranslation();
  const [run, setRun] = useState<Run | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState(0);
  const [checkNote, setCheckNote] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const data = await get<{ run: Run }>(`/runs/${runId}`);
        if (stopped) return;
        setRun(data.run);
        setFailure(null);
        if (data.run.status === "running") timer = setTimeout(load, POLL_MS);
      } catch (error) {
        if (!stopped) setFailure(toFailure(error));
      }
    };
    void load();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [runId]);

  const checkNow = async () => {
    if (checking || Date.now() - checkedAt < CHECK_COOLDOWN_MS) return;
    setChecking(true);
    setCheckedAt(Date.now());
    setCheckNote(null);
    try {
      const data = await post<CheckAnswer>(`/runs/${runId}/refresh`);
      setRun(data.run);
      if (!data.polled && data.reason && data.reason !== "finished") {
        setCheckNote(
          t(`runs.checkSkipped.${data.reason}`, {
            seconds: Math.ceil((data.retryAfterMs ?? 0) / 1000),
          }),
        );
      }
    } catch (error) {
      setFailure(toFailure(error));
    } finally {
      setChecking(false);
    }
  };

  const cancel = async () => {
    try {
      await post(`/runs/${runId}/cancel`);
    } catch (error) {
      setFailure(toFailure(error));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={`${PANEL.band} flex items-center gap-2`}>
        <Button size="sm" variant="ghost" onClick={onBack}>
          ← {t("runs.back")}
        </Button>
        {run?.status === "running" && (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={checking}
              onClick={checkNow}
            >
              <RefreshCw className="size-3.5" />{" "}
              {checking ? t("common.working") : t("runs.checkNow")}
            </Button>
            <Button size="sm" variant="destructive" onClick={cancel}>
              <Square className="size-3.5" /> {t("runs.cancel")}
            </Button>
          </>
        )}
        {checkNote && (
          <span className="text-xs text-muted-foreground">{checkNote}</span>
        )}
      </div>
      {failure && (
        <div className={PANEL.body}>
          <ErrorBox failure={failure} />
        </div>
      )}
      {run && (
        <div
          className={`${PANEL.body} flex flex-col gap-3`}
          data-testid="run-detail"
        >
          <InfoGrid
            items={[
              { label: t("runs.kind"), value: t(`runs.kinds.${run.kind}`) },
              {
                label: t("runs.status"),
                value: (
                  <ListBadge tone={statusTone(run.status)}>
                    {run.status}
                  </ListBadge>
                ),
              },
              { label: t("runs.started"), value: formatTime(run.startedAt) },
              { label: t("runs.finished"), value: formatTime(run.finishedAt) },
              ...(run.status === "running"
                ? [
                    {
                      label: t("runs.polledAt"),
                      value: run.polledAt
                        ? formatTime(run.polledAt)
                        : t("runs.notPolledYet"),
                    },
                  ]
                : []),
              {
                label: t("runs.exitCode"),
                value: run.exitCode === null ? "—" : String(run.exitCode),
                mono: true,
              },
              ...(run.forgetExitCode !== null
                ? [
                    {
                      label: t("runs.forgetExitCode"),
                      value: String(run.forgetExitCode),
                      mono: true,
                    },
                  ]
                : []),
              ...(run.snapshotId
                ? [
                    {
                      label: t("runs.snapshot"),
                      value: run.snapshotId,
                      mono: true,
                    },
                  ]
                : []),
              ...(run.summary
                ? [
                    {
                      label: t("runs.summary"),
                      value: t("runs.summaryText", {
                        files: run.summary.totalFilesProcessed,
                        changed:
                          run.summary.filesNew + run.summary.filesChanged,
                        added: formatBytes(run.summary.dataAdded),
                        seconds: Math.round(run.summary.totalDuration),
                      }),
                    },
                  ]
                : []),
            ]}
          />
          {run.status === "running" && run.progress && (
            <Progress progress={run.progress} />
          )}
          {run.error && (
            <ErrorBox
              failure={{
                error: run.error,
                hint: run.hint,
                details: {
                  exitCode: run.exitCode,
                  stderr: run.stderrTail,
                  stdout: "",
                  command: run.command,
                  hint: run.hint,
                },
              }}
            />
          )}
          <div>
            <div className="text-xs font-semibold">{t("runs.command")}</div>
            <pre className="overflow-auto whitespace-pre-wrap border border-border p-2 font-mono text-[11px]">
              {run.command}
            </pre>
          </div>
          <div>
            <div className="text-xs font-semibold">{t("runs.stdout")}</div>
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap border border-border p-2 font-mono text-[11px]">
              {readableOutput(run.stdoutTail) || t("runs.noOutput")}
            </pre>
          </div>
          {!run.error && run.stderrTail && (
            <div>
              <div className="text-xs font-semibold">{t("errors.stderr")}</div>
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap border border-border p-2 font-mono text-[11px]">
                {run.stderrTail}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function RunsView({
  runs,
  jobs,
  openRunId,
  onOpen,
  reload,
}: {
  runs: Run[];
  jobs: Job[];
  openRunId: string | null;
  onOpen: (runId: string | null) => void;
  reload: () => void;
}) {
  const { t } = useTranslation();
  if (openRunId) {
    return (
      <RunDetail
        runId={openRunId}
        onBack={() => {
          onOpen(null);
          reload();
        }}
      />
    );
  }
  const jobName = (id: string | null) =>
    id ? (jobs.find((j) => j.id === id)?.name ?? "?") : t("runs.kinds.restore");
  return (
    <PanelList empty={<EmptyState icon={ScrollText} title={t("runs.empty")} />}>
      {runs.map((run, index) => (
        <ListRow
          key={run.id}
          stripe={index}
          title={`${t(`runs.kinds.${run.kind}`)} · ${jobName(run.jobId)}`}
          meta={`${formatTime(run.startedAt)} · ${t(`runs.triggers.${run.trigger}`)}${run.error ? ` · ${run.error}` : ""}`}
          badges={
            <ListBadge tone={statusTone(run.status)}>{run.status}</ListBadge>
          }
          onClick={() => onOpen(run.id)}
        />
      ))}
    </PanelList>
  );
}
