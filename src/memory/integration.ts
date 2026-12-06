export { MEMORY_LIMITS, MemoryFsError, type MemoryFileEntry } from "./fs/contracts.js";
export { createMemoryFs, type MemoryFs } from "./fs/store.js";
export type { WorkingState } from "./contracts.js";
export {
  createDreamingRunner,
  DREAMING_DEFAULTS,
  parseDreamingState,
  type DreamingBehavior,
  type DreamingClock,
  type DreamingConfig,
  type DreamingInput,
  type DreamingLogEvent,
  type DreamingRunRecord,
  type DreamingRunStatus,
  type DreamingState,
  type DreamingRunner,
  type DreamingTurn,
  type DreamingTurnInput,
} from "./dreaming.js";

import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  type Conversation,
  type ConversationId,
  type Cursor,
  type Storage,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Harness,
  type Session,
} from "@earendil-works/pi-durable";
import {
  CORE_MEMORY_PROJECTION_KIND,
  CYCLE_SNAPSHOT_KIND,
  MemoryError,
  type CycleSnapshot,
  type MemoryBudget,
  type SnapshotFacts,
} from "./contracts.js";
import {
  coreMemoryWrite,
  measureRequest,
  planRequest,
  renderSnapshot,
  snapshotOfProjection,
} from "./context.js";
import { readWorking } from "./working.js";
import { createWorkingExtension } from "./working-tools.js";
import { createDreamingRunner, type DreamingConfig, type DreamingInput, type DreamingRunner, type DreamingTurn } from "./dreaming.js";
import type { MemoryFs } from "./fs/store.js";
import {
  comparePrefix,
  createCompactionExtension,
  evaluateCompaction,
  nativeCompactionPolicy,
  publishedSnapshot,
  readCompactionTurnCount,
  recordCompletedUserRequest,
  requestPrefixFingerprint,
  type CompactionUsageObservation,
  type PrefixFingerprint,
  type SummaryModelSource,
} from "./compaction.js";
import { buildActivityDigest, type ActivitySource } from "./activity.js";
import { planToolResultPruning, pruneRequestId, TOOL_PRUNE_ENTRY_KIND, toolPruneWrite } from "./pruning.js";
import type { EvalCaptureRecord } from "../evals/capture-store.js";

export type MemoryIntegrationOptions = {
  readonly root: string;
  readonly instructions: string | (() => string);
  readonly model: SummaryModelSource;
  readonly contextWindow?: number | (() => number | undefined);
  readonly budget: MemoryBudget;
  readonly reserveTokens: number;
  readonly timezone: string;
  readonly storage?: () => Storage;
  readonly coreMemory?: () => Promise<{ readonly text: string; readonly hash: string } | undefined>;
  readonly toolNames?: () => readonly string[];
  readonly log?: (event: MemoryLogEvent) => void;
  readonly onCompactionUsage?: (observation: CompactionUsageObservation) => void;
  readonly dreaming?: {
    readonly config: DreamingConfig;
    readonly memory: MemoryFs;
    readonly dataDir: string;
    readonly run: DreamingTurn;
    readonly recentFeedback?: () => Promise<readonly EvalCaptureRecord[]>;
  };
};

export type MemoryLogEvent = {
  readonly event: string;
  readonly conversationId?: number;
  readonly requestId?: string;
  readonly runId?: string;
  readonly action?: string;
  readonly code?: string | null;
  readonly turns?: number;
  readonly digest?: string;
  readonly durationMs?: number;
  readonly prunedCount?: number;
  readonly savedChars?: number;
  readonly savedTokensEst?: number;
};

export type PreparedRequest =
  | { readonly kind: "replay" }
  | { readonly kind: "recover" }
  | { readonly kind: "new"; readonly action: string };

const REVISION_PROJECTION_KIND = "personal.context.projection";
const FALLBACK_CONTEXT_WINDOW = 128_000;

export function memoryAppError(error: MemoryError): Error {
  return Object.assign(new Error(`Memory operation failed: ${error.message}`, { cause: error }), { code: error.appCode });
}

export function isMemoryError(error: unknown): error is MemoryError {
  return error instanceof MemoryError;
}

export class MemoryIntegration {
  readonly #options: MemoryIntegrationOptions;
  readonly #log: (event: MemoryLogEvent) => void;
  #harness: Harness | undefined;
  #root: Conversation | undefined;
  #rootConversationId: ConversationId | undefined;
  #dreaming: DreamingRunner | undefined;
  #closed = false;
  readonly #prefixFingerprints = new Map<ConversationId, PrefixFingerprint>();

