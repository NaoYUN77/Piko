import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { DeliveryChannel } from "./channel.js";
import { toolText, toolFailure as failureResult, toolAttempt } from "./tool-results.js";
import { STORE_PRAGMAS, withTransaction } from "./sqlite.js";
import { abortableSleep } from "./sleep.js";
import { errorCode, ReminderError } from "./errors.js";

export const REMINDER_CONTENT_MAX_CHARS = 2_000;
export const REMINDER_CONTENT_MAX_BYTES = 8_000;
export const REMINDER_TIMEZONE_MAX_CHARS = 64;
const CLAIM_BATCH = 20;
const IDLE_WAKE_MS = 60_000;

export type ReminderLimits = {
  readonly maxPending: number;
  readonly maxPerHour: number;
  readonly horizonDays: number;
};

export const REMINDER_LIMITS: ReminderLimits = { maxPending: 100, maxPerHour: 20, horizonDays: 366 };

export type ReminderStatus =
  | "pending"
  | "queued"
  | "sending"
  | "sent"
  | "failed"
  | "uncertain"
  | "cancelled";

export interface Reminder {
  readonly id: number;
  readonly chatId: string;
  readonly ownerId: string;
  readonly content: string;
  readonly dueAt: string;
  readonly timezone: string;
  readonly createdAt: string;
  readonly status: ReminderStatus;
  readonly attempts: number;
  readonly messageId: string | null;
  readonly sentAt: string | null;
  readonly failureCode: string | null;
}

export { ReminderError };

export interface CreateReminderInput {
  readonly chatId: string;
  readonly ownerId: string;
  readonly content: string;
  readonly triggerAt: string;
  readonly timezone: string;
  readonly idempotencyKey?: string;
}

export interface CreateReminderResult {
  readonly reminder: Reminder;
  readonly created: boolean;
}

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_WITHOUT_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;

function characterCount(text: string): number {
  return [...text].length;
}

function parseTrigger(value: string, now: Date, limits: ReminderLimits): Date {
  if (ISO_WITHOUT_OFFSET.test(value)) {
    throw new ReminderError(
      "REMINDER_TIME_AMBIGUOUS",
      "trigger_at must include an explicit UTC offset (for example +08:00) or Z; ask the user which instant they mean.",
    );
  }
  if (!ISO_WITH_OFFSET.test(value)) {
    throw new ReminderError("REMINDER_TIME_INVALID", "trigger_at must be an ISO 8601 timestamp with an explicit offset or Z");
  }
  const due = new Date(value);
  if (Number.isNaN(due.getTime())) {
    throw new ReminderError("REMINDER_TIME_INVALID", "trigger_at is not a valid instant");
  }
  if (due.getTime() <= now.getTime()) {
    throw new ReminderError("REMINDER_TIME_IN_PAST", "trigger_at is not in the future; resolve the current time and retry");
  }
  if (due.getTime() - now.getTime() > limits.horizonDays * 86_400_000) {
    throw new ReminderError("REMINDER_TIME_TOO_FAR", `trigger_at must be within ${limits.horizonDays} days`);
  }
  return due;
}

function assertTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(0);
  } catch {
    throw new ReminderError("REMINDER_INVALID_TIMEZONE", "timezone must be a valid IANA time zone name");
  }
}

function validateContent(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) throw new ReminderError("REMINDER_INVALID_CONTENT", "content must not be empty");
  if (characterCount(trimmed) > REMINDER_CONTENT_MAX_CHARS || Buffer.byteLength(trimmed, "utf8") > REMINDER_CONTENT_MAX_BYTES) {
    throw new ReminderError("REMINDER_INVALID_CONTENT", `content must be at most ${REMINDER_CONTENT_MAX_CHARS} characters and ${REMINDER_CONTENT_MAX_BYTES} bytes`);
  }
  return trimmed;
}

function row(value: unknown): Reminder {
  const record = value as Record<string, unknown>;
  return Object.freeze({
    id: Number(record.id),
    chatId: String(record.chatId),
    ownerId: String(record.ownerId),
    content: String(record.content),
    dueAt: String(record.dueAt),
    timezone: String(record.timezone),
    createdAt: String(record.createdAt),
    status: String(record.status) as ReminderStatus,
    attempts: Number(record.attempts),
    messageId: record.messageId === null ? null : String(record.messageId),
    sentAt: record.sentAt === null ? null : String(record.sentAt),
    failureCode: record.failureCode === null ? null : String(record.failureCode),
  });
}

