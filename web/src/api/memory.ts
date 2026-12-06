import { getApiConfig, notifyUnauthorized } from "./client";
import { ApiError, errorBodyOf, statusError, toApiError } from "./errors";

export type MemoryActor = "owner" | "agent" | "dreaming";

export type MemoryFileEntry = {
  path: string;
  bytes: number;
  updatedAt: string;
  isCore: boolean;
};

export type MemorySnapshot = {
  id: string;
  actor: MemoryActor;
  reason: string;
  at: string;
  seq: number;
  files: number;
  digest: string;
};

export type MemoryCoreRender = {
  estimatedTokens: number;
  included: string[];
  truncatedFiles: string[];
  omittedFiles: string[];
};

export type WorkingProgressItem = {
  id: string;
  text: string;
  status: "in-progress" | "done" | "blocked";
};

export type WorkingTask =
  | { status: "none" }
  | {
      status: "active";
      goal: string;
      scope: string | null;
      constraints: string[];
      progress: WorkingProgressItem[];
      blockers: string[];
      nextStep: string | null;
      notes: string | null;
    };

export type WorkingPreference = {
  id: string;
  text: string;
  scope: string;
  expiresAt: number | null;
};

export type WorkingState = {
  version: number;
  revision: number;
  task: WorkingTask;
  preferences: WorkingPreference[];
  updatedAt: number;
};

export type MemoryOverviewResponse = {
  enabled: boolean;
  coreTokens: number;
  revision: number;
  files: MemoryFileEntry[];
  coreRender: MemoryCoreRender | null;
  working: WorkingState | null;
  snapshots: MemorySnapshot[];
};

export type MemoryFileResponse = {
  path: string;
  content: string;
  digest: string;
  bytes: number;
};

export type MemorySearchHit = {
  path: string;
  hits: number;
  snippet: string;
};

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { baseUrl } = getApiConfig();
  const url = `${baseUrl.replace(/\/+$/, "")}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        "X-Aster-Client": "web",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch (error) {
    throw toApiError(error);
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (response.ok) return body as T;
  if (response.status === 401) notifyUnauthorized();
  const errBody = errorBodyOf(body);
  if (errBody) throw new ApiError(errBody.code, errBody.message, response.status);
  throw statusError(response.status);
}

export function getMemoryOverview(snapshotLimit = 30): Promise<MemoryOverviewResponse> {
  return requestJson<MemoryOverviewResponse>(`/api/v1/memory/overview?snapshotLimit=${snapshotLimit}`, {
    method: "GET",
  });
}

export function readMemoryFile(path: string): Promise<MemoryFileResponse> {
  const params = new URLSearchParams({ path });
  return requestJson<MemoryFileResponse>(`/api/v1/memory/file?${params.toString()}`, {
    method: "GET",
  });
}

export function writeMemoryFile(
  path: string,
  content: string,
): Promise<{ file: MemoryFileResponse; revision: number }> {
  return requestJson<{ file: MemoryFileResponse; revision: number }>("/api/v1/memory/file", {
    method: "PUT",
    body: JSON.stringify({ path, content }),
  });
}

export function deleteMemoryFile(path: string): Promise<{ ok: boolean; path: string; revision: number }> {
  const params = new URLSearchParams({ path });
  return requestJson<{ ok: boolean; path: string; revision: number }>(
    `/api/v1/memory/file?${params.toString()}`,
    { method: "DELETE" },
  );
}

export function searchMemory(query: string, limit = 20): Promise<{ query: string; hits: MemorySearchHit[] }> {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  return requestJson<{ query: string; hits: MemorySearchHit[] }>(`/api/v1/memory/search?${params.toString()}`, {
    method: "GET",
  });
}

export function restoreMemorySnapshot(
  id: string,
): Promise<{ restored: string; previous: string; files: number; revision: number }> {
  return requestJson<{ restored: string; previous: string; files: number; revision: number }>(
    `/api/v1/memory/snapshots/${encodeURIComponent(id)}/restore`,
    { method: "POST" },
  );
}
