export type BrowserControlMode =
  | "idle"
  | "agent_running"
  | "awaiting_human"
  | "human_takeover";

export type BrowserHandoffKind =
  | "qr_scan"
  | "verification_code"
  | "captcha_interactive"
  | "manual_login";

export type BrowserStepItem = {
  readonly id: string;
  readonly index: number;
  readonly tool: string;
  readonly summary: string;
  readonly status: "running" | "done" | "failed" | "waiting_human";
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly durationMs?: number;
};

export type BrowserHandoffView = {
  readonly id: string;
  readonly subagentId: string | null;
  readonly kind: BrowserHandoffKind;
  readonly title: string;
  readonly message: string;
  readonly url: string;
  readonly codeHint?: string;
  readonly snapshotDataUrl: string | null;
  readonly createdAt: string;
  readonly status: "pending" | "resolved" | "aborted";
};

export type BrowserTabInfo = {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
};

export type BrowserCursorTelemetry = {
  readonly x: number;
  readonly y: number;
  readonly px: number;
  readonly py: number;
  readonly label?: string;
  readonly clicking: boolean;
  readonly visible: boolean;
  readonly timestamp: number;
};

export type BrowserStatusSnapshot = {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly running?: boolean;
  readonly mode: BrowserControlMode;
  readonly url: string;
  readonly title: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly activeSubagentId: string | null;
  readonly steps: readonly BrowserStepItem[];
  readonly pendingHandoff: BrowserHandoffView | null;
  readonly tabs?: readonly BrowserTabInfo[];
  readonly targetFps?: number;
  readonly vncAvailable?: boolean;
  readonly updatedAt: number;
};

export type BrowserInputEvent =
  | { type: "click"; x: number; y: number; button?: "left" | "right"; clickCount?: number }
  | { type: "mousedown"; x: number; y: number; button?: "left" | "right" }
  | { type: "mouseup"; x: number; y: number; button?: "left" | "right" }
  | { type: "mousemove"; x: number; y: number }
  | { type: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "type"; text: string }
  | { type: "key"; key: string; code?: string };

export type BrowserHandoffResolveInput =
  | { action: "continue" }
  | { action: "submit_code"; code: string }
  | { action: "abort"; reason?: string };
