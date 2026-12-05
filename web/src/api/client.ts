import createClient from "openapi-fetch";
import type { paths } from "./schema";
import {
  ApiError,
  errorBodyOf,
  requestStatusOf,
  statusError,
  toApiError,
} from "./errors";
import type {
  HealthResponse,
  MessagePage,
  ModelsResponse,
  ModelSelectResponse,
  PromoteResponse,
  QueueResponse,
  SteerResponse,
} from "./types";

export type ApiClient = ReturnType<typeof createClient<paths>>;

type ApiConfig = {
  baseUrl: string;
};

let config: ApiConfig = { baseUrl: "" };
let unauthorizedHandler: (() => void) | null = null;

export function configureApi(next: Partial<ApiConfig>): void {
  config = { ...config, ...next };
}

export function getApiConfig(): Readonly<ApiConfig> {
  return config;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

/** 非 openapi-fetch 的临时接口（如 Connectors）遇到 401 时复用全局会话失效处理。 */
export function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}

export function createApiClient(options: ApiConfig): ApiClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  return createClient<paths>({
    // 契约路径自带 /api/v1 前缀。
    baseUrl,
    // 服务端要求写请求携带自定义头作为非浏览器简单请求的证明（CSRF/DNS-rebinding 防护）；
    // 读请求不受影响。EventSource 不走这里，但事件流本来就是 GET。
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (!headers.has("X-Aster-Client")) headers.set("X-Aster-Client", "web");
      return fetch(input, { ...init, headers });
    },
  });
}

// openapi-fetch client 是纯无状态封装：按 baseUrl 缓存单例，避免每条 API
// 调用都重新构造 Headers 闭包与路径映射。
let cachedClient: { baseUrl: string; client: ApiClient } | null = null;

function api(): ApiClient {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  if (cachedClient === null || cachedClient.baseUrl !== baseUrl) {
    cachedClient = { baseUrl, client: createApiClient(config) };
  }
  return cachedClient.client;
}

type FetchResult<T> = {
  data?: T;
  error?: unknown;
  response: Response;
};

async function unwrap<T>(
  promise: Promise<FetchResult<T>>,
  options: { unauthorized?: boolean } = {},
): Promise<T> {
  let result: FetchResult<T>;
  try {
    result = await promise;
  } catch (error) {
    throw toApiError(error);
  }

  const { data, error, response } = result;

  if (response.ok) {
    return data as T;
  }

  // 登录失败（密码错误）也会 401，不能当成会话失效处理。
  if (response.status === 401 && options.unauthorized !== false) {
    unauthorizedHandler?.();
  }

  const body = errorBodyOf(error);
  if (body) {
    const requestStatus = requestStatusOf(error);
    throw new ApiError(body.code, body.message, response.status, {
      ...(requestStatus !== null ? { requestStatus } : {}),
    });
  }
  throw statusError(response.status);
}

