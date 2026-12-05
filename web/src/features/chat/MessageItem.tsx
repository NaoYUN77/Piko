import { memo } from "react";
import { Bell, CalendarClock, Clock3, FileText, Radar, RotateCcw, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { errorText } from "@/api/errors";
import { formatFileSize, resolveUploadUrl } from "@/api/uploads";
import { cn } from "@/lib/utils";
import { formatTime } from "@/lib/time";
import { DegradedNotice } from "@/features/models/DegradedNotice";
import { CaptureActions } from "./CaptureActions";
import { Markdown } from "./Markdown";
import { ToolCallGroupCapsule, type ToolCallEntry } from "./ToolRow";
import type { DisplayMessage } from "./use-display-messages";

function ErrorLine({
  code,
  message,
  onRetry,
}: {
  code: string | null;
  message: string | null;
  onRetry?: () => void;
}) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center justify-end gap-2 text-xs">
      <span className="inline-flex items-center gap-1 rounded-full border border-destructive/30 bg-destructive/10 px-2.5 py-1 text-destructive">
        {errorText(code, message)}
      </span>
      {onRetry && (
        <Button variant="ghost" size="sm" className="h-8 rounded-full px-2.5 text-xs" onClick={onRetry}>
          <RotateCcw className="size-3" />
          重试
        </Button>
      )}
    </div>
  );
}

function toToolCallEntries(messages: DisplayMessage[]): ToolCallEntry[] {
  const entries: ToolCallEntry[] = [];
  for (const toolMessage of messages) {
    if (!toolMessage.tool) continue;
    const tool = toolMessage.tool as {
      name: string;
      status: "done" | "failed";
      args?: unknown;
      input?: unknown;
      result?: unknown;
      output?: unknown;
    };
    entries.push({
      id: toolMessage.id,
      name: tool.name,
      status: tool.status,
      args: tool.args ?? tool.input,
      result: tool.result ?? tool.output,
    });
  }
  return entries;
}

