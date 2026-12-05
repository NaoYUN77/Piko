import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, statSync, type ReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { MessageAttachmentView, UploadKind } from "../messages.js";
import { stmtCache, STORE_PRAGMAS, type PreparedStatement } from "../sqlite.js";

export const MAX_IMAGE_UPLOAD_BYTES = 12 * 1024 * 1024;
export const MAX_FILE_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 6;

export const SUPPORTED_MULTIMODAL_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const UPLOAD_ID_RE = /^upl_[A-Za-z0-9_-]{16}$/;

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
};

const MIME_TO_DEFAULT_EXT: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "text/csv": ".csv",
};

export type UploadErrorCode =
  | "UPLOAD_TOO_LARGE"
  | "UPLOAD_EMPTY"
  | "UPLOAD_NOT_FOUND"
  | "UPLOAD_INVALID_NAME"
  | "UPLOAD_INVALID_ID"
  | "UPLOAD_FAILED";

export class UploadError extends Error {
  readonly code: UploadErrorCode;
  readonly statusCode: number;

  constructor(code: UploadErrorCode, message: string, statusCode: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "UploadError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface UploadRecord {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly kind: UploadKind;
  readonly diskPath: string;
  readonly workspaceRelPath: string;
  readonly createdAt: number;
}

export type UploadView = MessageAttachmentView;

export interface UploadStoreOptions {
  readonly dataDir: string;
  readonly dbPath?: string;
  readonly maxImageBytes?: number;
  readonly maxFileBytes?: number;
}

type UploadRow = {
  readonly id: string;
  readonly name: string;
  readonly mime_type: string;
  readonly bytes: number;
  readonly kind: string;
  readonly disk_path: string;
  readonly workspace_rel_path: string;
  readonly created_at: number;
};

function decodeHeaderFilename(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizeMimeType(rawContentType: string | undefined, filename: string): string {
  const base = (rawContentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  let mime = base === "image/jpg" ? "image/jpeg" : base;
  if (mime === "" || mime === "application/octet-stream" || mime === "binary/octet-stream") {
    const ext = extname(filename).toLowerCase();
    const inferred = EXT_TO_MIME[ext];
    if (inferred !== undefined) mime = inferred;
  }
  if (mime === "" || !/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/.test(mime)) {
    return "application/octet-stream";
  }
  return mime;
}

export function classifyUploadKind(mimeType: string): UploadKind {
  return SUPPORTED_MULTIMODAL_IMAGE_MIMES.has(mimeType) ? "image" : "file";
}

export function sanitizeUploadFilename(rawHeader: string | undefined, mimeType: string): string {
  const decoded = rawHeader === undefined ? "" : decodeHeaderFilename(rawHeader);
  if (decoded.includes("\0")) {
    throw new UploadError("UPLOAD_INVALID_NAME", "文件名包含非法空字符", 400);
  }
  // Reject explicit traversal patterns before normalizing; take final path segment only.
  const segments = decoded.split(/[\\/]+/).filter((seg) => seg.length > 0);
  const candidate = segments.at(-1) ?? "";
  if (candidate === "." || candidate === "..") {
    throw new UploadError("UPLOAD_INVALID_NAME", "文件名不合法", 400);
  }
  // Strip control characters and unsafe punctuation while preserving Unicode letters/digits/CJK.
  const cleaned = candidate
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+/, "")
    .replace(/[._-]+$/, "");

  const defaultExt = MIME_TO_DEFAULT_EXT[mimeType] ?? "";
  const defaultStem = classifyUploadKind(mimeType) === "image" ? "image" : "upload";
  let result = cleaned;
  if (result === "") {
    result = defaultExt ? `${defaultStem}${defaultExt}` : `${defaultStem}.bin`;
  } else if (extname(result) === "" && defaultExt !== "") {
    result = `${result}${defaultExt}`;
  }

  // Cap filename length to keep paths portable on Windows/Linux.
  if (result.length > 120) {
    const ext = extname(result).slice(0, 16);
    const stem = result.slice(0, Math.max(1, 120 - ext.length));
    result = `${stem}${ext}`;
  }
  return result;
}

function isContainedInside(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function contentDispositionFor(record: UploadRecord): string {
  const disposition = record.kind === "image" ? "inline" : "attachment";
  const asciiFallback = record.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(record.name).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function isValidUploadId(id: string): boolean {
  return UPLOAD_ID_RE.test(id);
}

export class UploadStore {
  readonly uploadsDir: string;
  readonly maxImageBytes: number;
  readonly maxFileBytes: number;
  private readonly db: DatabaseSync;
  private readonly stmt: (sql: string) => PreparedStatement;
  private closed = false;

  constructor(options: UploadStoreOptions) {
    this.uploadsDir = resolve(options.dataDir, "workspace", "uploads");
    this.maxImageBytes = options.maxImageBytes ?? MAX_IMAGE_UPLOAD_BYTES;
    this.maxFileBytes = options.maxFileBytes ?? MAX_FILE_UPLOAD_BYTES;
    mkdirSync(this.uploadsDir, { recursive: true });
    const dbPath = options.dbPath ?? join(options.dataDir, "uploads.sqlite");
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.stmt = stmtCache(this.db);
    this.db.exec(`${STORE_PRAGMAS}
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        kind TEXT NOT NULL,
        disk_path TEXT NOT NULL,
        workspace_rel_path TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS uploads_created_at ON uploads(created_at DESC);
    `);
  }

  async saveStream(input: {
    readonly stream: Readable;
    readonly filename?: string;
    readonly mimeType?: string;
    readonly contentLength?: number;
  }): Promise<UploadRecord> {
    const rawName = input.filename;
    if (rawName !== undefined) {
      const decoded = decodeHeaderFilename(rawName);
      if (decoded.includes("..") || decoded.includes("/") || decoded.includes("\\")) {
        // Explicit path traversal in X-File-Name is rejected strictly.
        if (decoded.split(/[\\/]+/).some((seg) => seg === "..")) {
          throw new UploadError("UPLOAD_INVALID_NAME", "文件名包含非法路径跳转", 400);
        }
      }
    }
    const preliminaryMime = normalizeMimeType(input.mimeType, rawName === undefined ? "" : decodeHeaderFilename(rawName));
    const safeName = sanitizeUploadFilename(rawName, preliminaryMime);
    const mimeType = normalizeMimeType(input.mimeType, safeName);
    const kind = classifyUploadKind(mimeType);
    const limitBytes = kind === "image" ? this.maxImageBytes : this.maxFileBytes;

    if (input.contentLength !== undefined && Number.isFinite(input.contentLength) && input.contentLength > limitBytes) {
      input.stream.resume();
      throw new UploadError(
        "UPLOAD_TOO_LARGE",
        `文件过大，上限为 ${Math.round(limitBytes / (1024 * 1024))} MB`,
        413,
      );
    }

    const id = `upl_${randomBytes(12).toString("base64url")}`;
    const storedName = `${id}_${safeName}`;
    const diskPath = resolve(this.uploadsDir, storedName);
    if (!isContainedInside(this.uploadsDir, diskPath)) {
      throw new UploadError("UPLOAD_INVALID_NAME", "目标路径超出允许范围", 400);
    }

    let totalBytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        const len = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
        totalBytes += len;
        if (totalBytes > limitBytes) {
          callback(
            new UploadError(
              "UPLOAD_TOO_LARGE",
              `文件过大，上限为 ${Math.round(limitBytes / (1024 * 1024))} MB`,
              413,
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    });

    const sink = createWriteStream(diskPath, { flags: "wx" });
    try {
      await pipeline(input.stream, counter, sink);
    } catch (error) {
      await rm(diskPath, { force: true }).catch(() => undefined);
      if (error instanceof UploadError) throw error;
      throw new UploadError("UPLOAD_FAILED", "上传写入失败", 500, { cause: error });
    }

    if (totalBytes === 0) {
      await rm(diskPath, { force: true }).catch(() => undefined);
      throw new UploadError("UPLOAD_EMPTY", "上传文件不能为空", 400);
    }

    const workspaceRelPath = `uploads/${storedName}`;
    const createdAt = Date.now();
    this.stmt(`
      INSERT INTO uploads (id, name, mime_type, bytes, kind, disk_path, workspace_rel_path, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, safeName, mimeType, totalBytes, kind, diskPath, workspaceRelPath, createdAt);

    return {
      id,
      name: safeName,
      mimeType,
      bytes: totalBytes,
      kind,
      diskPath,
      workspaceRelPath,
      createdAt,
    };
  }

  get(id: string): UploadRecord | undefined {
    if (!UPLOAD_ID_RE.test(id)) return undefined;
    const row = this.stmt("SELECT * FROM uploads WHERE id = ?").get(id) as UploadRow | undefined;
    if (row === undefined) return undefined;
    const diskPath = resolve(row.disk_path);
    if (!isContainedInside(this.uploadsDir, diskPath)) return undefined;
    return {
      id: row.id,
      name: row.name,
      mimeType: row.mime_type,
      bytes: row.bytes,
      kind: row.kind === "image" ? "image" : "file",
      diskPath,
      workspaceRelPath: row.workspace_rel_path,
      createdAt: row.created_at,
    };
  }

  getMany(ids: readonly string[]): UploadRecord[] {
    const records: UploadRecord[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (!UPLOAD_ID_RE.test(id)) {
        throw new UploadError("UPLOAD_INVALID_ID", `无效的附件 ID: ${id}`, 400);
      }
      const record = this.get(id);
      if (record === undefined) {
        throw new UploadError("UPLOAD_NOT_FOUND", `找不到附件: ${id}`, 404);
      }
      try {
        if (!statSync(record.diskPath).isFile()) {
          throw new UploadError("UPLOAD_NOT_FOUND", `附件文件不存在: ${id}`, 404);
        }
      } catch (error) {
        if (error instanceof UploadError) throw error;
        throw new UploadError("UPLOAD_NOT_FOUND", `附件文件不存在: ${id}`, 404);
      }
      records.push(record);
    }
    return records;
  }

  openReadStream(id: string): { readonly record: UploadRecord; readonly stream: ReadStream } {
    if (!UPLOAD_ID_RE.test(id)) {
      throw new UploadError("UPLOAD_INVALID_ID", "无效的附件 ID", 400);
    }
    const record = this.get(id);
    if (record === undefined) {
      throw new UploadError("UPLOAD_NOT_FOUND", "没有找到该附件", 404);
    }
    try {
      if (!statSync(record.diskPath).isFile()) {
        throw new UploadError("UPLOAD_NOT_FOUND", "附件文件不存在", 404);
      }
    } catch (error) {
      if (error instanceof UploadError) throw error;
      throw new UploadError("UPLOAD_NOT_FOUND", "附件文件不存在", 404);
    }
    return { record, stream: createReadStream(record.diskPath) };
  }

  toView(record: UploadRecord): UploadView {
    return {
      id: record.id,
      name: record.name,
      mimeType: record.mimeType,
      bytes: record.bytes,
      kind: record.kind,
      workspacePath: record.workspaceRelPath,
      url: `/api/v1/uploads/${record.id}`,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
