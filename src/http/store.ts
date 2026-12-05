import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MessageAttachmentView } from "../messages.js";
import { stmtCache, STORE_PRAGMAS, withTransaction, type PreparedStatement } from "../sqlite.js";

export type WebRequestStatus = "queued" | "running" | "promoted" | "done" | "failed" | "aborted";

export type QueuedRequestView = {
  readonly requestId: string;
  readonly clientMessageId: string;
  readonly text: string;
  readonly createdAt: number;
  readonly attachments?: readonly MessageAttachmentView[];
};

export type ModelRefView = { readonly id: string; readonly label: string };
export type RequestedModelView = ModelRefView & { readonly kind: "primary" | "manual" | "auto" };
export type RequestModelInfo = {
  readonly requested: RequestedModelView | null;
  readonly actual: ModelRefView | null;
  readonly kind: "primary" | "manual" | "auto" | null;
  readonly degraded: boolean;
};

export type WebRequestRow = {
  readonly request_id: string;
  readonly client_message_id: string;
  readonly text: string;
  readonly attachments_json: string | null;
  readonly status: WebRequestStatus;
  readonly reply: string | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly requested_model: string | null;
  readonly actual_model: string | null;
  readonly model_kind: string | null;
  readonly degraded: number;
  readonly created_at: number;
  readonly started_at: number | null;
  readonly finished_at: number | null;
};

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class WebRequestStore {
  private readonly db: DatabaseSync;
  private closed = false;

  private readonly stmt: (sql: string) => PreparedStatement;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.stmt = stmtCache(this.db);
    this.db.exec(`${STORE_PRAGMAS}
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS web_sessions (
        token_hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        label TEXT
      );
      CREATE INDEX IF NOT EXISTS web_sessions_expiry ON web_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS web_requests (
        request_id TEXT PRIMARY KEY,
        client_message_id TEXT NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT,
        status TEXT NOT NULL,
        reply TEXT,
        error_code TEXT,
        error_message TEXT,
        requested_model TEXT,
        actual_model TEXT,
        model_kind TEXT,
        degraded INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS web_requests_client ON web_requests(client_message_id);
      CREATE INDEX IF NOT EXISTS web_requests_status ON web_requests(status, created_at);
    `);
    const columns = this.db.prepare("PRAGMA table_info(web_requests)").all() as { name: string }[];
    if (!columns.some((col) => col.name === "attachments_json")) {
      this.db.exec("ALTER TABLE web_requests ADD COLUMN attachments_json TEXT");
    }
    this.stmt(`
      UPDATE web_requests
         SET status = 'failed', error_code = 'PROCESS_INTERRUPTED',
             error_message = '服务重启，请重试', finished_at = ?
       WHERE status = 'running'
    `).run(Date.now());
  }

  get database(): DatabaseSync {
    return this.db;
  }

  enqueue(
    clientMessageId: string,
    text: string,
    attachments?: readonly MessageAttachmentView[],
  ): { row: WebRequestRow; created: boolean } {
    const requestId = `req_${randomBytes(12).toString("base64url")}`;
    const now = Date.now();
    const attachmentsJson = attachments !== undefined && attachments.length > 0
      ? JSON.stringify(attachments)
      : null;
    const inserted = this.stmt(`
      INSERT OR IGNORE INTO web_requests (request_id, client_message_id, text, attachments_json, status, created_at)
      VALUES (?, ?, ?, ?, 'queued', ?)
      RETURNING *
    `).get(requestId, clientMessageId, text, attachmentsJson, now) as WebRequestRow | undefined;
    if (inserted !== undefined) return { row: inserted, created: true };
    const existing = this.stmt("SELECT * FROM web_requests WHERE client_message_id = ?").get(clientMessageId) as
      | WebRequestRow
      | undefined;
    if (existing !== undefined) return { row: existing, created: false };
    return this.enqueue(clientMessageId, text, attachments);
  }

  get(requestId: string): WebRequestRow | undefined {
    return this.stmt("SELECT * FROM web_requests WHERE request_id = ?").get(requestId) as
      | WebRequestRow
      | undefined;
  }

  clientMessageId(requestId: string): string | undefined {
    const row = this.stmt("SELECT client_message_id FROM web_requests WHERE request_id = ?").get(requestId) as
      | { client_message_id: string }
      | undefined;
    return row?.client_message_id;
  }

  attachmentsForRequest(requestId: string): readonly MessageAttachmentView[] | undefined {
    const row = this.stmt("SELECT attachments_json FROM web_requests WHERE request_id = ?").get(requestId) as
      | { attachments_json: string | null }
      | undefined;
    const parsed = parseAttachmentsJson(row?.attachments_json);
    return parsed.length > 0 ? parsed : undefined;
  }

  active(): WebRequestRow | undefined {
    return this.stmt("SELECT * FROM web_requests WHERE status = 'running' ORDER BY started_at LIMIT 1").get() as
      | WebRequestRow
      | undefined;
  }

  listQueued(limit = 100): QueuedRequestView[] {
    const rows = this.stmt(`
      SELECT request_id, client_message_id, text, attachments_json, created_at FROM web_requests
       WHERE status = 'queued'
       ORDER BY created_at, rowid
       LIMIT ?
    `).all(limit) as {
      request_id: string;
      client_message_id: string;
      text: string;
      attachments_json: string | null;
      created_at: number;
    }[];
    return rows.map((row) => {
      const attachments = parseAttachmentsJson(row.attachments_json);
      return {
        requestId: row.request_id,
        clientMessageId: row.client_message_id,
        text: row.text,
        createdAt: row.created_at,
        ...(attachments.length > 0 ? { attachments } : {}),
      };
    });
  }

  markPromoted(requestId: string): boolean {
    const result = this.stmt(
      "UPDATE web_requests SET status = 'promoted', finished_at = ? WHERE request_id = ? AND status = 'queued'",
    ).run(Date.now(), requestId);
    return Number(result.changes) === 1;
  }

  revertPromoted(requestId: string): void {
    this.stmt(
      "UPDATE web_requests SET status = 'queued', finished_at = NULL WHERE request_id = ? AND status = 'promoted'",
    ).run(requestId);
  }

  startSpecific(requestId: string): WebRequestRow | undefined {
    return this.stmt(`
      UPDATE web_requests SET status = 'running', started_at = ?, finished_at = NULL
       WHERE request_id = ? AND status IN ('queued', 'promoted')
       RETURNING *
    `).get(Date.now(), requestId) as WebRequestRow | undefined;
  }

  claimNext(): WebRequestRow | undefined {
    return this.stmt(`
      UPDATE web_requests SET status = 'running', started_at = ?
       WHERE request_id = (
         SELECT request_id FROM web_requests
          WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1
       )
       RETURNING *
    `).get(Date.now()) as WebRequestRow | undefined;
  }

  markDone(requestId: string, reply: string, model: RequestModelInfo): boolean {
    const result = this.stmt(`
      UPDATE web_requests
         SET status = 'done', reply = ?, requested_model = ?, actual_model = ?, model_kind = ?,
             degraded = ?, finished_at = ?
       WHERE request_id = ? AND status = 'running'
    `).run(
      reply,
      model.requested === null ? null : JSON.stringify(model.requested),
      model.actual === null ? null : JSON.stringify(model.actual),
      model.kind,
      model.degraded ? 1 : 0,
      Date.now(),
      requestId,
    );
    return Number(result.changes) === 1;
  }

  markFailed(requestId: string, code: string, message: string, model?: RequestModelInfo): boolean {
    const result = this.stmt(`
      UPDATE web_requests
         SET status = 'failed', error_code = ?, error_message = ?, requested_model = ?,
             actual_model = ?, model_kind = ?, degraded = ?, finished_at = ?
       WHERE request_id = ? AND status = 'running'
    `).run(
      code,
      message,
      model?.requested === undefined || model.requested === null ? null : JSON.stringify(model.requested),
      model?.actual === undefined || model.actual === null ? null : JSON.stringify(model.actual),
      model?.kind ?? null,
      model?.degraded ? 1 : 0,
      Date.now(),
      requestId,
    );
    return Number(result.changes) === 1;
  }

  markAborted(requestId: string): { found: boolean; previous: WebRequestStatus | null } {
    return withTransaction(this.db, () => {
      const row = this.get(requestId);
      if (row === undefined) return { found: false, previous: null };
      if (row.status !== "queued" && row.status !== "running") return { found: true, previous: row.status };
      this.stmt(`
        UPDATE web_requests SET status = 'aborted', finished_at = ? WHERE request_id = ?
      `).run(Date.now(), requestId);
      return { found: true, previous: row.status };
    });
  }

  isRunning(requestId: string): boolean {
    const row = this.stmt("SELECT status FROM web_requests WHERE request_id = ?").get(requestId) as
      | { status: string }
      | undefined;
    return row?.status === "running";
  }

  cleanup(now = Date.now()): void {
    this.stmt(`
      DELETE FROM web_requests
       WHERE status IN ('promoted', 'done', 'failed', 'aborted')
         AND finished_at IS NOT NULL
         AND finished_at < ?
    `).run(now - RETENTION_MS);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export function parseAttachmentsJson(raw: string | null | undefined): MessageAttachmentView[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: MessageAttachmentView[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.id !== "string"
        || typeof obj.name !== "string"
        || typeof obj.mimeType !== "string"
        || typeof obj.bytes !== "number"
        || (obj.kind !== "image" && obj.kind !== "file")
        || typeof obj.workspacePath !== "string"
        || typeof obj.url !== "string"
      ) {
        continue;
      }
      out.push({
        id: obj.id,
        name: obj.name,
        mimeType: obj.mimeType,
        bytes: obj.bytes,
        kind: obj.kind,
        workspacePath: obj.workspacePath,
        url: obj.url,
      });
    }
    return out;
  } catch {
    return [];
  }
}
