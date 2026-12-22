import { useState } from "react";
import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import {
  Button,
  EmptyState,
  FieldPair,
  FormFooter,
  InfoGrid,
  ListBadge,
  ListRow,
  ListRowAction,
  NumberField,
  PANEL,
  PanelList,
  PanelShell,
  SecretField,
  SelectField,
  SwitchRow,
  TextAreaField,
  TextField,
} from "@termix-ssh/plugin-sdk/ui";
import {
  Check,
  CheckCircle2,
  Copy,
  FolderPlus,
  HardDriveUpload,
  Pencil,
  PlugZap,
  Sparkles,
  Trash2,
} from "lucide-react";
import { buildRepoUrl } from "../shared/repo-url.js";
import { DEFAULT_REPO_PATH, targetFolderCommand } from "../shared/setup.js";
import type { TargetAuth, TargetView } from "../shared/types.js";
import { del, post, put, toFailure, type ApiFailure } from "./api.js";
import { ErrorBox, HostSelect } from "./common.js";

interface Draft {
  id: string | null;
  name: string;
  auth: TargetAuth;
  termixHostId: string;
  user: string;
  host: string;
  port: number;
  path: string;
  acceptNewHostKey: boolean;
  password: string;
  privateKey: string;
  hasPassword: boolean;
  hasKey: boolean;
}

function draftOf(target: TargetView | null): Draft {
  return {
    id: target?.id ?? null,
    name: target?.name ?? "",
    auth: target?.auth ?? "key",
    termixHostId: target?.termixHostId ? String(target.termixHostId) : "",
    user: target?.user ?? "",
    host: target?.host ?? "",
    port: target?.port ?? 22,
    path: target?.path ?? DEFAULT_REPO_PATH,
    acceptNewHostKey: target?.acceptNewHostKey ?? true,
    password: "",
    privateKey: "",
    hasPassword: target?.hasPassword ?? false,
    hasKey: target?.hasKey ?? false,
  };
}

/** Copies text, falling back to a hidden textarea where the API is blocked. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

/**
 * "Create target folder on server": the one-liner for the path typed in the
 * form. SFTP Snap never runs it; the user does, on the SFTP server.
 */