// memo 化后流式 token 只触发新增的 LiveStreamSlot 重渲，历史消息行不再重复
// 走 Markdown 解析。message / trailingTools / onRetry 均由上层 memo 保持引用稳定。
export const MessageItem = memo(function MessageItem({
  message,
  onRetry,
  trailingTools,
  promptText,
}: {
  message: DisplayMessage;
  onRetry: (message: DisplayMessage) => void;
  /** 归属本轮回复的工具调用记录，统一收起为单个可展开胶囊展示在回复卡片下方。 */
  trailingTools?: DisplayMessage[];
  /** 就近上溯的用户输入，仅助手回复用于评测捕获。 */
  promptText?: string;
}) {
  // 独立的工具消息组（例如工具已返回但尚无紧随的文本回复时）也收起为单个可展开胶囊。
  if (message.tool) {
    const standaloneGroup =
      trailingTools && trailingTools.length > 0 ? trailingTools : [message];
    return <ToolCallGroupCapsule tools={toToolCallEntries(standaloneGroup)} />;
  }

  if (message.role === "system") {
    if (message.text.trim() === "") return null;
    const sourceMeta =
      message.hostSource === "routine"
        ? { label: "定时任务", Icon: CalendarClock }
        : message.hostSource === "watch"
          ? { label: "监控动态", Icon: Radar }
          : { label: "自动提醒", Icon: Bell };
    const SourceIcon = sourceMeta.Icon;
    return (
      <div className="min-w-0 animate-fade-up">
        <div className="min-w-0 overflow-hidden rounded-2xl border border-hairline bg-system-card px-4 py-3 text-foreground">
          <div className="mb-2 flex items-center gap-1.5">
            <Badge
              variant="outline"
              className="gap-1 rounded-full border-border bg-shell px-2 py-0.5 text-[11px] font-medium text-text-secondary"
            >
              <SourceIcon className="size-3" />
              {sourceMeta.label}
            </Badge>
          </div>
          <Markdown text={message.text} />
        </div>
        {message.createdAt > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 px-1 text-[11px] text-text-muted">
            <span className="font-mono tabular-nums">{formatTime(message.createdAt)}</span>
          </div>
        )}
      </div>
    );
  }

  if (message.role === "user") {
    const pending = message.status === "sending" || message.status === "queued";
    const attachments = message.attachments ?? [];
    const hasText = message.text.trim() !== "";
    return (
      <div className="flex flex-col items-end gap-1.5 animate-fade-up">
        {attachments.length > 0 && (
          <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5 sm:max-w-[74%]">
            {attachments.map((att) =>
              att.kind === "image" ? (
                <a
                  key={att.id}
                  href={resolveUploadUrl(att.url)}
                  target="_blank"
                  rel="noreferrer"
                  className="block overflow-hidden rounded-2xl border border-hairline bg-card transition-opacity hover:opacity-90"
                  title={`${att.name} (${formatFileSize(att.bytes)})`}
                >
                  <img
                    src={resolveUploadUrl(att.url)}
                    alt={att.name}
                    loading="lazy"
                    className="max-h-48 max-w-[220px] object-cover"
                  />
                </a>
              ) : (
                <a
                  key={att.id}
                  href={resolveUploadUrl(att.url)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex max-w-full items-center gap-1.5 rounded-xl border border-hairline bg-card px-2.5 py-1.5 text-xs text-foreground transition-colors hover:bg-selected"
                >
                  <FileText className="size-3.5 shrink-0 text-text-secondary" />
                  <span className="truncate font-medium">{att.name}</span>
                  <span className="shrink-0 text-[10px] text-text-muted">
                    {formatFileSize(att.bytes)}
                  </span>
                </a>
              ),
            )}
          </div>
        )}
        {hasText && (
          <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-[20px] border border-hairline bg-bubble-user px-4 py-2.5 text-[14.5px] leading-[1.68] text-bubble-user-foreground sm:max-w-[74%]">
            {message.text}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-1.5 pr-1 text-[11px] text-text-muted">
          {message.steer && (
            <span className="rounded-full border border-border bg-chip px-1.5 py-0.5 font-medium text-foreground">
              插话 · 本轮
            </span>
          )}
          {message.status === "sending" && (
            <span className="inline-flex items-center gap-1">
              <Spinner className="size-3" /> 发送中
            </span>
          )}
          {message.status === "queued" && (
            <span className="inline-flex items-center gap-1">
              <Clock3 className="size-3" /> 排队中
            </span>
          )}
          {message.status === "aborted" && <span>已停止</span>}
          <span className="font-mono tabular-nums">{formatTime(message.createdAt)}</span>
        </div>
        {message.status === "failed" && (
          <ErrorLine
            code={message.errorCode}
            message={message.errorMessage}
            onRetry={
              pending || message.errorCode === "TEXT_TOO_LONG"
                ? undefined
                : () => onRetry(message)
            }
          />
        )}
      </div>
    );
  }

  const usage = message.usage;
  const modelLabel = message.model?.label ?? message.model?.id;
  const showAutoBadge = usage?.kind === "auto" && !usage.degraded;
  const tools = trailingTools ?? [];

  return (
    <div className="min-w-0 animate-fade-up">
      {/* 去掉每条回复左侧重复头像，使用柔和暗/浅哑光圆角卡片 */}
      <div className="min-w-0 overflow-hidden rounded-2xl border border-hairline bg-system-card px-4 py-3 text-foreground">
        {usage && <DegradedNotice usage={usage} />}
        {message.text.trim() !== "" ? (
          <Markdown text={message.text} />
        ) : (
          <p className="text-sm text-text-secondary">（无文本内容）</p>
        )}

        {message.status === "failed" && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <span>{errorText(message.errorCode, message.errorMessage)}</span>
          </div>
        )}
        {message.status === "aborted" && (
          <div className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-border bg-shell px-2.5 py-0.5 text-xs text-text-muted">
            <Square className="size-3" />
            已停止
          </div>
        )}
      </div>

      {/* 回复底部元信息 + 单个可展开工具调用胶囊（统一置于回复下方） */}
      <div className="mt-1.5 flex flex-col items-start gap-1.5 px-1 text-[11px] text-text-muted">
        <div className="flex flex-wrap items-center gap-1.5 py-0.5">
          {showAutoBadge && <Badge variant="auto">自动降级</Badge>}
          {modelLabel && (
            <span
              className="max-w-[16rem] truncate font-mono"
              title={message.model?.id ?? modelLabel}
            >
              {modelLabel}
            </span>
          )}
          {modelLabel && <span className="text-border">·</span>}
          <span className="font-mono tabular-nums">{formatTime(message.createdAt)}</span>
          {message.status === "complete" && (
            <CaptureActions message={message} promptText={promptText} />
          )}
        </div>

        {tools.length > 0 && (
          <ToolCallGroupCapsule tools={toToolCallEntries(tools)} />
        )}
      </div>
    </div>
  );
});

export function TypingIndicator({ modelLabel }: { modelLabel?: string }) {
  return (
    <div className="flex items-center gap-2.5 animate-fade-up">
      <div className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3.5 py-2">
        <span className="flex items-center gap-1">
          {[0, 1, 2].map((index) => (
            <span
              key={index}
              className={cn("size-1.5 rounded-full bg-foreground/80 typing-dot")}
              style={{ animationDelay: `${index * 0.14}s` }}
            />
          ))}
        </span>
        <span className="text-xs font-medium text-text-secondary">Piko 正在思考</span>
      </div>
      {modelLabel && (
        <span className="max-w-[12rem] truncate font-mono text-[11px] text-text-muted">
          {modelLabel}
        </span>
      )}
    </div>
  );
}