export class ReminderStore {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;
  readonly #limits: ReminderLimits;
  readonly #listeners = new Set<() => void>();

  constructor(path: string, options: { readonly now?: () => Date; readonly limits?: ReminderLimits } = {}) {
    this.#db = new DatabaseSync(path);
    this.#now = options.now ?? (() => new Date());
    this.#limits = options.limits ?? REMINDER_LIMITS;
    this.#db.exec(`
      ${STORE_PRAGMAS}
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chatId TEXT NOT NULL,
        ownerId TEXT NOT NULL,
        content TEXT NOT NULL,
        dueAt TEXT NOT NULL,
        timezone TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'queued', 'sending', 'sent', 'failed', 'uncertain', 'cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0,
        messageId TEXT,
        sentAt TEXT,
        failureCode TEXT,
        idempotencyKey TEXT UNIQUE
      );
      CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status, dueAt);
    `);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  private notify(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
      }
    }
  }

  create(input: CreateReminderInput): CreateReminderResult {
    const now = this.#now();
    const content = validateContent(input.content);
    const timezone = input.timezone.trim();
    if (!timezone || timezone.length > REMINDER_TIMEZONE_MAX_CHARS) {
      throw new ReminderError("REMINDER_INVALID_TIMEZONE", "timezone must be a non-empty IANA time zone name");
    }
    assertTimezone(timezone);
    const due = parseTrigger(input.triggerAt.trim(), now, this.#limits);
    const nowIso = now.toISOString();
    const key = input.idempotencyKey === undefined || input.idempotencyKey === ""
      ? null
      : createHash("sha256").update(input.idempotencyKey).digest("hex");

    const outcome = withTransaction(this.#db, (): CreateReminderResult => {
      if (key !== null) {
        const existing = this.#db.prepare("SELECT * FROM reminders WHERE idempotencyKey = ?").get(key);
        if (existing) return { reminder: row(existing), created: false };
      }
      const active = Number((this.#db.prepare(
        "SELECT COUNT(*) AS n FROM reminders WHERE chatId = ? AND status IN ('pending', 'queued', 'sending')",
      ).get(input.chatId) as { n: number }).n);
      if (active >= this.#limits.maxPending) {
        throw new ReminderError("REMINDER_LIMIT_EXCEEDED", `at most ${this.#limits.maxPending} active reminders are allowed`);
      }
      const hourly = Number((this.#db.prepare(
        "SELECT COUNT(*) AS n FROM reminders WHERE chatId = ? AND createdAt >= ?",
      ).get(input.chatId, new Date(now.getTime() - 3_600_000).toISOString()) as { n: number }).n);
      if (hourly >= this.#limits.maxPerHour) {
        throw new ReminderError("REMINDER_RATE_LIMITED", `at most ${this.#limits.maxPerHour} reminders can be created per hour`);
      }
      const inserted = this.#db.prepare(`INSERT INTO reminders
        (chatId, ownerId, content, dueAt, timezone, createdAt, status, idempotencyKey)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
        input.chatId, input.ownerId, content, due.toISOString(), timezone, nowIso, key,
      );
      const stored = this.#db.prepare("SELECT * FROM reminders WHERE id = ?").get(Number(inserted.lastInsertRowid));
      return { reminder: row(stored), created: true };
    });
    if (outcome.created) this.notify();
    return outcome;
  }

  list(chatId: string, options: { readonly includeFinished?: boolean; readonly limit?: number } = {}): Reminder[] {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const active = this.#db.prepare(`SELECT * FROM reminders
      WHERE chatId = ? AND status IN ('pending', 'queued', 'sending')
      ORDER BY dueAt, id LIMIT ?`).all(chatId, limit) as unknown[];
    if (options.includeFinished !== true) return active.map(row);
    const finished = this.#db.prepare(`SELECT * FROM reminders
      WHERE chatId = ? AND status IN ('sent', 'failed', 'uncertain', 'cancelled')
      ORDER BY createdAt DESC, id DESC LIMIT ?`).all(chatId, limit) as unknown[];
    return [...active.map(row), ...finished.map(row)];
  }

  listAll(limit = 200): Reminder[] {
    return (this.#db.prepare(`SELECT * FROM reminders
      ORDER BY CASE status WHEN 'sending' THEN 0 WHEN 'uncertain' THEN 1 WHEN 'failed' THEN 2
        WHEN 'queued' THEN 3 WHEN 'pending' THEN 4 ELSE 5 END, dueAt, id LIMIT ?`)
      .all(Math.max(1, Math.min(limit, 1_000))) as unknown[]).map(row);
  }

  cancel(chatId: string, id: number): Reminder {
    return withTransaction(this.#db, () => {
      const existing = this.#db.prepare("SELECT * FROM reminders WHERE id = ? AND chatId = ?").get(id, chatId);
      if (!existing) throw new ReminderError("REMINDER_NOT_FOUND", `reminder ${id} was not found`);
      const reminder = row(existing);
      if (reminder.status === "cancelled") return reminder;
      if (reminder.status !== "pending" && reminder.status !== "queued") {
        throw new ReminderError(
          "REMINDER_NOT_CANCELLABLE",
          `reminder ${id} is ${reminder.status} and can no longer be cancelled`,
        );
      }
      const changed = this.#db.prepare(
        "UPDATE reminders SET status = 'cancelled' WHERE id = ? AND chatId = ? AND status IN ('pending', 'queued')",
      ).run(id, chatId);
      if (changed.changes !== 1) throw new ReminderError("REMINDER_NOT_CANCELLABLE", `reminder ${id} is already being sent`);
      return row(this.#db.prepare("SELECT * FROM reminders WHERE id = ?").get(id));
    });
  }

  claimDue(nowIso = this.#now().toISOString(), limit = CLAIM_BATCH): Reminder[] {
    const parsed = Date.parse(nowIso);
    if (Number.isNaN(parsed)) {
      throw new ReminderError("REMINDER_TIME_INVALID", "nowIso must be a valid timestamp");
    }
    const at = new Date(parsed).toISOString();
    return withTransaction(this.#db, () => {
      const due = this.#db.prepare(`SELECT id FROM reminders
        WHERE status = 'pending' AND dueAt <= ? ORDER BY dueAt, id LIMIT ?`).all(at, limit) as { id: number }[];
      const claim = this.#db.prepare("UPDATE reminders SET status = 'queued' WHERE id = ? AND status = 'pending'");
      for (const { id } of due) claim.run(id);
      return (this.#db.prepare("SELECT * FROM reminders WHERE status = 'queued' ORDER BY dueAt, id LIMIT ?")
        .all(limit) as unknown[]).map(row);
    });
  }

  beginSend(id: number): boolean {
    const changed = this.#db.prepare(
      "UPDATE reminders SET status = 'sending', attempts = attempts + 1 WHERE id = ? AND status = 'queued'",
    ).run(id);
    return changed.changes === 1;
  }

  markSent(id: number, messageId: string): void {
    withTransaction(this.#db, () => {
      const changed = this.#db.prepare(
        "UPDATE reminders SET status = 'sent', messageId = ?, sentAt = ?, failureCode = NULL WHERE id = ? AND status = 'sending'",
      ).run(messageId, this.#now().toISOString(), id);
      if (changed.changes !== 1) throw new Error("Reminder is not in the sending state");
    });
  }

  markFailure(id: number, status: "failed" | "uncertain", code: string): void {
    const changed = this.#db.prepare(
      "UPDATE reminders SET status = ?, failureCode = ? WHERE id = ? AND status = 'sending'",
    ).run(status, code.slice(0, 128), id);
    if (changed.changes !== 1) throw new Error("Reminder is not in the sending state");
  }

  nextDueAt(): string | undefined {
    const value = this.#db.prepare("SELECT MIN(dueAt) AS dueAt FROM reminders WHERE status IN ('pending', 'queued')").get() as { dueAt: string | null };
    return value.dueAt === null ? undefined : value.dueAt;
  }

  recover(): void {
    withTransaction(this.#db, () => {
      this.#db.prepare("UPDATE reminders SET status = 'uncertain', failureCode = 'PROCESS_INTERRUPTED' WHERE status = 'sending'").run();
      this.#db.prepare("UPDATE reminders SET status = 'pending' WHERE status = 'queued'").run();
    });
    this.notify();
  }

  resolve(id: number, action: "sent" | "retry"): Reminder {
    const resolved = withTransaction(this.#db, () => {
      const existing = this.#db.prepare("SELECT * FROM reminders WHERE id = ?").get(id);
      if (!existing) throw new ReminderError("REMINDER_NOT_FOUND", `reminder ${id} was not found`);
      const reminder = row(existing);
      if (reminder.status !== "failed" && reminder.status !== "uncertain") {
        throw new ReminderError("REMINDER_NOT_RECONCILABLE", `reminder ${id} is ${reminder.status}`);
      }
      if (action === "sent") {
        this.#db.prepare("UPDATE reminders SET status = 'sent', sentAt = ?, failureCode = NULL WHERE id = ? AND status = ?")
          .run(this.#now().toISOString(), id, reminder.status);
      } else {
        this.#db.prepare("UPDATE reminders SET status = 'pending', sentAt = NULL, messageId = NULL, failureCode = NULL WHERE id = ? AND status = ?")
          .run(id, reminder.status);
      }
      return row(this.#db.prepare("SELECT * FROM reminders WHERE id = ?").get(id));
    });
    if (action === "retry") this.notify();
    return resolved;
  }

  close(): void {
    this.#db.close();
  }

}

export function reminderText(reminder: Pick<Reminder, "content">): string {
  return `提醒：${reminder.content}`;
}

export type ReminderSchedulerOptions = {
  readonly store: ReminderStore;
  readonly client: DeliveryChannel;
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
  readonly now?: () => Date;
};

export class ReminderScheduler {
  readonly #store: ReminderStore;
  readonly #client: DeliveryChannel;
  readonly #signal?: AbortSignal;
  readonly #log: (line: string) => void;
  readonly #now: () => Date;
  readonly #stop = new AbortController();
  #loop: Promise<void> | undefined;
  #started = false;
  #wake: (() => void) | undefined;
  #unsubscribe: (() => void) | undefined;

  constructor(options: ReminderSchedulerOptions) {
    this.#store = options.store;
    this.#client = options.client;
    this.#signal = options.signal;
    this.#log = options.log ?? ((line) => console.error(line));
    this.#now = options.now ?? (() => new Date());
  }

  private signal(): AbortSignal {
    return this.#signal === undefined ? this.#stop.signal : AbortSignal.any([this.#signal, this.#stop.signal]);
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#unsubscribe = this.#store.subscribe(() => this.#wake?.());
    this.#loop = this.loop(this.signal()).catch((error: unknown) => {
      this.#log(`Reminder scheduler stopped (${errorCode(error)})`);
    });
  }

  async stop(): Promise<void> {
    this.#stop.abort();
    this.#wake?.();
    await this.#loop?.catch(() => undefined);
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#started = false;
  }

  async runDue(signal: AbortSignal = this.signal()): Promise<number> {
    const claimed = this.#store.claimDue(this.#now().toISOString());
    let sent = 0;
    for (const reminder of claimed) {
      if (signal.aborted) break;
      if (!this.#store.beginSend(reminder.id)) continue;
      try {
        const messageId = await this.#client.send(
          reminder.chatId,
          reminderText(reminder),
          signal,
          undefined,
          `reminder:${reminder.id}`,
        );
        this.#store.markSent(reminder.id, messageId);
        sent += 1;
      } catch (error) {
        const status = this.#client.classifyFailure(error);
        try {
          this.#store.markFailure(reminder.id, status, this.#client.failureCode(error));
        } catch (recordError) {
          this.#log(`Reminder ${reminder.id} outcome could not be recorded (${errorCode(recordError)})`);
        }
        this.#log(`Reminder delivery ${status}: ${reminder.id} (${this.#client.failureCode(error)})`);
      }
    }
    return sent;
  }

  private async loop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.runDue(signal);
      } catch (error) {
        this.#log(`Reminder scheduler pass failed (${errorCode(error)})`);
      }
      if (signal.aborted) break;
      const next = this.#store.nextDueAt();
      const delay = next === undefined
        ? IDLE_WAKE_MS
        : Math.max(0, Math.min(IDLE_WAKE_MS, Date.parse(next) - this.#now().getTime()));
      await this.sleep(delay, signal);
    }
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    const nap = abortableSleep(ms, signal);
    const wake = () => {
      if (this.#wake === wake) this.#wake = undefined;
      nap.wake();
    };
    this.#wake = wake;
    return nap.promise;
  }
}

