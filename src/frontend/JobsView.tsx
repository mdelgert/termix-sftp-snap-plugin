import { useState } from "react";
import { useHosts, useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import {
  Button,
  EmptyState,
  FieldPair,
  FormFooter,
  ListBadge,
  ListRow,
  ListRowAction,
  NumberField,
  PANEL,
  PanelList,
  PanelShell,
  SelectField,
  SwitchRow,
  TextAreaField,
  TextField,
} from "@termix-ssh/plugin-sdk/ui";
import { CalendarClock, Pencil, Play, Stethoscope, Trash2 } from "lucide-react";
import { cronError, cronToPreset } from "../shared/cron.js";
import type {
  Job,
  Retention,
  SchedulePreset,
  TargetView,
} from "../shared/types.js";
import { del, get, post, put, toFailure, type ApiFailure } from "./api.js";
import {
  ErrorBox,
  HostSelect,
  formatTime,
  statusTone,
  useBrowserTimeZone,
} from "./common.js";

interface Draft {
  id: string | null;
  name: string;
  targetId: string;
  sourceHostId: string;
  paths: string;
  excludes: string;
  useSudo: boolean;
  autoInit: boolean;
  enabled: boolean;
  preset: SchedulePreset;
  time: string;
  weekday: string;
  cron: string;
  timezone: string;
  retention: Retention;
}

const DEFAULT_RETENTION: Retention = {
  keepLast: 7,
  keepDaily: 14,
  keepWeekly: 8,
  keepMonthly: 12,
  prune: true,
};

function draftOf(job: Job | null, targets: TargetView[], zone: string): Draft {
  const schedule = cronToPreset(job?.cron ?? "");
  return {
    id: job?.id ?? null,
    name: job?.name ?? "",
    targetId: job?.targetId ?? targets[0]?.id ?? "",
    sourceHostId: job ? String(job.sourceHostId) : "",
    paths: job?.paths.join("\n") ?? "",
    excludes: job?.excludes.join("\n") ?? "",
    useSudo: job?.useSudo ?? false,
    autoInit: job?.autoInit ?? true,
    enabled: job?.enabled ?? true,
    preset: job
      ? job.preset === "custom"
        ? "custom"
        : schedule.preset
      : "daily",
    time: schedule.time,
    weekday: String(schedule.weekday),
    cron: job?.cron ?? "0 2 * * *",
    timezone: job?.timezone ?? zone,
    retention: job?.retention ?? DEFAULT_RETENTION,
  };
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function JobEditor({
  initial,
  targets,
  onDone,
}: {
  initial: Job | null;
  targets: TargetView[];
  onDone: (saved: boolean) => void;
}) {
  const { t } = useTranslation();
  const zone = useBrowserTimeZone();
  const [draft, setDraft] = useState<Draft>(() =>
    draftOf(initial, targets, zone),
  );
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [check, setCheck] = useState<{
    ok: boolean;
    text: string;
    failure?: ApiFailure;
  } | null>(null);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));
  const setKeep = (key: keyof Retention, value: number | boolean) =>
    setDraft((d) => ({ ...d, retention: { ...d.retention, [key]: value } }));
  const errors = failure?.errors ?? {};
  const cronProblem = draft.preset === "custom" ? cronError(draft.cron) : null;

  const save = async () => {
    setSaving(true);
    setFailure(null);
    const body = {
      name: draft.name,
      targetId: draft.targetId,
      sourceHostId: Number(draft.sourceHostId),
      paths: draft.paths,
      excludes: draft.excludes,
      useSudo: draft.useSudo,
      autoInit: draft.autoInit,
      enabled: draft.enabled,
      preset: draft.preset,
      time: draft.time,
      weekday: Number(draft.weekday),
      cron: draft.cron,
      timezone: draft.timezone,
      retention: draft.retention,
    };
    try {
      if (draft.id) await put(`/jobs/${draft.id}`, body);
      else await post("/jobs", body);
      onDone(true);
    } catch (error) {
      setFailure(toFailure(error));
    } finally {
      setSaving(false);
    }
  };

  const checkRestic = async () => {
    setCheck(null);
    try {
      const data = await get<{
        installed: boolean;
        version: string | null;
        error: ApiFailure | null;
      }>(`/hosts/${draft.sourceHostId}/restic`, {
        sudo: draft.useSudo ? "1" : "0",
      });
      setCheck(
        data.installed
          ? {
              ok: true,
              text: t("jobs.resticFound", { version: data.version ?? "?" }),
            }
          : {
              ok: false,
              text: "",
              failure: data.error ?? { error: t("jobs.resticMissing") },
            },
      );
    } catch (error) {
      setCheck({ ok: false, text: "", failure: toFailure(error) });
    }
  };

  return (
    <PanelShell
      chrome={false}
      footer={
        <FormFooter
          onCancel={() => onDone(false)}
          onSave={save}
          saving={saving}
          saveLabel={t("common.save")}
          cancelLabel={t("common.cancel")}
        />
      }
    >
      <div className={`${PANEL.body} flex flex-col gap-3`}>
        <TextField
          label={t("jobs.name")}
          value={draft.name}
          onChange={(v) => set("name", v)}
          error={errors.name}
        />
        <SelectField
          label={t("jobs.target")}
          value={draft.targetId}
          onChange={(v) => set("targetId", v)}
          options={targets.map((tg) => ({
            value: tg.id,
            label: `${tg.name} (${tg.repoUrl})`,
          }))}
          error={errors.targetId}
        />
        <HostSelect
          label={t("jobs.sourceHost")}
          value={draft.sourceHostId}
          onChange={(v) => set("sourceHostId", v)}
          hint={t("jobs.sourceHostHint")}
          error={errors.sourceHostId}
        />
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!draft.sourceHostId}
            onClick={checkRestic}
          >
            <Stethoscope className="size-3.5" /> {t("jobs.checkRestic")}
          </Button>
          {check?.ok && (
            <span className="text-xs text-accent-brand">{check.text}</span>
          )}
        </div>
        {check && !check.ok && <ErrorBox failure={check.failure ?? null} />}
        <TextAreaField
          label={t("jobs.paths")}
          value={draft.paths}
          onChange={(v) => set("paths", v)}
          rows={3}
          mono
          error={errors.paths}
          hint={t("jobs.pathsHint")}
          placeholder={"/etc\n/home"}
        />
        <TextAreaField
          label={t("jobs.excludes")}
          value={draft.excludes}
          onChange={(v) => set("excludes", v)}
          rows={2}
          mono
          hint={t("jobs.excludesHint")}
          placeholder={"*.tmp\n/home/*/.cache"}
        />
        <SelectField<SchedulePreset>
          label={t("jobs.schedule")}
          value={draft.preset}
          onChange={(v) => set("preset", v)}
          options={[
            { value: "none", label: t("jobs.preset.none") },
            { value: "daily", label: t("jobs.preset.daily") },
            { value: "weekly", label: t("jobs.preset.weekly") },
            { value: "custom", label: t("jobs.preset.custom") },
          ]}
        />
        {(draft.preset === "daily" || draft.preset === "weekly") && (
          <FieldPair>
            <TextField
              label={t("jobs.time")}
              value={draft.time}
              onChange={(v) => set("time", v)}
              placeholder="02:00"
              error={errors.time}
              mono
            />
            {draft.preset === "weekly" ? (
              <SelectField
                label={t("jobs.weekday")}
                value={draft.weekday}
                onChange={(v) => set("weekday", v)}
                options={WEEKDAYS.map((d, i) => ({
                  value: String(i),
                  label: t(`jobs.weekdays.${d}`),
                }))}
              />
            ) : (
              <span />
            )}
          </FieldPair>
        )}
        {draft.preset === "custom" && (
          <TextField
            label={t("jobs.cron")}
            value={draft.cron}
            onChange={(v) => set("cron", v)}
            mono
            error={cronProblem ?? errors.cron}
            hint={t("jobs.cronHint")}
          />
        )}
        {draft.preset !== "none" && (
          <TextField
            label={t("jobs.timezone")}
            value={draft.timezone}
            onChange={(v) => set("timezone", v)}
            error={errors.timezone}
            mono
          />
        )}
        <div className="text-xs font-semibold">{t("jobs.retention")}</div>
        <FieldPair>
          <NumberField
            label={t("jobs.keepLast")}
            value={draft.retention.keepLast}
            onChange={(v) => setKeep("keepLast", v)}
            min={0}
          />
          <NumberField
            label={t("jobs.keepDaily")}
            value={draft.retention.keepDaily}
            onChange={(v) => setKeep("keepDaily", v)}
            min={0}
          />
        </FieldPair>
        <FieldPair>
          <NumberField
            label={t("jobs.keepWeekly")}
            value={draft.retention.keepWeekly}
            onChange={(v) => setKeep("keepWeekly", v)}
            min={0}
          />
          <NumberField
            label={t("jobs.keepMonthly")}
            value={draft.retention.keepMonthly}
            onChange={(v) => setKeep("keepMonthly", v)}
            min={0}
          />
        </FieldPair>
        <SwitchRow
          label={t("jobs.prune")}
          description={t("jobs.pruneHint")}
          checked={draft.retention.prune}
          onChange={(v) => setKeep("prune", v)}
        />
        <SwitchRow
          label={t("jobs.autoInit")}
          description={t("jobs.autoInitHint")}
          checked={draft.autoInit}
          onChange={(v) => set("autoInit", v)}
        />
        <SwitchRow
          label={t("jobs.useSudo")}
          description={t("jobs.useSudoHint")}
          checked={draft.useSudo}
          onChange={(v) => set("useSudo", v)}
        />
        <SwitchRow
          label={t("jobs.enabled")}
          description={t("jobs.enabledHint")}
          checked={draft.enabled}
          onChange={(v) => set("enabled", v)}
        />
        {failure && <ErrorBox failure={failure} />}
      </div>
    </PanelShell>
  );
}

