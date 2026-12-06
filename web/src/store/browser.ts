import { useEffect } from "react";
import { create } from "zustand";
import {
  getBrowserScreenshot,
  getBrowserStatus,
  subscribeBrowserStream,
  type BrowserCursorTelemetry,
  type BrowserHandoffView,
  type BrowserStatusSnapshot,
  type BrowserStreamFrame,
  type BrowserStreamState,
} from "@/api/browser";
import { useConnectionStore } from "@/store/connection";

const STRIP_EXPANDED_KEY = "piko.browserStripExpanded";
const SCREENSHOT_FALLBACK_INITIAL_MS = 1_500;
const SCREENSHOT_FALLBACK_POLL_MS = 2_500;

function readStripExpanded(): boolean {
  try {
    const raw = window.sessionStorage.getItem(STRIP_EXPANDED_KEY);
    // 默认展开为对话内紧凑小窗；用户手动收起后在会话内记住收起偏好。
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

/**
 * 判断浏览器当前是否处于需要向用户展示窗口的活跃状态：
 * - 后端显式下发 running=true（按需已启动）或 mode !== "idle"（运行/接管/等待人工）；
 * - 平时 running=false && mode="idle" 时彻底隐藏，对话界面保持完全干净。
 */
export function isBrowserActive(status: BrowserStatusSnapshot | null): boolean {
  if (!status) return false;
  if (status.mode !== "idle") return true;
  return status.running === true;
}

export type BrowserLiveState = {
  /** 最近一次 status 快照（SSE browser.status / snapshot.browser / REST 兜底）。 */
  status: BrowserStatusSnapshot | null;
  /** 是否已经拿到过至少一次状态（区分“未加载”与“未配置”）。 */
  statusLoaded: boolean;
  /** 独立的待处理接管：browser.handoff.requested 先到、status 快照后到。 */
  pendingHandoff: BrowserHandoffView | null;
  /** 最新一帧二进制 JPEG Blob（WebSocket 30fps Canvas 路径）。 */
  frameBlob: Blob | null;
  /** 最新一帧的 dataURL（SSE / 截图兜底 / Mock 回退路径）。 */
  frameDataUrl: string | null;
  frameVersion: number;
  frameMeta: Pick<BrowserStreamFrame, "width" | "height" | "timestamp"> | null;
  /** 实时 AI 光标遥测（人工接管态自动隐藏）。 */
  cursor: BrowserCursorTelemetry | null;
  /** 实时测得帧率（每秒帧数）。 */
  fps: number;
  transport: "ws" | "sse" | "screenshot" | null;
  streamState: BrowserStreamState;
  /** 当前活跃观看者数（展开的紧凑小窗 + 放大窗口模态框 + 实时验证卡）。 */
  viewers: number;
  /** 对话页内联紧凑浏览器小窗是否展开（Agent 启动时默认展开，绝不自动弹全屏遮住对话）。 */
  stripExpanded: boolean;
  /** 仅在用户主动点击「放大 / 详细」或「放大窗口接管」时打开的大窗 / 手机 Sheet。 */
  windowOpen: boolean;

  setStatus: (status: BrowserStatusSnapshot) => void;
  refreshStatus: () => Promise<void>;
  setHandoff: (handoff: BrowserHandoffView) => void;
  resolveHandoff: (handoffId: string) => void;
  setFrame: (frame: BrowserStreamFrame | null) => void;
  setBinaryFrame: (blob: Blob, meta: { width: number; height: number; timestamp: number }) => void;
  setCursor: (cursor: BrowserCursorTelemetry | null) => void;
  setStripExpanded: (expanded: boolean) => void;
  setWindowOpen: (open: boolean) => void;
  acquireViewer: (baseUrl: string, maxWidth?: number) => void;
  releaseViewer: (baseUrl: string) => void;
  reset: () => void;
};

/* ------------------------------------------------------------------ */
/* 模块级实时推流生命周期：仅在有观看者时保持订阅                          */
/* ------------------------------------------------------------------ */

let streamAbort: AbortController | null = null;
let streamBaseUrl: string | null = null;
let streamMaxWidth = 1280;
let lastLiveFrameAt = 0;
let fallbackTimer: number | null = null;
const frameTimestamps: number[] = [];
// fps 状态发布节流：内部仍逐帧统计，但写入 store（会触发 React 订阅）最多 1Hz。
let lastFpsEmitAt = 0;

function recordFrameFps(now: number): number {
  frameTimestamps.push(now);
  const cutoff = now - 1000;
  while (frameTimestamps.length > 0 && frameTimestamps[0]! < cutoff) {
    frameTimestamps.shift();
  }
  return frameTimestamps.length;
}

/** 距上次 fps 写入 store 是否已满 1 秒（满则刷新 lastFpsEmitAt 并放行）。 */
function shouldEmitFps(now: number): boolean {
  if (now - lastFpsEmitAt < 1000) return false;
  lastFpsEmitAt = now;
  return true;
}

function clearScreenshotFallback(): void {
  if (fallbackTimer !== null) {
    window.clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
}

function scheduleScreenshotFallback(controller: AbortController, delayMs: number): void {
  clearScreenshotFallback();
  if (controller.signal.aborted || streamAbort !== controller) return;
  fallbackTimer = window.setTimeout(() => {
    fallbackTimer = null;
    if (controller.signal.aborted || streamAbort !== controller) return;
    const state = useBrowserStore.getState();
    const now = Date.now();
    // 若最近 2.5s 内已有实时 WS/SSE 帧流到达，则继续静默待命即可。
    if (lastLiveFrameAt > 0 && now - lastLiveFrameAt < SCREENSHOT_FALLBACK_POLL_MS) {
      scheduleScreenshotFallback(controller, SCREENSHOT_FALLBACK_POLL_MS);
      return;
    }
    if (state.status && !state.status.connected && state.status.running === false) {
      scheduleScreenshotFallback(controller, SCREENSHOT_FALLBACK_POLL_MS);
      return;
    }
    void getBrowserScreenshot()
      .then((shot) => {
        if (controller.signal.aborted || streamAbort !== controller) return;
        if (typeof shot.data === "string" && shot.data.length > 0) {
          useBrowserStore.getState().setFrame({
            mimeType: shot.mimeType,
            data: shot.data,
            width: shot.width,
            height: shot.height,
            timestamp: shot.capturedAt || Date.now(),
          });
          if (useBrowserStore.getState().transport === null) {
            useBrowserStore.setState({ transport: "screenshot" });
          }
        }
      })
      .catch(() => {
        /* 浏览器尚未就绪时静默重试 */
      })
      .finally(() => {
        if (!controller.signal.aborted && streamAbort === controller) {
          scheduleScreenshotFallback(controller, SCREENSHOT_FALLBACK_POLL_MS);
        }
      });
  }, delayMs);
}

function stopStream(): void {
  clearScreenshotFallback();
  streamAbort?.abort();
  streamAbort = null;
  streamBaseUrl = null;
  lastLiveFrameAt = 0;
  lastFpsEmitAt = 0;
  frameTimestamps.length = 0;
  useBrowserStore.setState({ streamState: "closed", transport: null, fps: 0 });
}

function startStream(baseUrl: string, maxWidth: number): void {
  stopStream();
  const controller = new AbortController();
  streamAbort = controller;
  streamBaseUrl = baseUrl;
  streamMaxWidth = maxWidth;
  lastLiveFrameAt = 0;

  // 若 WS/SSE 在 1.5s 内未推送首帧，自动走 /api/v1/browser/screenshot 定时兜底，绝不死黑屏。
  scheduleScreenshotFallback(controller, SCREENSHOT_FALLBACK_INITIAL_MS);

  void subscribeBrowserStream({
    baseUrl,
    maxWidth,
    preferWebSocket: true,
    signal: controller.signal,
    onFrame: (frame) => {
      lastLiveFrameAt = Date.now();
      useBrowserStore.getState().setFrame(frame);
    },
    onBinaryFrame: (blob, meta) => {
      lastLiveFrameAt = Date.now();
      useBrowserStore.getState().setBinaryFrame(blob, meta);
    },
    onStatus: (status) => useBrowserStore.getState().setStatus(status),
    onCursor: (cursor) => useBrowserStore.getState().setCursor(cursor),
    onTransport: (transport) => {
      if (streamAbort === controller) {
        useBrowserStore.setState({ transport });
      }
    },
    onState: (state) => {
      if (streamAbort === controller) {
        useBrowserStore.setState({ streamState: state });
      }
    },
  }).catch(() => {
    /* 订阅循环内部已重连兜底；真正抛出的错误静默 */
  });
}

export const useBrowserStore = create<BrowserLiveState>((set, get) => ({
  status: null,
  statusLoaded: false,
  pendingHandoff: null,
  frameBlob: null,
  frameDataUrl: null,
  frameVersion: 0,
  frameMeta: null,
  cursor: null,
  fps: 0,
  transport: null,
  streamState: "closed",
  viewers: 0,
  stripExpanded: readStripExpanded(),
  windowOpen: false,

  setStatus: (status) => {
    const hideCursor = status.mode === "human_takeover" || status.mode === "idle";
    set((prev) => {
      const wasActive = isBrowserActive(prev.status);
      const nextActive = isBrowserActive(status);
      const hasHandoff = status.pendingHandoff !== null;

      // 浏览器休眠/关闭：收起放大窗并清空旧画面，下次启动不闪旧帧。
      if (!nextActive && !hasHandoff) {
        return {
          status,
          statusLoaded: true,
          pendingHandoff: null,
          windowOpen: false,
          frameBlob: null,
          frameDataUrl: null,
          frameMeta: null,
          fps: 0,
          ...(prev.cursor?.visible
            ? { cursor: { ...prev.cursor, visible: false, clicking: false } }
            : {}),
        };
      }

      // Agent 刚启动新浏览器会话：桌面和手机默认在对话内展开紧凑小窗（绝不主动弹全屏模态框）。
      const autoExpandInline = !wasActive && nextActive && !hasHandoff;
      return {
        status,
        statusLoaded: true,
        pendingHandoff: status.pendingHandoff,
        ...(autoExpandInline ? { stripExpanded: true } : {}),
        ...(hideCursor && prev.cursor?.visible
          ? { cursor: { ...prev.cursor, visible: false, clicking: false } }
          : {}),
      };
    });
  },

  refreshStatus: async () => {
    try {
      const status = await getBrowserStatus();
      get().setStatus(status);
    } catch {
      // 旧服务端没有浏览器接口：保持未配置空态，不打断主流程。
      set({ statusLoaded: true });
    }
  },

  setHandoff: (handoff) => {
    if (handoff.status !== "pending") return;
    set({ pendingHandoff: handoff });
  },

  resolveHandoff: (handoffId) => {
    const current = get().pendingHandoff;
    if (current && current.id === handoffId) {
      set({ pendingHandoff: null });
    }
    const status = get().status;
    if (status?.pendingHandoff?.id === handoffId) {
      set({ status: { ...status, pendingHandoff: null } });
    }
  },

  setFrame: (frame) => {
    if (!frame) {
      set({ frameBlob: null, frameDataUrl: null, frameMeta: null, fps: 0 });
      return;
    }
    const now = Date.now();
    const fps = recordFrameFps(now);
    set((prev) => ({
      frameBlob: null,
      frameDataUrl: `data:${frame.mimeType};base64,${frame.data}`,
      frameVersion: prev.frameVersion + 1,
      frameMeta: {
        width: frame.width,
        height: frame.height,
        timestamp: frame.timestamp,
      },
      // fps 最多 1Hz 写一次，避免每帧都广播给订阅方。
      ...(shouldEmitFps(now) ? { fps } : {}),
    }));
  },

  setBinaryFrame: (blob, meta) => {
    const now = Date.now();
    const fps = recordFrameFps(now);
    set((prev) => ({
      frameBlob: blob,
      frameDataUrl: null,
      frameVersion: prev.frameVersion + 1,
      frameMeta: meta,
      ...(shouldEmitFps(now) ? { fps } : {}),
    }));
  },

  setCursor: (cursor) => {
    const mode = get().status?.mode;
    if (cursor && (mode === "human_takeover" || mode === "idle")) {
      set({ cursor: { ...cursor, visible: false, clicking: false } });
      return;
    }
    set({ cursor });
  },

  setStripExpanded: (expanded) => {
    set({ stripExpanded: expanded });
    try {
      window.sessionStorage.setItem(STRIP_EXPANDED_KEY, expanded ? "1" : "0");
    } catch {
      /* 会话级记忆失败无妨 */
    }
  },

  setWindowOpen: (open) => {
    set((prev) => ({
      windowOpen: open,
      // 打开放大窗口时收起对话内联小窗，避免双画布并发订阅。
      ...(open && prev.stripExpanded ? { stripExpanded: false } : {}),
    }));
  },

  acquireViewer: (baseUrl, maxWidth = 1280) => {
    const { viewers } = get();
    set({ viewers: viewers + 1 });
    if (viewers === 0 || streamBaseUrl !== baseUrl || maxWidth > streamMaxWidth) {
      startStream(baseUrl, Math.max(maxWidth, viewers === 0 ? maxWidth : streamMaxWidth));
    }
  },

  releaseViewer: () => {
    const { viewers } = get();
    const next = Math.max(0, viewers - 1);
    set({ viewers: next });
    if (next === 0) stopStream();
  },

  reset: () => {
    stopStream();
    set({
      status: null,
      statusLoaded: false,
      pendingHandoff: null,
      frameBlob: null,
      frameDataUrl: null,
      frameVersion: 0,
      frameMeta: null,
      cursor: null,
      fps: 0,
      windowOpen: false,
    });
  },
}));

/**
 * 挂载期间声明「我在看实时画面」：第一个观看者开启实时推流（WS 二进制优先 + SSE 回退 + 截图兜底），
 * 最后一个离开时中止（服务端同步停止 CDP Screencast 节能）。
 */
export function useBrowserStreamViewer(maxWidth = 1280, enabled = true): void {
  const baseUrl = useConnectionStore((state) => state.baseUrl);
  useEffect(() => {
    if (!enabled || baseUrl === "") return;
    const store = useBrowserStore.getState();
    store.acquireViewer(baseUrl, maxWidth);
    return () => {
      useBrowserStore.getState().releaseViewer(baseUrl);
    };
  }, [baseUrl, enabled, maxWidth]);
}