function timeout(ms: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  window.setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/* ------------------------------------------------------------------ */
/* 无鉴权：健康检查                                                     */
/* ------------------------------------------------------------------ */

export async function checkHealth(baseUrl: string, timeoutMs = 8000): Promise<HealthResponse> {
  const client = createApiClient({ baseUrl });
  const startedAt = performance.now();
  const data = await unwrap<HealthResponse>(
    client.GET("/api/v1/health", { signal: timeout(timeoutMs) }) as Promise<FetchResult<HealthResponse>>,
  );
  if (!data || data.ok !== true) {
    throw new ApiError("UNHEALTHY", "服务器健康检查未通过", 0);
  }
  // 延迟由调用方按需计算；这里仅作为连通性验证。
  void startedAt;
  return data;
}


/* ------------------------------------------------------------------ */
/* 队列                                                                */
/* ------------------------------------------------------------------ */

export async function getQueue(): Promise<QueueResponse> {
  return unwrap<QueueResponse>(
    api().GET("/api/v1/queue", {
      signal: timeout(15_000),
    }) as Promise<FetchResult<QueueResponse>>,
  );
}

/** 把一条 queued 消息插入当前 run；没有运行中请求时由服务端直接开始执行。 */
export async function promoteRequest(requestId: string): Promise<PromoteResponse> {
  return unwrap<PromoteResponse>(
    api().POST("/api/v1/requests/{requestId}/promote", {
      params: { path: { requestId } },
      signal: timeout(20_000),
    }) as Promise<FetchResult<PromoteResponse>>,
  );
}

/* ------------------------------------------------------------------ */
/* 消息                                                                */
/* ------------------------------------------------------------------ */

export async function listMessages(before?: string | null, limit = 30): Promise<MessagePage> {
  return unwrap<MessagePage>(
    api().GET("/api/v1/messages", {
      params: { query: { ...(before ? { before } : {}), limit } },
      signal: timeout(20_000),
    }) as Promise<FetchResult<MessagePage>>,
  );
}

export async function sendMessage(input: {
  clientMessageId: string;
  text: string;
  attachmentIds?: string[];
}): Promise<{ requestId: string; status: "queued" }> {
  const body =
    input.attachmentIds && input.attachmentIds.length > 0
      ? {
          clientMessageId: input.clientMessageId,
          text: input.text,
          attachmentIds: input.attachmentIds,
        }
      : { clientMessageId: input.clientMessageId, text: input.text };
  return unwrap<{ requestId: string; status: "queued" }>(
    api().POST("/api/v1/messages", {
      body: body as { clientMessageId: string; text: string },
      signal: timeout(20_000),
    }) as Promise<FetchResult<{ requestId: string; status: "queued" }>>,
  );
}

/**
 * 向正在运行的请求插话。只有 `activeStatus === "running"` 时才能调用；
 * 没有运行中的请求会得到 409 NO_ACTIVE_REQUEST，调用方应回退到 sendMessage。
 */
export async function steerRequest(
  requestId: string,
  input: { clientMessageId: string; text: string; attachmentIds?: string[] },
): Promise<SteerResponse> {
  const body =
    input.attachmentIds && input.attachmentIds.length > 0
      ? {
          clientMessageId: input.clientMessageId,
          text: input.text,
          attachmentIds: input.attachmentIds,
        }
      : { clientMessageId: input.clientMessageId, text: input.text };
  return unwrap<SteerResponse>(
    api().POST("/api/v1/requests/{requestId}/steer", {
      params: { path: { requestId } },
      body: body as { clientMessageId: string; text: string },
      signal: timeout(20_000),
    }) as Promise<FetchResult<SteerResponse>>,
  );
}

export async function abortRequest(requestId: string): Promise<void> {
  await unwrap<unknown>(
    api().POST("/api/v1/requests/{requestId}/abort", {
      params: { path: { requestId } },
      signal: timeout(10_000),
    }) as Promise<FetchResult<unknown>>,
  );
}

/* ------------------------------------------------------------------ */
/* 模型                                                                */
/* ------------------------------------------------------------------ */

export async function listModels(): Promise<ModelsResponse> {
  return unwrap<ModelsResponse>(
    api().GET("/api/v1/models", { signal: timeout(15_000) }) as Promise<FetchResult<ModelsResponse>>,
  );
}

/**
 * 手动切换模型。`provider` 定位动态厂商模型：后端按 `provider ?? primaryProvider`
 * 解析，省略时只在主厂商目录里按 id 查找（找不到 → 404 MODEL_NOT_FOUND）。
 */
export async function selectModel(
  modelId: string,
  provider?: string,
): Promise<ModelSelectResponse> {
  return unwrap<ModelSelectResponse>(
    api().POST("/api/v1/models/select", {
      body: {
        action: "select",
        modelId,
        ...(provider !== undefined ? { provider } : {}),
      },
      signal: timeout(15_000),
    }) as Promise<FetchResult<ModelSelectResponse>>,
  );
}

export async function selectPrimaryModel(): Promise<ModelSelectResponse> {
  return unwrap<ModelSelectResponse>(
    api().POST("/api/v1/models/select", {
      body: { action: "primary" },
      signal: timeout(15_000),
    }) as Promise<FetchResult<ModelSelectResponse>>,
  );
}

export function sseUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/v1/events`;
}
