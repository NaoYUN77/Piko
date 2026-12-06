import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { stringEnum } from "../schema-helpers.js";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { GovernedTool } from "../tools.js";
import { SubagentConcurrencyLimitError, SubagentInvalidToolsError, type SubagentManager } from "./manager.js";

const SUBAGENT_GOVERNANCE = {
  source: { kind: "builtin" as const, extension: "subagents" },
  trust: "trusted" as const,
  authz: "read" as const,
};

export function buildSubagentsPromptSection(maxConcurrent: number, browserAvailable = false): string {
  return [
    "Sub-agent delegation: before executing a complex request or standing routine yourself, decide whether to delegate to isolated sub-agents via spawn_subagent.",
    "ALWAYS delegate FIRST (before running searches or multi-file reads yourself) when:",
    ...(browserAvailable
      ? ["- Managed browser tasks: whenever the user asks to open, show, demonstrate, or use the browser, inspect a live/JS-rendered webpage, take a webpage screenshot, log in, or interact with a web UI/form — even for a single-step request — call spawn_subagent({ task: '...', browser: true }) immediately. Do NOT run an `agent-browser` bash command and do NOT call tool_search for `browser_*`."]
      : []),
    "- The user asks — or a standing routine brief requires — comparing, researching, or evaluating 2+ distinct frameworks, products, topics, sources, or codebase modules (e.g. comparing A, B, and C, gathering news from multiple sources, or auditing multiple modules): dispatch one spawn_subagents batch in your first tool turn rather than running serial searches in the main conversation.",
    "- Heavy multi-step web research, log inspection, or wide file exploration (4+ tool calls) would bloat the main conversation while you only need a concise synthesized result.",
    "- A well-scoped, self-contained implementation or code review can run independently (use kind='write' when edits are required; writers are strictly serialized on the workspace write lock).",
    "Do NOT delegate when:",
    `- The request can be finished directly in 1-3 tool calls (a single search, checking current time or connector status, reading 1-2 files, a small edit, or setting a reminder)${browserAvailable ? " — except managed browser tasks, which always go through spawn_subagent({ task: '...', browser: true })" : ""}.`,
    "- Steps have tight sequential dependencies, rely heavily on nuanced main-chat context, or require asking the owner clarifying questions.",
    `- Do not spawn one sub-agent per item in a long list; batch related items into 2-4 sub-agents (hard concurrency cap: ${maxConcurrent}).`,
    "Execution & handoff rules:",
    "- For a single heavy task, use mode='wait'. For 2+ independent read-only tracks (multi-source research, parallel module reads), prefer one spawn_subagents batch call — branches run concurrently without any approval prompts and all results return in one payload.",
    "- Read-only vs write: research/review/monitoring branches are kind='readonly' (default, concurrent, no approvals); anything editing files or running mutating shell commands must be a single spawn_subagent({ kind: 'write' }) — writers run strictly one at a time and sensitive calls pause for owner approval.",
    "- Each sub-agent starts fresh with NO main conversation history and NO MEMORY.md: make 'task' self-contained (background, exact goal, constraints, and expected output format).",
    "- Omit 'tools' by default so the sub-agent gets core resident tools plus tool_search; use 'extraTools' to promote specific connected tools; pass 'tools' only when strict minimal-privilege isolation is needed.",
    ...(browserAvailable
      ? ["- Browser tasks: call spawn_subagent({ task: '...', browser: true }). Setting browser=true automatically enables kind='write' and attaches all browser_* tools plus request_secret_injection and list_available_secrets. The browser sub-agent fills credentials blindly via {{secret:...}} handles and calls browser_request_human_help on QR/SMS/CAPTCHA challenges."]
      : []),
    "- Always follow explicit user instructions if the user asks to use or avoid sub-agents.",
  ].join("\n");
}

function buildSpawnDescription(manager: SubagentManager): string {
  const caps = manager.describeToolCapabilities();
  const defaultList = caps.defaultTools.join(", ");
  const onDemandNote = caps.onDemandCategories.length > 0
    ? ` On-demand categories discoverable via tool_search or extraTools: ${caps.onDemandCategories.map((c) => `${c.extension} (${c.count})`).join(", ")}.`
    : "";
  const browserNote = caps.availableTools.some((name) => name.startsWith("browser_"))
    ? " For ANY browser task (opening/showing the browser, visiting live/JS-rendered pages, screenshots, logins, forms, dashboards), pass browser=true — it automatically sets kind='write' and attaches all browser_* tools plus secret-injection tools; never run agent-browser in bash or search tool_search for browser_*."
    : "";
  return (
    "Spawn a bounded sub-agent in an isolated disposable SQLite store to carry out a delegated task. "
    + "Only the final structured result returns to the root conversation; intermediate steps are reclaimed on exit. "
    + "Use mode='wait' to wait for completion, or mode='background' to run multiple sub-agents concurrently and collect them with wait_subagent. "
    + "kind='readonly' (default) runs in the concurrent pool with read-only tools only and never asks for approval; kind='write' serializes on the single-writer workspace lock and keeps the approval gate — use it for code edits or shell mutation. "
    + `When 'tools' is omitted, the sub-agent receives default tools (${defaultList}) and can discover connected tools via tool_search.${onDemandNote} `
    + "Use 'extraTools' to promote specific tools alongside defaults; pass 'tools' only to lock the sub-agent strictly to an exact allowlist (removing tool_search unless listed)."
    + browserNote
  );
}

