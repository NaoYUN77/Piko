import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { AssistantEntry, Harness, type Conversation, type Extension, type Storage, type ToolRegistration } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension, TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
  evaluateSensitiveOperation,
  isOutsideWorkspace,
  type ApprovalService,
} from "../approvals/index.js";
import type { EventHub } from "../http/events.js";
import { createLoopGuard } from "../loop-guard.js";
import type { UsageLedger } from "../usage/index.js";
import { createToolRegistry, personalTools, toolIsReadOnly, type ToolAuthority } from "../tools.js";

const context = BACKGROUND_CONTEXT;
const DEFAULT_RESIDENT_TOOLS = new Set([
  "read",
  "current_time",
  "bash",
  "exa_search",
  "web_search",
  "web_fetch",
  "skill_load",
]);
const DEFAULT_SUBAGENT_TIMEOUT_MS = 900_000;
const UNATTENDED_SUBAGENT_TIMEOUT_MS = 180_000;
const MAX_SUBAGENT_TIMEOUT_MS = 1_800_000;
const MAX_PARTIAL_SUMMARY_CHARS = 8_000;
const MAX_SUBAGENT_TURNS = 30;
const MAX_FINISHED_RESULTS = 64;
const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 6;
const MAX_TOTAL_SUBAGENT_QUEUE = 20;
const BLOCKED_SUBAGENT_TOOLS = new Set(["spawn_subagent", "spawn_subagents", "wait_subagent", "cancel_subagent"]);
const EXCLUDED_SUBAGENT_EXTENSIONS = new Set([
  "subagents",
  "memory-working",
  "memory-compaction",
  "loop-guard",
  "reminders",
  "watchers",
  "routines",
  "tool-search",
]);

export type SubagentStatus = "running" | "waiting_approval" | "completed" | "failed" | "cancelled" | "needs_approval";

export type SubagentPendingApproval = {
  readonly toolName: string;
  readonly summary: string;
  readonly argsPreview?: string;
};

export type SubagentSnapshot = {
  readonly id: string;
  readonly task: string;
  readonly status: SubagentStatus;
  readonly currentTool: string | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly error?: string;
};

export type SubagentResult = {
  readonly id: string;
  readonly status: "completed" | "failed" | "cancelled" | "needs_approval";
  readonly task: string;
  readonly summary: string;
  readonly durationMs: number;
  readonly error?: string;
  readonly pendingApproval?: SubagentPendingApproval;
};

export type SubagentWaitResult =
  | SubagentResult
  | {
      readonly id: string;
      readonly status: "running" | "waiting_approval";
      readonly task: string;
      readonly summary: string;
      readonly currentTool: string | null;
      readonly durationMs: number;
      readonly timedOut: true;
    };

export type SubagentToolCapabilities = {
  readonly defaultTools: readonly string[];
  readonly onDemandCategories: readonly { readonly extension: string; readonly count: number }[];
  readonly availableTools: readonly string[];
};

export class SubagentInvalidToolsError extends Error {
  readonly code = "SUBAGENT_INVALID_TOOLS";
  constructor(
    readonly invalidTools: readonly string[],
    readonly availableTools: readonly string[],
  ) {
    super(
      `Unknown or disallowed sub-agent tool(s): ${invalidTools.join(", ")}. `
      + `Available tools: ${availableTools.join(", ")}`,
    );
    this.name = "SubagentInvalidToolsError";
  }
}

export class SubagentConcurrencyLimitError extends Error {
  readonly code = "SUBAGENT_CONCURRENCY_LIMIT";
  constructor(
    readonly activeCount: number,
    readonly maxConcurrent: number,
  ) {
    super(
      `Sub-agent concurrency limit reached (${activeCount}/${maxConcurrent} active). `
      + "Wait for running sub-agents with wait_subagent or batch smaller subtasks before spawning more.",
    );
    this.name = "SubagentConcurrencyLimitError";
  }
}

export type SubagentKind = "readonly" | "write";

export type SubagentSpawnInput = {
  readonly task: string;
  readonly kind?: SubagentKind;
  readonly systemPrompt?: string;
  readonly tools?: readonly string[];
  readonly extraTools?: readonly string[];
  /**
   * Shorthand for managed browser tasks: automatically sets kind='write' (unless overridden) and
   * attaches all host-provided browser_* tools plus secret-injection tools when available.
   */
  readonly browser?: boolean;
  readonly cwd?: string;
  readonly mode?: "wait" | "background";
  readonly allowWrite?: boolean;
  readonly timeoutMs?: number;
  readonly model?: { readonly provider: string; readonly modelId: string };
  readonly unattended?: boolean;
  /**
   * Optional bounded wait when hitting an interactive approval gate. If the
   * owner does not respond within this window, the ephemeral sub-agent exits
   * cleanly with status "needs_approval" and pendingApproval metadata so the
   * caller (e.g. OneShotRunner) can persist a disk checkpoint and resume later
   * in a fresh sub-agent instead of keeping a resident sub-agent alive.
   */
  readonly approvalWaitTimeoutMs?: number;
};

export type WaitSource = {
  readonly pendingCount: number;
  subscribeWaitActive(cb: (waiting: boolean) => void): () => void;
};

export type SubagentProvidedTools = {
  readonly extension: string;
  readonly tools: readonly string[];
  readonly readOnly?: boolean;
};

export type SubagentRunContext = {
  readonly id: string;
  readonly kind: SubagentKind;
  readonly task: string;
  readonly residentToolNames: ReadonlySet<string>;
  readonly signal: AbortSignal;
};

