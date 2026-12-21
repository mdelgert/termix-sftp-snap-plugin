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
import { ScrollText, Square } from "lucide-react";
import type { Job, Run } from "../shared/types.js";
import { get, post, toFailure, type ApiFailure } from "./api.js";
import { ErrorBox, formatBytes, formatTime, statusTone } from "./common.js";

const POLL_MS = 5_000;

function RunDetail({ runId, onBack }: { runId: string; onBack: () => void }) {
  const { t } = useTranslation();
  const [run, setRun] = useState<Run | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);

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
          <Button size="sm" variant="destructive" onClick={cancel}>
            <Square className="size-3.5" /> {t("runs.cancel")}
          </Button>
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
              {run.stdoutTail || t("runs.noOutput")}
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