export function JobsView({
  jobs,
  targets,
  reload,
  onRunStarted,
}: {
  jobs: Job[];
  targets: TargetView[];
  reload: () => void;
  onRunStarted: (runId: string) => void;
}) {
  const { t } = useTranslation();
  const { hosts } = useHosts();
  const [editing, setEditing] = useState<Job | "new" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);

  if (editing) {
    return (
      <JobEditor
        initial={editing === "new" ? null : editing}
        targets={targets}
        onDone={(saved) => {
          setEditing(null);
          if (saved) reload();
        }}
      />
    );
  }

  const run = async (job: Job) => {
    setBusy(job.id);
    setFailure(null);
    try {
      const data = await post<{ run: { id: string } }>(`/jobs/${job.id}/run`);
      reload();
      onRunStarted(data.run.id);
    } catch (error) {
      setFailure(toFailure(error));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (job: Job) => {
    setFailure(null);
    try {
      await del(`/jobs/${job.id}`);
      reload();
    } catch (error) {
      setFailure(toFailure(error));
    }
  };

  const hostName = (id: number) => {
    const host = hosts.find((h) => String(h.id) === String(id));
    return host ? host.name || host.ip : `#${id}`;
  };
  const targetName = (id: string) =>
    targets.find((tg) => tg.id === id)?.name ?? "?";

  return (
    <div className="flex flex-col">
      <div className={`${PANEL.body} flex items-center justify-between gap-2`}>
        <p className="text-xs text-muted-foreground">{t("jobs.intro")}</p>
        <Button
          size="sm"
          disabled={targets.length === 0}
          onClick={() => setEditing("new")}
        >
          {t("jobs.add")}
        </Button>
      </div>
      {failure && (
        <div className={PANEL.body}>
          <ErrorBox failure={failure} />
        </div>
      )}
      <PanelList
        empty={
          <EmptyState
            icon={CalendarClock}
            title={targets.length ? t("jobs.empty") : t("jobs.needTarget")}
            hint={t("jobs.emptyHint")}
          />
        }
      >
        {jobs.map((job, index) => (
          <ListRow
            key={job.id}
            stripe={index}
            title={job.name}
            dimmed={!job.enabled}
            meta={
              <span>
                {hostName(job.sourceHostId)} → {targetName(job.targetId)} ·{" "}
                <span className="font-mono">{job.paths.join(" ")}</span>
                {" · "}
                {job.cron
                  ? t("jobs.next", { time: formatTime(job.nextRunAt) })
                  : t("jobs.manualOnly")}
              </span>
            }
            badges={
              <>
                {job.cron && <ListBadge tone="muted">{job.cron}</ListBadge>}
                <ListBadge tone={statusTone(job.lastStatus)}>
                  {job.lastStatus ?? t("jobs.never")}
                </ListBadge>
              </>
            }
            trailing={
              <Button
                size="sm"
                disabled={busy !== null}
                onClick={() => run(job)}
              >
                <Play className="size-3.5" />{" "}
                {busy === job.id ? t("common.working") : t("jobs.runNow")}
              </Button>
            }
            actions={
              <>
                <ListRowAction
                  label={t("common.edit")}
                  onClick={() => setEditing(job)}
                >
                  <Pencil className="size-3.5" />
                </ListRowAction>
                <ListRowAction
                  label={t("common.delete")}
                  tone="destructive"
                  onClick={() => remove(job)}
                >
                  <Trash2 className="size-3.5" />
                </ListRowAction>
              </>
            }
          />
        ))}
      </PanelList>
    </div>
  );
}
