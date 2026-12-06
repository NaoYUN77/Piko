import type { CdpBrowserClient, ScreencastFrame, ScreencastOptions } from "./cdp-client.js";
import type {
  BrowserControlMode,
  BrowserCursorTelemetry,
  BrowserHandoffView,
  BrowserInputEvent,
  BrowserStatusSnapshot,
  BrowserStepItem,
} from "./types.js";

export type {
  BrowserControlMode,
  BrowserCursorTelemetry,
  BrowserInputEvent,
  BrowserStatusSnapshot,
  BrowserStepItem,
} from "./types.js";
export type { ScreencastFrame, ScreencastOptions } from "./cdp-client.js";

export class BrowserSessionBusyError extends Error {
  readonly code: string;

  constructor(message = "The browser session is busy.", code: string = "BROWSER_SESSION_BUSY") {
    super(message);
    this.name = "BrowserSessionBusyError";
    this.code = code;
  }
}

export class BrowserNotInteractiveError extends Error {
  readonly code = "BROWSER_NOT_INTERACTIVE";

  constructor(message = "Browser input is only accepted during human takeover or while awaiting human help.") {
    super(message);
    this.name = "BrowserNotInteractiveError";
  }
}

export class BrowserLease {
  readonly ownerId: string;
  readonly client: CdpBrowserClient | null;
  private readonly onRelease: () => void;
  private releasedFlag = false;

  constructor(ownerId: string, client: CdpBrowserClient | null, onRelease: () => void) {
    this.ownerId = ownerId;
    this.client = client;
    this.onRelease = onRelease;
  }

  get released(): boolean {
    return this.releasedFlag;
  }

  async release(): Promise<void> {
    if (this.releasedFlag) return;
    this.releasedFlag = true;
    this.onRelease();
  }
}

export type BrowserSessionOptions = {
  readonly configured: boolean;
  readonly clientFactory?: () => Promise<CdpBrowserClient> | CdpBrowserClient;
  readonly controlUrl?: string;
  readonly idleStopMs?: number;
  /** Whether a TigerVNC endpoint is configured for full-screen noVNC streaming. */
  readonly vncAvailable?: boolean;
  readonly controlFetch?: typeof fetch;
};

type LeaseWaiter = {
  readonly ownerId: string;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (lease: BrowserLease) => void;
  readonly reject: (error: Error) => void;
  settled: boolean;
  onAbort: (() => void) | undefined;
};

const MAX_STEPS = 50;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
const WATCH_FPS = 15;
const WATCH_QUALITY = 75;
const INTERACTIVE_FPS = 30;
const INTERACTIVE_QUALITY = 62;
const DEFAULT_IDLE_STOP_MS = 180_000;
const CONTROL_START_TIMEOUT_MS = 30_000;
const CONTROL_STOP_TIMEOUT_MS = 12_000;
const FRESH_FRAME_THRESHOLD_MS = 300;

export type ViewerOptions = {
  readonly maxWidth?: number;
};

type ViewerEntry = {
  readonly onFrame: (frame: ScreencastFrame) => void;
  maxWidth: number;
};

export class BrowserSessionManager {
  private readonly configured: boolean;
  private readonly clientFactory: (() => Promise<CdpBrowserClient> | CdpBrowserClient) | undefined;
  private readonly controlUrl: string | undefined;
  private readonly idleStopMs: number;
  private readonly explicitIdleStop: boolean;
  private readonly vncAvailable: boolean;
  private readonly controlFetch: typeof fetch;
  private vncViewers = 0;

  private activeClient: CdpBrowserClient | null = null;
  private clientPromise: Promise<CdpBrowserClient | null> | null = null;
  private browserRunning = false;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly waiters: LeaseWaiter[] = [];
  private lease: BrowserLease | null = null;
  private starting = false;
  private shuttingDown = false;

  private controlMode: BrowserControlMode = "idle";
  private activeSubagent: string | null = null;
  private pendingHandoffView: BrowserHandoffView | null = null;

  private steps: BrowserStepItem[] = [];
  private nextStepIndex = 0;
  private nextStepId = 0;

