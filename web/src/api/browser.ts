import { getApiConfig, notifyUnauthorized } from "./client";
import {
  ApiError,
  errorBodyOf,
  statusError,
  toApiError,
} from "./errors";
import { parseSseBlock } from "./sse";

/* ------------------------------------------------------------------ */
/* 与 src/browser/types.ts 同构的锁定契约                                */
/* ------------------------------------------------------------------ */

export type BrowserControlMode =
  | "idle"
  | "agent_running"
  | "awaiting_human"
  | "human_takeover";

export type BrowserHandoffKind =
  | "qr_scan"
  | "verification_code"
  | "captcha_interactive"
  | "manual_login";

export type BrowserStepItem = {
  readonly id: string;
  readonly index: number;
  readonly tool: string;
  readonly summary: string;
  readonly status: "running" | "done" | "failed" | "waiting_human";
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly durationMs?: number;
};

export type BrowserHandoffView = {
  readonly id: string;
  readonly subagentId: string | null;
  readonly kind: BrowserHandoffKind;
  readonly title: string;
  readonly message: string;
  readonly url: string;
  readonly codeHint?: string;
  /** 经安全校验的 PNG/JPEG base64 截图（二维码/验证区域快照） */
  readonly snapshotDataUrl: string | null;
  readonly createdAt: string;
  readonly status: "pending" | "resolved" | "aborted";
};

export type BrowserTabInfo = {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
};

export type BrowserCursorTelemetry = {
  /** Normalized horizontal coordinate in [0, 1]. */
  readonly x: number;
  /** Normalized vertical coordinate in [0, 1]. */
  readonly y: number;
  readonly px: number;
  readonly py: number;
  readonly label?: string;
  readonly clicking: boolean;
  readonly visible: boolean;
  readonly timestamp: number;
};

export type BrowserStatusSnapshot = {
  readonly configured: boolean;
  readonly connected: boolean;
  /** 按需启动状态：true 表示 Agent 已启动浏览器窗口需要展示，false 表示已休眠/关闭。 */
  readonly running?: boolean;
  readonly mode: BrowserControlMode;
  readonly url: string;
  readonly title: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly activeSubagentId: string | null;
  readonly steps: readonly BrowserStepItem[];
  readonly pendingHandoff: BrowserHandoffView | null;
  readonly tabs?: readonly BrowserTabInfo[];
  readonly targetFps?: number;
  readonly vncAvailable?: boolean;
  readonly updatedAt: number;
};

export type BrowserInputEvent =
  | { type: "click"; x: number; y: number; button?: "left" | "right"; clickCount?: number }
  | { type: "mousedown"; x: number; y: number; button?: "left" | "right" }
  | { type: "mouseup"; x: number; y: number; button?: "left" | "right" }
  | { type: "mousemove"; x: number; y: number }
  | { type: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "type"; text: string }
  | { type: "key"; key: string; code?: string };

export type BrowserHandoffResolveInput =
  | { action: "continue" }
  | { action: "submit_code"; code: string }
  | { action: "abort"; reason?: string };

export type BrowserScreenshot = {
  mimeType: string;
  data: string;
  url: string;
  title: string;
  width: number;
  height: number;
  capturedAt: number;
};

/** /api/v1/browser/stream 推送的单帧（data 为无前缀 base64）。 */
export type BrowserStreamFrame = {
  mimeType: string;
  data: string;
  width: number;
  height: number;
  timestamp: number;
};

/* ------------------------------------------------------------------ */
/* 非 schema 路径的 REST 封装（与 connectors.ts 同一模式）                */
/* ------------------------------------------------------------------ */

function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  window.setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/**
 * 浏览器/盲注接口不走 openapi schema：这里统一补 `X-Aster-Client: web`
 * 写请求防 CSRF/DNS-rebinding 头，401 复用全局会话失效处理。
 * `secrets.ts` 复用同一实现。
 */
