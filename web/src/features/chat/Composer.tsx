import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ArrowUp, FileText, Paperclip, Square, X } from "lucide-react";
import { toast } from "sonner";
import { userFacingMessage } from "@/api/errors";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FILE_UPLOAD_BYTES,
  MAX_IMAGE_UPLOAD_BYTES,
  formatFileSize,
  uploadFile,
  type UploadedAttachment,
} from "@/api/uploads";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { isCapacitor } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { COMPOSER_PLACEHOLDER, chatColumnClass } from "./chat-layout";
import type { SendMode } from "./use-chat-actions";

const MAX_CHARS = 32_000;
const MULTIMODAL_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

type PendingAttachment = {
  localId: string;
  name: string;
  size: number;
  kind: "image" | "file";
  previewUrl?: string;
  status: "uploading" | "ready" | "error";
  uploaded?: UploadedAttachment;
  error?: string;
};

let nextAttachmentSeq = 1;

/**
 * 桌面键鼠环境发送后保持输入框聚焦便于连发；
 * 手机端/触控端（Capacitor 原生壳、coarse pointer 或窄屏 <768px）发送后不得重新聚焦，
 * 避免软键盘在发出消息后再次弹出遮挡对话。
 */
export function shouldRefocusAfterSend(): boolean {
  if (typeof window === "undefined") return true;
  if (isCapacitor()) return false;
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  ) {
    return false;
  }
  return window.innerWidth >= 768;
}

type ComposerProps = {
  onSend: (
    text: string,
    mode: SendMode,
    attachments?: UploadedAttachment[],
  ) => Promise<boolean>;
  onStop: () => void;
  activeStatus: "queued" | "running" | null;
  /** 输入框左下角插槽（例如内嵌模型选择器），保持 Composer 单测可独立渲染。 */
  leftSlot?: ReactNode;
  inspectorOpen?: boolean;
};

/** Enter = 排队，Ctrl/⌘+Enter = 立即插入，Shift+Enter = 换行。 */
export function sendModeForKey(event: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}): SendMode | null {
  if (event.key !== "Enter" || event.shiftKey) return null;
  return event.ctrlKey || event.metaKey ? "steer" : "queue";
}

export function ComposerActions({
  activeStatus,
  hasText,
  disabled,
  onStop,
  onSend,
}: {
  activeStatus: "queued" | "running" | null;
  hasText: boolean;
  disabled: boolean;
  onStop: () => void;
  onSend: (mode: SendMode) => void;
}) {
  const running = activeStatus === "running";
  const showRunningSend = running && hasText;
  const showSingleSend = activeStatus !== "running";

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {activeStatus !== null && (
        <Button
          type="button"
          size="icon"
          variant="secondary"
          className="size-8 shrink-0 rounded-full border border-border bg-card text-foreground hover:bg-selected sm:size-7"
          onClick={onStop}
          aria-label="停止回复"
          title="停止"
        >
          <Square className="size-3 fill-current" />
        </Button>
      )}
      {showRunningSend && (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 shrink-0 rounded-full border-border bg-card px-2.5 text-xs sm:h-7"
            disabled={disabled}
            onClick={() => onSend("queue")}
            aria-label="排队"
            title="排队发送（Enter）"
          >
            排队
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 shrink-0 rounded-full bg-primary px-2.5 text-xs text-primary-foreground sm:h-7"
            disabled={disabled}
            onClick={() => onSend("steer")}
            aria-label="立即插入"
            title="立即插入当前对话（Ctrl/⌘+Enter）"
          >
            立即插入
          </Button>
        </>
      )}
      {showSingleSend && (
        <Button
          type="button"
          size="icon"
          className="size-8 shrink-0 rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:bg-send-idle disabled:text-text-muted disabled:opacity-100 sm:size-7"
          disabled={disabled || !hasText}
          onClick={() => onSend("queue")}
          aria-label="发送"
          title="发送"
        >
          <ArrowUp className="size-3.5" />
        </Button>
      )}
    </div>
  );
}

function isImageFile(file: File): boolean {
  const type = file.type.toLowerCase();
  if (MULTIMODAL_IMAGE_TYPES.has(type)) return true;
  return /\.(png|jpe?g|webp|gif)$/i.test(file.name);
}

function revokePreview(url?: string): void {
  if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(url);
  }
}