  private readonly viewers = new Map<(frame: ScreencastFrame) => void, ViewerEntry>();
  private screencastClient: CdpBrowserClient | null = null;
  private lastFrame: ScreencastFrame | null = null;
  private lastFrameAt = 0;
  private readonly listeners = new Set<(snapshot: BrowserStatusSnapshot) => void>();
  private readonly cursorListeners = new Set<(cursor: BrowserCursorTelemetry) => void>();
  private lastCursor: BrowserCursorTelemetry | null = null;

  constructor(opts: BrowserSessionOptions) {
    this.configured = opts.configured;
    this.clientFactory = opts.clientFactory;
    const trimmedControl = opts.controlUrl?.trim().replace(/\/+$/, "");
    this.controlUrl = trimmedControl ? trimmedControl : undefined;
    this.explicitIdleStop = opts.idleStopMs !== undefined;
    this.idleStopMs = opts.idleStopMs ?? DEFAULT_IDLE_STOP_MS;
    this.vncAvailable = opts.vncAvailable === true;
    this.controlFetch = opts.controlFetch ?? fetch;
  }

  get mode(): BrowserControlMode {
    return this.controlMode;
  }

  acquire(ownerId: string, signal?: AbortSignal): Promise<BrowserLease> {
    return new Promise<BrowserLease>((resolve, reject) => {
      if (this.shuttingDown) {
        reject(new BrowserSessionBusyError("The browser session manager is shutting down."));
        return;
      }
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      const waiter: LeaseWaiter = { ownerId, signal, resolve, reject, settled: false, onAbort: undefined };
      if (signal !== undefined) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          waiter.settled = true;
          reject(abortReason(signal));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
      void this.pump();
    });
  }

  currentLease(): BrowserLease | null {
    return this.lease;
  }

  setMode(mode: BrowserControlMode, subagentId?: string | null): void {
    this.controlMode = mode;
    if (mode === "agent_running" || mode === "awaiting_human") {
      this.activeSubagent = subagentId ?? this.activeSubagent;
    } else {
      this.activeSubagent = null;
    }
    if ((mode === "human_takeover" || mode === "idle") && this.lastCursor?.visible) {
      this.emitCursor({
        ...this.lastCursor,
        clicking: false,
        visible: false,
        timestamp: Date.now(),
      });
    }
    if (mode === "idle") {
      this.scheduleIdleStopIfEligible();
    } else {
      this.clearIdleTimer();
    }
    this.notify();
    if (this.viewers.size > 0) {
      void this.reconfigureScreencast();
    }
  }

  setPendingHandoff(view: BrowserHandoffView | null): void {
    this.pendingHandoffView = view;
    if (view !== null) {
      this.clearIdleTimer();
    } else {
      this.scheduleIdleStopIfEligible();
    }
    this.notify();
  }

  pushStep(
    step: Pick<BrowserStepItem, "tool" | "summary">
      & Partial<Pick<BrowserStepItem, "id" | "status" | "startedAt" | "finishedAt" | "durationMs">>,
  ): BrowserStepItem {
    const item: BrowserStepItem = {
      id: step.id ?? `step-${++this.nextStepId}`,
      index: this.nextStepIndex++,
      tool: step.tool,
      summary: step.summary,
      status: step.status ?? "running",
      startedAt: step.startedAt ?? Date.now(),
      finishedAt: step.finishedAt ?? null,
      ...(step.durationMs === undefined ? {} : { durationMs: step.durationMs }),
    };
    this.steps.push(item);
    if (this.steps.length > MAX_STEPS) this.steps.splice(0, this.steps.length - MAX_STEPS);
    this.notify();
    return item;
  }

  updateStep(id: string, patch: Partial<BrowserStepItem>): void {
    const index = this.steps.findIndex((step) => step.id === id);
    if (index < 0) return;
    const current = this.steps[index];
    if (current === undefined) return;
    const base: BrowserStepItem = { ...current, ...patch, id: current.id, index: current.index };
    const durationMs = patch.durationMs ?? (base.finishedAt !== null
      ? Math.max(0, base.finishedAt - base.startedAt)
      : undefined);
    this.steps[index] = durationMs === undefined ? base : { ...base, durationMs };
    this.notify();
  }

  clearSteps(): void {
    this.steps = [];
    this.notify();
  }