  constructor(options: MemoryIntegrationOptions) {
    this.#options = options;
    this.#log = options.log ?? ((event) => console.error(`Memory ${event.event}: ${JSON.stringify(event)}`));
    if (options.dreaming !== undefined) {
      this.#dreaming = createDreamingRunner({
        config: options.dreaming.config,
        memory: options.dreaming.memory,
        dataDir: options.dreaming.dataDir,
        timezone: options.timezone,
        run: options.dreaming.run,
        input: (cursor) => this.#dreamingInput(cursor),
        ...(options.dreaming.recentFeedback === undefined
          ? {}
          : { recentFeedback: options.dreaming.recentFeedback }),
        log: (event) => this.#log({
          event: event.event,
          ...(event.runId === undefined ? {} : { runId: event.runId }),
          ...(event.action === undefined ? {} : { action: event.action }),
          ...(event.code === undefined ? {} : { code: event.code }),
          ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
        }),
      });
    }
  }

  compactionSettings() {
    return nativeCompactionPolicy(this.#options.budget, this.#options.reserveTokens, this.#contextWindowValue());
  }

  get contextWindow(): number {
    return this.#contextWindowValue() ?? FALLBACK_CONTEXT_WINDOW;
  }

  #contextWindowValue(): number | undefined {
    const value = this.#options.contextWindow;
    return typeof value === "function" ? value() : value;
  }

  #instructionsText(): string {
    const value = this.#options.instructions;
    return typeof value === "function" ? value() : value;
  }

  extensions(): Extension[] {
    const commit: Pick<Session, "commit"> = {
      commit: (change, context) => this.#session().commit(change, context),
    };
    return [
      createWorkingExtension(),
      createCompactionExtension({
        commit,
        model: this.#options.model,
        budget: this.#options.budget,
        facts: () => this.currentFacts(),
        ...(this.#options.onCompactionUsage === undefined ? {} : { onUsage: this.#options.onCompactionUsage }),
        onResult: (observation) => {
          this.#log({
            event: "compaction.result",
            conversationId: observation.conversationId,
            action: observation.outcome,
            code: observation.errorCode,
            turns: observation.attempts,
          });
          if (observation.outcome === "succeeded" && observation.conversationId === this.#rootConversationId) {
            void this.#dreaming?.compactionCompleted().catch((error: unknown) => {
              this.#log({ event: "dreaming.trigger", action: "failed", code: safeCode(error) });
            });
          }
        },
      }),
    ];
  }

  attach(harness: Harness, root: Conversation): void {
    if (this.#harness !== undefined) throw new MemoryError("invalid-input", "Memory integration is already attached");
    this.#harness = harness;
    this.#root = root;
    this.#rootConversationId = root.id;
  }

  startDreaming(): void {
    if (this.#dreaming === undefined) return;
    void this.#dreaming.start().catch((error: unknown) => {
      this.#log({ event: "dreaming.clock", action: "failed", code: safeCode(error) });
    });
  }

  async readWorkingState(context: Context = BACKGROUND_CONTEXT) {
    if (this.#harness === undefined || this.#rootConversationId === undefined) return undefined;
    return readWorking(this.#session(), this.#rootConversationId, context);
  }

  async prepareRequest(request: { readonly requestId: string; readonly text: string }, context: Context): Promise<PreparedRequest> {
    return this.prepareRequestIn(this.#conversation(), request, context);
  }

  async prepareRequestIn(conversation: Conversation, request: { readonly requestId: string; readonly text: string }, context: Context): Promise<PreparedRequest> {
    try {
      return await this.#prepareRequestIn(conversation, request, context);
    } catch (error) {
      if (error instanceof MemoryError) throw memoryAppError(error);
      throw error;
    }
  }

  async #prepareRequestIn(conversation: Conversation, request: { readonly requestId: string; readonly text: string }, context: Context): Promise<PreparedRequest> {
    this.#assertOpen();
    const started = Date.now();
    const session = this.#session();
    const root = conversation;
    const existing = await session.commit(
      async (tx) => tx.submissionByRequest(root.id, request.requestId),
      context,
    );
    if (existing !== undefined) {
      const kind = existing.status === "done" ? "replay" : "recover";
      this.#log({ event: "memory.prepare", conversationId: root.id, requestId: request.requestId, action: kind, durationMs: Date.now() - started });
      return { kind };
    }

    const core = conversation.id === this.#rootConversationId ? await this.#options.coreMemory?.() : undefined;

    const projectionId = projectionRequestId(request.requestId);
    const priorProjection = await session.commit(
      async (tx) => tx.submissionByRequest(root.id, projectionId),
      context,
    );
    if (priorProjection !== undefined && priorProjection.status !== "unanswered") {
      if (core !== undefined) {
        const view = await root.context(context);
        await this.#projectCoreMemory(root, core, view.entries, request.requestId, context);
      }
      this.#log({ event: "memory.prepare", conversationId: root.id, requestId: request.requestId, action: "reuse-projection", durationMs: Date.now() - started });
      return { kind: "new", action: "reuse-projection" };
    }

    const facts = core === undefined
      ? await this.currentFacts()
      : { instructionsDigest: digestText(this.#instructionsText()), memoryDigest: core.hash };
    let view = await root.context(context);
    let cycle = scanCycle(view.entries);
    const working = await readWorking(session, root.id, context);
    let compactable = compactableTokens(view, this.#options.budget.recentVerbatimTokens);
    if (cycle.snapshot !== undefined && compactable <= 0
      && cycle.snapshot.facts.instructionsDigest !== facts.instructionsDigest) {
      await root.reset(undefined, context);
      view = await root.context(context);
      cycle = scanCycle(view.entries);
      compactable = compactableTokens(view, this.#options.budget.recentVerbatimTokens);
      this.#log({ event: "memory.prepare", conversationId: root.id, requestId: request.requestId, action: "facts-restart" });
    }
    const prune = planToolResultPruning(view);
    if (prune !== undefined) {
      const tokensBefore = measureRequest(view.messages);
      const submission = await root.submit(
        { type: "write", entry: toolPruneWrite(prune), requestId: pruneRequestId(request.requestId, prune) },
        context,
      );
      if ((await submission.status(context)).status === "done") {
        view = await root.context(context);
        cycle = scanCycle(view.entries);
        compactable = compactableTokens(view, this.#options.budget.recentVerbatimTokens);
        this.#log({
          event: "memory.prune", conversationId: root.id, requestId: request.requestId,
          action: "folded", prunedCount: prune.candidates.length, savedChars: prune.savedChars,
          savedTokensEst: Math.max(0, tokensBefore - measureRequest(view.messages)),
        });
      }
    }
    const plan = planRequest({
      budget: this.#options.budget,
      instructionsText: this.#instructionsText(),
      snapshot: cycle.snapshot,
      working,
      workingInContext: cycle.workingInContext(working.revision),
      inputTokens: measureRequest([...view.messages, userMessage(request.text)])
        + estimateTextTokens(this.#instructionsText()),
      contextWindow: this.contextWindow,
      reserveTokens: this.#options.reserveTokens,
      userTurns: countUserTurns(view.entries),
      compactableTokens: compactable,
      facts,
    });
    if (plan.action.kind === "error") {
      const error = new MemoryError(plan.action.error.code, plan.action.error.message, { detail: plan.action.error.detail });
      this.#log({ event: "memory.prepare", conversationId: root.id, requestId: request.requestId, action: "error", code: error.appCode, durationMs: Date.now() - started });
      throw memoryAppError(error);
    }
    if (plan.action.kind === "project") {
      for (const draft of plan.action.drafts) {
        const submission = await root.submit({ type: "write", entry: draft, requestId: projectionId }, context);
        await submission.status(context);
      }
    } else if (plan.action.kind === "compact") {
      await root.compact(undefined, context);
    }
    if (core !== undefined) await this.#projectCoreMemory(root, core, view.entries, request.requestId, context);
    this.#prefixFingerprint(root.id, cycle.snapshot, request.requestId);
    this.#log({
      event: "memory.prepare", conversationId: root.id, requestId: request.requestId,
      action: plan.action.kind, turns: await readCompactionTurnCount(session, root.id, context),
      durationMs: Date.now() - started,
    });
    return { kind: "new", action: plan.action.kind };
  }

  #prefixFingerprint(conversationId: ConversationId, snapshot: CycleSnapshot | undefined, requestId: string): void {
    const fingerprint = requestPrefixFingerprint({
      instructionsText: this.#instructionsText(),
      snapshotText: snapshot === undefined ? "" : renderSnapshot(snapshot),
      toolNames: this.#options.toolNames?.() ?? [],
    });
    const previous = this.#prefixFingerprints.get(conversationId);
    this.#prefixFingerprints.set(conversationId, fingerprint);
    const moved = previous === undefined ? [] : comparePrefix(previous, fingerprint).changedBlocks;
    this.#log({
      event: "memory.prefix", conversationId, requestId,
      action: moved.length === 0 ? "stable" : `moved:${moved.join("+")}`,
      digest: fingerprint.digest.slice(0, 12),
    });
  }

  async #projectCoreMemory(
    root: Conversation,
    core: { readonly text: string; readonly hash: string },
    viewEntries: readonly EntryRecord[],
    requestId: string,
    context: Context,
  ): Promise<void> {
    const projected = await projectCoreMemory(root, core, requestId, context, viewEntries);
    if (projected) {
      this.#log({ event: "memory.core", conversationId: root.id, requestId, action: "projected", digest: core.hash.slice(0, 12) });
    }
  }

  async afterRequest(requestId: string, context: Context): Promise<void> {
    return this.afterRequestIn(this.#conversation(), requestId, context);
  }

  async afterRequestIn(conversation: Conversation, requestId: string, context: Context): Promise<void> {
    this.#assertOpen();
    const session = this.#session();
    const root = conversation;
    const started = Date.now();
    let counted: { completedUserTurns: number; shouldEvaluate: boolean } | undefined;
    try {
      counted = await recordCompletedUserRequest(session, root.id, requestId, context, this.#options.budget);
    } catch (error) {
      if (!(error instanceof MemoryError)) throw error;
      this.#log({ event: "memory.count", conversationId: root.id, requestId, action: "failed", code: error.appCode });
    }
    if (counted?.shouldEvaluate === true) {
      const view = await root.context(context);
      const decision = evaluateCompaction({
        inputTokens: measureRequest(view.messages) + estimateTextTokens(this.#instructionsText()),
        contextWindow: this.contextWindow,
        reserveTokens: this.#options.reserveTokens,
        budget: this.#options.budget,
        completedUserTurns: counted.completedUserTurns,
        compactableTokens: compactableTokens(view, this.#options.budget.recentVerbatimTokens),
      });
      this.#log({ event: "memory.evaluate", conversationId: root.id, requestId, action: decision.kind, turns: counted.completedUserTurns });
      if (decision.kind !== "none") await root.compact(undefined, context);
    }
    this.#log({ event: "memory.complete", conversationId: root.id, requestId, turns: counted?.completedUserTurns, durationMs: Date.now() - started });
  }

  async resetConversation(context: Context): Promise<void> {
    return this.resetConversationIn(this.#conversation(), context);
  }

  async resetConversationIn(conversation: Conversation, context: Context): Promise<void> {
    try {
      this.#assertOpen();
      await conversation.reset(undefined, context);
      this.#log({ event: "memory.reset", conversationId: conversation.id });
    } catch (error) {
      if (error instanceof MemoryError) throw memoryAppError(error);
      throw error;
    }
  }

  close(): void {
    this.#closed = true;
    this.#dreaming?.close();
  }

  reminderLine(): string | undefined {
    return this.#dreaming?.reminderLine();
  }

  whenDreamingIdle(): Promise<void> {
    return this.#dreaming?.whenIdle() ?? Promise.resolve();
  }

  async currentFacts(): Promise<SnapshotFacts> {
    const core = await this.#options.coreMemory?.();
    return { instructionsDigest: digestText(this.#instructionsText()), memoryDigest: core?.hash ?? null };
  }

  async #dreamingInput(cursor: { readonly evidenceThrough: EntryId | null }): Promise<DreamingInput> {
    const conversation = this.#conversation();
    const view = await conversation.context(BACKGROUND_CONTEXT);
    const transcript = boundFromEnd(transcriptExcerpt(view.entries, view.contributions), DREAMING_EVIDENCE_TOKENS);
    const { sources } = await this.#activitySources(cursor.evidenceThrough, BACKGROUND_CONTEXT);
    const digest = buildActivityDigest(sources, { timezone: this.#options.timezone });
    return {
      transcript,
      activity: digest.text,
      evidenceThrough: digest.through !== null
        && (cursor.evidenceThrough === null || digest.through > cursor.evidenceThrough)
        ? digest.through
        : cursor.evidenceThrough,
    };
  }

  async #activitySources(from: EntryId | null, context: Context): Promise<{ readonly sources: ActivitySource[]; readonly through: EntryId | null }> {
    const excluded = await this.#dreamingConversations(context);
    return this.#session().commit(async (tx) => {
      const sources: ActivitySource[] = [];
      let through = from;
      let scanned = 0;
      let conversationCursor: Cursor | undefined;
      do {
        const conversations = await tx.scanConversations({}, ACTIVITY_CONVERSATION_PAGE, conversationCursor);
        for (const record of conversations.items) {
          if (excluded.has(record.id)) continue;
          let entryCursor: Cursor | undefined;
          do {
            const entries = await tx.scanEntries({
              conversationId: record.id,
              ...(from === null ? {} : { minEntryId: (from + 1) as EntryId }),
              order: "ascending",
            }, ACTIVITY_ENTRY_PAGE, entryCursor);
            for (const entry of entries.items) {
              sources.push({ conversationId: record.id, entry });
              if (through === null || entry.id > through) through = entry.id;
              scanned += 1;
              if (scanned >= ACTIVITY_MAX_ENTRIES) return { sources, through };
            }
            entryCursor = entries.next;
          } while (entryCursor !== undefined);
        }
        conversationCursor = conversations.next;
      } while (conversationCursor !== undefined);
      return { sources, through };
    }, context);
  }

  async #dreamingConversations(context: Context): Promise<ReadonlySet<ConversationId>> {
    const storage = this.#options.storage?.();
    if (storage === undefined) {
      throw new MemoryError("invalid-input", "Dreaming activity needs durable storage access");
    }
    const excluded = new Set<ConversationId>();
    let cursor: Cursor | undefined;
    let scanned = 0;
    do {
      const page = await storage.scanSubmissions({}, DREAMING_SUBMISSION_PAGE, cursor, context);
      for (const submission of page.items) {
        if (submission.requestId?.startsWith(DREAMING_REQUEST_PREFIX)) excluded.add(submission.conversationId);
      }
      scanned += page.items.length;
      cursor = page.next;
    } while (cursor !== undefined && scanned < DREAMING_SUBMISSION_SCAN_MAX);
    return excluded;
  }

  #session(): Harness {
    if (this.#harness === undefined) throw new MemoryError("invalid-input", "Memory integration is not attached to a harness");
    return this.#harness;
  }

  #conversation(): Conversation {
    if (this.#root === undefined) throw new MemoryError("invalid-input", "Memory integration is not attached to a conversation");
    return this.#root;
  }

  #assertOpen(): void {
    if (this.#closed) throw new MemoryError("cancelled", "Memory integration is closed");
  }
}

export function createMemoryIntegration(options: MemoryIntegrationOptions): MemoryIntegration {
  return new MemoryIntegration(options);
}

export async function hasUnsubmittedMemoryProjection(storage: Storage, conversationId: ConversationId, context: Context): Promise<boolean> {
  const prefix = projectionRequestId("");
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanSubmissions({ conversationId, status: "done" }, 100, cursor, context);
    for (const submission of page.items) {
      if (submission.type !== "write" || !submission.requestId?.startsWith(prefix)) continue;
      const input = await storage.submissionByRequest(conversationId, submission.requestId.slice(prefix.length), context);
      if (input === undefined) return true;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}

export function projectionRequestId(requestId: string): string {
  return `memory:projection:${requestId}`;
}

export function coreMemoryRequestId(requestId: string): string {
  return `memory:core:${requestId}`;
}

export async function projectCoreMemory(
  conversation: Conversation,
  core: { readonly text: string; readonly hash: string },
  requestId: string,
  context: Context,
  viewEntries?: readonly EntryRecord[],
): Promise<boolean> {
  const entries = viewEntries ?? (await conversation.context(context)).entries;
  const priors = entries.filter((entry) => entry.kind === CORE_MEMORY_PROJECTION_KIND);
  const latestHash = (priors.at(-1)?.data as { readonly hash?: unknown } | undefined)?.hash;
  if (latestHash === core.hash) return false;
  if (priors.length === 0 && core.text.trim() === "") return false;
  const { draft } = coreMemoryWrite(core, priors.map((entry) => entry.id));
  const submission = await conversation.submit(
    { type: "write", entry: draft, requestId: coreMemoryRequestId(requestId) },
    context,
  );
  await submission.status(context);
  return true;
}

function digestText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function userMessage(text: string): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp: 0 };
}

function countUserTurns(entries: readonly { readonly kind: string }[]): number {
  return entries.filter((entry) => entry.kind === "pi.user").length;
}

type CycleScan = {
  readonly snapshot: CycleSnapshot | undefined;
  readonly workingInContext: (revision: number) => boolean;
};

function scanCycle(entries: readonly EntryRecord[]): CycleScan {
  let snapshot: CycleSnapshot | undefined;
  let snapshotIndex = -1;
  const projections: { index: number; revision: number }[] = [];
  entries.forEach((entry, index) => {
    if (entry.kind === "pi.compaction") {
      const decoded = publishedSnapshot(entry);
      if (decoded !== undefined) {
        snapshot = decoded;
        snapshotIndex = index;
      }
    } else if (entry.kind === CYCLE_SNAPSHOT_KIND) {
      const decoded = snapshotOfProjection(entry.data);
      if (decoded !== undefined) {
        snapshot = decoded;
        snapshotIndex = index;
        projections.push({ index, revision: decoded.baseline.revision });
      }
    } else if (entry.kind === REVISION_PROJECTION_KIND) {
      const data = entry.data as { baseline?: { revision?: unknown } } | undefined;
      if (typeof data?.baseline?.revision === "number") projections.push({ index, revision: data.baseline.revision });
    }
  });
  return {
    snapshot,
    workingInContext: (revision) =>
      (snapshot !== undefined && snapshot.baseline.revision === revision)
      || projections.some((projection) => projection.index >= snapshotIndex && projection.revision === revision),
  };
}

function compactableTokens(
  view: { readonly entries: readonly { readonly kind: string }[]; readonly contributions: readonly (readonly Message[])[] },
  recentVerbatimTokens: number,
): number {
  let tail = 0;
  let compactable = 0;
  for (let index = view.entries.length - 1; index >= 0; index -= 1) {
    const entry = view.entries[index]!;
    if (entry.kind === "pi.compaction" || entry.kind === CYCLE_SNAPSHOT_KIND || entry.kind === REVISION_PROJECTION_KIND || entry.kind === CORE_MEMORY_PROJECTION_KIND || entry.kind === "pi.reset" || entry.kind === TOOL_PRUNE_ENTRY_KIND) continue;
    const tokens = estimateTextTokens(messageText(view.contributions[index] ?? []));
    if (tail < recentVerbatimTokens) tail += tokens;
    else compactable += tokens;
  }
  return compactable;
}

const DREAMING_EVIDENCE_TOKENS = 8_000;
const DREAMING_TRANSCRIPT_TURNS = 20;
const DREAMING_REQUEST_PREFIX = "dreaming:";
const ACTIVITY_ENTRY_PAGE = 200;
const ACTIVITY_CONVERSATION_PAGE = 100;
const ACTIVITY_MAX_ENTRIES = 20_000;
const DREAMING_SUBMISSION_PAGE = 500;
const DREAMING_SUBMISSION_SCAN_MAX = 200_000;

function transcriptExcerpt(
  entries: readonly { readonly kind: string }[],
  contributions: readonly (readonly Message[])[],
): string {
  const lines: string[] = [];
  let turns = 0;
  for (let index = entries.length - 1; index >= 0 && turns <= DREAMING_TRANSCRIPT_TURNS; index -= 1) {
    if (entries[index]?.kind === CORE_MEMORY_PROJECTION_KIND) continue;
    for (const message of contributions[index] ?? []) {
      if (message.role === "user") {
        turns += 1;
        if (turns > DREAMING_TRANSCRIPT_TURNS) break;
      }
      if (message.role !== "user" && message.role !== "assistant") continue;
      const text = messageText([message]).trim();
      if (text === "") continue;
      lines.push(`${message.role}: ${text}`);
    }
  }
  lines.reverse();
  return lines.join("\n");
}

function boundFromEnd(text: string, tokens: number): string {
  if (estimateTextTokens(text) <= tokens) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    const cost = estimateTextTokens(`${line}\n`);
    if (used + cost > tokens) break;
    used += cost;
    kept.push(line);
  }
  return kept.reverse().join("\n");
}

function safeCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code.slice(0, 64) : "DREAMING_ERROR";
}

function messageText(messages: readonly Message[]): string {
  return messages.map((message) => {
    if (typeof message.content === "string") return message.content;
    return (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("");
  }).join("\n");
}