export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { baseUrl } = getApiConfig();
  if (!baseUrl) {
    throw new ApiError("NETWORK_ERROR", "未配置服务器地址");
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Accept: "application/json",
        "X-Aster-Client": "web",
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
      cache: "no-store",
      signal: timeoutSignal(15_000),
    });
  } catch (error) {
    throw toApiError(error);
  }

  if (response.status === 204) return undefined as T;

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) {
    if (response.status === 401) notifyUnauthorized();
    const errorBody = errorBodyOf(body);
    if (errorBody) {
      throw new ApiError(errorBody.code, errorBody.message, response.status);
    }
    throw statusError(response.status);
  }

  return body as T;
}

/* ------------------------------------------------------------------ */
/* REST                                                                */
/* ------------------------------------------------------------------ */

export function getBrowserStatus(): Promise<BrowserStatusSnapshot> {
  return apiRequest<BrowserStatusSnapshot>("/api/v1/browser/status");
}

export function getBrowserScreenshot(): Promise<BrowserScreenshot> {
  return apiRequest<BrowserScreenshot>("/api/v1/browser/screenshot");
}

export function browserStreamUrl(baseUrl: string, maxWidth?: number): string {
  const base = `${baseUrl.replace(/\/+$/, "")}/api/v1/browser/stream`;
  return maxWidth !== undefined ? `${base}?maxWidth=${Math.round(maxWidth)}` : base;
}

export function browserWsUrl(baseUrl: string, maxWidth?: number): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const wsBase = /^https?:/i.test(trimmed)
    ? trimmed.replace(/^http/i, "ws")
    : `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${trimmed}`;
  const path = `${wsBase}/api/v1/browser/ws`;
  return maxWidth !== undefined ? `${path}?maxWidth=${Math.round(maxWidth)}` : path;
}

export function browserVncWsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const wsBase = /^https?:/i.test(trimmed)
    ? trimmed.replace(/^http/i, "ws")
    : `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${trimmed}`;
  return `${wsBase}/api/v1/browser/vnc`;
}

export function navigateBrowser(action: "back" | "forward" | "reload"): Promise<BrowserStatusSnapshot> {
  return apiRequest<BrowserStatusSnapshot>("/api/v1/browser/navigate", {
    method: "POST",
    body: JSON.stringify({ action }),
  });
}

export function takeoverBrowser(active: boolean): Promise<BrowserStatusSnapshot> {
  return apiRequest<BrowserStatusSnapshot>("/api/v1/browser/takeover", {
    method: "POST",
    body: JSON.stringify({ active }),
  });
}

/** 409 BROWSER_NOT_INTERACTIVE 表示当前不可交互，由调用方决定提示。 */
export function sendBrowserInput(event: BrowserInputEvent): Promise<{ ok: true }> {
  return apiRequest<{ ok: true }>("/api/v1/browser/input", {
    method: "POST",
    body: JSON.stringify(event),
  });
}

