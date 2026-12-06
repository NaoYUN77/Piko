import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { errorCode } from "../errors.js";
import {
  defaultPriorityForKind,
  RuntimeError,
  type EventKind,
  type JsonValue,
  type RouteDecision,
  type RuntimeEvent,
} from "./contracts.js";
import { EventRouter, type RouterConfig } from "./event-router.js";
import { SqliteRuntimeEventStore, type EventFilter } from "./events-store.js";
import { SqliteResourceLeaseStore } from "./resource-leases.js";
import { SqliteToolReceiptStore } from "./tool-receipts.js";
import {
  ArtifactStore,
  assertSafeSegment,
  CheckpointStore,
  OneShotRunner,
  SqliteTriggerRuleStore,
  type ApprovalCheckpoint,
  type ArtifactSlice,
  type CreateTriggerRuleInput,
  type NeedsApprovalEvent,
  type OneShotLaunchInput,
  type OneShotWorker,
  type RunExitEnvelope,
  type SpillOptions,
  type SpillResult,
  type TriggerRule,
  type UpdateTriggerRuleInput,
} from "./oneshot/index.js";

const HOST_WORKER_ID = "runtime-host";
const HOST_CLAIM_LEASE_MS = 60_000;
const DEFAULT_REAPER_INTERVAL_MS = 30_000;
const DEFAULT_RECEIPT_STALE_MS = 5 * 60_000;
const RUN_TRACK_LIMIT = 512;
export const MAIN_AGENT_SPILL_RUN_ID = "main";

export type RuntimeHostOptions = {
  readonly dataDir: string;
  readonly workspaceDir: string;
  readonly worker?: () => OneShotWorker | undefined;
  readonly router?: RouterConfig;
  readonly now?: () => number;
  readonly reaperIntervalMs?: number;
  readonly receiptStaleMs?: number;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: RuntimeEvent, decision: RouteDecision) => void;
  readonly onNeedsApproval?: (event: NeedsApprovalEvent) => void;
  readonly onFinished?: (envelope: RunExitEnvelope) => void;
  readonly log?: (line: string) => void;
};

export type RuntimeEventIngestInput = {
  readonly kind: EventKind;
  readonly source: string;
  readonly dedupeKey?: string;
  readonly payload?: JsonValue;
  readonly priority?: 0 | 1 | 2;
  readonly maxAttempts?: number;
  readonly notBefore?: number;
};

export type DispatchedRun = {
  readonly ruleId: string;
  readonly runId: string;
};

export type RuntimeEventIngestResult = {
  readonly inserted: boolean;
  readonly event: RuntimeEvent;
  readonly decision: RouteDecision;
  readonly dispatched: readonly DispatchedRun[];
};

export type PendingApproval = {
  readonly approvalId: string;
  readonly runId: string;
  readonly jobId: string;
  readonly toolName: string;
  readonly summary: string;
  readonly checkpointPath: string;
  readonly createdAt: string;
};

export type RunDirectoryEntry = {
  readonly runId: string;
  readonly updatedAtMs: number;
  readonly artifacts: readonly { readonly name: string; readonly bytes: number }[];
  readonly checkpoint?: { readonly consumed: boolean; readonly approvalId: string };
};

export type RuntimeOverview = {
  readonly activeRuns: ReturnType<OneShotRunner["activeRuns"]>;
  readonly pendingApprovals: readonly PendingApproval[];
  readonly activeLeases: ReturnType<SqliteResourceLeaseStore["list"]>;
  readonly recentEvents: readonly RuntimeEvent[];
  readonly deadLetters: readonly RuntimeEvent[];
  readonly triggers: readonly TriggerRule[];
  readonly stats: Record<string, number>;
};

export type ApprovalResolution =
  | { readonly resolved: "approved"; readonly runId: string; readonly checkpointPath: string }
  | { readonly resolved: "denied"; readonly checkpointPath: string };

export type WaitRunResult =
  | { readonly timedOut: false; readonly envelope: RunExitEnvelope }
  | { readonly timedOut: true };

