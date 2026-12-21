import { useCallback, useEffect, useState } from "react";
import { HardDriveUpload } from "lucide-react";
import {
  useTranslation,
  type TabProps,
  type TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import {
  LoadingState,
  PanelFrame,
  PanelShell,
  RefreshButton,
  TabStrip,
} from "@termix-ssh/plugin-sdk/ui";
import type { Job, Run, TargetView } from "../shared/types.js";
import { get, setApi, toFailure, type ApiFailure } from "./api.js";
import { ErrorBox } from "./common.js";
import { JobsView } from "./JobsView.js";
import { RunsView } from "./RunsView.js";
import { SnapshotsView } from "./SnapshotsView.js";
import { TargetsView } from "./TargetsView.js";

export const TAB_ID = "sftp-snap";

type View = "targets" | "jobs" | "snapshots" | "runs";

export function SftpSnapTab({ isVisible }: TabProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<View>("targets");
  const [targets, setTargets] = useState<TargetView[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [openRunId, setOpenRunId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [tg, jb, rn] = await Promise.all([
        get<{ targets: TargetView[] }>("/targets"),
        get<{ jobs: Job[] }>("/jobs"),
        get<{ runs: Run[] }>("/runs"),
      ]);
      setTargets(tg.targets ?? []);
      setJobs(jb.jobs ?? []);
      setRuns(rn.runs ?? []);
      setFailure(null);
    } catch (error) {
      setFailure(toFailure(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isVisible) void load();
  }, [isVisible, load]);

  const showRun = (runId: string) => {
    setOpenRunId(runId);
    setView("runs");
  };

  return (
    <PanelFrame>
      <PanelShell
        icon={<HardDriveUpload className="size-4" />}
        title={t("tab.title")}
        actions={
          <RefreshButton
            onClick={() => void load()}
            loading={loading}
            label={t("common.refresh")}
          />
        }
        tabs={
          <TabStrip
            tabs={[
              {
                id: "targets",
                label: t("views.targets"),
                count: targets.length,
              },
              { id: "jobs", label: t("views.jobs"), count: jobs.length },
              { id: "snapshots", label: t("views.snapshots") },
              {
                id: "runs",
                label: t("views.runs"),
                count:
                  runs.filter((r) => r.status === "running").length ||
                  undefined,
              },
            ]}
            activeTab={view}
            onTabChange={(id) => {
              setView(id as View);
              if (id !== "runs") setOpenRunId(null);
            }}
          />
        }
      >
        {failure && <ErrorBox failure={failure} />}
        {loading && targets.length === 0 && !failure ? (
          <LoadingState label={t("common.loading")} />
        ) : (
          <>
            {view === "targets" && (
              <TargetsView targets={targets} reload={() => void load()} />
            )}
            {view === "jobs" && (
              <JobsView
                jobs={jobs}
                targets={targets}
                reload={() => void load()}
                onRunStarted={showRun}
              />
            )}
            {view === "snapshots" && (
              <SnapshotsView
                targets={targets}
                jobs={jobs}
                onRunStarted={showRun}
              />
            )}
            {view === "runs" && (
              <RunsView
                runs={runs}
                jobs={jobs}
                openRunId={openRunId}
                onOpen={setOpenRunId}
                reload={() => void load()}
              />
            )}
          </>
        )}
      </PanelShell>
    </PanelFrame>
  );
}

export function activate(app: TermixApp): void {
  setApi(app.api);
  app.onDispose?.(() => setApi(null));
  app.registerRailItem({
    id: TAB_ID,
    icon: HardDriveUpload,
    titleKey: "tab.title",
    kind: "tab",
    permission: "use",
  });
  app.registerTab(TAB_ID, SftpSnapTab, {
    icon: HardDriveUpload,
    titleKey: "tab.title",
    singleton: true,
    hostless: true,
  });
}
