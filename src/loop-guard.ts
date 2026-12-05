import {
  defineExtension,
  hook,
  ToolTask,
  type Extension,
  type HookApi,
  type ToolExecutionResult,
  type ToolHookCall,
} from "@earendil-works/pi-durable";
import { recordLoopGuard } from "./trace-hook.js";

export const LOOP_GUARD_WARNING_AT = 3;
export const LOOP_GUARD_HALT_AT = 6;
const SEEN_CALLS_LIMIT = 4096;

export type LoopGuardHaltReason = "repeated_call" | "consecutive_errors" | "empty_tool_search";

export class AgentLoopDetectedError extends Error {
  readonly code = "AGENT_LOOP_DETECTED";

  constructor(
    readonly reason: LoopGuardHaltReason,
    readonly tool: string,
    readonly count: number,
  ) {
    super(
      reason === "repeated_call"
        ? `Agent loop detected: tool "${tool}" was called ${count} times consecutively with identical arguments`
        : reason === "empty_tool_search"
          ? `Agent loop detected: tool_search returned no matching tools ${count} times consecutively`
          : `Agent loop detected: ${count} consecutive tool calls failed (last tool "${tool}")`,
    );
    this.name = "AgentLoopDetectedError";
  }
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalValue((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

export function canonicalJSON(value: unknown): string {
  return JSON.stringify(canonicalValue(value)) ?? "undefined";
}

export function loopSignature(name: string, args: unknown): string {
  return `${name}\u0000${canonicalJSON(args)}`;
}

export type LoopGuard = {
  readonly extension: Extension;
  reset(): void;
  takeHalt(): AgentLoopDetectedError | undefined;
  setHaltHandler(handler: (error: AgentLoopDetectedError) => void): void;
};

export function createLoopGuard(log: (line: string) => void = console.error): LoopGuard {
  let lastSignature: string | undefined;
  let identicalCount = 0;
  let errorCount = 0;
  let emptyToolSearchCount = 0;
  let halt: AgentLoopDetectedError | undefined;
  let haltHandler: ((error: AgentLoopDetectedError) => void) | undefined;
  const seen = new Set<string>();

  function audit(code: "LOOP_GUARD_WARNING" | "LOOP_GUARD_HALT", call: ToolHookCall, api: HookApi, count: number, reason?: LoopGuardHaltReason): void {
    log(JSON.stringify({
      event: "loop_guard",
      conversationId: api.conversationId,
      taskId: api.taskId,
      callId: call.id,
      tool: call.name.slice(0, 128),
      count,
      ...(reason === undefined ? {} : { reason }),
      code,
    }));
    recordLoopGuard({
      conversationId: api.conversationId,
      taskId: api.taskId,
      callId: call.id,
      tool: call.name,
      count,
      ...(reason === undefined ? {} : { reason }),
    }, code);
  }

  function observe(call: ToolHookCall, result: ToolExecutionResult, api: HookApi): ToolExecutionResult | undefined {
    if (call.parent !== undefined) return undefined;
    const key = `${api.conversationId}\u0000${call.id}`;
    if (seen.has(key)) return undefined;
    if (seen.size >= SEEN_CALLS_LIMIT) {
      const oldest = seen.values().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
    seen.add(key);

    const signature = loopSignature(call.name, call.arguments);
    if (signature === lastSignature) identicalCount += 1;
    else {
      lastSignature = signature;
      identicalCount = 1;
    }
    errorCount = result.isError === true ? errorCount + 1 : 0;
    const isEmptyToolSearch = call.name === "tool_search"
      && result.isError !== true
      && (result.output ?? []).some(
        (item) => item.type === "text" && typeof item.text === "string" && item.text.includes("No matching tools found"),
      );
    emptyToolSearchCount = isEmptyToolSearch ? emptyToolSearchCount + 1 : 0;

    if (identicalCount >= LOOP_GUARD_HALT_AT) {
      if (halt === undefined) {
        halt = new AgentLoopDetectedError("repeated_call", call.name, identicalCount);
        audit("LOOP_GUARD_HALT", call, api, identicalCount, "repeated_call");
        try {
          haltHandler?.(halt);
        } catch {
        }
      }
      return undefined;
    }
    if (emptyToolSearchCount >= LOOP_GUARD_HALT_AT) {
      if (halt === undefined) {
        halt = new AgentLoopDetectedError("empty_tool_search", call.name, emptyToolSearchCount);
        audit("LOOP_GUARD_HALT", call, api, emptyToolSearchCount, "empty_tool_search");
        try {
          haltHandler?.(halt);
        } catch {
        }
      }
      return undefined;
    }
    if (errorCount >= LOOP_GUARD_HALT_AT) {
      if (halt === undefined) {
        halt = new AgentLoopDetectedError("consecutive_errors", call.name, errorCount);
        audit("LOOP_GUARD_HALT", call, api, errorCount, "consecutive_errors");
        try {
          haltHandler?.(halt);
        } catch {
        }
      }
      return undefined;
    }
    if (emptyToolSearchCount >= LOOP_GUARD_WARNING_AT) {
      audit("LOOP_GUARD_WARNING", call, api, emptyToolSearchCount, "empty_tool_search");
      return {
        ...result,
        output: [
          ...(result.output ?? []),
          {
            type: "text",
            text: `[Loop Guard Warning]: tool_search returned no matching tools ${emptyToolSearchCount} times consecutively. Stop calling tool_search and finish with the tools you already have, or report clearly that the needed tool is unavailable.`,
          },
        ],
      };
    }
    if (identicalCount >= LOOP_GUARD_WARNING_AT) {
      audit("LOOP_GUARD_WARNING", call, api, identicalCount);
      return {
        ...result,
        output: [
          ...(result.output ?? []),
          {
            type: "text",
            text: `[Loop Guard Warning]: You have made the exact same tool call ${identicalCount} times consecutively. Do not repeat identical calls; inspect intermediate state or change your strategy.`,
          },
        ],
      };
    }
    return undefined;
  }

  const extension = defineExtension({
    name: "loop-guard",
    hooks: [
      hook(ToolTask, {
        afterTool: (call, result, api) => observe(call, result, api),
      }),
    ],
  });

  return {
    extension,
    reset() {
      lastSignature = undefined;
      identicalCount = 0;
      errorCount = 0;
      emptyToolSearchCount = 0;
      halt = undefined;
    },
    takeHalt: () => halt,
    setHaltHandler(handler) {
      haltHandler = handler;
    },
  };
}