function eventAttributes(event: Pick<RuntimeEvent, "kind" | "source" | "payload">): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: event.kind, source: event.source };
  const payload = event.payload;
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    for (const [key, value] of Object.entries(payload)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        out[key] = value;
      }
    }
  }
  return out;
}

function renderObjective(template: string, attributes: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]{1,64})\s*\}\}/g, (match, key: string) =>
    attributes[key] === undefined ? match : String(attributes[key]));
}

export class RuntimeHost {
  readonly events: SqliteRuntimeEventStore;
  readonly leases: SqliteResourceLeaseStore;
  readonly receipts: SqliteToolReceiptStore;
  readonly triggerRules: SqliteTriggerRuleStore;
  readonly artifacts: ArtifactStore;
  readonly checkpoints: CheckpointStore;
  readonly runner: OneShotRunner;

  readonly #options: RuntimeHostOptions;
  readonly #router: EventRouter;
  readonly #log: (line: string) => void;
  readonly #runs = new Map<string, Promise<RunExitEnvelope>>();
  readonly #checkpointCache = new Map<string, { readonly mtimeMs: number; readonly checkpoint: ApprovalCheckpoint | undefined }>();
  readonly #reaper: ReturnType<typeof setInterval> | undefined;
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: RuntimeHostOptions) {
    this.#options = options;
    this.#log = options.log ?? ((line) => console.error(line));
    mkdirSync(options.dataDir, { recursive: true });
    mkdirSync(options.workspaceDir, { recursive: true });
    const dbPath = join(options.dataDir, "runtime.sqlite");
    this.events = new SqliteRuntimeEventStore(dbPath);
    this.leases = new SqliteResourceLeaseStore(dbPath);
    this.receipts = new SqliteToolReceiptStore(dbPath);
    this.triggerRules = new SqliteTriggerRuleStore(dbPath);
    this.artifacts = new ArtifactStore(options.workspaceDir);
    this.checkpoints = new CheckpointStore(options.workspaceDir);
    this.#router = new EventRouter(options.router ?? {});
    this.runner = new OneShotRunner({
      workspaceDir: options.workspaceDir,
      artifactStore: this.artifacts,
      checkpointStore: this.checkpoints,
      ...(options.now === undefined ? {} : { now: options.now }),
      revokeLease: (runId) => {
        const report = this.leases.revokeByRun(runId);
        for (const error of report.errors) {
          this.#log(`lease teardown ${error.resourceKey}: ${error.code}`);
        }
      },
      onNeedsApproval: (event) => {
        try {
          options.onNeedsApproval?.(event);
        } catch (error) {
          this.#log(`runtime onNeedsApproval observer failed: ${errorCode(error)}`);
        }
      },
      onFinished: (envelope) => {
        try {
          options.onFinished?.(envelope);
        } catch (error) {
          this.#log(`runtime onFinished observer failed: ${errorCode(error)}`);
        }
      },
      log: (line) => this.#log(line),
    });

    const boot = this.leases.reapAllOnBoot();
    if (boot.reaped.length > 0) {
      this.#log(`runtime reaper: cleared ${boot.reaped.length} orphaned lease(s) from the previous process`);
    }
    const interval = options.reaperIntervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
    if (interval > 0) {
      this.#reaper = setInterval(() => this.#sweep(), interval);
      this.#reaper.unref?.();
    }
    options.signal?.addEventListener("abort", () => {
      void this.close().catch((error: unknown) => {
        this.#log(`runtime host close failed: ${errorCode(error)}`);
      });
    }, { once: true });
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #sweep(): void {
    if (this.#closed) return;
    const now = this.#now();
    try {
      const report = this.leases.reapExpired(now);
      for (const error of report.errors) {
        this.#log(`lease teardown ${error.resourceKey}: ${error.code}`);
      }
      const stale = this.receipts.markStaleInFlightAsUncertain(
        now - (this.#options.receiptStaleMs ?? DEFAULT_RECEIPT_STALE_MS),
        now,
      );
      if (report.reaped.length > 0 || stale > 0) {
        this.#log(`runtime reaper: reaped ${report.reaped.length} lease(s), marked ${stale} stale receipt(s) uncertain`);
      }
    } catch (error) {
      this.#log(`runtime reaper failed: ${errorCode(error)}`);
    }
  }

  #worker(): OneShotWorker {
    const worker = this.#options.worker?.();
    if (worker === undefined) {
      throw new RuntimeError("EVENT_STATE_CONFLICT", "no one-shot worker is configured");
    }
    return worker;
  }

  #track(started: { readonly runId: string; readonly done: Promise<RunExitEnvelope> }): void {
    this.#runs.set(started.runId, started.done);
    while (this.#runs.size > RUN_TRACK_LIMIT) {
      const oldest = this.#runs.keys().next().value;
      if (oldest === undefined) break;
      this.#runs.delete(oldest);
    }
    void started.done.catch(() => undefined);
  }

  launch(input: OneShotLaunchInput): { readonly runId: string } {
    const started = this.runner.startRun(input, this.#worker());
    this.#track(started);
    return { runId: started.runId };
  }

  ingestEvent(input: RuntimeEventIngestInput): RuntimeEventIngestResult {
    const now = this.#now();
    const attributes = eventAttributes({
      kind: input.kind,
      source: input.source,
      payload: input.payload ?? null,
    });
    const matched = this.triggerRules.matchRules({
      kind: input.kind,
      source: input.source,
      attributes,
    });
    const decision: RouteDecision = matched.length > 0
      ? {
          action: "worker_direct",
          ruleId: matched[0]!.ruleId,
          reason: `matched trigger rule ${matched[0]!.name}`,
        }
      : this.#router.route({
          kind: input.kind,
          source: input.source,
          priority: input.priority ?? defaultPriorityForKind(input.kind),
          now,
        });
    const result = this.events.enqueue({
      kind: input.kind,
      source: input.source,
      dedupeKey: input.dedupeKey ?? `http:${randomUUID()}`,
      priority: input.priority ?? defaultPriorityForKind(input.kind),
      ...(input.payload === undefined ? {} : { payload: input.payload }),
      decision,
      ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      ...(input.notBefore === undefined ? {} : { notBefore: input.notBefore }),
      now,
    });
    try {
      this.#options.onEvent?.(result.event, decision);
    } catch (error) {
      this.#log(`runtime onEvent observer failed: ${errorCode(error)}`);
    }
    const dispatched = result.inserted && decision.action === "worker_direct"
      ? this.#drainWorkerDirect(now)
      : [];
    return { ...result, decision, dispatched };
  }

  #drainWorkerDirect(now: number): DispatchedRun[] {
    const dispatched: DispatchedRun[] = [];
    for (;;) {
      const claimed = this.events.claimNext({
        routeTarget: "worker_direct",
        workerId: HOST_WORKER_ID,
        leaseMs: HOST_CLAIM_LEASE_MS,
        now,
      });
      if (claimed === undefined) return dispatched;
      try {
        const attributes = eventAttributes(claimed);
        const rules = this.triggerRules.matchRules({
          kind: claimed.kind,
          source: claimed.source,
          attributes,
        });
        if (rules.length === 0) {
          this.#log(`runtime event ${claimed.eventId}: worker_direct but no trigger rule matched`);
        }
        for (const rule of rules) {
          const { runId } = this.launch({
            jobId: `trigger:${rule.ruleId}`,
            eventId: claimed.eventId,
            objective: renderObjective(rule.objectiveTemplate, attributes),
            ...(rule.allowedTools.length === 0 ? {} : { allowedTools: rule.allowedTools }),
            ...(rule.modelHint === null ? {} : { modelHint: rule.modelHint }),
          });
          dispatched.push({ ruleId: rule.ruleId, runId });
        }
        this.events.complete(claimed.eventId, claimed.fencingToken, this.#now());
      } catch (error) {
        this.events.fail(claimed.eventId, claimed.fencingToken, errorCode(error), {}, this.#now());
      }
    }
  }

  triggerRuleNow(ruleId: string): { readonly runId: string } {
    const rule = this.triggerRules.getRule(ruleId);
    if (rule === undefined) {
      throw new RuntimeError("EVENT_NOT_FOUND", `trigger rule ${ruleId} does not exist`);
    }
    return this.launch({
      jobId: `trigger:${rule.ruleId}`,
      objective: rule.objectiveTemplate,
      ...(rule.allowedTools.length === 0 ? {} : { allowedTools: rule.allowedTools }),
      ...(rule.modelHint === null ? {} : { modelHint: rule.modelHint }),
    });
  }

  async cancelRun(runId: string): Promise<RunExitEnvelope> {
    const envelope = await this.runner.cancelRun(runId, "cancelled via API");
    if (envelope === undefined) {
      throw new RuntimeError("EVENT_NOT_FOUND", `run ${runId} is not active`);
    }
    return envelope;
  }

  async resolveApproval(approvalId: string, decision: "approved" | "denied"): Promise<ApprovalResolution> {
    const pending = this.#findCheckpoint(approvalId);
    if (pending === undefined) {
      throw new RuntimeError("EVENT_NOT_FOUND", `no pending approval ${approvalId}`);
    }
    if (decision === "denied") {
      this.checkpoints.markCheckpointConsumed(pending.path, "denied");
      return { resolved: "denied", checkpointPath: pending.path };
    }
    const { run, checkpoint } = await this.runner.resumeAfterApproval(
      pending.path,
      { approvalId, decision: "approved" },
      this.#worker(),
    );
    void checkpoint;
    this.#track(run);
    return { resolved: "approved", runId: run.runId, checkpointPath: pending.path };
  }

  async waitRun(runId: string, timeoutMs: number): Promise<WaitRunResult | undefined> {
    const done = this.#runs.get(runId);
    if (done === undefined) return undefined;
    const bounded = Math.max(0, Math.min(timeoutMs, 120_000));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout("timeout"), bounded);
      timer.unref?.();
    });
    const outcome = await Promise.race([done.then(() => "done" as const), timeout]);
    if (timer !== undefined) clearTimeout(timer);
    return outcome === "done" ? { timedOut: false, envelope: await done } : { timedOut: true };
  }

  readArtifactSlice(
    runId: string,
    name: string,
    options: { offsetLines?: number; maxLines?: number; maxChars?: number } = {},
  ): ArtifactSlice {
    const safeRunDir = this.artifacts.runDir(runId);
    const safeName = assertSafeSegment(name, "name");
    return this.artifacts.readArtifactSlice(
      join(safeRunDir, "artifacts", safeName),
      options,
    );
  }

  spillToolOutput(toolName: string, rawText: string, options: SpillOptions = {}): SpillResult {
    return this.artifacts.spillOversizedToolOutput(MAIN_AGENT_SPILL_RUN_ID, toolName, rawText, options);
  }

  isArtifactPath(path: string): boolean {
    return this.artifacts.isInsideRuns(resolve(this.artifacts.workspaceDir, path));
  }

  #readCheckpointCached(runId: string, path: string): ApprovalCheckpoint | undefined {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      this.#checkpointCache.delete(runId);
      return undefined;
    }
    const cached = this.#checkpointCache.get(runId);
    if (cached !== undefined && cached.mtimeMs === mtimeMs) {
      return cached.checkpoint;
    }
    const checkpoint = this.#readCheckpoint(path);
    if (this.#checkpointCache.size > RUN_TRACK_LIMIT) {
      const oldest = this.#checkpointCache.keys().next().value;
      if (oldest !== undefined) this.#checkpointCache.delete(oldest);
    }
    this.#checkpointCache.set(runId, { mtimeMs, checkpoint });
    return checkpoint;
  }

  pendingApprovals(): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const runId of this.#runDirs()) {
      const path = this.checkpoints.checkpointPath(runId);
      const checkpoint = this.#readCheckpointCached(runId, path);
      if (checkpoint === undefined || checkpoint.consumedAt !== null) continue;
      out.push({
        approvalId: checkpoint.approvalId,
        runId: checkpoint.runId,
        jobId: checkpoint.jobId,
        toolName: checkpoint.pendingAction.toolName,
        summary: checkpoint.summary,
        checkpointPath: path,
        createdAt: checkpoint.createdAt,
      });
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  listRuns(limit = 50): RunDirectoryEntry[] {
    const candidates: { runId: string; dir: string; updatedAtMs: number }[] = [];
    for (const runId of this.#runDirs()) {
      const dir = this.artifacts.runDir(runId);
      try {
        candidates.push({ runId, dir, updatedAtMs: statSync(dir).mtimeMs });
      } catch {
        continue;
      }
    }
    candidates.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    const wanted = candidates.slice(0, Math.max(1, limit));
    const rows: RunDirectoryEntry[] = [];
    for (const { runId, dir, updatedAtMs } of wanted) {
      const artifacts: { name: string; bytes: number }[] = [];
      try {
        for (const name of readdirSync(join(dir, "artifacts"))) {
          try {
            artifacts.push({ name, bytes: statSync(join(dir, "artifacts", name)).size });
          } catch {
          }
        }
      } catch {
      }
      const checkpoint = this.#readCheckpointCached(runId, this.checkpoints.checkpointPath(runId));
      rows.push({
        runId,
        updatedAtMs,
        artifacts: artifacts.sort((a, b) => (a.name < b.name ? -1 : 1)),
        ...(checkpoint === undefined
          ? {}
          : { checkpoint: { consumed: checkpoint.consumedAt !== null, approvalId: checkpoint.approvalId } }),
      });
    }
    return rows;
  }

  overview(): RuntimeOverview {
    const recent = this.events.listEvents({ limit: 200 });
    return {
      activeRuns: this.runner.activeRuns(this.#now()),
      pendingApprovals: this.pendingApprovals(),
      activeLeases: this.leases.list(),
      recentEvents: recent.slice(-50).reverse(),
      deadLetters: this.events.listEvents({ status: "dead_letter", limit: 50 }),
      triggers: this.triggerRules.listRules(),
      stats: this.events.stats(),
    };
  }

  listEvents(filter: EventFilter = {}): readonly RuntimeEvent[] {
    return this.events.listEvents(filter);
  }

  requeueDeadLetter(eventId: string): RuntimeEvent {
    return this.events.requeueDeadLetter(eventId, this.#now());
  }

  createTriggerRule(input: CreateTriggerRuleInput): TriggerRule {
    return this.triggerRules.createRule(input);
  }

  updateTriggerRule(ruleId: string, patch: UpdateTriggerRuleInput): TriggerRule {
    return this.triggerRules.updateRule(ruleId, patch);
  }

  deleteTriggerRule(ruleId: string): boolean {
    return this.triggerRules.deleteRule(ruleId);
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = (async () => {
      if (this.#reaper !== undefined) clearInterval(this.#reaper);
      const active = this.runner.activeRuns().map((run) => run.runId);
      if (active.length > 0) {
        const settled = await Promise.all(
          active.map((runId) => this.runner.cancelRun(runId, "host shutdown")),
        );
        for (const [index, envelope] of settled.entries()) {
          if (envelope === undefined) {
            this.#log(`runtime close: run ${active[index]} settled before cancel landed`);
          }
        }
      }
      this.events.close();
      this.leases.close();
      this.receipts.close();
      this.triggerRules.close();
    })();
    return this.#closePromise;
  }

  #runDirs(): string[] {
    try {
      return readdirSync(this.artifacts.runsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  #readCheckpoint(path: string): ApprovalCheckpoint | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      return parsed as ApprovalCheckpoint;
    } catch {
      return undefined;
    }
  }

  #findCheckpoint(approvalId: string): { readonly path: string; readonly checkpoint: ApprovalCheckpoint } | undefined {
    for (const runId of this.#runDirs()) {
      const path = this.checkpoints.checkpointPath(runId);
      const checkpoint = this.#readCheckpoint(path);
      if (checkpoint?.approvalId === approvalId) return { path, checkpoint };
    }
    return undefined;
  }
}

export function openRuntimeHost(options: RuntimeHostOptions): RuntimeHost {
  return new RuntimeHost(options);
}