export type SubagentRunContribution = {
  readonly extensions?: readonly Extension[];
  readonly dispose?: () => void | Promise<void>;
};

export type SubagentRunProvider = (
  ctx: SubagentRunContext,
) => Promise<SubagentRunContribution | undefined> | SubagentRunContribution | undefined;

export type SubagentManagerOptions = {
  readonly dataDir: string;
  readonly workspace: string;
  readonly models: Models;
  readonly defaultModel: { readonly provider: string; readonly modelId: string }
    | (() => { readonly provider: string; readonly modelId: string });
  readonly extensions?: readonly Extension[] | (() => readonly Extension[]);
  readonly approvals?: ApprovalService;
  readonly waitSources?: readonly WaitSource[];
  readonly providedTools?: readonly SubagentProvidedTools[];
  readonly runProviders?: readonly SubagentRunProvider[];
  readonly hub?: EventHub;
  readonly usageLedger?: UsageLedger;
  readonly authority?: ToolAuthority;
  readonly maxConcurrent?: number;
  readonly storageFactory?: (id: string, dbPath: string) => Promise<Storage>;
  readonly log?: (line: string) => void;
};

type PendingTicket = {
  readonly id: string;
  readonly task: string;
  readonly kind: SubagentKind;
  readonly systemPrompt: string;
  readonly extensions: readonly Extension[];
  readonly residentToolNames: ReadonlySet<string>;
  readonly runCwd: string;
  readonly timeoutMs: number;
  readonly unattended: boolean;
  readonly approvalWaitTimeoutMs?: number;
  readonly controller: AbortController;
  readonly model?: { readonly provider: string; readonly modelId: string };
  readonly resolve: (result: SubagentResult) => void;
  readonly promise: Promise<SubagentResult>;
};

type ActiveSubagent = {
  readonly id: string;
  readonly task: string;
  readonly startedAt: number;
  status: "running" | "waiting_approval";
  currentTool: string | null;
  readonly controller: AbortController;
  readonly promise: Promise<SubagentResult>;
};

function buildDefaultSubagentPrompt(
  workingDirectory: string,
  hasToolSearch: boolean,
  unattended = false,
  hasBrowserTools = false,
): string {
  return [
    "You are a bounded sub-agent executing a delegated task for the main agent.",
    `Your working directory is ${workingDirectory}. Keep file changes inside this workspace unless explicitly approved by the owner.`,
    "Work independently, use only the tools provided to you, prefer the 'read' tool for inspecting files, prefer web_fetch / exa_search / web_search over running curl/wget via bash, and do not ask the user follow-up questions.",
    ...(unattended
      ? ["You are running unattended for a scheduled routine: interactive owner approval is unavailable and any sensitive bash/write call will be denied immediately. Use read-only tools (exa_search, web_search, web_fetch, read, read-only connectors) and never rely on bash curl/wget."]
      : []),
    ...(hasToolSearch
      ? ["Additional connected tools (connectors, MCP servers, etc.) are loaded on demand: call tool_search with a task description or tool name when you need a tool not in your initial list."]
      : []),
    ...(hasBrowserTools
      ? ["Browser rules: you were spawned specifically to use the host-managed Chromium browser via browser_* tools (do not substitute web_fetch or a shell CLI). Start with browser_navigate, prefer browser_snapshot for page structure and browser_screenshot for vision, and take a fresh snapshot after every navigation or DOM change. Fill credentials only through {{secret:...}} handles with browser_type (after request_secret_injection or list_available_secrets) — never type plaintext passwords, and never assemble credentials in bash. On QR-scan logins, SMS/email verification codes or CAPTCHA/slider challenges call browser_request_human_help and wait; never attempt to solve them yourself."]
      : []),
    "When finished, return a concise, factual summary of what you observed, changed, and verified. If any source or tool failed, state the failure clearly instead of assuming no updates exist.",
  ].join("\n");
}

function createPauseableTimeout(
  timeoutMs: number,
  waitSources: readonly WaitSource[],
  onTimeout: () => void,
): { dispose: () => void } {
  let remaining = Math.max(1, timeoutMs);
  let startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const waiting = waitSources.map((source) => source.pendingCount > 0);
  let paused = waiting.some(Boolean);
  let disposed = false;

  const arm = () => {
    if (disposed || paused) return;
    startedAt = Date.now();
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed) onTimeout();
    }, remaining);
    timer.unref();
  };

  const pause = () => {
    if (paused || disposed) return;
    paused = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      remaining = Math.max(1, remaining - (Date.now() - startedAt));
    }
  };

  const resume = () => {
    if (!paused || disposed) return;
    paused = false;
    arm();
  };

  const sync = () => {
    if (waiting.some(Boolean)) pause();
    else resume();
  };

  const unsubscribes = waitSources.map((source, index) =>
    source.subscribeWaitActive((isWaiting) => {
      waiting[index] = isWaiting;
      sync();
    }));

  arm();

  return {
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      for (const unsubscribe of unsubscribes) unsubscribe();
    },
  };
}

async function extractPartialSummary(conversation: Conversation): Promise<string> {
  try {
    const page = await conversation.entries({ order: "descending" }, 20, undefined, context);
    const chunks: string[] = [];
    for (const entry of page.items) {
      if (!AssistantEntry.is(entry)) continue;
      const messages = (entry.model ?? []).flatMap((m) => (m.role === "assistant" ? [m] : []));
      const text = contentText(messages.flatMap((m) => m.content)).trim();
      if (text !== "") chunks.push(text);
    }
    if (chunks.length === 0) return "";
    chunks.reverse();
    const combined = chunks.join("\n\n");
    if (combined.length <= MAX_PARTIAL_SUMMARY_CHARS) return combined;
    return `…${combined.slice(-MAX_PARTIAL_SUMMARY_CHARS)}`;
  } catch {
    return "";
  }
}

