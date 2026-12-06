import { DatabaseSync } from "node:sqlite";
import { withTransaction } from "../sqlite.js";
import { errorCode } from "../errors.js";
import {
  RuntimeError,
  type JsonValue,
  type ResourceLease,
} from "./contracts.js";
import { requireText as sharedRequireText } from "../records.js";

export const RUNTIME_LEASES_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS runtime_resource_leases (
  resource_key TEXT PRIMARY KEY,
  owner_run_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  metadata_json TEXT,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);`;

const LEASE_COLUMNS = `resource_key AS resourceKey, owner_run_id AS ownerRunId,
  fencing_token AS fencingToken, metadata_json AS metadataJson,
  acquired_at AS acquiredAt, expires_at AS expiresAt`;

function leaseRow(record: Record<string, unknown>): ResourceLease {
  return Object.freeze({
    resourceKey: String(record.resourceKey),
    ownerRunId: String(record.ownerRunId),
    fencingToken: Number(record.fencingToken),
    metadata: record.metadataJson === null ? null : (JSON.parse(String(record.metadataJson)) as JsonValue),
    acquiredAt: Number(record.acquiredAt),
    expiresAt: Number(record.expiresAt),
  });
}

const requireText = (value: string, field: string, max: number): string =>
  sharedRequireText(value, field, max, (message) => new RuntimeError("LEASE_INPUT_INVALID", message));

function requireTtl(ttlMs: number): number {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RuntimeError("LEASE_INPUT_INVALID", "ttlMs must be a positive number");
  }
  return Math.floor(ttlMs);
}

function requireEpoch(value: number): number {
  if (!Number.isFinite(value)) {
    throw new RuntimeError("LEASE_INPUT_INVALID", "now must be a finite epoch-ms number");
  }
  return Math.floor(value);
}

export type TeardownHook = (lease: ResourceLease) => void;

export interface TeardownError {
  readonly resourceKey: string;
  readonly code: string;
}

export interface ReapReport {
  readonly reaped: readonly ResourceLease[];
  readonly errors: readonly TeardownError[];
}

export type AcquireLeaseResult =
  | { readonly ok: true; readonly lease: ResourceLease }
  | { readonly ok: false; readonly holderRunId: string; readonly expiresAt: number };

export class SqliteResourceLeaseStore {
  readonly #db: DatabaseSync;
  readonly #hooks: { readonly prefix: string; readonly hook: TeardownHook }[] = [];
  readonly #teardownErrors: TeardownError[] = [];

  constructor(path: string, options: { readonly readOnly?: boolean } = {}) {
    this.#db = new DatabaseSync(path, options.readOnly === true ? { readOnly: true } : {});
    if (options.readOnly === true) {
      this.#db.exec("PRAGMA busy_timeout = 5000");
      return;
    }
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#db.exec(RUNTIME_LEASES_SCHEMA_SQL);
  }

  registerTeardown(prefix: string, hook: TeardownHook): void {
    this.#hooks.push({ prefix: requireText(prefix, "prefix", 128), hook });
  }

  acquire(
    resourceKey: string,
    runId: string,
    ttlMs: number,
    metadata: JsonValue | null,
    now: number,
  ): AcquireLeaseResult {
    const key = requireText(resourceKey, "resourceKey", 256);
    const owner = requireText(runId, "runId", 256);
    const ttl = requireTtl(ttlMs);
    const at = requireEpoch(now);
    const metadataJson = metadata === null ? null : JSON.stringify(metadata);
    return withTransaction(this.#db, () => {
      const existing = this.#lease(key);
      if (existing !== undefined && existing.expiresAt > at && existing.ownerRunId !== owner) {
        return { ok: false, holderRunId: existing.ownerRunId, expiresAt: existing.expiresAt };
      }
      if (existing !== undefined && existing.expiresAt <= at) {
        this.#teardownErrors.push(...this.#runTeardowns([existing]));
      }
      if (existing === undefined) {
        this.#db.prepare(`INSERT INTO runtime_resource_leases
          (resource_key, owner_run_id, fencing_token, metadata_json, acquired_at, expires_at)
          VALUES (?, ?, 1, ?, ?, ?)`).run(key, owner, metadataJson, at, at + ttl);
      } else if (existing.ownerRunId === owner && existing.expiresAt > at) {
        this.#db.prepare(`UPDATE runtime_resource_leases SET metadata_json = ?, expires_at = ?
          WHERE resource_key = ?`).run(metadataJson, at + ttl, key);
      } else {
        const taken = this.#db.prepare(`UPDATE runtime_resource_leases SET
            owner_run_id = ?, fencing_token = fencing_token + 1, metadata_json = ?,
            acquired_at = ?, expires_at = ?
          WHERE resource_key = ? AND fencing_token = ?`)
          .run(owner, metadataJson, at, at + ttl, key, existing.fencingToken);
        if (Number(taken.changes) !== 1) {
          throw new RuntimeError("LEASE_NOT_HELD", "lease changed hands during acquisition");
        }
      }
      return { ok: true, lease: this.#require(key) };
    });
  }

  renew(resourceKey: string, runId: string, fencingToken: number, ttlMs: number, now: number): ResourceLease {
    const key = requireText(resourceKey, "resourceKey", 256);
    const owner = requireText(runId, "runId", 256);
    const ttl = requireTtl(ttlMs);
    const at = requireEpoch(now);
    return withTransaction(this.#db, () => {
      const changed = this.#db.prepare(`UPDATE runtime_resource_leases SET expires_at = ?
        WHERE resource_key = ? AND owner_run_id = ? AND fencing_token = ?`)
        .run(at + ttl, key, owner, fencingToken);
      if (Number(changed.changes) !== 1) this.#conflict(key, fencingToken);
      return this.#require(key);
    });
  }

  assertFencingToken(resourceKey: string, fencingToken: number, now: number): ResourceLease {
    const key = requireText(resourceKey, "resourceKey", 256);
    const at = requireEpoch(now);
    const row = this.#lease(key);
    if (row === undefined) throw new RuntimeError("LEASE_NOT_HELD", "no lease exists for this resource");
    if (row.fencingToken !== fencingToken || row.expiresAt <= at) {
      throw new RuntimeError("FENCING_TOKEN_STALE", "the fencing token no longer matches a live lease");
    }
    return row;
  }

  release(resourceKey: string, runId: string, fencingToken: number): boolean {
    const key = requireText(resourceKey, "resourceKey", 256);
    return withTransaction(this.#db, () => {
      const row = this.#lease(key);
      if (row === undefined || row.ownerRunId !== runId || row.fencingToken !== fencingToken) {
        return false;
      }
      this.#teardownErrors.push(...this.#runTeardowns([row]));
      this.#db.prepare("DELETE FROM runtime_resource_leases WHERE resource_key = ?").run(key);
      return true;
    });
  }

  revokeByRun(runId: string): ReapReport {
    const owner = requireText(runId, "runId", 256);
    return withTransaction(this.#db, () => {
      const rows = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases
        WHERE owner_run_id = ?`).all(owner) as Record<string, unknown>[];
      return this.#reap(rows.map(leaseRow));
    });
  }

  reapExpired(now: number): ReapReport {
    const at = requireEpoch(now);
    return withTransaction(this.#db, () => {
      const rows = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases
        WHERE expires_at <= ?`).all(at) as Record<string, unknown>[];
      return this.#reap(rows.map(leaseRow));
    });
  }

  reapAllOnBoot(): ReapReport {
    return withTransaction(this.#db, () => {
      const rows = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases`)
        .all() as Record<string, unknown>[];
      return this.#reap(rows.map(leaseRow));
    });
  }

  get(resourceKey: string): ResourceLease | undefined {
    return this.#lease(resourceKey);
  }

  list(): readonly ResourceLease[] {
    const rows = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases
      ORDER BY resource_key`).all() as Record<string, unknown>[];
    return rows.map(leaseRow);
  }

  drainTeardownErrors(): TeardownError[] {
    return this.#teardownErrors.splice(0, this.#teardownErrors.length);
  }

  close(): void {
    this.#db.close();
  }

  #reap(leases: readonly ResourceLease[]): ReapReport {
    const errors = this.#runTeardowns(leases);
    const remove = this.#db.prepare(
      "DELETE FROM runtime_resource_leases WHERE resource_key = ? AND fencing_token = ?",
    );
    for (const lease of leases) remove.run(lease.resourceKey, lease.fencingToken);
    return { reaped: leases, errors };
  }

  #runTeardowns(leases: readonly ResourceLease[]): TeardownError[] {
    const errors: TeardownError[] = [];
    for (const lease of leases) {
      for (const { prefix, hook } of this.#hooks) {
        if (!lease.resourceKey.startsWith(prefix)) continue;
        try {
          hook(lease);
        } catch (error) {
          errors.push({ resourceKey: lease.resourceKey, code: errorCode(error) });
        }
      }
    }
    return errors;
  }

  #lease(resourceKey: string): ResourceLease | undefined {
    const record = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases
      WHERE resource_key = ?`).get(resourceKey) as Record<string, unknown> | undefined;
    return record === undefined ? undefined : leaseRow(record);
  }

  #require(resourceKey: string): ResourceLease {
    const lease = this.#lease(resourceKey);
    if (lease === undefined) {
      throw new RuntimeError("LEASE_NOT_HELD", "no lease exists for this resource");
    }
    return lease;
  }

  #conflict(resourceKey: string, fencingToken: number): never {
    const row = this.#lease(resourceKey);
    if (row === undefined) throw new RuntimeError("LEASE_NOT_HELD", "no lease exists for this resource");
    if (row.fencingToken !== fencingToken) {
      throw new RuntimeError("FENCING_TOKEN_STALE", "the fencing token no longer matches a live lease");
    }
    throw new RuntimeError("LEASE_NOT_HELD", "the lease is held by a different run");
  }
}
