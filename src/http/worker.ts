import type { HistoryPage, UiMessage } from "./projection.js";
import type { EventHub } from "./events.js";
import type { LiveStreamSnapshot } from "./live-stream.js";
import type { AgentGate } from "./agent-gate.js";
import type { ModelSelectionService } from "../model-control.js";
import type { MessageAttachment, MessageAttachmentView, TextRequest } from "../messages.js";
import { parseAttachmentsJson, type RequestModelInfo, type WebRequestRow, type WebRequestStatus, type WebRequestStore } from "./store.js";
import type { UploadStore } from "./uploads.js";

export type SteerSubmission = {
  status(): Promise<"queued" | "placed" | "done" | "unanswered">;
  abort(): Promise<"aborted" | "already_placed" | "settled">;
};

export type WebAgent = {
  reply(request: TextRequest, signal: AbortSignal): Promise<string | undefined>;
  steer(request: TextRequest): Promise<{
    readonly steerId: string;
    readonly done: Promise<UiMessage | undefined>;
    readonly submission: SteerSubmission;
  }>;
  abort(): Promise<void>;
  history(options?: { readonly before?: string; readonly limit?: number }): Promise<HistoryPage>;
  liveSnapshot?(): LiveStreamSnapshot | null;
  modelService: ModelSelectionService;
};

export type RequestWorkerOptions = {
  readonly store: WebRequestStore;
  readonly agent: WebAgent;
  readonly hub: EventHub;
  readonly ownerId: string;
  readonly uploads?: UploadStore;
  readonly gate?: AgentGate;
  readonly log?: (line: string) => void;
  readonly shutdownTimeoutMs?: number;
};

export type PromoteResult =
  | { readonly ok: true; readonly mode: "steered"; readonly steerId: string }
  | { readonly ok: true; readonly mode: "started" }
  | {
    readonly ok: false;
    readonly reason: "not_queued";
    readonly requestStatus: WebRequestStatus | null;
  };

type ActiveRun = {
  readonly requestId: string;
  readonly controller: AbortController;
  readonly done: Promise<void>;
};

type PendingSteer = {
  readonly steerId: string;
  readonly requestId: string;
  readonly queueRequestId: string | undefined;
  readonly submission: SteerSubmission;
};

type LoopOutcome = { kind: "busy"; done: Promise<void> } | { kind: "idle" } | { kind: "started" };

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  MODEL_UNAVAILABLE: "模型暂时不可用",
  MODEL_INCOMPATIBLE: "所选模型不支持本次请求（例如包含图片），请先切换模型",
  AGENT_TIMEOUT: "回复超时，请重试",
  AGENT_UNANSWERED: "模型没有给出回复，请重试",
  AGENT_TRUNCATED: "回复过长被截断，请重试",
  EMPTY_REPLY: "模型没有返回内容，请重试",
  AGENT_LOOP_DETECTED: "检测到重复工具调用，已停止",
  AGENT_SESSION_FAILED: "服务内部错误，请重启服务后重试",
  PROCESS_INTERRUPTED: "服务重启，请重试",
  ABORTED: "已停止",
};

export function safeErrorMessage(code: string): string {
  return ERROR_MESSAGES[code] ?? "回复失败，请重试";
}

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code;
  return "EXECUTION_ERROR";
}

export class RequestWorker {
  private readonly store: WebRequestStore;
  private readonly agent: WebAgent;
  private readonly hub: EventHub;
  private readonly ownerId: string;
  private readonly uploads: UploadStore | undefined;
  private readonly gate: AgentGate | undefined;
  private readonly log: (line: string) => void;
  private readonly shutdownTimeoutMs: number;
  private closed = false;
  private wakeUp: (() => void) | undefined;
  private loopPromise: Promise<void> | undefined;
  private running: ActiveRun | undefined;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private transition: Promise<unknown> = Promise.resolve();
  private readonly admittedSteers = new Set<string>();
  private readonly pendingSteers = new Map<string, PendingSteer>();

  constructor(options: RequestWorkerOptions) {
    this.store = options.store;
    this.agent = options.agent;
    this.hub = options.hub;
    this.ownerId = options.ownerId;
    this.uploads = options.uploads;
    this.gate = options.gate;
    this.log = options.log ?? ((line) => console.error(line));
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 15_000;
  }