export class SubagentManager {
  private readonly subagentsDir: string;
  private readonly workspace: string;
  private readonly models: Models;
  private readonly defaultModel: { readonly provider: string; readonly modelId: string }
    | (() => { readonly provider: string; readonly modelId: string });
  private readonly extensionsProvider: readonly Extension[] | (() => readonly Extension[]);
  private readonly approvals: ApprovalService | undefined;
  private readonly waitSources: readonly WaitSource[];
  private readonly providedTools: readonly SubagentProvidedTools[];
  private readonly runProviders: readonly SubagentRunProvider[];
  private readonly hub: EventHub | undefined;
  private readonly usageLedger: UsageLedger | undefined;
  private readonly authority: ToolAuthority;
  readonly maxConcurrent: number;
  private readonly storageFactory: ((id: string, dbPath: string) => Promise<Storage>) | undefined;
  private readonly log: (line: string) => void;
  private readonly active = new Map<string, ActiveSubagent>();
  private readonly pending: PendingTicket[] = [];
  private readonly finished = new Map<string, SubagentResult>();
  private readonly waitListeners = new Set<(waiting: boolean) => void>();
  private activeWaits = 0;
  private workspaceWriterId: string | undefined;
  private closed = false;

  constructor(options: SubagentManagerOptions) {
    this.subagentsDir = join(options.dataDir, "subagents");
    this.workspace = resolve(options.workspace);
    this.models = options.models;
    this.defaultModel = options.defaultModel;
    this.extensionsProvider = options.extensions ?? [CodingTools, personalTools];
    this.approvals = options.approvals;
    this.waitSources = [
      ...(options.approvals === undefined ? [] : [options.approvals as WaitSource]),
      ...(options.waitSources ?? []),
    ];
    this.providedTools = options.providedTools ?? [];
    this.runProviders = options.runProviders ?? [];
    this.hub = options.hub;
    this.usageLedger = options.usageLedger;
    this.authority = options.authority ?? "owner";
    this.maxConcurrent = options.maxConcurrent !== undefined && Number.isFinite(options.maxConcurrent) && options.maxConcurrent >= 1
      ? Math.trunc(options.maxConcurrent)
      : DEFAULT_MAX_CONCURRENT_SUBAGENTS;
    this.storageFactory = options.storageFactory;
    this.log = options.log ?? ((line) => console.error(line));
  }

  private resolvePoolExtensions(): Extension[] {
    const raw = typeof this.extensionsProvider === "function"
      ? this.extensionsProvider()
      : this.extensionsProvider;
    const seenExtNames = new Set<string>();
    const result: Extension[] = [];
    for (const ext of raw) {
      if (EXCLUDED_SUBAGENT_EXTENSIONS.has(ext.name) || seenExtNames.has(ext.name)) continue;
      seenExtNames.add(ext.name);
      const tools = ext.tools?.filter((tool) => !BLOCKED_SUBAGENT_TOOLS.has(tool.name));
      if (ext.tools !== undefined && (tools === undefined || tools.length === 0) && (ext.sections === undefined || ext.sections.length === 0)) {
        continue;
      }
      result.push({ ...ext, ...(tools === undefined ? {} : { tools }) });
    }
    return result;
  }

  describeToolCapabilities(): SubagentToolCapabilities {
    const pool = this.resolvePoolExtensions();
    const available: string[] = [];
    const defaultTools: string[] = [];
    const onDemandCategories: { extension: string; count: number }[] = [];

    for (const ext of pool) {
      let deferredInExt = 0;
      for (const tool of ext.tools ?? []) {
        available.push(tool.name);
        if (DEFAULT_RESIDENT_TOOLS.has(tool.name)) {
          defaultTools.push(tool.name);
        } else {
          deferredInExt += 1;
        }
      }
      if (deferredInExt > 0 && ext.name !== CodingTools.name && ext.name !== personalTools.name) {
        onDemandCategories.push({ extension: ext.name, count: deferredInExt });
      }
    }

    for (const group of this.providedTools) {
      available.push(...group.tools);
      onDemandCategories.push({ extension: group.extension, count: group.tools.length });
    }

    const hasDeferred = available.some((name) => !DEFAULT_RESIDENT_TOOLS.has(name));
    if (hasDeferred) {
      defaultTools.push(TOOL_SEARCH_TOOL_NAME);
      available.push(TOOL_SEARCH_TOOL_NAME);
    }

    return {
      defaultTools,
      onDemandCategories,
      availableTools: [...new Set(available)].sort(),
    };
  }