const INCOMPLETE_SUBAGENT_WARNING =
  "One or more sub-agents failed, timed out, or were cancelled. Do NOT treat missing results as 'no updates' or 'no releases'; explicitly report which source(s)/subtask(s) failed or were incomplete.";

export type SubagentExtensionOptions = {
  readonly isUnattendedConversation?: (conversationId: string) => boolean;
};

export function createSubagentExtension(
  manager: SubagentManager,
  options: SubagentExtensionOptions = {},
) {
  const browserAvailable = manager
    .describeToolCapabilities()
    .availableTools.some((name) => name.startsWith("browser_"));

  const spawnSubagent: GovernedTool = {
    ...defineTool({
      name: "spawn_subagent",
      description: buildSpawnDescription(manager),
      parameters: obj({
        task: str({ description: "Clear, self-contained task description and expected output for the sub-agent." }),
        ...(browserAvailable
          ? {
              browser: opt(bool({
                description:
                  "Set true to attach the host-managed Chromium browser (all browser_* tools plus secret-injection tools) and automatically run as kind='write'. Use whenever opening, showing, screenshotting, or interacting with a webpage.",
              })),
            }
          : {}),
        systemPrompt: opt(str({ description: "Optional custom system instructions for this sub-agent." })),
        tools: opt(arr(str(), { description: "Optional strict allowlist (lock-cage mode): removes all unlisted tools including tool_search unless listed. Omit for defaults + tool_search." })),
        extraTools: opt(arr(str(), { description: "Optional additional tool names promoted directly alongside defaults (e.g. specific connector/MCP or write tools) without losing default tools or tool_search." })),
        cwd: opt(str({ description: "Optional subdirectory inside the workspace." })),
        mode: opt(stringEnum(["wait", "background"], { description: "Execution mode: 'wait' (default) or 'background'." })),
        kind: opt(stringEnum(["readonly", "write"], { description: "Execution class: 'readonly' (default, concurrent pool, read-only tools only, no approval prompts) or 'write' (serial single-writer queue, full approval gate for file edits and shell)." })),
        allowWrite: opt(bool({ description: "Whether to request the single-writer workspace lock for code/file edits (automatically adds write/edit to defaults when 'tools' is omitted)." })),
        timeoutMs: opt(num({ description: "Optional execution timeout in milliseconds (defaults to 900000 ms / 15 min, max 1800000 ms; paused while waiting for approval)." })),
      }),
      replay: "unsafe",
      execute: async (args, api, context) => {
        try {
          const unattended = options.isUnattendedConversation?.(String(api.conversationId)) === true;
          const { browser, ...restArgs } = args;
          const spawned = await manager.spawn({
            ...restArgs,
            ...(browser === true ? { browser: true } : {}),
            ...(unattended ? { unattended: true } : {}),
          }, context.abortSignal);
          const payload =
            spawned.mode === "wait" && spawned.result.status !== "completed"
              ? { ...spawned, incompleteWarning: INCOMPLETE_SUBAGENT_WARNING }
              : spawned;
          return {
            output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            structuredOutput: payload,
          };
        } catch (error) {
          if (error instanceof SubagentInvalidToolsError) {
            const payload = {
              error: {
                code: error.code,
                message: error.message,
                invalidTools: [...error.invalidTools],
                availableTools: [...error.availableTools],
              },
            };
            return {
              isError: true,
              output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              structuredOutput: payload,
            };
          }
          if (error instanceof SubagentConcurrencyLimitError) {
            const payload = {
              error: {
                code: error.code,
                message: error.message,
                activeCount: error.activeCount,
                maxConcurrent: error.maxConcurrent,
              },
            };
            return {
              isError: true,
              output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              structuredOutput: payload,
            };
          }
          if ((error as { code?: unknown })?.code === "BROWSER_NOT_CONFIGURED") {
            const payload = {
              error: {
                code: "BROWSER_NOT_CONFIGURED",
                message: error instanceof Error ? error.message : String(error),
              },
            };
            return {
              isError: true,
              output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              structuredOutput: payload,
            };
          }
          throw error;
        }
      },
    }),
    governance: SUBAGENT_GOVERNANCE,
  };

  const spawnSubagents: GovernedTool = {
    ...defineTool({
      name: "spawn_subagents",
      description:
        "Spawn a batch of read-only sub-agents concurrently in one call and collect every result at once. "
        + "Use this for multi-source research, parallel module reads, or any fan-out of 2+ independent read-only investigations: it is faster and cheaper than repeated spawn_subagent/wait_subagent cycles. "
        + "All tasks run as kind='readonly' (concurrent pool, read-only tools, no approval prompts); write operations must use a single serial spawn_subagent({ kind: 'write' }) instead. "
        + "Tasks beyond the concurrency cap queue inside the manager and still complete; a failed or timed-out task never affects the others.",
      parameters: obj({
        tasks: arr(obj({
          task: str({ description: "Clear, self-contained task description and expected output for this branch." }),
          tools: opt(arr(str(), { description: "Optional strict read-only allowlist for this branch; omit for default read-only tools plus tool_search." })),
          timeoutMs: opt(num({ description: "Optional per-branch execution timeout in milliseconds (starts when the branch actually starts, not while queued)." })),
        }), { minItems: 1, maxItems: 12, description: "Read-only branches to run concurrently." }),
        waitAll: opt(bool({ description: "Wait for every branch and return all results in one payload (default true). When false, returns the spawned ids immediately for manual wait_subagent collection." })),
      }),
      replay: "unsafe",
      execute: async (args, api, context) => {
        const unattended = options.isUnattendedConversation?.(String(api.conversationId)) === true;
        const spawned: { readonly id: string; readonly task: string }[] = [];
        const failures: { readonly task: string; readonly error: string }[] = [];
        for (const branch of args.tasks) {
          try {
            const handle = await manager.spawn({
              task: branch.task,
              kind: "readonly",
              mode: "background",
              ...(branch.tools === undefined ? {} : { tools: branch.tools }),
              ...(branch.timeoutMs === undefined ? {} : { timeoutMs: branch.timeoutMs }),
              ...(unattended ? { unattended: true } : {}),
            }, context.abortSignal);
            if (handle.mode !== "background") throw new Error("unexpected wait-mode spawn");
            spawned.push({ id: handle.id, task: branch.task });
          } catch (error) {
            failures.push({
              task: branch.task,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (args.waitAll === false || spawned.length === 0) {
          const payload = {
            spawned,
            ...(failures.length > 0 ? { failures, incompleteWarning: INCOMPLETE_SUBAGENT_WARNING } : {}),
          };
          return {
            output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            structuredOutput: payload,
            ...(failures.length > 0 && spawned.length === 0 ? { isError: true } : {}),
          };
        }
        const results = await manager.wait(spawned.map((item) => item.id), {
          ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
        });
        const completedCount = results.filter((item) => item.status === "completed").length;
        const payload = {
          results,
          completedCount,
          totalCount: results.length,
          ...(failures.length > 0 ? { spawnFailures: failures } : {}),
          ...(completedCount < results.length || failures.length > 0
            ? { incompleteWarning: INCOMPLETE_SUBAGENT_WARNING }
            : {}),
        };
        return {
          output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredOutput: payload,
        };
      },
    }),
    governance: SUBAGENT_GOVERNANCE,
  };

  const waitSubagent: GovernedTool = {
    ...defineTool({
      name: "wait_subagent",
      description:
        "Wait for one or more background sub-agents to finish and return their structured results. "
        + "If timeoutMs elapses (paused automatically while waiting for owner approval), completed sub-agents are returned alongside live running snapshots without throwing or cancelling still-running sub-agents; call wait_subagent again to keep waiting.",
      parameters: obj({
        ids: arr(str(), { description: "Sub-agent IDs returned by spawn_subagent(mode='background')." }),
        timeoutMs: opt(num({ description: "Optional wait timeout in milliseconds (paused during approval waits). Never discards results on expiry." })),
      }),
      replay: "safe",
      execute: async (args, _api, context) => {
        const results = await manager.wait(args.ids, {
          ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
          ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
        });
        const pendingIds = results
          .filter((item) => item.status === "running" || item.status === "waiting_approval")
          .map((item) => item.id);
        const failedIds = results
          .filter((item) => item.status === "failed" || item.status === "cancelled")
          .map((item) => item.id);
        const payload = {
          results,
          ...(pendingIds.length > 0 ? { pendingIds, timedOut: true } : {}),
          ...(failedIds.length > 0
            ? { failedIds, incompleteWarning: INCOMPLETE_SUBAGENT_WARNING }
            : {}),
        };
        return {
          output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredOutput: payload,
        };
      },
    }),
    governance: SUBAGENT_GOVERNANCE,
  };

  const cancelSubagent: GovernedTool = {
    ...defineTool({
      name: "cancel_subagent",
      description: "Cancel a running sub-agent and immediately reclaim its disposable SQLite store.",
      parameters: obj({
        id: str({ description: "Sub-agent ID to cancel." }),
      }),
      replay: "safe",
      execute: async (args) => {
        const outcome = await manager.cancel(args.id);
        return {
          output: [{ type: "text", text: JSON.stringify(outcome) }],
          structuredOutput: outcome,
        };
      },
    }),
    governance: SUBAGENT_GOVERNANCE,
  };

  const subagentsSection = buildSubagentsPromptSection(
    manager.maxConcurrent,
    browserAvailable,
  );

  return defineExtension({
    name: "subagents",
    tools: [spawnSubagent, spawnSubagents, waitSubagent, cancelSubagent],
    sections: [{
      key: "subagents",
      render: () => subagentsSection,
    }],
  });
}