export function TargetFolderHelper({ path }: { path: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const command = targetFolderCommand(path);
  const copy = async () => {
    setCopied((await copyText(command)) ? "yes" : "no");
    setTimeout(() => setCopied(null), 2000);
  };
  return (
    <div
      className="flex flex-col gap-1.5 border border-border p-2"
      data-testid="target-folder-helper"
    >
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <FolderPlus className="size-3.5" /> {t("targets.folderHelper.title")}
      </div>
      <div className="flex items-stretch gap-1">
        <code
          className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap bg-muted px-2 py-1.5 font-mono text-[11px]"
          data-testid="target-folder-command"
        >
          {command}
        </code>
        <Button
          size="sm"
          variant="outline"
          onClick={copy}
          aria-label={t("targets.folderHelper.copy")}
        >
          {copied === "yes" ? (
            <Check className="size-3.5" />
          ) : (
            <Copy className="size-3.5" />
          )}{" "}
          {copied === "yes"
            ? t("targets.folderHelper.copied")
            : copied === "no"
              ? t("targets.folderHelper.copyFailed")
              : t("targets.folderHelper.copy")}
        </Button>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {t("targets.folderHelper.note")}
      </p>
    </div>
  );
}

function TargetEditor({
  initial,
  onDone,
}: {
  initial: TargetView | null;
  onDone: (saved: boolean) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Draft>(() => draftOf(initial));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));
  const errors = failure?.errors ?? {};

  let preview = "";
  try {
    preview = buildRepoUrl({
      user: draft.user,
      host: draft.host,
      port: Number(draft.port),
      path: draft.path,
    });
  } catch {
    preview = "";
  }

  const save = async () => {
    setSaving(true);
    setFailure(null);
    const body = {
      name: draft.name,
      auth: draft.auth,
      termixHostId: draft.termixHostId ? Number(draft.termixHostId) : null,
      user: draft.user,
      host: draft.host,
      port: Number(draft.port),
      path: draft.path,
      acceptNewHostKey: draft.acceptNewHostKey,
      password: draft.password,
      privateKey: draft.privateKey,
    };
    try {
      if (draft.id) await put(`/targets/${draft.id}`, body);
      else await post("/targets", body);
      onDone(true);
    } catch (error) {
      setFailure(toFailure(error));
    } finally {
      setSaving(false);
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
          label={t("targets.name")}
          value={draft.name}
          onChange={(v) => set("name", v)}
          error={errors.name}
        />
        <HostSelect
          label={t("targets.termixHost")}
          value={draft.termixHostId}
          onChange={(v) => set("termixHostId", v)}
          onHost={(host) => {
            if (!host) return;
            setDraft((d) => ({
              ...d,
              host: host.ip || d.host,
              port: host.port,
              user: host.username || d.user,
            }));
          }}
          hint={t("targets.termixHostHint")}
          error={errors.termixHostId}
          allowEmpty
        />
        <FieldPair>
          <TextField
            label={t("targets.user")}
            value={draft.user}
            onChange={(v) => set("user", v)}
            error={errors.user}
            mono
          />
          <TextField
            label={t("targets.host")}
            value={draft.host}
            onChange={(v) => set("host", v)}
            error={errors.host}
            mono
            placeholder="backup.example.com"
          />
        </FieldPair>
        <FieldPair>
          <NumberField
            label={t("targets.port")}
            value={draft.port}
            onChange={(v) => set("port", v)}
            min={1}
            max={65535}
            error={errors.port}
          />
          <TextField
            label={t("targets.path")}
            value={draft.path}
            onChange={(v) => set("path", v)}
            error={errors.path}
            mono
            hint={t("targets.pathHint")}
          />
        </FieldPair>
        <TargetFolderHelper path={draft.path} />
        {preview && (
          <p className="text-xs text-muted-foreground">
            {t("targets.repoUrl")}: <span className="font-mono">{preview}</span>
          </p>
        )}
        <SecretField
          label={t("targets.password")}
          value={draft.password}
          onChange={(v) => set("password", v)}
          error={errors.password}
          placeholder={draft.hasPassword ? t("targets.keepStored") : ""}
          hint={t("targets.passwordHint")}
        />
        <SelectField<TargetAuth>
          label={t("targets.auth")}
          value={draft.auth}
          onChange={(v) => set("auth", v)}
          options={[
            { value: "key", label: t("targets.authKey") },
            { value: "source-default", label: t("targets.authSourceDefault") },
          ]}
          hint={t(`targets.authHint.${draft.auth}`)}
          error={errors.auth}
        />
        {draft.auth === "key" && (
          <TextAreaField
            label={t("targets.privateKey")}
            value={draft.privateKey}
            onChange={(v) => set("privateKey", v)}
            error={errors.privateKey}
            placeholder={
              draft.hasKey
                ? t("targets.keepStored")
                : "-----BEGIN OPENSSH PRIVATE KEY-----"
            }
            rows={5}
            mono
            hint={t("targets.privateKeyHint")}
          />
        )}
        <SwitchRow
          label={t("targets.acceptNew")}
          description={t("targets.acceptNewHint")}
          checked={draft.acceptNewHostKey}
          onChange={(v) => set("acceptNewHostKey", v)}
        />
        <ErrorBox
          failure={
            failure && !failure.errors
              ? failure
              : failure?.errors
                ? { error: failure.error }
                : null
          }
        />
      </div>
    </PanelShell>
  );
}

interface Outcome {
  targetId: string;
  title: string;
  lines: Array<{ label: string; value: string }>;
}

export function TargetsView({
  targets,
  reload,
}: {
  targets: TargetView[];
  reload: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<TargetView | "new" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  if (editing) {
    return (
      <TargetEditor
        initial={editing === "new" ? null : editing}
        onDone={(saved) => {
          setEditing(null);
          if (saved) reload();
        }}
      />
    );
  }

  const act = async (
    target: TargetView,
    action: "test" | "init" | "delete",
  ) => {
    setBusy(`${target.id}:${action}`);
    setFailure(null);
    setOutcome(null);
    try {
      if (action === "delete") {
        await del(`/targets/${target.id}`);
        reload();
      } else {
        const data = await post<Record<string, unknown>>(
          `/targets/${target.id}/${action}`,
          {},
        );
        setOutcome({
          targetId: target.id,
          title: action === "test" ? t("targets.testOk") : t("targets.initOk"),
          lines: [
            { label: t("targets.repoUrl"), value: String(data.repoUrl ?? "") },
            ...(data.local
              ? [{ label: t("targets.ranOn"), value: t("targets.ranLocal") }]
              : []),
            ...(data.resticVersion
              ? [
                  {
                    label: t("targets.resticVersion"),
                    value: String(data.resticVersion),
                  },
                ]
              : []),
            ...(data.repositoryId
              ? [
                  {
                    label: t("targets.repositoryId"),
                    value: String(data.repositoryId),
                  },
                ]
              : []),
            ...(data.output
              ? [{ label: t("targets.output"), value: String(data.output) }]
              : []),
          ],
        });
      }
    } catch (error) {
      setFailure(toFailure(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col">
      <div className={`${PANEL.body} flex items-center justify-between gap-2`}>
        <p className="text-xs text-muted-foreground">{t("targets.intro")}</p>
        <Button size="sm" onClick={() => setEditing("new")}>
          {t("targets.add")}
        </Button>
      </div>
      {failure && (
        <div className={PANEL.body}>
          <ErrorBox failure={failure} />
        </div>
      )}
      {outcome && (
        <div
          className={`${PANEL.body} flex flex-col gap-2`}
          data-testid="target-outcome"
        >
          <p className="flex items-center gap-2 text-sm text-accent-brand">
            <CheckCircle2 className="size-4" /> {outcome.title}
          </p>
          <InfoGrid
            items={outcome.lines.map((l) => ({
              label: l.label,
              value: l.value,
              mono: true,
            }))}
          />
        </div>
      )}
      <PanelList
        empty={
          <EmptyState
            icon={HardDriveUpload}
            title={t("targets.empty")}
            hint={t("targets.emptyHint")}
          />
        }
      >
        {targets.map((target, index) => (
          <ListRow
            key={target.id}
            stripe={index}
            title={target.name}
            meta={<span className="font-mono">{target.repoUrl}</span>}
            badges={
              <>
                <ListBadge tone="muted">
                  {t(`targets.authShort.${target.auth}`)}
                </ListBadge>
                {target.termixHostId ? (
                  <ListBadge tone="muted">
                    {t("targets.onTermixHost")}
                  </ListBadge>
                ) : null}
                {!target.hasPassword && (
                  <ListBadge tone="warning">
                    {t("targets.noPassword")}
                  </ListBadge>
                )}
              </>
            }
            trailing={
              <div className="flex gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => act(target, "test")}
                >
                  <PlugZap className="size-3.5" />{" "}
                  {busy === `${target.id}:test`
                    ? t("common.working")
                    : t("targets.test")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => act(target, "init")}
                >
                  <Sparkles className="size-3.5" />{" "}
                  {busy === `${target.id}:init`
                    ? t("common.working")
                    : t("targets.init")}
                </Button>
              </div>
            }
            actions={
              <>
                <ListRowAction
                  label={t("common.edit")}
                  onClick={() => setEditing(target)}
                >
                  <Pencil className="size-3.5" />
                </ListRowAction>
                <ListRowAction
                  label={t("common.delete")}
                  tone="destructive"
                  onClick={() => act(target, "delete")}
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
