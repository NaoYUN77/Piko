export type Actor = "owner" | "agent" | "dreaming";

export const MEMORY_LIMITS = {
  coreTokens: 4_096,
  minCoreTokens: 256,
  maxCoreTokens: 65_536,
  queryLimit: 20,
  searchSnippetChars: 160,
  snapshotLimit: 50,
  maxFileBytes: 512 * 1024,
} as const;

export const DREAMING_DEFAULTS = {
  enabled: true,
  at: "04:00",
  onCompaction: true,
  behavior: "auto-launch",
  dryRun: false,
  timeoutMs: 120_000,
} as const;

export type DreamingBehavior = "auto-launch" | "reminder";

export type DreamingConfig = {
  readonly enabled: boolean;
  readonly at: string;
  readonly onCompaction: boolean;
  readonly behavior: DreamingBehavior;
  readonly dryRun: boolean;
  readonly timeoutMs: number;
};

export type MemoryPath = string;

export type MemoryFsErrorCode = "invalid-path" | "not-found" | "io-failed" | "conflict";

export class MemoryFsError extends Error {
  readonly code: MemoryFsErrorCode;

  constructor(code: MemoryFsErrorCode, message: string) {
    super(message);
    this.name = "MemoryFsError";
    this.code = code;
  }
}

export type MemoryReadResult = {
  readonly path: MemoryPath;
  readonly content: string;
  readonly digest: string;
  readonly bytes: number;
};

export type MemoryFileEntry = {
  readonly path: MemoryPath;
  readonly bytes: number;
  readonly updatedAt: string;
  readonly isCore: boolean;
};

export type MemorySnapshot = {
  readonly id: string;
  readonly actor: Actor;
  readonly reason: string;
  readonly at: string;
  readonly seq: number;
  readonly files: number;
  readonly digest: string;
};

export type MemoryApply = {
  readonly snapshot: string;
  readonly files: number;
};

export type MemoryRestore = {
  readonly previous: string;
  readonly files: number;
};

export type MemorySearchHit = {
  readonly path: MemoryPath;
  readonly hits: number;
  readonly snippet: string;
};

export type MemoryRender = {
  readonly text: string;
  readonly hash: string;
  readonly included: readonly MemoryPath[];
  readonly omittedFiles: readonly MemoryPath[];
  readonly truncatedFiles: readonly MemoryPath[];
};
