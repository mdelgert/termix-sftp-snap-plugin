import { useHosts, useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import { NoticePanel, SelectField } from "@termix-ssh/plugin-sdk/ui";
import { AlertTriangle } from "lucide-react";
import type { ApiFailure } from "./api.js";

/**
 * A failure as the backend sent it: the message, the hint, and for restic
 * failures the real exit code, stderr and command. Never a generic line.
 */
export function ErrorBox({ failure }: { failure: ApiFailure | null }) {
  const { t } = useTranslation();
  if (!failure) return null;
  const details = failure.details;
  const hint = failure.hint ?? details?.hint ?? null;
  return (
    <NoticePanel
      icon={AlertTriangle}
      tone="destructive"
      title={failure.error}
      className="m-0"
    >
      <div className="flex flex-col gap-2 text-xs" data-testid="error-box">
        {hint && <p>{hint}</p>}
        {details && (
          <p className="text-muted-foreground">
            {t("errors.exitCode", {
              code: details.exitCode ?? t("errors.none"),
            })}
          </p>
        )}
        {details?.stderr && (
          <div>
            <div className="font-semibold">{t("errors.stderr")}</div>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap border border-border bg-background p-2 font-mono text-[11px]">
              {details.stderr}
            </pre>
          </div>
        )}
        {details?.stdout && !details.stderr && (
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap border border-border bg-background p-2 font-mono text-[11px]">
            {details.stdout}
          </pre>
        )}
        {details?.command && (
          <details>
            <summary className="cursor-pointer">{t("errors.command")}</summary>
            <pre className="overflow-auto whitespace-pre-wrap font-mono text-[11px]">
              {details.command}
            </pre>
          </details>
        )}
        {failure.errors && (
          <ul className="list-disc pl-4">
            {Object.entries(failure.errors).map(([field, message]) => (
              <li key={field}>
                <span className="font-mono">{field}</span>: {message}
              </li>
            ))}
          </ul>
        )}
      </div>
    </NoticePanel>
  );
}

/** Picks one of the user's Termix hosts. Values are host ids as strings. */
export function HostSelect({
  label,
  value,
  onChange,
  hint,
  error,
  allowEmpty,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  error?: string;
  allowEmpty?: boolean;
}) {
  const { t } = useTranslation();
  const { hosts } = useHosts();
  const options = [
    ...(allowEmpty ? [{ value: "", label: t("common.none") }] : []),
    ...hosts.map((h) => ({
      value: String(h.id),
      label: `${h.name || h.ip} (${h.username ? `${h.username}@` : ""}${h.ip})`,
    })),
  ];
  return (
    <SelectField
      label={label}
      value={value}
      onChange={onChange}
      options={options}
      hint={hint}
      error={error}
      placeholder={t("common.pickHost")}
    />
  );
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const i = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function statusTone(status: string | null | undefined) {
  switch (status) {
    case "success":
      return "success" as const;
    case "warning":
      return "warning" as const;
    case "failed":
    case "lost":
      return "destructive" as const;
    case "running":
      return "brand" as const;
    default:
      return "muted" as const;
  }
}

export function useBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