  addViewer(onFrame: (frame: ScreencastFrame) => void, opts: ViewerOptions = {}): () => void {
    const maxWidth = clampViewerWidth(opts.maxWidth);
    this.viewers.set(onFrame, { onFrame, maxWidth });
    if (this.lastFrame !== null && Date.now() - this.lastFrameAt <= FRESH_FRAME_THRESHOLD_MS) {
      const cached = this.lastFrame;
      queueMicrotask(() => {
        if (this.viewers.has(onFrame)) {
          try {
            onFrame(cached);
          } catch {
          }
        }
      });
    } else if (this.screencastClient !== null) {
      void this.refreshFrame(FRESH_FRAME_THRESHOLD_MS);
    }
    void this.syncScreencast();
    return () => {
      this.viewers.delete(onFrame);
      void this.syncScreencast();
    };
  }

  /** Track an active noVNC viewer so idle auto-stop stays paused while the user is watching. */
  addVncViewer(): () => void {
    this.vncViewers += 1;
    this.clearIdleTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.vncViewers = Math.max(0, this.vncViewers - 1);
      if (this.vncViewers === 0) {
        this.scheduleIdleStopIfEligible();
      }
    };
  }

  async ensureStarted(): Promise<void> {
    this.clearIdleTimer();
    if (this.stopPromise !== null) {
      await this.stopPromise;
    }
    if (this.controlUrl !== undefined && !this.browserRunning) {
      if (this.startPromise === null) {
        this.startPromise = this.callLauncher("/start", CONTROL_START_TIMEOUT_MS)
          .then(() => {
            this.browserRunning = true;
            this.notify();
          })
          .finally(() => {
            this.startPromise = null;
          });
      }
      await this.startPromise;
    }
    const client = await this.ensureClient();
    if (client !== null) {
      this.browserRunning = true;
      this.notify();
      if (this.viewers.size > 0) {
        void this.syncScreencast();
      }
    }
  }

  async stop(): Promise<void> {
    this.clearIdleTimer();
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopPromise = (async () => {
      const scClient = this.screencastClient;
      this.screencastClient = null;
      if (scClient !== null) {
        await Promise.resolve(scClient.stopScreencast()).catch(() => {});
      }
      const client = this.activeClient;
      this.activeClient = null;
      this.clientPromise = null;
      this.lastFrame = null;
      this.lastFrameAt = 0;
      if (client !== null) {
        await Promise.resolve(client.close()).catch(() => {});
      }
      if (this.lastCursor?.visible) {
        this.emitCursor({
          ...this.lastCursor,
          clicking: false,
          visible: false,
          timestamp: Date.now(),
        });
      }
      this.controlMode = "idle";
      this.activeSubagent = null;
      this.pendingHandoffView = null;
      const wasRunning = this.browserRunning;
      this.browserRunning = false;
      if (this.controlUrl !== undefined && wasRunning) {
        await this.callLauncher("/stop", CONTROL_STOP_TIMEOUT_MS).catch(() => {});
      }
      this.notify();
    })();
    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }

  async captureScreenshot(opts?: { quality?: number }): Promise<{
    readonly mimeType: string;
    readonly data: string;
    readonly url: string;
    readonly title: string;
    readonly width: number;
    readonly height: number;
  } | null> {
    const client = this.activeClient;
    if (client === null || !client.isConnected() || typeof client.screenshot !== "function") {
      return null;
    }
    try {
      const shot = await client.screenshot({ format: "jpeg", quality: opts?.quality ?? 70 });
      if (typeof shot.data !== "string" || shot.data.length === 0) return null;
      const now = Date.now();
      this.lastFrame = {
        mimeType: shot.mimeType,
        data: shot.data,
        width: shot.width,
        height: shot.height,
        timestamp: now,
      };
      this.lastFrameAt = now;
      return {
        mimeType: shot.mimeType,
        data: shot.data,
        url: client.currentUrl(),
        title: client.currentTitle(),
        width: shot.width,
        height: shot.height,
      };
    } catch {
      return null;
    }
  }

  async refreshFrame(staleMs = 0): Promise<void> {
    if (this.viewers.size === 0) return;
    if (staleMs > 0 && this.lastFrame !== null && Date.now() - this.lastFrameAt <= staleMs) {
      return;
    }
    const shot = await this.captureScreenshot({ quality: this.screencastProfile().quality });
    if (shot === null) return;
    const frame: ScreencastFrame = {
      mimeType: shot.mimeType,
      data: shot.data,
      width: shot.width,
      height: shot.height,
      timestamp: Date.now(),
    };
    this.deliverFrame(frame);
  }

  updateViewerWidth(onFrame: (frame: ScreencastFrame) => void, maxWidth: number): void {
    const entry = this.viewers.get(onFrame);
    if (entry === undefined) return;
    const clamped = clampViewerWidth(maxWidth);
    if (entry.maxWidth === clamped) return;
    entry.maxWidth = clamped;
    void this.reconfigureScreencast();
  }

  viewerCount(): number {
    return this.viewers.size;
  }

  emitCursor(cursor: BrowserCursorTelemetry): void {
    const effective: BrowserCursorTelemetry = this.controlMode === "human_takeover"
      ? { ...cursor, clicking: false, visible: false }
      : cursor;
    this.lastCursor = effective;
    for (const listener of this.cursorListeners) {
      try {
        listener(effective);
      } catch {
      }
    }
  }

  addCursorListener(listener: (cursor: BrowserCursorTelemetry) => void): () => void {
    this.cursorListeners.add(listener);
    if (this.lastCursor !== null && this.lastCursor.visible) {
      try {
        listener(this.lastCursor);
      } catch {
      }
    }
    return () => this.cursorListeners.delete(listener);
  }

  screencastProfile(): Required<ScreencastOptions> {
    const interactive = this.controlMode === "human_takeover" || this.controlMode === "awaiting_human";
    let maxWidth: number = DEFAULT_VIEWPORT.width;
    if (this.viewers.size > 0) {
      maxWidth = 0;
      for (const entry of this.viewers.values()) {
        if (entry.maxWidth > maxWidth) maxWidth = entry.maxWidth;
      }
      maxWidth = clampViewerWidth(maxWidth);
    }
    const viewport = this.activeClient?.viewport ?? DEFAULT_VIEWPORT;
    const ratio = viewport.height / Math.max(1, viewport.width);
    return {
      maxFrameRate: interactive ? INTERACTIVE_FPS : WATCH_FPS,
      quality: interactive ? INTERACTIVE_QUALITY : WATCH_QUALITY,
      maxWidth,
      maxHeight: Math.max(200, Math.round(maxWidth * ratio)),
      everyNthFrame: 1,
    };
  }

  async navigateAction(action: "back" | "forward" | "reload"): Promise<void> {
    this.clearIdleTimer();
    const client = this.activeClient ?? (this.controlUrl === undefined ? await this.ensureClient() : null);
    if (client === null) throw new BrowserNotInteractiveError("The browser is not connected.");
    if (action === "back") await client.navigateBack?.();
    else if (action === "forward") await client.navigateForward?.();
    else await client.reload?.();
    this.notify();
    void this.refreshFrame(0);
    if (this.controlMode === "idle") this.scheduleIdleStopIfEligible();
  }

  async dispatchInput(event: BrowserInputEvent): Promise<void> {
    if (this.controlMode !== "human_takeover" && this.controlMode !== "awaiting_human") {
      throw new BrowserNotInteractiveError();
    }
    this.clearIdleTimer();
    const client = this.activeClient ?? (this.controlUrl === undefined ? await this.ensureClient() : null);
    if (client === null) throw new BrowserNotInteractiveError("The browser is not connected.");
    switch (event.type) {
      case "click":
        await client.click({ x: event.x, y: event.y, button: event.button, clickCount: event.clickCount });
        return;
      case "mousedown":
        await client.dispatchMouse("mousePressed", event.x, event.y, { button: event.button ?? "left" });
        return;
      case "mouseup":
        await client.dispatchMouse("mouseReleased", event.x, event.y, { button: event.button ?? "left" });
        return;
      case "mousemove":
        await client.dispatchMouse("mouseMoved", event.x, event.y);
        return;
      case "wheel":
        await client.scroll(event.deltaX, event.deltaY, event.x, event.y);
        return;
      case "type":
        await client.typeText(event.text);
        return;
      case "key":
        await client.pressKey(event.key, event.code);
        return;
    }
  }

  async resetSession(): Promise<void> {
    if (this.controlMode === "agent_running") {
      throw new BrowserSessionBusyError(
        "A browser task is running; abort it before resetting the session.",
        "BROWSER_BUSY",
      );
    }
    if (this.controlUrl !== undefined && !this.browserRunning) {
      await this.ensureStarted();
    }
    const client = await this.ensureClient();
    await client?.clearBrowserState();
    this.notify();
    void this.refreshFrame(0);
    if (this.controlMode === "idle") this.scheduleIdleStopIfEligible();
  }

  status(): BrowserStatusSnapshot {
    const client = this.activeClient;
    const connected = client?.isConnected() ?? false;
    const interactive = this.controlMode === "human_takeover" || this.controlMode === "awaiting_human";
    const running = this.controlUrl !== undefined
      ? this.browserRunning
      : (this.browserRunning || connected || this.controlMode !== "idle");
    return {
      configured: this.configured,
      connected,
      running,
      mode: this.controlMode,
      url: client?.currentUrl() ?? "",
      title: client?.currentTitle() ?? "",
      viewport: client?.viewport ?? { ...DEFAULT_VIEWPORT },
      activeSubagentId: this.activeSubagent,
      steps: [...this.steps],
      pendingHandoff: this.pendingHandoffView,
      targetFps: interactive ? INTERACTIVE_FPS : WATCH_FPS,
      ...(this.vncAvailable ? { vncAvailable: true } : {}),
      updatedAt: Date.now(),
    };
  }

  subscribe(listener: (snapshot: BrowserStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearIdleTimer();
    for (const waiter of this.waiters.splice(0)) {
      waiter.settled = true;
      if (waiter.onAbort !== undefined) waiter.signal?.removeEventListener("abort", waiter.onAbort);
      waiter.reject(new BrowserSessionBusyError("The browser session manager is shutting down."));
    }
    this.lease = null;
    this.viewers.clear();
    this.screencastClient = null;
    this.listeners.clear();
    this.cursorListeners.clear();
    this.lastCursor = null;
    this.lastFrame = null;
    this.lastFrameAt = 0;
    const client = this.activeClient;
    this.activeClient = null;
    this.clientPromise = null;
    const wasRunning = this.browserRunning;
    this.browserRunning = false;
    try {
      await client?.close();
    } catch {
    }
    if (this.controlUrl !== undefined && wasRunning) {
      await this.callLauncher("/stop", CONTROL_STOP_TIMEOUT_MS).catch(() => {});
    }
  }

  private async pump(): Promise<void> {
    if (this.lease !== null || this.starting || this.shuttingDown) return;
    const waiter = this.waiters[0];
    if (waiter === undefined) return;
    this.starting = true;
    this.clearIdleTimer();
    try {
      await this.ensureStarted();
      const client = await this.ensureClient();
      if (!this.waiters.includes(waiter)) return;
      this.waiters.shift();
      waiter.settled = true;
      if (waiter.onAbort !== undefined) waiter.signal?.removeEventListener("abort", waiter.onAbort);
      const lease = new BrowserLease(waiter.ownerId, client, () => this.releaseLease(lease));
      this.lease = lease;
      this.activeSubagent = waiter.ownerId;
      if (this.controlMode === "idle") this.controlMode = "agent_running";
      this.notify();
      waiter.resolve(lease);
    } catch (error) {
      const index = this.waiters.indexOf(waiter);
      if (index >= 0) this.waiters.splice(index, 1);
      if (!waiter.settled) {
        waiter.settled = true;
        if (waiter.onAbort !== undefined) waiter.signal?.removeEventListener("abort", waiter.onAbort);
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      this.starting = false;
      if (this.lease === null) {
        if (this.waiters.length > 0) void this.pump();
        else this.scheduleIdleStopIfEligible();
      }
    }
  }

  private releaseLease(lease: BrowserLease): void {
    if (this.lease !== lease) return;
    this.lease = null;
    if (this.activeSubagent === lease.ownerId) this.activeSubagent = null;
    if (this.controlMode === "agent_running" || this.controlMode === "awaiting_human") {
      this.controlMode = "idle";
    }
    this.notify();
    if (this.waiters.length > 0) {
      void this.pump();
    } else {
      this.scheduleIdleStopIfEligible();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleStopIfEligible(): void {
    this.clearIdleTimer();
    if (this.shuttingDown) return;
    if (this.idleStopMs <= 0) return;
    if (this.controlUrl === undefined && !this.explicitIdleStop) return;
    if (!this.browserRunning) return;
    if (this.lease !== null || this.waiters.length > 0) return;
    if (this.controlMode !== "idle") return;
    if (this.pendingHandoffView !== null) return;
    if (this.vncViewers > 0) return;

    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (
        this.shuttingDown ||
        !this.browserRunning ||
        this.lease !== null ||
        this.waiters.length > 0 ||
        this.controlMode !== "idle" ||
        this.pendingHandoffView !== null ||
        this.vncViewers > 0
      ) {
        return;
      }
      void this.stop().catch(() => {});
    }, this.idleStopMs);
    this.idleTimer.unref?.();
  }

  private async callLauncher(path: "/start" | "/stop", timeoutMs: number): Promise<void> {
    if (this.controlUrl === undefined) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const response = await this.controlFetch(`${this.controlUrl}${path}`, {
        method: "POST",
        signal: controller.signal,
      });
      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const body = (await response.json()) as { error?: unknown };
          if (typeof body?.error === "string" && body.error) detail = body.error;
        } catch {
        }
        throw new Error(`Browser launcher ${path} failed: ${detail}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private deliverFrame(frame: ScreencastFrame): void {
    this.lastFrame = frame;
    this.lastFrameAt = Date.now();
    for (const entry of this.viewers.values()) {
      try {
        entry.onFrame(frame);
      } catch {
      }
    }
  }

  private ensureClient(): Promise<CdpBrowserClient | null> {
    if (this.clientFactory === undefined) return Promise.resolve(null);
    if (this.activeClient !== null && this.activeClient.isConnected()) {
      return Promise.resolve(this.activeClient);
    }
    if (this.clientPromise !== null) return this.clientPromise;
    const pending = Promise.resolve(this.clientFactory())
      .then(async (client) => {
        const wasConnected = client.isConnected();
        if (!wasConnected) await client.connect();
        if (this.shuttingDown || this.clientPromise !== pending) {
          await Promise.resolve(client.close()).catch(() => {});
          return null;
        }
        this.activeClient = client;
        this.browserRunning = true;
        if (this.screencastClient !== null && (!wasConnected || this.screencastClient !== client)) {
          this.screencastClient = null;
          void this.syncScreencast();
        }
        return client;
      })
      .finally(() => {
        if (this.clientPromise === pending) this.clientPromise = null;
      });
    this.clientPromise = pending;
    return pending;
  }

  private async syncScreencast(): Promise<void> {
    if (this.viewers.size === 0) {
      const client = this.screencastClient;
      this.screencastClient = null;
      if (client !== null) await Promise.resolve(client.stopScreencast()).catch(() => {});
      return;
    }
    if (this.controlUrl !== undefined && !this.browserRunning) {
      return;
    }
    const client = this.activeClient ?? (await this.ensureClient());
    if (client === null) return;
    if (this.screencastClient === client) {
      await this.reconfigureScreencast();
      if (this.lastFrame === null || Date.now() - this.lastFrameAt > FRESH_FRAME_THRESHOLD_MS) {
        void this.refreshFrame(FRESH_FRAME_THRESHOLD_MS);
      }
      return;
    }
    this.screencastClient = client;
    try {
      const profile = this.screencastProfile();
      await Promise.resolve(client.startScreencast((frame) => {
        this.deliverFrame(frame);
      }, profile));
      if (this.lastFrame === null || Date.now() - this.lastFrameAt > FRESH_FRAME_THRESHOLD_MS) {
        void this.refreshFrame(FRESH_FRAME_THRESHOLD_MS);
      }
    } catch {
      if (this.screencastClient === client) this.screencastClient = null;
    }
  }

  private async reconfigureScreencast(): Promise<void> {
    const client = this.screencastClient;
    if (client === null || this.viewers.size === 0) return;
    const reconfigure = (client as { reconfigureScreencast?: (opts: ScreencastOptions) => Promise<void> }).reconfigureScreencast;
    if (typeof reconfigure !== "function") return;
    const profile = this.screencastProfile();
    await Promise.resolve(reconfigure.call(client, profile)).catch(() => {});
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.status();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
      }
    }
  }
}

function clampViewerWidth(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return DEFAULT_VIEWPORT.width;
  return Math.max(320, Math.min(1920, Math.round(raw)));
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("The browser lease request was aborted.");
}