function toolFailure(error: unknown): ToolExecutionResult {
  const code = error instanceof ReminderError ? error.code : "REMINDER_STORE_ERROR";
  const message = error instanceof ReminderError ? error.message : "the reminder store could not complete the operation";
  return failureResult("Reminder operation failed", code, message);
}

const attempt = (fn: () => Promise<ToolExecutionResult> | ToolExecutionResult) => toolAttempt(toolFailure, fn);

function formatReminder(reminder: Reminder): string {
  return `#${reminder.id} | ${reminder.status} | ${reminder.dueAt} | ${reminder.timezone} | ${reminder.content}`;
}

export function createReminderExtension(store: ReminderStore, options: { readonly chatId: string; readonly ownerId?: string }): Extension {
  const chatId = options.chatId;
  const ownerId = options.ownerId ?? options.chatId;
  const create = defineTool({
    name: "reminder_create",
    description: "Create a one-time plain-text reminder that the host will echo to this conversation at trigger_at. IMPORTANT: reminder_create ONLY prints static text and NEVER wakes up the agent or executes tools. If the owner wants you to fetch, search, write a briefing, or execute any task at a future time (even once, e.g. in 2 minutes or tomorrow morning), ALWAYS use routine_create with kind='once', run_at, and mode='agent' instead. trigger_at must be an ISO 8601 instant with an explicit offset or Z; timezone is an IANA name such as Asia/Shanghai.",
    parameters: obj({
      content: str({ minLength: 1, maxLength: 2_000 }),
      trigger_at: str({ description: "ISO 8601 instant with an explicit offset or Z, e.g. 2026-11-05T09:00:00+08:00" }),
      timezone: str({ maxLength: 64, description: "IANA time zone name, e.g. Asia/Shanghai" }),
    }),
    replay: "unsafe",
    execute: async (args, api) => attempt(() => {
      const result = store.create({
        chatId,
        ownerId,
        content: args.content,
        triggerAt: args.trigger_at,
        timezone: args.timezone,
        idempotencyKey: `reminder-create:${String(api.conversationId)}:${api.callId}`,
      });
      const reminder = result.reminder;
      const text = result.created
        ? `Reminder #${reminder.id} stored for ${reminder.dueAt} (${reminder.timezone}), status pending.`
        : `Reminder #${reminder.id} was already stored for ${reminder.dueAt} (${reminder.timezone}), status ${reminder.status}.`;
      return toolText(text, { id: reminder.id, dueAt: reminder.dueAt, timezone: reminder.timezone, status: reminder.status, created: result.created });
    }),
  });
  const list = defineTool({
    name: "reminder_list",
    description: "List this conversation's active reminders in due order. Set include_finished=true to append recent sent, failed, uncertain and cancelled reminders.",
    parameters: obj({
      include_finished: opt(bool()),
    }),
    replay: "safe",
    execute: async (args) => attempt(() => {
      const reminders = store.list(chatId, { includeFinished: args.include_finished === true });
      if (reminders.length === 0) return toolText("No reminders.", { count: 0 });
      return toolText(reminders.map(formatReminder).join("\n"), { count: reminders.length });
    }),
  });
  const cancel = defineTool({
    name: "reminder_cancel",
    description: "Cancel a pending reminder by its numeric ID. A reminder already being sent or finished cannot be cancelled.",
    parameters: obj({
      id: int({ minimum: 1 }),
    }),
    replay: "unsafe",
    execute: async (args) => attempt(() => {
      const reminder = store.cancel(chatId, args.id);
      return toolText(`Reminder #${reminder.id} is ${reminder.status}.`, { id: reminder.id, status: reminder.status });
    }),
  });
  return defineExtension({ name: "reminders", tools: [create, list, cancel] });
}
