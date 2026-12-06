import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  MEMORY_LIMITS,
  MemoryFsError,
  type Actor,
  type MemoryApply,
  type MemoryFileEntry,
  type MemoryPath,
  type MemoryReadResult,
  type MemoryRender,
  type MemoryRestore,
  type MemorySearchHit,
  type MemorySnapshot,
} from "./contracts.js";
import {
  copyTree,
  diffTrees,
  isTreeFile,
  readTreeFile,
  removeTreeFile,
  safeRelativePath,
  scanTree,
  treeDigest,
  writeTreeFile,
  type TreeManifest,
} from "./tree.js";
import { clamp } from "../../records.js";

const INITIAL_INDEX = "MEMORY.md";
const VERSIONS_DIR = join(".aster", "versions");
const SNAPSHOT_VERSION = 1;
const TRUNCATION_MARKER = "\n\n[truncated: MEMORY_FS_CORE_TOKENS budget reached]";

export type MemoryFsOptions = {
  readonly dir: string;
};

export interface MemoryFs {
  readonly directory: string;
  ensure(): Promise<void>;
  renderCore(budgetTokens?: number): Promise<MemoryRender>;
  snapshotDirty(actor: Actor, reason: string): Promise<MemorySnapshot | null>;
  snapshot(actor: Actor, reason: string): Promise<MemorySnapshot>;
  history(limit?: number): Promise<readonly MemorySnapshot[]>;
  materialize(id: string, destination: string): Promise<TreeManifest>;
  applyStaging(staging: string, base: TreeManifest, options: { readonly actor: Actor; readonly reason: string }): Promise<MemoryApply | null>;
  restore(id: string): Promise<MemoryRestore>;
  revision(): number;
  listFiles(): Promise<readonly MemoryFileEntry[]>;
  read(path: MemoryPath): Promise<MemoryReadResult>;
  write(path: MemoryPath, content: string, options?: { readonly actor?: Actor; readonly reason?: string }): Promise<MemoryReadResult>;
  remove(path: MemoryPath, options?: { readonly actor?: Actor; readonly reason?: string }): Promise<void>;
  search(query: string, limit?: number): Promise<readonly MemorySearchHit[]>;
}

export function createMemoryFs(options: MemoryFsOptions): MemoryFs {
  if (typeof options.dir !== "string" || options.dir.trim() === "") {
    throw new MemoryFsError("invalid-path", "memory directory must not be empty");
  }
  if (!isAbsolute(options.dir)) {
    throw new MemoryFsError("invalid-path", "memory directory must be absolute");
  }
  return new DirectoryMemoryFs(resolve(options.dir));
}

class DirectoryMemoryFs implements MemoryFs {
  readonly #dir: string;
  #root: string | undefined;
  #ready: Promise<void> | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #revision = 0;
  #sequence: number | undefined;

  constructor(dir: string) {
    this.#dir = dir;
  }

  get directory(): string {
    return this.#dir;
  }

  ensure(): Promise<void> {
    this.#ready ??= this.#initialize();
    return this.#ready;
  }

