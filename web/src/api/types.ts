import type { components } from "./schema";
import type { UploadedAttachment } from "./uploads";

export type { UploadedAttachment };

export type HostMessageSource = "reminder" | "watch" | "routine";

/**
 * 历史/SSE 消息。
 * `clientMessageId` / `hostSource` / `attachments` 是契约可选字段：旧服务端不返回，客户端按缺失处理，
 * 合并 live/history 与本地乐观消息去重时都要兼容。
 */
export type UiMessage = components["schemas"]["UiMessage"] & {
  hostSource?: HostMessageSource | null;
  attachments?: UploadedAttachment[];
};
export type MessageRole = NonNullable<UiMessage["role"]>;
export type MessageStatus = NonNullable<UiMessage["status"]>;
export type MessagePage = components["schemas"]["MessagePage"];
export type ModelsResponse = components["schemas"]["ModelsResponse"];
export type ModelSelectResponse = components["schemas"]["SelectModelResponse"];
export type ModelKind = components["schemas"]["ModelSelectionKind"];
export type ModelRef = components["schemas"]["ModelEntry"];
export type MessageModel = components["schemas"]["MessageModel"];
export type CurrentModel = components["schemas"]["CurrentModel"];
export type SelectableModel = components["schemas"]["SelectableModel"];
export type LoginResponse = components["schemas"]["LoginResponse"];
export type MeResponse = components["schemas"]["MeResponse"];
export type HealthResponse = { ok: true; version: string };
/** 错误响应体里的 `error` 对象（契约 ErrorResponse）。 */
export type ErrorBody = components["schemas"]["ErrorResponse"]["error"];

/** request.done 事件里的模型使用信息。 */
export type ModelUsage = components["schemas"]["ModelUsage"];

/** POST /api/v1/requests/{requestId}/steer 的 202 响应。 */
export type SteerResponse = components["schemas"]["SteerResponse"];

/** GET /api/v1/queue 的一条 queued 请求（FIFO）。 */
export type QueuedRequest = components["schemas"]["QueuedRequest"] & {
  attachments?: UploadedAttachment[];
};

/** GET /api/v1/queue 的响应。 */
export type QueueResponse = components["schemas"]["QueueResponse"];

/** POST /api/v1/requests/{requestId}/promote 的 202 响应。 */
export type PromoteResponse = components["schemas"]["PromoteResponse"];

export const EMPTY_MODEL_KIND_LABEL: Record<ModelKind, string> = {
  primary: "主模型",
  manual: "手动指定",
  auto: "自动降级",
};