export function resolveBrowserHandoff(
  handoffId: string,
  input: BrowserHandoffResolveInput,
): Promise<{ handoff: BrowserHandoffView }> {
  return apiRequest<{ handoff: BrowserHandoffView }>(
    `/api/v1/browser/handoffs/${encodeURIComponent(handoffId)}/resolve`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export function resetBrowserSession(): Promise<{ ok: true; status: BrowserStatusSnapshot }> {
  return apiRequest<{ ok: true; status: BrowserStatusSnapshot }>(
    "/api/v1/browser/session/reset",
    { method: "POST" },
  );
}

export function abortBrowserTask(): Promise<{ ok: true; status: BrowserStatusSnapshot }> {
  return apiRequest<{ ok: true; status: BrowserStatusSnapshot }>(
    "/api/v1/browser/abort",
    { method: "POST" },
  );
}

export function closeBrowserSession(): Promise<{ ok: true; status: BrowserStatusSnapshot }> {
  return apiRequest<{ ok: true; status: BrowserStatusSnapshot }>(
    "/api/v1/browser/close",
    { method: "POST" },
  );
}

/* ------------------------------------------------------------------ */
/* /browser/stream SSE（fetch + ReadableStream，无游标、指数退避重连）     */
/* ------------------------------------------------------------------ */

export type BrowserStreamState = "connecting" | "open" | "reconnecting" | "closed";

export type BrowserStreamHandlers = {
  baseUrl: string;
  signal: AbortSignal;
  maxWidth?: number;
  preferWebSocket?: boolean;
  onFrame: (frame: BrowserStreamFrame) => void;
  onBinaryFrame?: (blob: Blob, meta: { width: number; height: number; timestamp: number }) => void;
  onStatus: (status: BrowserStatusSnapshot) => void;
  onCursor?: (cursor: BrowserCursorTelemetry) => void;
  onState?: (state: BrowserStreamState) => void;
  onTransport?: (transport: "ws" | "sse") => void;
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** WebSocket 建连或首帧超时阈值（ms）：超时自动回退 SSE，避免 Capacitor 混合内容下长时间黑屏。 */
const WS_FIRST_FRAME_TIMEOUT_MS = 3_000;

/**
 * 尝试通过二进制 WebSocket 订阅实时推流（原始 JPEG Blob 帧 + JSON status/cursor）。
 * 返回 "fallback" 表示端点不支持 WS、被混合内容拦截或 3 秒未收到首帧，调用方应无缝回退到 SSE。
 */
function runWebSocketSession(options: BrowserStreamHandlers): Promise<"closed" | "reconnect" | "fallback"> {
  return new Promise((resolve) => {
    if (options.signal.aborted || typeof WebSocket === "undefined") {
      resolve(options.signal.aborted ? "closed" : "fallback");
      return;
    }
    let settled = false;
    let opened = false;
    let receivedFrame = false;
    let lastStatusConnected = true;
    let frameMeta = { width: 1280, height: 800 };
    let ws: WebSocket;
    try {
      ws = new WebSocket(browserWsUrl(options.baseUrl, options.maxWidth));
    } catch {
      // Android Capacitor WebView (https://localhost → ws://127.0.0.1) 可能直接抛 SecurityError。
      resolve("fallback");
      return;
    }
    ws.binaryType = "blob";

    let firstFrameTimer: number | undefined;
    const clearFirstFrameTimer = () => {
      if (firstFrameTimer !== undefined) {
        window.clearTimeout(firstFrameTimer);
        firstFrameTimer = undefined;
      }
    };
    const armFirstFrameTimer = () => {
      clearFirstFrameTimer();
      firstFrameTimer = window.setTimeout(() => {
        if (!settled && !receivedFrame && (!opened || lastStatusConnected)) {
          finish("fallback");
        }
      }, WS_FIRST_FRAME_TIMEOUT_MS);
    };

    const finish = (outcome: "closed" | "reconnect" | "fallback") => {
      if (settled) return;
      settled = true;
      clearFirstFrameTimer();
      options.signal.removeEventListener("abort", onAbort);
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        /* ignore */
      }
      resolve(outcome);
    };

    const onAbort = () => finish("closed");
    options.signal.addEventListener("abort", onAbort, { once: true });
    armFirstFrameTimer();

    ws.onopen = () => {
      opened = true;
      options.onTransport?.("ws");
      options.onState?.("open");
      armFirstFrameTimer();
    };

    ws.onmessage = (event) => {
      if (typeof event.data === "string") {
        try {
          const msg = JSON.parse(event.data) as { type?: string; data?: unknown };
          if (msg.type === "status" && msg.data) {
            const snap = msg.data as BrowserStatusSnapshot;
            lastStatusConnected = snap.connected;
            if (snap.viewport.width > 0 && snap.viewport.height > 0) {
              frameMeta = { width: snap.viewport.width, height: snap.viewport.height };
            }
            if (snap.connected && !receivedFrame && firstFrameTimer === undefined) {
              armFirstFrameTimer();
            }
            options.onStatus(snap);
          } else if (msg.type === "cursor" && msg.data) {
            options.onCursor?.(msg.data as BrowserCursorTelemetry);
          } else if (msg.type === "frame_meta" && msg.data) {
            const meta = msg.data as { width?: number; height?: number };
            if (typeof meta.width === "number" && typeof meta.height === "number") {
              frameMeta = { width: meta.width, height: meta.height };
            }
          }
        } catch {
          /* ignore malformed JSON */
        }
        return;
      }
      if (event.data instanceof Blob) {
        receivedFrame = true;
        clearFirstFrameTimer();
        options.onBinaryFrame?.(event.data, {
          width: frameMeta.width,
          height: frameMeta.height,
          timestamp: Date.now(),
        });
      } else if (event.data instanceof ArrayBuffer) {
        receivedFrame = true;
        clearFirstFrameTimer();
        options.onBinaryFrame?.(new Blob([event.data], { type: "image/jpeg" }), {
          width: frameMeta.width,
          height: frameMeta.height,
          timestamp: Date.now(),
        });
      }
    };

    ws.onerror = () => {
      if (!opened || !receivedFrame) finish("fallback");
    };

    ws.onclose = () => {
      if (options.signal.aborted) {
        finish("closed");
      } else if (!opened || !receivedFrame) {
        finish("fallback");
      } else {
        finish("reconnect");
      }
    };
  });
}

/**
 * 订阅实时推帧流：优先 WebSocket 二进制 JPEG 流（自适应 15→30fps），
 * 在 Mock / 旧服务端 / 不支持 WS 的代理下自动无缝回退 SSE /api/v1/browser/stream。
 * AbortSignal 结束订阅（服务端侧会自动停止 CDP Screencast 节能）。
 */
export async function subscribeBrowserStream(options: BrowserStreamHandlers): Promise<void> {
  const url = browserStreamUrl(options.baseUrl, options.maxWidth);
  let attempt = 0;
  let useWs =
    options.preferWebSocket === true &&
    typeof WebSocket !== "undefined" &&
    import.meta.env?.VITE_USE_MOCK !== "1";
  const setState = (state: BrowserStreamState) => options.onState?.(state);

  while (!options.signal.aborted) {
    setState(attempt === 0 ? "connecting" : "reconnecting");

    if (useWs) {
      const outcome = await runWebSocketSession(options);
      if (outcome === "closed" || options.signal.aborted) {
        setState("closed");
        return;
      }
      if (outcome === "fallback") {
        useWs = false;
        // 立刻回退到 SSE，不等待退避。
      } else {
        attempt += 1;
        setState("reconnecting");
        await sleep(Math.min(1000 * 2 ** (attempt - 1), 15_000), options.signal);
        continue;
      }
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: { Accept: "text/event-stream", "Cache-Control": "no-cache" },
        cache: "no-store",
        signal: options.signal,
      });
    } catch {
      if (options.signal.aborted) {
        setState("closed");
        return;
      }
      attempt += 1;
      await sleep(Math.min(1000 * 2 ** (attempt - 1), 15_000), options.signal);
      continue;
    }

    if (!response.ok || !response.body) {
      attempt += 1;
      await sleep(Math.min(1000 * 2 ** (attempt - 1), 15_000), options.signal);
      continue;
    }

    attempt = 0;
    options.onTransport?.("sse");
    setState("open");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    // 任意字节都证明连接活着；45s 静默即视作半开连接，主动断开重连。
    let watchdog: number | undefined;
    const armWatchdog = () => {
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => {
        void reader.cancel().catch(() => undefined);
      }, 45_000);
    };
    armWatchdog();

    // 只规范化新解码的 chunk（tailCR 处理 \r\n 跨 chunk 边界），
    // 避免对整段 buffer 反复 O(N²) 重分配。
    let tailCR = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        armWatchdog();
        let chunk = decoder.decode(value, { stream: true });
        if (tailCR) {
          chunk = `\r${chunk}`;
          tailCR = false;
        }
        if (chunk.endsWith("\r")) {
          tailCR = true;
          chunk = chunk.slice(0, -1);
        }
        buffer += chunk.replace(/\r\n/g, "\n");

        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const parsed = parseSseBlock(block);
          if (parsed) {
            if (parsed.event === "frame") {
              options.onFrame(parsed.data as BrowserStreamFrame);
            } else if (parsed.event === "status") {
              options.onStatus(parsed.data as BrowserStatusSnapshot);
            } else if (parsed.event === "cursor") {
              options.onCursor?.(parsed.data as BrowserCursorTelemetry);
            }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      /* 读取中断走重连 */
    } finally {
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
    }

    if (options.signal.aborted) {
      setState("closed");
      return;
    }

    attempt += 1;
    setState("reconnecting");
    await sleep(Math.min(1000 * 2 ** (attempt - 1), 15_000), options.signal);
  }

  setState("closed");
}