  async #initialize(): Promise<void> {
    try {
      await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    } catch {
      throw new MemoryFsError("io-failed", "memory directory could not be created");
    }
    this.#root = await realpath(this.#dir);
    await this.#writeIfMissing(INITIAL_INDEX, "");
  }

  async renderCore(budgetTokens: number = MEMORY_LIMITS.coreTokens): Promise<MemoryRender> {
    await this.ensure();
    if (!Number.isFinite(budgetTokens) || budgetTokens < 1) {
      throw new MemoryFsError("invalid-path", "core token budget must be a positive number");
    }
    const empty: MemoryRender = {
      text: "",
      hash: sha256(Buffer.from("", "utf8")),
      included: [],
      omittedFiles: [],
      truncatedFiles: [],
    };
    const content = await this.#readText(join(this.#root!, INITIAL_INDEX), INITIAL_INDEX).catch((error: unknown) => {
      if (error instanceof MemoryFsError && error.code === "not-found") return undefined;
      throw error;
    });
    if (content === undefined || content.trim() === "") return empty;

    const header = `## ${INITIAL_INDEX}\n\n`;
    const body = escapeMemoryBody(content).replace(/\n+$/u, "");
    const full = `${header}${body}\n\n`;
    const remaining = Math.floor(budgetTokens);
    if (estimateTextTokens(full) <= remaining) {
      return {
        text: full,
        hash: sha256(Buffer.from(full, "utf8")),
        included: [INITIAL_INDEX],
        omittedFiles: [],
        truncatedFiles: [],
      };
    }

    const available = remaining - estimateTextTokens(`${header}${TRUNCATION_MARKER}\n\n`);
    const cut = truncateToBudget(body, available);
    const section = cut === undefined ? undefined : `${header}${cut}${TRUNCATION_MARKER}\n\n`;
    if (section === undefined || estimateTextTokens(section) > remaining) {
      return { ...empty, omittedFiles: [INITIAL_INDEX] };
    }
    return {
      text: section,
      hash: sha256(Buffer.from(section, "utf8")),
      included: [INITIAL_INDEX],
      omittedFiles: [],
      truncatedFiles: [INITIAL_INDEX],
    };
  }

  revision(): number {
    return this.#revision;
  }

  async snapshotDirty(actor: Actor, reason: string): Promise<MemorySnapshot | null> {
    await this.ensure();
    return this.#serialize(async () => {
      const manifest = await scanTree(this.#root!);
      const latest = await this.#latest();
      if (latest !== null && latest.digest === treeDigest(manifest)) return null;
      return this.#capture(actor, reason, manifest);
    });
  }

  async snapshot(actor: Actor, reason: string): Promise<MemorySnapshot> {
    await this.ensure();
    return this.#serialize(async () => this.#capture(actor, reason, await scanTree(this.#root!)));
  }

  async history(limit: number = MEMORY_LIMITS.queryLimit): Promise<readonly MemorySnapshot[]> {
    await this.ensure();
    const wanted = clamp(Number.isFinite(limit) ? Math.trunc(limit) : MEMORY_LIMITS.queryLimit, 1, 500);
    return (await this.#snapshots()).slice(0, wanted);
  }

  async materialize(id: string, destination: string): Promise<TreeManifest> {
    await this.ensure();
    const snapshot = await this.#readSnapshot(id);
    await rm(destination, { recursive: true, force: true });
    await copyTree(join(this.#versionsDir(), snapshot.id, "tree"), destination);
    return scanTree(destination);
  }

  async applyStaging(
    staging: string,
    base: TreeManifest,
    options: { readonly actor: Actor; readonly reason: string },
  ): Promise<MemoryApply | null> {
    await this.ensure();
    return this.#serialize(async () => {
      const live = await scanTree(this.#root!);
      const staged = await scanTree(staging);
      const changes = diffTrees(base, staged);
      if (changes.length === 0) return null;
      const conflicts = changes.filter((change) => live.get(change.path) !== base.get(change.path));
      if (conflicts.length > 0) {
        const names = conflicts.slice(0, 3).map((change) => change.path).join(", ");
        throw new MemoryFsError(
          "conflict",
          `${conflicts.length} file(s) changed while dreaming: ${names}${conflicts.length > 3 ? ", …" : ""}`,
        );
      }
      const snapshot = await this.#capture(options.actor, options.reason, live);
      for (const change of changes) {
        if (change.kind === "delete" || change.path === INITIAL_INDEX) continue;
        await writeTreeFile(this.#root!, change.path, await readTreeFile(staging, change.path));
      }
      const index = changes.find((change) => change.path === INITIAL_INDEX && change.kind !== "delete");
      if (index !== undefined) {
        await writeTreeFile(this.#root!, INITIAL_INDEX, await readTreeFile(staging, INITIAL_INDEX));
      }
      for (const change of changes) {
        if (change.kind === "delete") await removeTreeFile(this.#root!, change.path);
      }
      this.#revision += 1;
      return { snapshot: snapshot.id, files: changes.length };
    });
  }

  async restore(id: string): Promise<MemoryRestore> {
    await this.ensure();
    return this.#serialize(async () => {
      const snapshot = await this.#readSnapshot(id);
      const targetRoot = join(this.#versionsDir(), snapshot.id, "tree");
      const target = await scanTree(targetRoot);
      const live = await scanTree(this.#root!);
      const previous = await this.#capture("owner", "pre-restore", live);
      for (const path of target.keys()) {
        if (path === INITIAL_INDEX) continue;
        await writeTreeFile(this.#root!, path, await readTreeFile(targetRoot, path));
      }
      if (target.has(INITIAL_INDEX)) {
        await writeTreeFile(this.#root!, INITIAL_INDEX, await readTreeFile(targetRoot, INITIAL_INDEX));
      } else {
        await removeTreeFile(this.#root!, INITIAL_INDEX).catch(() => undefined);
      }
      for (const path of live.keys()) {
        if (!target.has(path)) await removeTreeFile(this.#root!, path);
      }
      this.#revision += 1;
      return { previous: previous.id, files: target.size };
    });
  }

  async #capture(actor: Actor, reason: string, expected?: TreeManifest): Promise<MemorySnapshot> {
    const at = new Date().toISOString();
    const id = await this.#newSnapshotId(at, actor, reason);
    const directory = join(this.#versionsDir(), id);
    const tree = join(directory, "tree");
    await mkdir(tree, { recursive: true, mode: 0o700 });
    await copyTree(this.#root!, tree);
    const captured = await scanTree(tree);
    const digest = treeDigest(captured);
    if (expected !== undefined && digest !== treeDigest(expected)) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw new MemoryFsError("conflict", "memory changed while the snapshot was being taken");
    }
    const seq = await this.#nextSequence();
    const meta: MemorySnapshot = { id, actor, reason, at, seq, files: captured.size, digest };
    const body = `${JSON.stringify({ version: SNAPSHOT_VERSION, ...meta }, null, 2)}\n`;
    await writeFile(`${directory}/meta.json`, body, { mode: 0o600 }).catch(() => {
      throw new MemoryFsError("io-failed", "snapshot metadata could not be written");
    });
    await this.#prune();
    this.#revision += 1;
    return meta;
  }

  async #newSnapshotId(at: string, actor: Actor, reason: string): Promise<string> {
    const stamp = at.replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
    const slug = `${actor}-${reason}`.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 40)
      || "snapshot";
    let candidate = `${stamp}-${slug}`;
    for (let suffix = 2; suffix < 100; suffix += 1) {
      if (!(await this.#exists(join(this.#versionsDir(), candidate)))) return candidate;
      candidate = `${stamp}-${slug}-${suffix}`;
    }
    return `${stamp}-${slug}-${process.pid}`;
  }

  async #latest(): Promise<MemorySnapshot | null> {
    return (await this.#snapshots())[0] ?? null;
  }

  async #snapshots(): Promise<readonly MemorySnapshot[]> {
    const names = await readdir(this.#versionsDir()).catch(() => [] as string[]);
    const snapshots: MemorySnapshot[] = [];
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const snapshot = await this.#readSnapshot(name).catch(() => undefined);
      if (snapshot !== undefined) snapshots.push(snapshot);
    }
    return snapshots.sort((left, right) => {
      if (left.at !== right.at) return left.at < right.at ? 1 : -1;
      if (left.seq !== right.seq) return left.seq < right.seq ? 1 : -1;
      return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
    });
  }

  async #nextSequence(): Promise<number> {
    if (this.#sequence === undefined) {
      this.#sequence = Math.max(0, ...(await this.#snapshots()).map((snapshot) => snapshot.seq));
    }
    this.#sequence += 1;
    return this.#sequence;
  }

  async #readSnapshot(id: string): Promise<MemorySnapshot> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(id)) throw new MemoryFsError("invalid-path", "snapshot id is not valid");
    const directory = join(this.#versionsDir(), id);
    const raw = await readFile(join(directory, "meta.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new MemoryFsError("not-found", `snapshot ${id} does not exist`);
      throw new MemoryFsError("io-failed", `snapshot ${id} could not be read`);
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new MemoryFsError("io-failed", `snapshot ${id} has invalid metadata`);
    }
    if (typeof parsed !== "object" || parsed === null) throw new MemoryFsError("io-failed", `snapshot ${id} has invalid metadata`);
    const record = parsed as Record<string, unknown>;
    if (record.version !== SNAPSHOT_VERSION || record.id !== id
      || (record.actor !== "owner" && record.actor !== "agent" && record.actor !== "dreaming")
      || typeof record.reason !== "string" || typeof record.at !== "string"
      || typeof record.digest !== "string" || typeof record.files !== "number") {
      throw new MemoryFsError("io-failed", `snapshot ${id} has invalid metadata`);
    }
    const seq = typeof record.seq === "number" ? record.seq : 0;
    if (!Number.isInteger(seq) || seq < 0) {
      throw new MemoryFsError("io-failed", `snapshot ${id} has invalid metadata`);
    }
    return {
      id,
      actor: record.actor,
      reason: record.reason,
      at: record.at,
      seq,
      files: record.files,
      digest: record.digest,
    };
  }

  async #prune(): Promise<void> {
    const snapshots = await this.#snapshots();
    for (const stale of snapshots.slice(MEMORY_LIMITS.snapshotLimit)) {
      await rm(join(this.#versionsDir(), stale.id), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  #versionsDir(): string {
    return join(this.#root!, VERSIONS_DIR);
  }

  async listFiles(): Promise<readonly MemoryFileEntry[]> {
    await this.ensure();
    const paths = await this.#markdownFiles(this.#root!);
    const items: MemoryFileEntry[] = [];
    for (const path of paths) {
      const info = await stat(join(this.#root!, path)).catch(() => undefined);
      if (info === undefined || !info.isFile()) continue;
      items.push({
        path,
        bytes: info.size,
        updatedAt: info.mtime.toISOString(),
        isCore: path === INITIAL_INDEX,
      });
    }
    return items.sort((left, right) => {
      if (left.isCore !== right.isCore) return left.isCore ? -1 : 1;
      return compareStrings(left.path, right.path);
    });
  }

  async read(path: MemoryPath): Promise<MemoryReadResult> {
    await this.ensure();
    if (typeof path !== "string" || path.trim() === "") {
      throw new MemoryFsError("invalid-path", "path must be a non-empty relative path");
    }
    const relative = safeRelativePath(path.trim());
    if (relative.split("/").some((segment) => segment.startsWith("."))) {
      throw new MemoryFsError("invalid-path", `${relative} cannot reference hidden paths`);
    }
    const bytes = await readTreeFile(this.#root!, relative);
    return { path: relative, content: decodeUtf8(bytes, relative), digest: sha256(bytes), bytes: bytes.byteLength };
  }

  async write(
    path: MemoryPath,
    content: string,
    options: { readonly actor?: Actor; readonly reason?: string } = {},
  ): Promise<MemoryReadResult> {
    await this.ensure();
    const relative = validateEditableMarkdownPath(path);
    if (typeof content !== "string") {
      throw new MemoryFsError("invalid-path", "content must be a string");
    }
    const encoded = Buffer.from(content, "utf8");
    if (encoded.byteLength > MEMORY_LIMITS.maxFileBytes) {
      throw new MemoryFsError("invalid-path", `file exceeds ${MEMORY_LIMITS.maxFileBytes} bytes limit`);
    }
    return this.#serialize(async () => {
      const nextDigest = sha256(encoded);
      try {
        const currentBytes = await readTreeFile(this.#root!, relative);
        if (sha256(currentBytes) === nextDigest) {
          return { path: relative, content, digest: nextDigest, bytes: encoded.byteLength };
        }
      } catch (error) {
        if (!(error instanceof MemoryFsError && error.code === "not-found")) throw error;
      }
      const live = await scanTree(this.#root!);
      const latest = await this.#latest();
      if (latest === null || latest.digest !== treeDigest(live)) {
        await this.#capture(options.actor ?? "owner", options.reason ?? "ui-edit", live);
      }
      await writeTreeFile(this.#root!, relative, encoded);
      this.#revision += 1;
      return { path: relative, content, digest: nextDigest, bytes: encoded.byteLength };
    });
  }

  async remove(
    path: MemoryPath,
    options: { readonly actor?: Actor; readonly reason?: string } = {},
  ): Promise<void> {
    await this.ensure();
    const relative = validateEditableMarkdownPath(path);
    if (relative === INITIAL_INDEX) {
      throw new MemoryFsError("invalid-path", `${INITIAL_INDEX} cannot be deleted`);
    }
    await this.#serialize(async () => {
      if (!(await isTreeFile(this.#root!, relative))) {
        throw new MemoryFsError("not-found", `${relative} does not exist`);
      }
      const live = await scanTree(this.#root!);
      const latest = await this.#latest();
      if (latest === null || latest.digest !== treeDigest(live)) {
        await this.#capture(options.actor ?? "owner", options.reason ?? "ui-delete", live);
      }
      await removeTreeFile(this.#root!, relative);
      this.#revision += 1;
    });
  }

  async search(query: string, limit: number = MEMORY_LIMITS.queryLimit): Promise<readonly MemorySearchHit[]> {
    await this.ensure();
    const needle = query.trim();
    if (needle === "") throw new MemoryFsError("invalid-path", "search query must not be empty");
    const wanted = clamp(Number.isFinite(limit) ? Math.trunc(limit) : MEMORY_LIMITS.queryLimit, 1, 500);
    const paths = await this.#markdownFiles(this.#root!);
    const hits: MemorySearchHit[] = [];
    for (const path of paths) {
      const text = decodeUtf8(await readFile(join(this.#root!, path)), path);
      const count = countOccurrences(text, needle);
      if (count === 0) continue;
      hits.push({ path, hits: count, snippet: makeSnippet(text, needle) });
    }
    return hits
      .sort((left, right) => right.hits - left.hits || compareStrings(left.path, right.path))
      .slice(0, wanted);
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation, operation);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #writeIfMissing(name: string, body: string): Promise<void> {
    await writeFile(join(this.#root!, name), body, { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw new MemoryFsError("io-failed", `${name} could not be created`);
    });
  }

  async #readText(absolute: string, path: string): Promise<string> {
    const bytes = await readFile(absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new MemoryFsError("not-found", `${path} does not exist`);
      throw new MemoryFsError("io-failed", `${path} could not be read`);
    });
    return decodeUtf8(bytes, path);
  }

  async #markdownFiles(root: string): Promise<string[]> {
    const found: string[] = [];
    const walk = async (relative: string): Promise<void> => {
      const absolute = relative === "" ? root : join(root, relative);
      const entries = await readdir(absolute, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
        const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (entry.isDirectory()) await walk(next);
        else if (entry.isFile() && isMarkdown(entry.name)) found.push(next);
      }
    };
    await walk("");
    return found.sort(compareStrings);
  }

  async #exists(path: string): Promise<boolean> {
    return access(path, constants.F_OK).then(() => true, () => false);
  }
}

function isMarkdown(name: string): boolean {
  return name.toLowerCase().endsWith(".md");
}

function validateEditableMarkdownPath(raw: string): string {
  if (typeof raw !== "string") {
    throw new MemoryFsError("invalid-path", "path must be a non-empty relative markdown path");
  }
  const relative = safeRelativePath(raw.trim());
  const segments = relative.split("/");
  if (segments.some((segment) => segment.startsWith("."))) {
    throw new MemoryFsError("invalid-path", `${relative} cannot reference hidden paths`);
  }
  if (!isMarkdown(segments[segments.length - 1] ?? "")) {
    throw new MemoryFsError("invalid-path", `${relative} must end with .md`);
  }
  return relative;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function decodeUtf8(bytes: Buffer, path: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new MemoryFsError("invalid-path", `${path} is not valid UTF-8`);
  }
}

export function escapeMemoryBody(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.startsWith("</memory-files>") ? ` ${line}` : line))
    .join("\n");
}

function countOccurrences(text: string, needle: string): number {
  const haystack = text.toLowerCase();
  const query = needle.toLowerCase();
  let from = 0;
  let count = 0;
  while (true) {
    const at = haystack.indexOf(query, from);
    if (at === -1) return count;
    count += 1;
    from = at + Math.max(1, query.length);
  }
}

function makeSnippet(text: string, needle: string): string {
  const at = text.toLowerCase().indexOf(needle.toLowerCase());
  const half = Math.floor(MEMORY_LIMITS.searchSnippetChars / 2);
  const start = Math.max(0, at - half);
  const end = Math.min(text.length, at + needle.length + half);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

function truncateToBudget(content: string, budget: number): string | undefined {
  if (budget <= 0) return undefined;
  let low = 0;
  let high = content.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTextTokens(`${content.slice(0, middle)}\n`) <= budget) low = middle;
    else high = middle - 1;
  }
  if (low <= 0) return undefined;
  if (low < content.length && /[\uD800-\uDBFF]/u.test(content.charAt(low - 1))) low -= 1;
  return low <= 0 ? undefined : content.slice(0, low);
}