  private planRunTools(input: SubagentSpawnInput, kind: SubagentKind): {
    readonly extensions: Extension[];
    readonly residentSet: ReadonlySet<string>;
    readonly hasToolSearch: boolean;
  } {
    const readonlyOnly = kind === "readonly";
    const pool = this.resolvePoolExtensions();
    const poolToolNames = new Set<string>();
    const poolToolReadonly = new Map<string, boolean>();
    for (const ext of pool) {
      for (const tool of ext.tools ?? []) {
        poolToolReadonly.set(tool.name, toolIsReadOnly(tool));
        if (!readonlyOnly || poolToolReadonly.get(tool.name) === true) poolToolNames.add(tool.name);
      }
    }
    const hasPoolDeferred = [...poolToolNames].some((name) => !DEFAULT_RESIDENT_TOOLS.has(name));
    const validToolNames = new Set<string>(poolToolNames);
    if (hasPoolDeferred) validToolNames.add(TOOL_SEARCH_TOOL_NAME);
    for (const group of this.providedTools) {
      if (readonlyOnly && group.readOnly !== true) continue;
      for (const name of group.tools) validToolNames.add(name);
    }

    const requestedExplicit = input.tools ?? [];
    const requestedExtra = input.extraTools ?? [];
    const invalid: string[] = [];
    for (const name of [...requestedExplicit, ...requestedExtra]) {
      const trimmed = name.trim();
      if (trimmed === "" || BLOCKED_SUBAGENT_TOOLS.has(trimmed) || !validToolNames.has(trimmed)) {
        invalid.push(name);
      }
    }
    if (invalid.length > 0) {
      throw new SubagentInvalidToolsError(
        [...new Set(invalid)],
        [...validToolNames].sort(),
      );
    }

    const isLockCage = requestedExplicit.length > 0;
    const residentSet = new Set<string>();

    if (isLockCage) {
      for (const name of requestedExplicit) residentSet.add(name.trim());
      for (const name of requestedExtra) residentSet.add(name.trim());
    } else {
      for (const name of poolToolNames) {
        if (DEFAULT_RESIDENT_TOOLS.has(name)) residentSet.add(name);
      }
      if (kind === "write" || input.allowWrite === true) {
        if (poolToolNames.has("write")) residentSet.add("write");
        if (poolToolNames.has("edit")) residentSet.add("edit");
      }
      for (const name of requestedExtra) residentSet.add(name.trim());
    }

    const allowDiscovery = isLockCage
      ? residentSet.has(TOOL_SEARCH_TOOL_NAME)
      : true;

    const prepared: Extension[] = [];
    let deferredCount = 0;

    for (const ext of pool) {
      const sourceTools = ext.tools;
      if (sourceTools === undefined) {
        if (allowDiscovery || ext.name === "fit-images") prepared.push(ext);
        continue;
      }
      const nextTools: ToolRegistration[] = [];
      for (const tool of sourceTools) {
        if (readonlyOnly && poolToolReadonly.get(tool.name) !== true) continue;
        if (residentSet.has(tool.name)) {
          const { deferred: _deferred, ...resident } = tool;
          nextTools.push(resident);
        } else if (allowDiscovery) {
          nextTools.push({ ...tool, deferred: true });
          deferredCount += 1;
        }
      }
      if (nextTools.length === 0) continue;
      prepared.push({
        ...ext,
        tools: nextTools,
      });
    }

    const hasToolSearch = allowDiscovery && deferredCount > 0;
    if (hasToolSearch) {
      residentSet.add(TOOL_SEARCH_TOOL_NAME);
      prepared.push(createToolSearchExtension());
    }

    return { extensions: prepared, residentSet, hasToolSearch };
  }

  get isWaiting(): boolean {
    return this.activeWaits > 0;
  }

  subscribeWaitActive(listener: (waiting: boolean) => void): () => void {
    this.waitListeners.add(listener);
    return () => {
      this.waitListeners.delete(listener);
    };
  }

  private enterWait(): () => void {
    const wasWaiting = this.activeWaits > 0;
    this.activeWaits += 1;
    if (!wasWaiting) {
      for (const listener of [...this.waitListeners]) listener(true);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeWaits = Math.max(0, this.activeWaits - 1);
      if (this.activeWaits === 0) {
        for (const listener of [...this.waitListeners]) listener(false);
      }
    };
  }

  private emitSnapshot(snapshot: SubagentSnapshot): void {
    this.hub?.broadcast("subagent.updated", snapshot);
  }

  private updateActiveState(
    id: string,
    patch: { readonly status?: "running" | "waiting_approval"; readonly currentTool?: string | null },
  ): void {
    const item = this.active.get(id);
    if (item === undefined) return;
    if (patch.status !== undefined) item.status = patch.status;
    if (patch.currentTool !== undefined) item.currentTool = patch.currentTool;
    this.emitSnapshot({
      id: item.id,
      task: item.task,
      status: item.status,
      currentTool: item.currentTool,
      startedAt: item.startedAt,
      finishedAt: null,
    });
  }

  listSnapshots(): SubagentSnapshot[] {
    return [...this.active.values()].map((item) => ({
      id: item.id,
      task: item.task,
      status: item.status,
      currentTool: item.currentTool,
      startedAt: item.startedAt,
      finishedAt: null,
    }));
  }

  async cleanupOrphans(): Promise<void> {
    try {
      const entries = await readdir(this.subagentsDir);
      await Promise.all(
        entries
          .filter((name) => name.startsWith("sub_") && name.includes(".sqlite"))
          .map((name) => rm(join(this.subagentsDir, name), { force: true }).catch(() => undefined)),
      );
    } catch {
    }
  }

  listActive(): { readonly id: string; readonly task: string; readonly startedAt: number }[] {
    return [...this.active.values()].map(({ id, task, startedAt }) => ({ id, task, startedAt }));
  }