  get runningRequestId(): string | undefined {
    return this.running?.requestId;
  }

  start(): void {
    if (this.loopPromise !== undefined) return;
    this.store.cleanup();
    this.cleanupTimer = setInterval(() => {
      try {
        this.store.cleanup();
      } catch (error) {
        this.log(`web_requests cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, 6 * 60 * 60 * 1000);
    this.cleanupTimer.unref();
    this.loopPromise = this.loop();
  }

  notify(): void {
    const wake = this.wakeUp;
    this.wakeUp = undefined;
    wake?.();
  }

  private waitForWork(): Promise<void> {
    return new Promise((resolve) => {
      this.wakeUp = resolve;
      const timer = setTimeout(() => {
        if (this.wakeUp === resolve) this.wakeUp = undefined;
        resolve();
      }, 1_000);
      timer.unref();
    });
  }

  private serialize<T>(work: () => T | Promise<T>): Promise<T> {
    const previous = this.transition;
    let release!: () => void;
    this.transition = new Promise<void>((resolve) => {
      release = resolve;
    });
    const result = (async () => {
      await previous;
      return work();
    })();
    return result.finally(release);
  }

  private async loop(): Promise<void> {
    while (!this.closed) {
      const outcome = await this.serialize((): LoopOutcome => {
        if (this.running !== undefined) return { kind: "busy", done: this.running.done };
        const row = this.store.claimNext();
        if (row === undefined) return { kind: "idle" };
        this.broadcastQueue();
        this.beginRun(row);
        return { kind: "started" };
      });
      if (outcome.kind === "busy") {
        await outcome.done;
        continue;
      }
      if (outcome.kind === "idle") await this.waitForWork();
    }
  }

  private beginRun(row: WebRequestRow): void {
    const controller = new AbortController();
    const settled = Promise.withResolvers<void>();
    const active: ActiveRun = { requestId: row.request_id, controller, done: settled.promise };
    this.running = active;
    this.hub.broadcast("request.running", {
      requestId: row.request_id,
      clientMessageId: row.client_message_id,
    });
    void this.execute(row, controller).finally(() => {
      if (this.running === active) this.running = undefined;
      settled.resolve();
    });
  }

  private broadcastQueue(): void {
    this.hub.broadcast("queue.changed", { items: this.store.listQueued() });
  }

  private resolveAttachments(views: readonly MessageAttachmentView[]): MessageAttachment[] {
    if (views.length === 0) return [];
    return views.map((view) => {
      const record = this.uploads?.get(view.id);
      return record === undefined ? view : { ...view, diskPath: record.diskPath };
    });
  }

  private async execute(row: WebRequestRow, controller: AbortController): Promise<void> {
    const requested = this.agent.modelService.catalog().current;
    const attachments = this.resolveAttachments(parseAttachmentsJson(row.attachments_json));
    try {
      const runReply = () => this.agent.reply({
        requestId: row.request_id,
        conversationId: "owner",
        senderId: this.ownerId,
        text: row.text,
        ...(attachments.length > 0 ? { attachments } : {}),
      }, controller.signal);
      const text = this.gate === undefined ? await runReply() : await this.gate.run(runReply);
      if (!this.store.isRunning(row.request_id)) return;
      if (text === undefined) {
        this.log(`Request ${row.request_id} completed without a reply`);
        this.store.markDone(row.request_id, "", {
          requested: { ...requested, kind: requested.kind },
          actual: null,
          kind: requested.kind,
          degraded: false,
        });
        return;
      }
      const message = await this.doneMessage(row.request_id, row.client_message_id, text, requested);
      const model = modelInfo(requested, message);
      if (this.store.markDone(row.request_id, text, model)) {
        this.hub.broadcast("request.done", { requestId: row.request_id, message, model });
      }
    } catch (error) {
      if (controller.signal.aborted) {
        this.markAbortedIfRunning(row.request_id);
        return;
      }
      const code = errorCodeOf(error);
      const message = safeErrorMessage(code);
      this.log(`Request ${row.request_id} failed: ${code}`);
      if (this.store.markFailed(row.request_id, code, message, {
        requested: { ...requested, kind: requested.kind },
        actual: null,
        kind: requested.kind,
        degraded: false,
      })) {
        this.hub.broadcast("request.failed", { requestId: row.request_id, code, message });
      }
    }
  }

  private async doneMessage(
    requestId: string,
    clientMessageId: string,
    text: string,
    requested: { readonly id: string; readonly label: string; readonly provider: string; readonly kind: "primary" | "manual" | "auto" },
  ): Promise<UiMessage> {
    try {
      const page = await this.agent.history({ limit: 20 });
      const durable = [...page.messages].reverse().find(
        (message) => message.role === "assistant" && message.tool === null && message.text.trim() === text.trim(),
      );
      if (durable !== undefined) return { ...durable, requestId, clientMessageId };
    } catch (error) {
      this.log(`Could not read the transcript for request.done: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      id: `req:${requestId}`,
      role: "assistant",
      text,
      createdAt: Date.now(),
      status: "complete",
      requestId,
      clientMessageId,
      model: { id: requested.id, label: requested.label, provider: requested.provider },
      errorCode: null,
      tool: null,
    };
  }

  private markAbortedIfRunning(requestId: string): void {
    const result = this.store.markAborted(requestId);
    if (result.found && result.previous === "running") {
      this.hub.broadcast("request.aborted", { requestId });
    }
  }

  async steer(
    requestId: string,
    clientMessageId: string,
    text: string,
    queueRequestId?: string,
    attachments?: readonly MessageAttachmentView[],
  ): Promise<{ ok: true; steerId: string } | { ok: false; reason: "no_active_request" | "not_active" }> {
    const active = this.running;
    if (active !== undefined && active.requestId !== requestId) return { ok: false, reason: "not_active" };
    if (active !== undefined
      && (active.controller.signal.aborted || this.store.get(requestId)?.status !== "running")) {
      return { ok: false, reason: "no_active_request" };
    }
    const steerId = `steer:${clientMessageId}`;
    const resolvedAttachments = attachments === undefined ? [] : this.resolveAttachments(attachments);
    let result: Awaited<ReturnType<WebAgent["steer"]>>;
    try {
      result = await this.agent.steer({
        requestId: steerId,
        conversationId: "owner",
        senderId: this.ownerId,
        text,
        ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
      });
    } catch (error) {
      if (errorCodeOf(error) === "NO_ACTIVE_REQUEST") return { ok: false, reason: "no_active_request" };
      throw error;
    }
    this.pendingSteers.set(result.steerId, {
      steerId: result.steerId,
      requestId,
      queueRequestId,
      submission: result.submission,
    });
    if (!this.admittedSteers.has(result.steerId)) {
      if (this.admittedSteers.size >= 1_000) this.admittedSteers.clear();
      this.admittedSteers.add(result.steerId);
      this.hub.broadcast("request.steered", {
        requestId,
        steerId: result.steerId,
        clientMessageId,
        text,
        createdAt: Date.now(),
      });
    }
    this.log(`Steer ${result.steerId} admitted to request ${requestId} (${text.length} chars)`);
    void result.done.then((message) => {
      this.pendingSteers.delete(result.steerId);
      if (message !== undefined) {
        this.hub.broadcast("steer.done", { requestId, steerId: result.steerId, message });
      } else {
        this.requeuePromoted(queueRequestId);
      }
    }).catch((error: unknown) => {
      this.pendingSteers.delete(result.steerId);
      this.log(`Steer ${result.steerId} completion failed: ${errorCodeOf(error)}`);
    });
    return { ok: true, steerId: result.steerId };
  }

  private requeuePromoted(requestId: string | undefined): void {
    if (requestId === undefined) return;
    const row = this.store.get(requestId);
    if (row?.status !== "promoted") return;
    this.store.revertPromoted(requestId);
    this.broadcastQueue();
    this.notify();
  }

  private async withdrawPendingSteers(runId: string): Promise<void> {
    for (const steer of [...this.pendingSteers.values()]) {
      if (steer.requestId !== runId) continue;
      let status: Awaited<ReturnType<SteerSubmission["status"]>>;
      try {
        status = await steer.submission.status();
      } catch (error) {
        this.log(`Steer ${steer.steerId} status failed: ${errorCodeOf(error)}`);
        continue;
      }
      if (status !== "queued") continue;
      try {
        const outcome = await steer.submission.abort();
        if (outcome === "aborted") this.requeuePromoted(steer.queueRequestId);
      } catch (error) {
        this.log(`Steer ${steer.steerId} withdrawal failed: ${errorCodeOf(error)}`);
      }
    }
  }

  async promote(requestId: string): Promise<PromoteResult> {
    return this.serialize(async (): Promise<PromoteResult> => {
      const row = this.store.get(requestId);
      if (row === undefined) return { ok: false, reason: "not_queued", requestStatus: null };
      const steerId = `steer:${row.client_message_id}`;
      if (row.status === "promoted") return { ok: true, mode: "steered", steerId };
      if (row.status !== "queued") {
        return { ok: false, reason: "not_queued", requestStatus: row.status };
      }

      const running = this.running;
      const steerable = running !== undefined
        && !running.controller.signal.aborted
        && this.store.get(running.requestId)?.status === "running";
      if (running !== undefined && !steerable) {
        await running.done;
      }

      if (running !== undefined && steerable) {
        if (!this.store.markPromoted(requestId)) {
          const fresh = this.store.get(requestId);
          this.broadcastQueue();
          return fresh?.status === "promoted"
            ? { ok: true, mode: "steered", steerId }
            : { ok: false, reason: "not_queued", requestStatus: fresh?.status ?? null };
        }
        this.broadcastQueue();
        if (!running.controller.signal.aborted && this.store.get(running.requestId)?.status === "running") {
          let steered: Awaited<ReturnType<RequestWorker["steer"]>>;
          try {
            const rowAttachments = parseAttachmentsJson(row.attachments_json);
            steered = await this.steer(
              running.requestId,
              row.client_message_id,
              row.text,
              requestId,
              rowAttachments.length > 0 ? rowAttachments : undefined,
            );
          } catch (error) {
            this.store.revertPromoted(requestId);
            this.broadcastQueue();
            throw error;
          }
          if (steered.ok) return { ok: true, mode: "steered", steerId: steered.steerId };
        }
        await running.done;
      }

      const started = this.store.startSpecific(requestId);
      if (started === undefined) {
        this.broadcastQueue();
        return { ok: false, reason: "not_queued", requestStatus: this.store.get(requestId)?.status ?? null };
      }
      this.broadcastQueue();
      this.beginRun(started);
      this.log(`Promoted ${requestId} started immediately (${started.text.length} chars)`);
      return { ok: true, mode: "started" };
    });
  }

  abort(requestId: string): { ok: true } | { ok: false; reason: "not_found" | "not_active" } {
    const result = this.store.markAborted(requestId);
    if (!result.found) return { ok: false, reason: "not_found" };
    if (result.previous !== "queued" && result.previous !== "running") {
      return { ok: false, reason: "not_active" };
    }
    if (result.previous === "queued") this.broadcastQueue();
    if (result.previous === "running" && this.running?.requestId === requestId) {
      this.running.controller.abort();
      void this.withdrawPendingSteers(requestId).catch((error: unknown) => {
        this.log(`pending steer withdrawal failed: ${errorCodeOf(error)}`);
      });
      void this.agent.abort().catch((error: unknown) => {
        this.log(`agent.abort() failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    this.hub.broadcast("request.aborted", { requestId });
    return { ok: true };
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.cleanupTimer !== undefined) clearInterval(this.cleanupTimer);
    this.notify();
    if (this.loopPromise !== undefined) {
      let timedOut = false;
      const timeout = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, this.shutdownTimeoutMs);
        timer.unref();
      });
      await Promise.race([this.loopPromise, timeout]);
      if (timedOut && this.running !== undefined) {
        this.log(`Shutdown: aborting the running request ${this.running.requestId}`);
        this.running.controller.abort();
        await this.agent.abort().catch(() => undefined);
        await Promise.race([this.loopPromise, new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref())]);
      }
    }
  }
}

export function modelInfo(
  requested: { readonly id: string; readonly label: string; readonly kind: "primary" | "manual" | "auto" },
  message: UiMessage,
): RequestModelInfo {
  const actual = message.model === null ? null : { id: message.model.id, label: message.model.label };
  return {
    requested: { id: requested.id, label: requested.label, kind: requested.kind },
    actual,
    kind: requested.kind,
    degraded: requested.kind === "manual" && actual !== null && actual.id !== requested.id,
  };
}
