import { DatabaseSync } from "node:sqlite";
import { stmtCache, type PreparedStatement } from "../sqlite.js";

export const PERSISTED_SSE_EVENTS = new Set([
  "request.done",
  "host.message",
  "approval.requested",
  "approval.resolved",
  "credential.request",
  "credential.resolved",
  "browser.handoff.requested",
  "browser.handoff.resolved",
  "secret.injection.requested",
  "secret.injection.resolved",
  "runtime.approval",
]);

export type StoredSseEvent = {
  readonly id: number;
  readonly eventType: string;
  readonly payload: unknown;
  readonly createdAt: number;
};

const RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const RETENTION_ROWS = 2_000;
const PRUNE_EVERY = 64;

export class SseEventStore {
  private readonly db: DatabaseSync;
  private appends = 0;

  private readonly stmt: (sql: string) => PreparedStatement;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.stmt = stmtCache(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sse_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sse_events_id ON sse_events(id);
    `);
  }

  append(eventType: string, payload: unknown, now = Date.now()): number {
    const result = this.stmt("INSERT INTO sse_events (event_type, payload_json, created_at) VALUES (?, ?, ?)")
      .run(eventType, JSON.stringify(payload ?? null), now);
    if (++this.appends % PRUNE_EVERY === 0) this.prune(now);
    return Number(result.lastInsertRowid);
  }

  latestId(): number {
    const row = this.stmt("SELECT MAX(id) AS latest FROM sse_events").get() as { latest: number | null };
    return row.latest ?? 0;
  }

  after(cursor: number, limit = 500): StoredSseEvent[] {
    const rows = this.stmt("SELECT id, event_type, payload_json, created_at FROM sse_events WHERE id > ? ORDER BY id ASC LIMIT ?")
      .all(cursor, limit) as unknown as { id: number; event_type: string; payload_json: string; created_at: number }[];
    const resolvedKeys = new Set<string>();
    for (const row of rows) {
      if (row.event_type === "approval.resolved" || row.event_type === "credential.resolved") {
        const key = resolutionKey(row.payload_json);
        if (key !== null) resolvedKeys.add(key);
      }
    }
    for (const row of this.stmt("SELECT payload_json FROM sse_events WHERE event_type IN ('approval.resolved', 'credential.resolved')")
      .all() as unknown as { payload_json: string }[]) {
      const key = resolutionKey(row.payload_json);
      if (key !== null) resolvedKeys.add(key);
    }
    const events: StoredSseEvent[] = [];
    for (const row of rows) {
      const parsed = row.event_type === "approval.requested" || row.event_type === "credential.request"
        ? { key: resolutionKey(row.payload_json), payload: JSON.parse(row.payload_json) as unknown }
        : { key: null, payload: JSON.parse(row.payload_json) as unknown };
      if (parsed.key !== null && resolvedKeys.has(parsed.key)) continue;
      events.push({
        id: row.id,
        eventType: row.event_type,
        payload: parsed.payload,
        createdAt: row.created_at,
      });
    }
    return events;
  }

  private prune(now: number): void {
    this.stmt("DELETE FROM sse_events WHERE created_at < ?").run(now - RETENTION_MS);
    this.stmt(
      "DELETE FROM sse_events WHERE id < (SELECT MIN(id) FROM (SELECT id FROM sse_events ORDER BY id DESC LIMIT ?))",
    ).run(RETENTION_ROWS);
  }

  close(): void {
    this.db.close();
  }
}

function resolutionKey(payloadJson: string): string | null {
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    for (const field of ["approvalId", "requestId", "id", "credentialId"]) {
      const value = payload[field];
      if (typeof value === "string" && value !== "") return `${field}:${value}`;
      if (typeof value === "number") return `${field}:${value}`;
    }
    return null;
  } catch {
    return null;
  }
}
