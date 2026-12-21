import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";

/** What the backend sends on failure. restic failures carry `details`. */
export interface ApiFailure {
  error: string;
  code?: string;
  hint?: string | null;
  errors?: Record<string, string>;
  details?: {
    exitCode: number | null;
    stderr: string;
    stdout: string;
    command: string;
    hint: string | null;
  };
  status?: number;
}

type Api = TermixApp["api"];

let api: Api | null = null;

export function setApi(next: Api | null): void {
  api = next;
}

function client(): Api {
  if (!api) throw new Error("SFTP Snap is not active");
  return api;
}

/** Turns an axios style error into the backend's own body, never a generic line. */
export function toFailure(error: unknown): ApiFailure {
  const err = error as {
    response?: { status?: number; data?: unknown };
    data?: unknown;
    message?: string;
  };
  const data = (err?.response?.data ?? err?.data) as
    Partial<ApiFailure> | string | undefined;
  if (data && typeof data === "object" && typeof data.error === "string") {
    return { ...(data as ApiFailure), status: err?.response?.status };
  }
  if (typeof data === "string" && data.trim()) {
    return { error: data.trim().slice(0, 2000), status: err?.response?.status };
  }
  return {
    error: err?.message || String(error),
    status: err?.response?.status,
  };
}

export async function get<T>(
  path: string,
  params?: Record<string, unknown>,
): Promise<T> {
  const { data } = await client().get<T>(path, params ? { params } : undefined);
  return data;
}

export async function post<T>(path: string, body?: unknown): Promise<T> {
  const { data } = await client().post<T>(path, body ?? {});
  return data;
}

export async function put<T>(path: string, body: unknown): Promise<T> {
  const { data } = await client().put<T>(path, body);
  return data;
}

export async function del<T>(path: string): Promise<T> {
  const { data } = await client().delete<T>(path);
  return data;
}