  async spawn(
    input: SubagentSpawnInput,
    callerSignal?: AbortSignal,
  ): Promise<
    | { readonly mode: "wait"; readonly result: SubagentResult }
    | { readonly mode: "background"; readonly id: string; readonly status: "running" | "queued" }
  > {
    if (this.closed) {
      throw Object.assign(new Error("Subagent manager is closed"), { code: "SUBAGENT_CLOSED" });
    }
    const task = input.task.trim();
    if (task === "") {
      throw Object.assign(new Error("Subagent task must be non-empty"), { code: "INVALID_REQUEST" });
    }

    const runCwd = input.cwd === undefined || input.cwd.trim() === ""
      ? this.workspace
      : resolve(this.workspace, input.cwd.trim());
    if (isOutsideWorkspace(this.workspace, this.workspace, runCwd)) {
      throw Object.assign(
        new Error(`Subagent cwd must stay inside workspace (${this.workspace})`),
        { code: "SUBAGENT_CWD_OUTSIDE_WORKSPACE" },
      );
    }

    if (this.active.size + this.pending.length >= MAX_TOTAL_SUBAGENT_QUEUE) {
      throw new SubagentConcurrencyLimitError(this.active.size, this.maxConcurrent);
    }

    const wantsBrowser = input.browser === true;
    let effectiveInput = input;
    if (wantsBrowser) {
      const browserToolNames = this.providedTools
        .flatMap((group) => group.tools)
        .filter((name) => name.startsWith("browser_"));
      if (browserToolNames.length === 0) {
        throw Object.assign(
          new Error("Managed browser is not configured on this host."),
          { code: "BROWSER_NOT_CONFIGURED" },
        );
      }
      const poolNames = new Set<string>();
      for (const ext of this.resolvePoolExtensions()) {
        for (const tool of ext.tools ?? []) poolNames.add(tool.name);
      }
      const secretExtras = ["request_secret_injection", "list_available_secrets"].filter((name) => poolNames.has(name));
      const mergedExtras = [...new Set([...(input.extraTools ?? []), ...browserToolNames, ...secretExtras])];
      effectiveInput = { ...input, extraTools: mergedExtras };
    }

    const kind: SubagentKind = wantsBrowser
      ? "write"
      : (input.kind ?? (input.allowWrite === true ? "write" : "readonly"));
    const id = `sub_${randomBytes(6).toString("hex")}`;
    const mode = input.mode ?? "wait";
    const toolPlan = this.planRunTools(effectiveInput, kind);

    const controller = new AbortController();
    const unattended = input.unattended === true;
    const requestedTimeout = input.timeoutMs;
    const defaultTimeout = unattended ? UNATTENDED_SUBAGENT_TIMEOUT_MS : DEFAULT_SUBAGENT_TIMEOUT_MS;
    const timeoutCap = unattended ? UNATTENDED_SUBAGENT_TIMEOUT_MS : MAX_SUBAGENT_TIMEOUT_MS;
    const timeoutMs =
      requestedTimeout !== undefined && Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? Math.min(Math.trunc(requestedTimeout), timeoutCap)
        : defaultTimeout;

    let resolveTicket: (result: SubagentResult) => void = () => undefined;
    const promise = new Promise<SubagentResult>((res) => {
      resolveTicket = res;
    });

    const hasBrowserTools = [...toolPlan.residentSet].some((name) => name.startsWith("browser_"));
    const ticket: PendingTicket = {
      id,
      task,
      kind,
      systemPrompt: input.systemPrompt?.trim() || buildDefaultSubagentPrompt(runCwd, toolPlan.hasToolSearch, unattended, hasBrowserTools),
      extensions: toolPlan.extensions,
      residentToolNames: toolPlan.residentSet,
      runCwd,
      timeoutMs,
      unattended,
      ...(input.approvalWaitTimeoutMs !== undefined && Number.isFinite(input.approvalWaitTimeoutMs) && input.approvalWaitTimeoutMs > 0
        ? { approvalWaitTimeoutMs: Math.trunc(input.approvalWaitTimeoutMs) }
        : {}),
      controller,
      ...(input.model === undefined ? {} : { model: input.model }),
      resolve: resolveTicket,
      promise,
    };
    this.pending.push(ticket);
    this.pump();

    if (mode === "background") {
      const started = this.active.has(id);
      return { mode: "background", id, status: started ? "running" : "queued" };
    }

    const releaseWait = this.enterWait();
    try {
      const result = await this.awaitWithCallerSignal(promise, controller, callerSignal);
      return { mode: "wait", result };
    } finally {
      releaseWait();
    }
  }

  private pump(): void {
    if (this.closed) return;
    for (;;) {
      if (this.active.size >= this.maxConcurrent) return;
      const idx = this.pending.findIndex((t) => t.kind === "readonly" || this.workspaceWriterId === undefined);
      if (idx === -1) return;
      const ticket = this.pending.splice(idx, 1)[0]!;
      if (ticket.controller.signal.aborted) {
        this.recordFinished({
          id: ticket.id,
          status: "cancelled",
          task: ticket.task,
          summary: "",
          durationMs: 0,
          error: "Sub-agent cancelled while queued",
        });
        ticket.resolve(this.finished.get(ticket.id)!);
        continue;
      }
      this.start(ticket);
    }
  }

  private start(ticket: PendingTicket): void {
    const { id, task } = ticket;
    const startedAt = Date.now();
    if (ticket.kind === "write") {
      this.workspaceWriterId = id;
    }
    const promise = this.runIsolated({
      id,
      task,
      systemPrompt: ticket.systemPrompt,
      extensions: ticket.extensions,
      residentToolNames: ticket.residentToolNames,
      runCwd: ticket.runCwd,
      holdsWriteLock: ticket.kind === "write",
      timeoutMs: ticket.timeoutMs,
      unattended: ticket.unattended,
      ...(ticket.approvalWaitTimeoutMs === undefined ? {} : { approvalWaitTimeoutMs: ticket.approvalWaitTimeoutMs }),
      controller: ticket.controller,
      kind: ticket.kind,
      ...(ticket.model === undefined ? {} : { model: ticket.model }),
    });

    const record: ActiveSubagent = {
      id,
      task,
      startedAt,
      status: "running",
      currentTool: null,
      controller: ticket.controller,
      promise,
    };
    this.active.set(id, record);
    this.emitSnapshot({
      id,
      task,
      status: "running",
      currentTool: null,
      startedAt,
      finishedAt: null,
    });
    void promise.then((result) => ticket.resolve(result));
    void promise.finally(() => {
      this.active.delete(id);
      if (this.workspaceWriterId === id) this.workspaceWriterId = undefined;
      this.pump();
    });
  }

