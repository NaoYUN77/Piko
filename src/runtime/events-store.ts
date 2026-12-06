import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { stmtCache, withTransaction, type PreparedStatement } from "../sqlite.js";
import {
  EVENT_KINDS,
  ROUTE_ACTIONS,
  RuntimeError,
  type EventKind,
  type EventPriority,
  type EventStatus,
  type JsonValue,
  type RouteAction,
  type RouteDecision,
  type RouteTarget,
  type RuntimeEvent,
} from "./contracts.js";
import { requireText as sharedRequireText } from "../records.js";

export const RUNTIME_EVENTS_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS runtime_events (
  event_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  priority INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  route_target TEXT NOT NULL,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  not_before INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runtime_events_claimable
  ON runtime_events(route_target, status, not_before);
CREATE INDEX IF NOT EXISTS runtime_events_lease_expiry
  ON runtime_events(status, lease_until);`;

const EVENT_COLUMNS = `event_id AS eventId, kind, source, dedupe_key AS dedupeKey, priority,
  payload_json AS payloadJson, route_target AS routeTarget, status, lease_owner AS leaseOwner,
  lease_until AS leaseUntil, fencing_token AS fencingToken, attempts, max_attempts AS maxAttempts,
  not_before AS notBefore, last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt`;

const MAX_TEXT_CHARS = 512;

function eventRow(record: Record<string, unknown>): RuntimeEvent {
  return Object.freeze({
    eventId: String(record.eventId),
    kind: String(record.kind) as EventKind,
    source: String(record.source),
    dedupeKey: String(record.dedupeKey),
    priority: Number(record.priority) as EventPriority,
    payload: JSON.parse(String(record.payloadJson)) as JsonValue,
    routeTarget: String(record.routeTarget) as RouteAction,
    status: String(record.status) as EventStatus,
    leaseOwner: record.leaseOwner === null ? null : String(record.leaseOwner),
    leaseUntil: record.leaseUntil === null ? null : Number(record.leaseUntil),
    fencingToken: Number(record.fencingToken),
    attempts: Number(record.attempts),
    maxAttempts: Number(record.maxAttempts),
    notBefore: Number(record.notBefore),
    lastError: record.lastError === null ? null : String(record.lastError),
    createdAt: Number(record.createdAt),
    updatedAt: Number(record.updatedAt),
  });
}

const requireText = (value: string, field: string, max: number): string =>
  sharedRequireText(value, field, max, (message) => new RuntimeError("EVENT_INPUT_INVALID", message));

function requireKind(kind: EventKind): EventKind {
  if (!(EVENT_KINDS as readonly string[]).includes(kind)) {
    throw new RuntimeError("EVENT_INPUT_INVALID", `unknown event kind: ${kind}`);
  }
  return kind;
}

function requirePriority(priority: EventPriority): EventPriority {
  if (!Number.isInteger(priority) || priority < 0 || priority > 2) {
    throw new RuntimeError("EVENT_INPUT_INVALID", "priority must be 0, 1 or 2");
  }
  return priority;
}

function requireAction(action: RouteAction): RouteAction {
  if (!(ROUTE_ACTIONS as readonly string[]).includes(action)) {
    throw new RuntimeError("EVENT_INPUT_INVALID", `unknown route action: ${action}`);
  }
  return action;
}

function requireEpoch(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new RuntimeError("EVENT_INPUT_INVALID", `${field} must be a finite epoch-ms number`);
  }
  return Math.floor(value);
}

function defaultRetryDelayMs(attempts: number): number {
  return Math.min(1_000 * 2 ** Math.max(0, attempts - 1), 60_000);
}

export interface EnqueueInput {
  readonly eventId?: string;
  readonly kind: EventKind;
  readonly source: string;
  readonly dedupeKey: string;
  readonly priority: EventPriority;
  readonly payload?: JsonValue;
  readonly decision: RouteDecision;
  readonly maxAttempts?: number;
  readonly notBefore?: number;
  readonly now: number;
}

export interface EnqueueResult {
  readonly inserted: boolean;
  readonly event: RuntimeEvent;
}

export interface ClaimNextInput {
  readonly routeTarget: RouteTarget;
  readonly workerId: string;
  readonly leaseMs: number;
  readonly now: number;
}

export interface FailOptions {
  readonly retryDelayMs?: number;
  readonly deadLetter?: boolean;
}

export interface EventFilter {
  readonly status?: EventStatus;
  readonly routeTarget?: RouteAction;
  readonly kind?: EventKind;
  readonly source?: string;
  readonly limit?: number;
}

export class SqliteRuntimeEventStore {
  readonly #db: DatabaseSync;

  readonly #stmt: (sql: string) => PreparedStatement;

  constructor(path: string, options: { readonly readOnly?: boolean } = {}) {
    this.#db = new DatabaseSync(path, options.readOnly === true ? { readOnly: true } : {});
    this.#stmt = stmtCache(this.#db);
    if (options.readOnly === true) {
      this.#db.exec("PRAGMA busy_timeout = 5000");
      return;
    }
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#db.exec(RUNTIME_EVENTS_SCHEMA_SQL);
  }

  enqueue(input: EnqueueInput): EnqueueResult {
    const kind = requireKind(input.kind);
    const source = requireText(input.source, "source", 256);
    const dedupeKey = requireText(input.dedupeKey, "dedupeKey", 512);
    const priority = requirePriority(input.priority);
    const action = requireAction(input.decision.action);
    const maxAttempts = input.maxAttempts ?? 3;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new RuntimeError("EVENT_INPUT_INVALID", "maxAttempts must be a positive integer");
    }
    const now = requireEpoch(input.now, "now");
    const notBefore = requireEpoch(input.notBefore ?? now, "notBefore");
    const eventId = input.eventId ?? randomUUID();
    return withTransaction(this.#db, () => {
      const inserted = this.#stmt(`INSERT OR IGNORE INTO runtime_events
        (event_id, kind, source, dedupe_key, priority, payload_json, route_target, status,
         attempts, max_attempts, not_before, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(
        eventId,
        kind,
        source,
        dedupeKey,
        priority,
        JSON.stringify(input.payload ?? null),
        action,
        action === "drop" ? "dropped" : "queued",
        maxAttempts,
        notBefore,
        now,
        now,
      );
      if (Number(inserted.changes) === 1) return { inserted: true, event: this.#require(eventId) };
      const existing = this.getEventByDedupeKey(dedupeKey);
      if (existing === undefined) {
        throw new RuntimeError(
          "EVENT_INPUT_INVALID",
          "event_id already exists with a different dedupe_key",
        );
      }
      return { inserted: false, event: existing };
    });
  }

  claimNext(input: ClaimNextInput): RuntimeEvent | undefined {
    const workerId = requireText(input.workerId, "workerId", 256);
    if (!Number.isFinite(input.leaseMs) || input.leaseMs <= 0) {
      throw new RuntimeError("EVENT_INPUT_INVALID", "leaseMs must be a positive number");
    }
    const now = requireEpoch(input.now, "now");
    const leaseUntil = now + Math.floor(input.leaseMs);
    return withTransaction(this.#db, () => {
      for (;;) {
        const record = this.#stmt(`SELECT ${EVENT_COLUMNS} FROM runtime_events
          WHERE route_target = ? AND (
            (status = 'queued' AND not_before <= ?)
            OR (status = 'leased' AND lease_until <= ?)
          )
          ORDER BY priority ASC, created_at ASC
          LIMIT 1`).get(input.routeTarget, now, now) as Record<string, unknown> | undefined;
        if (record === undefined) return undefined;
        const candidate = eventRow(record);
        if (candidate.attempts >= candidate.maxAttempts) {
          this.#stmt(`UPDATE runtime_events SET status = 'dead_letter', lease_owner = NULL,
            lease_until = NULL, last_error = 'EVENT_ATTEMPTS_EXHAUSTED', updated_at = ?
            WHERE event_id = ?`).run(now, candidate.eventId);
          continue;
        }
        const claimed = this.#stmt(`UPDATE runtime_events SET
            status = 'leased', lease_owner = ?, lease_until = ?,
            fencing_token = fencing_token + 1, attempts = attempts + 1, updated_at = ?
          WHERE event_id = ? AND fencing_token = ?
            AND ((status = 'queued' AND not_before <= ?) OR (status = 'leased' AND lease_until <= ?))`)
          .run(workerId, leaseUntil, now, candidate.eventId, candidate.fencingToken, now, now);
        if (Number(claimed.changes) === 1) return this.#require(candidate.eventId);
      }
    });
  }

  renewLease(
    eventId: string,
    workerId: string,
    fencingToken: number,
    leaseMs: number,
    now: number,
  ): RuntimeEvent {
    if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
      throw new RuntimeError("EVENT_INPUT_INVALID", "leaseMs must be a positive number");
    }
    const at = requireEpoch(now, "now");
    const leaseUntil = at + Math.floor(leaseMs);
    return withTransaction(this.#db, () => {
      const changed = this.#stmt(`UPDATE runtime_events SET lease_until = ?, updated_at = ?
        WHERE event_id = ? AND status = 'leased' AND lease_owner = ? AND fencing_token = ?`)
        .run(leaseUntil, at, eventId, workerId, fencingToken);
      if (Number(changed.changes) !== 1) this.#claimConflict(eventId, fencingToken);
      return this.#require(eventId);
    });
  }

  complete(eventId: string, fencingToken: number, now: number): RuntimeEvent {
    const at = requireEpoch(now, "now");
    return withTransaction(this.#db, () => {
      const changed = this.#stmt(`UPDATE runtime_events SET status = 'completed',
        lease_owner = NULL, lease_until = NULL, updated_at = ?
        WHERE event_id = ? AND status = 'leased' AND fencing_token = ?`).run(at, eventId, fencingToken);
      if (Number(changed.changes) !== 1) this.#claimConflict(eventId, fencingToken);
      return this.#require(eventId);
    });
  }

  fail(eventId: string, fencingToken: number, error: string, options: FailOptions, now: number): RuntimeEvent {
    const at = requireEpoch(now, "now");
    const message = error.trim().slice(0, MAX_TEXT_CHARS) || "EVENT_DELIVERY_FAILED";
    return withTransaction(this.#db, () => {
      const row = this.#event(eventId);
      if (row === undefined) throw new RuntimeError("EVENT_NOT_FOUND", "event does not exist");
      if (row.status !== "leased" || row.fencingToken !== fencingToken) {
        this.#claimConflict(eventId, fencingToken);
      }
      const deadLetter = options.deadLetter === true || row.attempts >= row.maxAttempts;
      if (deadLetter) {
        this.#stmt(`UPDATE runtime_events SET status = 'dead_letter', lease_owner = NULL,
          lease_until = NULL, last_error = ?, updated_at = ? WHERE event_id = ?`)
          .run(message, at, eventId);
      } else {
        if (options.retryDelayMs !== undefined && (!Number.isFinite(options.retryDelayMs) || options.retryDelayMs < 0)) {
          throw new RuntimeError("EVENT_INPUT_INVALID", "retryDelayMs must be a non-negative finite number");
        }
        const retryDelay = options.retryDelayMs ?? defaultRetryDelayMs(row.attempts);
        const notBefore = at + Math.max(0, Math.floor(retryDelay));
        this.#stmt(`UPDATE runtime_events SET status = 'queued', lease_owner = NULL,
          lease_until = NULL, not_before = ?, last_error = ?, updated_at = ? WHERE event_id = ?`)
          .run(notBefore, message, at, eventId);
      }
      return this.#require(eventId);
    });
  }

  cancel(eventId: string, now: number): RuntimeEvent {
    const at = requireEpoch(now, "now");
    return withTransaction(this.#db, () => {
      const changed = this.#stmt(`UPDATE runtime_events SET status = 'dropped',
        lease_owner = NULL, lease_until = NULL, updated_at = ?
        WHERE event_id = ? AND status IN ('queued', 'leased')`).run(at, eventId);
      if (Number(changed.changes) !== 1) {
        if (this.#event(eventId) === undefined) {
          throw new RuntimeError("EVENT_NOT_FOUND", "event does not exist");
        }
        throw new RuntimeError("EVENT_STATE_CONFLICT", "event can no longer be cancelled");
      }
      return this.#require(eventId);
    });
  }

  requeueDeadLetter(eventId: string, now: number): RuntimeEvent {
    const at = requireEpoch(now, "now");
    return withTransaction(this.#db, () => {
      const changed = this.#stmt(`UPDATE runtime_events SET status = 'queued', attempts = 0,
        lease_owner = NULL, lease_until = NULL, not_before = ?, last_error = NULL, updated_at = ?
        WHERE event_id = ? AND status = 'dead_letter'`).run(at, at, eventId);
      if (Number(changed.changes) !== 1) {
        if (this.#event(eventId) === undefined) {
          throw new RuntimeError("EVENT_NOT_FOUND", "event does not exist");
        }
        throw new RuntimeError("EVENT_STATE_CONFLICT", "event is not dead-lettered");
      }
      return this.#require(eventId);
    });
  }

  getEvent(eventId: string): RuntimeEvent | undefined {
    return this.#event(eventId);
  }

  getEventByDedupeKey(dedupeKey: string): RuntimeEvent | undefined {
    const record = this.#stmt(`SELECT ${EVENT_COLUMNS} FROM runtime_events
      WHERE dedupe_key = ?`).get(dedupeKey) as Record<string, unknown> | undefined;
    return record === undefined ? undefined : eventRow(record);
  }

  listEvents(filter: EventFilter = {}): readonly RuntimeEvent[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.routeTarget !== undefined) {
      where.push("route_target = ?");
      params.push(filter.routeTarget);
    }
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.source !== undefined) {
      where.push("source = ?");
      params.push(filter.source);
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 1_000));
    const sql = `SELECT ${EVENT_COLUMNS} FROM runtime_events
      ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")} `}
      ORDER BY created_at ASC, event_id ASC LIMIT ?`;
    const rows = this.#stmt(sql).all(...params, limit) as Record<string, unknown>[];
    return rows.map(eventRow);
  }

  stats(): Record<EventStatus, number> {
    const counts: Record<EventStatus, number> = {
      queued: 0,
      leased: 0,
      completed: 0,
      dead_letter: 0,
      dropped: 0,
    };
    const rows = this.#stmt(
      "SELECT status, COUNT(*) AS n FROM runtime_events GROUP BY status",
    ).all() as { status: string; n: number }[];
    for (const row of rows) {
      const status = row.status as EventStatus;
      if (status in counts) counts[status] = Number(row.n);
    }
    return counts;
  }

  close(): void {
    this.#db.close();
  }

  #event(eventId: string): RuntimeEvent | undefined {
    const record = this.#stmt(`SELECT ${EVENT_COLUMNS} FROM runtime_events
      WHERE event_id = ?`).get(eventId) as Record<string, unknown> | undefined;
    return record === undefined ? undefined : eventRow(record);
  }

  #require(eventId: string): RuntimeEvent {
    const event = this.#event(eventId);
    if (event === undefined) throw new RuntimeError("EVENT_NOT_FOUND", "event does not exist");
    return event;
  }

  #claimConflict(eventId: string, fencingToken: number): never {
    const row = this.#event(eventId);
    if (row === undefined) throw new RuntimeError("EVENT_NOT_FOUND", "event does not exist");
    if (row.fencingToken !== fencingToken) {
      throw new RuntimeError(
        "FENCING_TOKEN_STALE",
        "the event was re-claimed; this worker's fencing token is stale",
      );
    }
    throw new RuntimeError("EVENT_STATE_CONFLICT", `event is ${row.status}, not leased`);
  }

  #transaction<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = operation();
      this.#db.exec("COMMIT");
      return value;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
