import { createHash, randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import {
  defineExtension,
  defineSignal,
  hook,
  ToolTask,
  type Extension,
  type Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import type { ToolAuthority, ToolRegistry } from "../tools.js";
import { evaluateSensitiveOperation, type ApprovalEvaluation } from "./policy.js";
import type { ApprovalService } from "./service.js";

export const ApprovalDecisionSignal = defineSignal({
  name: "aster.approvals.decision",
  version: 1,
  schema: obj({
    allowed: bool(),
    approvalId: str(),
    reason: opt(str()),
  }),
});

export type DurableApprovalGateOptions = {
  readonly approvals: ApprovalService;
  readonly registry: Pick<ToolRegistry, "lookup">;
  readonly authority?: ToolAuthority;
  readonly resolveWriteBoundary: (conversationId: string) => string;
  readonly unattendedDenialReason?: (
    conversationId: string,
    evaluation: Extract<ApprovalEvaluation, { readonly sensitive: true }>,
  ) => string | undefined;
  readonly log?: (line: string) => void;
};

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

export function approvalSignalKey(toolName: string, args: unknown): string {
  const digest = createHash("sha256")
    .update(JSON.stringify({ tool: toolName, args: canonicalValue(args) }))
    .digest("hex");
  return `apr_${digest.slice(0, 24)}`;
}

const ABORTED_DIAGNOSTIC_CODES = new Set(["aborted", "abandoned", "interrupted", "restart_limit"]);

export function createDurableApprovalGateExtension(options: DurableApprovalGateOptions): Extension {
  const authority = options.authority ?? "owner";
  const log = options.log ?? ((line: string) => console.error(line));

  return defineExtension({
    name: "approvals-gate",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, ctx) => {
          const record = options.registry.lookup(call.name);
          if (record === undefined || record.state !== "available") return undefined;
          if (authority !== "owner" && record.authz !== "read") return undefined;

          const conversationId = String(api.conversationId);
          const boundary = options.resolveWriteBoundary(conversationId);
          const evaluation = evaluateSensitiveOperation(call.name, call.arguments, record, {
            workspace: boundary,
            cwd: boundary,
            caller: { kind: "main", conversationId },
            workspaceWriteAllowed: true,
          });
          if (!evaluation.sensitive) return undefined;

          if (options.approvals.isCategoryAllowed(conversationId, evaluation.categoryKey)) {
            return undefined;
          }

          const unattendedReason = options.unattendedDenialReason?.(conversationId, evaluation);
          if (unattendedReason !== undefined) {
            return { block: unattendedReason };
          }

          const signalKey = approvalSignalKey(call.name, call.arguments);
          const state = await api.readSignal(ApprovalDecisionSignal, signalKey, ctx);
          if (state?.kind === "value") {
            if (state.value.allowed) return undefined;
            return {
              block: state.value.reason ?? "Owner 拒绝了该敏感操作，请改用安全方案或向 Owner 说明。",
            };
          }
          if (state?.kind === "expired") {
            options.approvals.settleDurableByTask(Number(api.taskId), "expired", "Approval request timed out");
            return { block: "审批请求已超时，操作已自动拒绝" };
          }

          const approvalId = await api.memo(
            `aster.approval.id.${signalKey}`,
            `apr_${randomBytes(12).toString("hex")}`,
            ctx,
          );
          const until = await api.memo(
            `aster.approval.until.${signalKey}`,
            api.now() + options.approvals.timeoutMs,
            ctx,
          );
          if (api.now() >= until) {
            options.approvals.settleDurableByTask(Number(api.taskId), "expired", "Approval request timed out");
            return { block: "审批请求已超时，操作已自动拒绝" };
          }

          const registered = options.approvals.registerDurablePending({
            id: approvalId,
            taskId: Number(api.taskId),
            signalKey,
            runScopeId: conversationId,
            caller: { kind: "main", conversationId },
            toolName: call.name,
            args: call.arguments,
            evaluation,
            expiresAtMs: until,
          });
          if (registered.state === "resolved") {
            if (registered.allowed) return undefined;
            return {
              block: registered.reason ?? "Owner 拒绝了该敏感操作，请改用安全方案或向 Owner 说明。",
            };
          }

          return {
            sleep: {
              signals: [ApprovalDecisionSignal.key(signalKey)],
              until,
            },
          };
        },
        afterTool: (_call, result, api) => {
          const aborted = result.diagnostics?.some((d) => d.code !== undefined && ABORTED_DIAGNOSTIC_CODES.has(d.code)) === true;
          if (aborted) {
            try {
              options.approvals.settleDurableByTask(
                Number(api.taskId),
                "aborted",
                "Execution aborted before approval",
              );
            } catch (error) {
              log(`Durable approval cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          return undefined;
        },
      }),
    ],
  });
}

export async function bindDurableApprovals(
  approvals: ApprovalService,
  harness: Harness,
  context: Context,
): Promise<void> {
  await approvals.attachDurableDeliverer(
    async (taskId, signalKey, payload) => {
      await harness.signal(taskId as TaskId, ApprovalDecisionSignal, signalKey, payload, context);
      harness.resume();
    },
    async (taskId) => {
      const task = await harness.getTask(taskId as TaskId, context);
      return task !== undefined && task.state.status !== "terminal";
    },
  );
}