  async wait(
    ids: readonly string[],
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<SubagentWaitResult[]> {
    const uniqueIds = [...new Set(ids)];
    const pendingPromises: Promise<SubagentResult>[] = [];

    for (const id of uniqueIds) {
      if (this.finished.has(id)) continue;
      const running = this.active.get(id);
      if (running !== undefined) {
        pendingPromises.push(running.promise);
        continue;
      }
      const queued = this.pending.find((t) => t.id === id);
      if (queued !== undefined) pendingPromises.push(queued.promise);
    }

    const collectSnapshot = (timedOut: boolean): SubagentWaitResult[] => {
      const now = Date.now();
      return uniqueIds.map((id) => {
        const done = this.finished.get(id);
        if (done !== undefined) return done;
        const queued = this.pending.find((t) => t.id === id);
        if (queued !== undefined) {
          return {
            id: queued.id,
            status: "running" as const,
            task: queued.task,
            summary: timedOut
              ? "Sub-agent is queued behind running sub-agents. It was NOT cancelled; call wait_subagent again to keep waiting."
              : "",
            currentTool: null,
            durationMs: 0,
            timedOut: true as const,
          };
        }
        const running = this.active.get(id);
        if (running !== undefined) {
          const elapsedMs = Math.max(0, now - running.startedAt);
          const stateText = running.status === "waiting_approval"
            ? "waiting for owner approval"
            : "still running in background";
          const toolNote = running.currentTool ? ` (current tool: ${running.currentTool})` : "";
          return {
            id: running.id,
            status: running.status,
            task: running.task,
            summary: timedOut
              ? `Sub-agent is ${stateText}${toolNote} after ${Math.round(elapsedMs / 1000)}s. It was NOT cancelled; call wait_subagent again to keep waiting.`
              : "",
            currentTool: running.currentTool,
            durationMs: elapsedMs,
            timedOut: true as const,
          };
        }
        return {
          id,
          status: "failed" as const,
          task: "",
          summary: "",
          durationMs: 0,
          error: `Unknown sub-agent id: ${id}`,
        };
      });
    };

    if (pendingPromises.length === 0) return collectSnapshot(false);

    const releaseWait = this.enterWait();
    try {
      const waitTimedOut = await new Promise<boolean>((resolveWait, rejectWait) => {
        let settled = false;
        let pauseableTimeout: { dispose: () => void } | undefined;

        const cleanup = () => {
          pauseableTimeout?.dispose();
          pauseableTimeout = undefined;
          options.signal?.removeEventListener("abort", onCallerAbort);
        };

        const onCallerAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectWait(options.signal?.reason ?? Object.assign(new Error("Wait aborted"), { name: "AbortError" }));
        };

        if (options.signal?.aborted) {
          onCallerAbort();
          return;
        }
        options.signal?.addEventListener("abort", onCallerAbort, { once: true });

        if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
          pauseableTimeout = createPauseableTimeout(options.timeoutMs, this.waitSources, () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolveWait(true);
          });
        }

        Promise.all(pendingPromises)
          .then(() => {
            if (settled) return;
            settled = true;
            cleanup();
            resolveWait(false);
          })
          .catch((error) => {
            if (settled) return;
            settled = true;
            cleanup();
            rejectWait(error);
          });
      });