export function Composer({ onSend, onStop, activeStatus, leftSlot, inspectorOpen = false }: ComposerProps) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [scrollable, setScrollable] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const dragDepthRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef<PendingAttachment[]>(attachments);
  attachmentsRef.current = attachments;

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    const next = Math.min(element.scrollHeight, 144);
    element.style.height = `${next}px`;
    setScrollable(element.scrollHeight > 144);
  }, [text]);

  useEffect(() => {
    return () => {
      for (const item of attachmentsRef.current) {
        revokePreview(item.previewUrl);
      }
    };
  }, []);

  const enqueueFiles = useCallback((files: File[]) => {
    if (files.length === 0) return;
    const currentCount = attachmentsRef.current.length;
    const available = MAX_ATTACHMENTS_PER_MESSAGE - currentCount;
    if (available <= 0) {
      toast.error(`单条消息最多附加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个文件`);
      return;
    }
    const accepted = files.slice(0, available);
    if (files.length > available) {
      toast.info(`已选取前 ${available} 个文件（单条消息上限 ${MAX_ATTACHMENTS_PER_MESSAGE} 个）`);
    }

    for (const file of accepted) {
      const kind: "image" | "file" = isImageFile(file) ? "image" : "file";
      const limit = kind === "image" ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES;
      if (file.size === 0) {
        toast.error(`文件「${file.name || "未命名"}」为空`);
        continue;
      }
      if (file.size > limit) {
        toast.error(
          `「${file.name || "文件"}」超过 ${Math.round(limit / (1024 * 1024))} MB 上限`,
        );
        continue;
      }
      const localId = `att_${Date.now()}_${nextAttachmentSeq++}`;
      const previewUrl =
        kind === "image" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
          ? URL.createObjectURL(file)
          : undefined;
      const displayName =
        file.name && file.name.trim() !== ""
          ? file.name.trim()
          : kind === "image"
            ? `粘贴图片.${file.type.split("/")[1] || "png"}`
            : "未命名文件";

      setAttachments((prev) => [
        ...prev,
        {
          localId,
          name: displayName,
          size: file.size,
          kind,
          previewUrl,
          status: "uploading",
        },
      ]);

      void uploadFile(file, displayName)
        .then((uploaded) => {
          setAttachments((prev) =>
            prev.map((item) =>
              item.localId === localId
                ? {
                    ...item,
                    name: uploaded.name,
                    kind: uploaded.kind,
                    size: uploaded.bytes,
                    status: "ready",
                    uploaded,
                  }
                : item,
            ),
          );
        })
        .catch((error: unknown) => {
          const message = userFacingMessage(error);
          toast.error(`上传失败：${message}`);
          setAttachments((prev) =>
            prev.map((item) =>
              item.localId === localId
                ? { ...item, status: "error", error: message }
                : item,
            ),
          );
        });
    }
  }, []);

  const removeAttachment = useCallback((localId: string) => {
    setAttachments((prev) => {
      const target = prev.find((item) => item.localId === localId);
      if (target) revokePreview(target.previewUrl);
      return prev.filter((item) => item.localId !== localId);
    });
  }, []);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    enqueueFiles(selected);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files: File[] = [];
    if (clipboard.items && clipboard.items.length > 0) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    } else if (clipboard.files && clipboard.files.length > 0) {
      files.push(...Array.from(clipboard.files));
    }
    if (files.length === 0) return;

    const hasPlainText = clipboard.getData("text/plain").trim() !== "";
    if (!hasPlainText) {
      event.preventDefault();
    }
    enqueueFiles(files);
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.files || event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    enqueueFiles(Array.from(event.dataTransfer.files));
  };

  const uploadingCount = attachments.filter((item) => item.status === "uploading").length;
  const readyAttachments = attachments
    .filter((item): item is PendingAttachment & { uploaded: UploadedAttachment } =>
      item.status === "ready" && item.uploaded !== undefined,
    )
    .map((item) => item.uploaded);
  const canSend = text.trim() !== "" || readyAttachments.length > 0;

  const submit = async (requestedMode: SendMode) => {
    if (pending || uploadingCount > 0) return;
    const value = text;
    const snapshot = attachments;
    const uploaded = snapshot
      .filter((item): item is PendingAttachment & { uploaded: UploadedAttachment } =>
        item.status === "ready" && item.uploaded !== undefined,
      )
      .map((item) => item.uploaded);
    if (value.trim() === "" && uploaded.length === 0) return;
    if (value.length > MAX_CHARS) {
      toast.error("消息太长，请缩短后重试");
      textareaRef.current?.focus();
      return;
    }

    const mode: SendMode =
      activeStatus === "running" ? requestedMode : "queue";
    const keepFocus = shouldRefocusAfterSend();

    setText("");
    setAttachments([]);
    if (!keepFocus) {
      textareaRef.current?.blur();
    }
    setPending(true);
    try {
      const ok = await onSend(
        value,
        mode,
        uploaded.length > 0 ? uploaded : undefined,
      );
      if (ok) {
        for (const item of snapshot) revokePreview(item.previewUrl);
      } else {
        setText((current) => (current === "" ? value : current));
        setAttachments((current) => (current.length === 0 ? snapshot : current));
        if (keepFocus) textareaRef.current?.focus();
      }
    } finally {
      setPending(false);
      if (keepFocus) {
        textareaRef.current?.focus();
      } else {
        textareaRef.current?.blur();
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    const mode = sendModeForKey(event);
    if (mode === null) return;
    event.preventDefault();
    void submit(mode);
  };

  const overLimit = text.length > MAX_CHARS;

  return (
    <div className="shrink-0 bg-stage safe-bottom">
      <div className={chatColumnClass(inspectorOpen, "composer")}>
        <div
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            "rounded-[24px] border bg-composer transition-colors focus-within:border-foreground/30",
            dragging ? "border-primary ring-2 ring-primary/20" : "border-border",
          )}
        >
          {attachments.length > 0 && (
            <div
              data-composer-attachments="true"
              className="flex flex-wrap items-center gap-2 px-3.5 pt-2.5"
            >
              {attachments.map((item) => (
                <div
                  key={item.localId}
                  className={cn(
                    "group relative flex items-center gap-2 rounded-xl border bg-card/80 text-xs transition-colors",
                    item.status === "error"
                      ? "border-destructive/50 text-destructive"
                      : "border-border text-foreground",
                    item.kind === "image" && item.previewUrl ? "p-1 pr-6" : "px-2.5 py-1.5 pr-7",
                  )}
                >
                  {item.kind === "image" && item.previewUrl ? (
                    <div className="relative size-11 shrink-0 overflow-hidden rounded-lg bg-shell">
                      <img
                        src={item.previewUrl}
                        alt={item.name}
                        className="size-full object-cover"
                      />
                      {item.status === "uploading" && (
                        <div className="absolute inset-0 flex items-center justify-center bg-background/60">
                          <Spinner className="size-3.5" />
                        </div>
                      )}
                    </div>
                  ) : (
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-shell text-text-secondary">
                      {item.status === "uploading" ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <FileText className="size-3.5" />
                      )}
                    </span>
                  )}
                  <div className="min-w-0 max-w-[140px]">
                    <p className="truncate font-medium leading-tight">{item.name}</p>
                    <p className="truncate text-[10px] text-text-muted">
                      {item.status === "uploading"
                        ? "上传中…"
                        : item.status === "error"
                          ? "上传失败"
                          : formatFileSize(item.size)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeAttachment(item.localId)}
                    aria-label={`移除附件 ${item.name}`}
                    className="absolute right-1 top-1 flex size-5 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-selected hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="px-4 pb-1 pt-2.5">
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              rows={1}
              placeholder={
                dragging
                  ? "松开即可上传图片或文件…"
                  : activeStatus === "running"
                    ? "补充或继续发消息…"
                    : COMPOSER_PLACEHOLDER
              }
              className={cn(
                "max-h-[min(8rem,22dvh)] min-h-[24px] w-full resize-none bg-transparent text-[14.5px] leading-relaxed text-foreground outline-none placeholder:text-text-muted",
                scrollable ? "overflow-y-auto" : "overflow-y-hidden",
              )}
              aria-label="消息输入框"
            />
          </div>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={handleFileChange}
            className="hidden"
            aria-hidden="true"
            tabIndex={-1}
          />

          <div className="flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-8 shrink-0 rounded-full text-text-secondary hover:bg-selected hover:text-foreground sm:size-7"
                disabled={pending || attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE}
                onClick={() => fileInputRef.current?.click()}
                aria-label="上传图片或文件"
                title="上传图片或文件（也支持直接粘贴截图或拖入文件）"
              >
                <Paperclip className="size-3.5" />
              </Button>
              <div className="min-w-0 flex-1">{leftSlot}</div>
            </div>
            <ComposerActions
              activeStatus={activeStatus}
              hasText={canSend}
              disabled={pending || overLimit || uploadingCount > 0}
              onStop={onStop}
              onSend={(mode) => void submit(mode)}
            />
          </div>
        </div>

        {(activeStatus !== null || text.length > 28_000) && (
          <div className="mt-1.5 flex items-center justify-between px-2 text-[11px] text-text-muted">
            <span>
              {activeStatus === "running"
                ? "正在回复，Enter 排队，Ctrl/⌘+Enter 立即插入"
                : activeStatus === "queued"
                  ? "排队中，等待当前回复结束"
                  : ""}
            </span>
            {text.length > 28_000 && (
              <span className={cn("font-mono", overLimit && "text-destructive")}>
                {text.length.toLocaleString()} / {MAX_CHARS.toLocaleString()}
              </span>
            )}
          </div>
        )}
        {overLimit && (
          <p className="mt-1 px-2 text-[11px] text-destructive" role="alert">
            消息太长：最多 {MAX_CHARS.toLocaleString()} 字符，请缩短后重试
          </p>
        )}
      </div>
    </div>
  );
}