      return collectSnapshot(waitTimedOut);
    } finally {
      releaseWait();
    }
  }

  async cancel(id: string): Promise<{ readonly ok: boolean; readonly status: string }> {
    const queuedIdx = this.pending.findIndex((t) => t.id === id);
    if (queuedIdx !== -1) {
      const ticket = this.pending.splice(queuedIdx, 1)[0]!;
      ticket.controller.abort(Object.assign(new Error("Sub-agent cancelled by main agent"), { name: "AbortError" }));
      this.recordFinished({
        id: ticket.id,
        status: "cancelled",
        task: ticket.task,
        summary: "",
        durationMs: 0,
        error: "Sub-agent cancelled while queued",
      });
      ticket.resolve(this.finished.get(ticket.id)!);
      return { ok: true, status: "cancelled" };
    }
    const running = this.active.get(id);
    if (running === undefined) {
      const done = this.finished.get(id);
      return done === undefined
        ? { ok: false, status: "not_found" }
        : { ok: false, status: done.status };
    }
    running.controller.abort(Object.assign(new Error("Sub-agent cancelled by main agent"), { name: "AbortError" }));
    await running.promise.catch(() => undefined);
    return { ok: true, status: "cancelled" };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const queued = this.pending.splice(0);
    for (const ticket of queued) {
      ticket.controller.abort(Object.assign(new Error("Sub-agent manager shutting down"), { name: "AbortError" }));
      this.recordFinished({
        id: ticket.id,
        status: "cancelled",
        task: ticket.task,
        summary: "",
        durationMs: 0,
        error: "Sub-agent manager shutting down",
      });
      ticket.resolve(this.finished.get(ticket.id)!);
    }
    const running = [...this.active.values()];
    for (const item of running) {
      item.controller.abort(Object.assign(new Error("Sub-agent manager shutting down"), { name: "AbortError" }));
    }
    await Promise.allSettled(running.map((item) => item.promise));
    await this.cleanupOrphans();
  }

  private async awaitWithCallerSignal(
    promise: Promise<SubagentResult>,
    controller: AbortController,
    callerSignal?: AbortSignal,
  ): Promise<SubagentResult> {
    if (callerSignal === undefined) return promise;
    const onCallerAbort = () => {
      controller.abort(callerSignal.reason ?? Object.assign(new Error("Caller aborted"), { name: "AbortError" }));
    };
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    try {
      return await promise;
    } finally {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }

  private recordFinished(result: SubagentResult, startedAt?: number): SubagentResult {
    this.finished.set(result.id, result);
    if (this.finished.size > MAX_FINISHED_RESULTS) {
      const oldest = this.finished.keys().next().value;
      if (oldest !== undefined) this.finished.delete(oldest);
    }
    const now = Date.now();
    this.emitSnapshot({
      id: result.id,
      task: result.task,
      status: result.status,
      currentTool: null,
      startedAt: startedAt ?? Math.max(0, now - result.durationMs),
      finishedAt: now,
      ...(result.error === undefined ? {} : { error: result.error }),
    });
    return result;
  }

  private async runIsolated(params: {
    readonly id: string;
    readonly task: string;
    readonly systemPrompt: string;
    readonly extensions: readonly Extension[];
    readonly residentToolNames: ReadonlySet<string>;
    readonly runCwd: string;
    readonly holdsWriteLock: boolean;
    readonly timeoutMs: number;
    readonly unattended: boolean;
    readonly approvalWaitTimeoutMs?: number;
    readonly controller: AbortController;
    readonly kind: SubagentKind;
    readonly model?: { readonly provider: string; readonly modelId: string };
  }): Promise<SubagentResult> {
    const { id, task, systemPrompt, extensions, residentToolNames, runCwd, holdsWriteLock, timeoutMs, unattended, approvalWaitTimeoutMs, controller, kind, model } = params;
    const effectiveModel = model ?? (typeof this.defaultModel === "function" ? this.defaultModel() : this.defaultModel);
    const startedAt = Date.now();
    const dbPath = join(this.subagentsDir, `${id}.sqlite`);
    let storage: Storage | undefined;
    let harness: Awaited<ReturnType<typeof Harness.open>> | undefined;
    let timedOut = false;
    let exitedForApproval: SubagentPendingApproval | undefined;

    const pauseableTimeout = createPauseableTimeout(timeoutMs, this.waitSources, () => {
      timedOut = true;
      controller.abort(Object.assign(new Error("Sub-agent timed out"), { code: "SUBAGENT_TIMEOUT", name: "AbortError" }));
    });

    const contributions: SubagentRunContribution[] = [];
    try {
      for (const provider of this.runProviders) {
        try {
          const contribution = await provider({ id, kind, task, residentToolNames, signal: controller.signal });
          if (contribution !== undefined) contributions.push(contribution);
        } catch (error) {
          this.log(`Sub-agent run provider failed for ${id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const loopGuard = createLoopGuard(this.log);
      loopGuard.setHaltHandler((err) => {
        controller.abort(err);
      });
      const runExtensions = [
        ...extensions,
        loopGuard.extension,
        ...contributions.flatMap((contribution) => contribution.extensions ?? []),
      ];

      await mkdir(this.subagentsDir, { recursive: true });
      await mkdir(runCwd, { recursive: true });

      const approvals = this.approvals;
      const usageLedger = this.usageLedger;
      const registry = createToolRegistry(runExtensions, {
        authority: this.authority,
        log: this.log,
        ...(usageLedger === undefined ? {} : {
          onGeneration: (message, api) => {
            const u = message.usage;
            if (u === undefined) return;
            usageLedger.record({
              timestamp: message.timestamp,
              source: "subagent",
              conversationId: api.conversationId,
              subagentId: id,
              provider: message.provider,
              modelId: message.model || message.responseModel || effectiveModel.modelId,
              inputTokens: u.input,
              outputTokens: u.output,
              cacheReadTokens: u.cacheRead,
              cacheWriteTokens: u.cacheWrite,
              ...(u.reasoning === undefined ? {} : { reasoningTokens: u.reasoning }),
              totalTokens: u.totalTokens,
              costUsd: u.cost?.total ?? null,
              stopReason: message.stopReason,
              ...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
            });
          },
        }),
        onToolLifecycle: ({ phase, tool }) => {
          this.updateActiveState(id, { currentTool: phase === "start" ? tool : null });
        },
        ...(kind === "readonly" || (approvals === undefined && !unattended) ? {} : {
          approvals: async ({ tool, args, record, signal }) => {
            const evaluation = evaluateSensitiveOperation(tool, args, record, {
              workspace: this.workspace,
              cwd: runCwd,
              caller: { kind: "subagent", subagentId: id, task },
              workspaceWriteAllowed: holdsWriteLock,
            });
            if (!evaluation.sensitive) return { allowed: true };
            if (approvals?.isCategoryAllowed(id, evaluation.categoryKey) === true) {
              return { allowed: true };
            }
            if (unattended || approvals === undefined) {
              return {
                allowed: false,
                reason: `Unattended routine sub-agent cannot wait for interactive owner approval (${evaluation.reason}). Use non-interactive tools such as exa_search, web_search, web_fetch, or read instead of bash curl/mutating commands.`,
              };
            }
            this.updateActiveState(id, { status: "waiting_approval", currentTool: tool });
            const approvalTimeoutSignal = approvalWaitTimeoutMs !== undefined
              ? AbortSignal.timeout(approvalWaitTimeoutMs)
              : undefined;
            const waitSignal = approvalTimeoutSignal === undefined
              ? signal
              : (signal === undefined ? approvalTimeoutSignal : AbortSignal.any([signal, approvalTimeoutSignal]));
            try {
              return await approvals.requestApproval({
                runScopeId: id,
                caller: { kind: "subagent", subagentId: id, task },
                toolName: tool,
                args,
                evaluation,
              }, waitSignal);
            } catch (error) {
              if (approvalTimeoutSignal?.aborted && !(signal?.aborted ?? false)) {
                let argsPreview: string | undefined;
                try {
                  const serialized = JSON.stringify(args);
                  if (serialized !== undefined) argsPreview = serialized.slice(0, 300);
                } catch {
                  argsPreview = undefined;
                }
                exitedForApproval = {
                  toolName: tool,
                  summary: evaluation.reason,
                  ...(argsPreview === undefined ? {} : { argsPreview }),
                };
                controller.abort(Object.assign(new Error("Approval wait timed out; checkpointing run"), { name: "AbortError" }));
                return { allowed: false, reason: "Approval wait timed out; saving checkpoint for later resume." };
              }
              throw error;
            } finally {
              this.updateActiveState(id, { status: "running" });
            }
          },
        }),
      });

      storage = this.storageFactory !== undefined
        ? await this.storageFactory(id, dbPath)
        : await openNodeSqliteStorage(dbPath);

      harness = await Harness.open(storage, {
        models: this.models,
        registry,
        settings: { toolExecution: "sequential" },
        env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? runCwd }),
      }, context);

      const conversation = await harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: {
          model: effectiveModel,
          cwd: runCwd,
          instructions: systemPrompt,
          maxTurns: MAX_SUBAGENT_TURNS,
        },
      }, context);

      harness.resume();
      const submission = await conversation.submit({
        type: "input",
        content: task,
        requestId: `subagent:${id}`,
      }, context);

      let settled;
      try {
        settled = await submission.wait(withAbortSignal(controller.signal, context));
      } catch (error) {
        await conversation.abort(context).catch(() => undefined);
        const durationMs = Date.now() - startedAt;
        const partial = await extractPartialSummary(conversation);
        if (timedOut) {
          return this.recordFinished({
            id,
            status: "failed",
            task,
            summary: partial
              ? `[Timed out after ${Math.round(durationMs / 1000)}s — partial output preserved]\n${partial}`
              : "",
            durationMs,
            error: `Sub-agent timed out after ${Math.round(durationMs / 1000)}s`,
          });
        }
        if (exitedForApproval !== undefined) {
          return this.recordFinished({
            id,
            status: "needs_approval",
            task,
            summary: partial || `Paused awaiting approval for ${exitedForApproval.toolName}: ${exitedForApproval.summary}`,
            durationMs,
            pendingApproval: exitedForApproval,
          });
        }
        const halted = loopGuard.takeHalt();
        if (halted !== undefined) {
          return this.recordFinished({
            id,
            status: "failed",
            task,
            summary: partial
              ? `[Halted by loop guard after ${Math.round(durationMs / 1000)}s — partial output preserved]\n${partial}`
              : "",
            durationMs,
            error: halted.message,
          });
        }
        if (controller.signal.aborted) {
          return this.recordFinished({
            id,
            status: "cancelled",
            task,
            summary: partial
              ? `[Cancelled after ${Math.round(durationMs / 1000)}s — partial output preserved]\n${partial}`
              : "",
            durationMs,
            error: "Sub-agent cancelled",
          });
        }
        throw error;
      }

      const durationMs = Date.now() - startedAt;
      if (settled.status !== "done" || settled.type !== "input") {
        return this.recordFinished({
          id,
          status: controller.signal.aborted ? "cancelled" : "failed",
          task,
          summary: "",
          durationMs,
          error: settled.status === "unanswered" ? `Sub-agent unanswered: ${settled.reason}` : "Sub-agent did not finish",
        });
      }

      const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
      const messages = (answer?.model ?? []).flatMap((message) => message.role === "assistant" ? [message] : []);
      const text = contentText(messages.flatMap((message) => message.content)).trim();

      return this.recordFinished({
        id,
        status: "completed",
        task,
        summary: text || "(Sub-agent completed with no text output)",
        durationMs,
      });
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      return this.recordFinished({
        id,
        status: controller.signal.aborted ? "cancelled" : "failed",
        task,
        summary: "",
        durationMs,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      pauseableTimeout.dispose();
      this.approvals?.clearRunScope(id);
      for (const contribution of [...contributions].reverse()) {
        await Promise.resolve(contribution.dispose?.()).catch((error: unknown) => {
          this.log(`Sub-agent run dispose failed for ${id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      if (this.workspaceWriterId === id) {
        this.workspaceWriterId = undefined;
      }
      await harness?.close(context).catch(() => undefined);
      await storage?.close(context).catch(() => undefined);
      if (this.storageFactory === undefined) {
        await Promise.all([
          rm(dbPath, { force: true }).catch(() => undefined),
          rm(`${dbPath}-wal`, { force: true }).catch(() => undefined),
          rm(`${dbPath}-shm`, { force: true }).catch(() => undefined),
        ]);
      }
    }
  }
}
