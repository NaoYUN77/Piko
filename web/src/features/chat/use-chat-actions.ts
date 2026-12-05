import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { abortRequest, getQueue, promoteRequest, sendMessage, steerRequest } from "@/api/client";
import { errorText, toApiError, userFacingMessage } from "@/api/errors";
import type { QueuedRequest, UploadedAttachment } from "@/api/types";
import type { DisplayMessage } from "./use-display-messages";
import { useChatStore, type OutgoingStatus } from "@/store/chat";

/** 运行中发送：默认排队；显式选择时才插入当前 run。 */
export type SendMode = "queue" | "steer";

export function useSendMessage() {
  const addOutgoing = useChatStore((state) => state.addOutgoing);
  const updateOutgoing = useChatStore((state) => state.updateOutgoing);

  return useCallback(
    async (
      text: string,
      mode: SendMode = "queue",
      attachments?: UploadedAttachment[],
    ): Promise<boolean> => {
      const trimmed = text.trim();
      const attached = attachments && attachments.length > 0 ? attachments : undefined;
      if (trimmed === "" && !attached) return false;
      const attachmentIds = attached?.map((item) => item.id);

      const state = useChatStore.getState();
      const steerTarget =
        mode === "steer" && state.activeStatus === "running"
          ? state.activeRequestId
          : null;
      const clientMessageId = addOutgoing(trimmed, steerTarget !== null, attached);

      if (steerTarget) {
        try {
          const result = await steerRequest(steerTarget, {
            clientMessageId,
            text: trimmed,
            ...(attachmentIds ? { attachmentIds } : {}),
          });
          // 插话加入当前 run：requestId 使用 steerId，但不占用 activeRequestId，
          // 原请求的 request.done / request.failed 仍然负责收尾。
          updateOutgoing(clientMessageId, {
            requestId: result.steerId,
            status: "done",
            steer: true,
          });
          return true;
        } catch (error) {
          const apiError = toApiError(error);
          // 409 表示检查与提交之间请求已结束，且服务端没有写入；同 id 回退成普通发送。
          if (
            apiError.code !== "NO_ACTIVE_REQUEST" &&
            apiError.code !== "REQUEST_NOT_ACTIVE"
          ) {
            updateOutgoing(clientMessageId, {
              status: "failed",
              errorCode: apiError.code,
              errorMessage: apiError.message,
            });
            toast.error(errorText(apiError.code, apiError.message));
            return false;
          }
          if (apiError.code === "NO_ACTIVE_REQUEST") {
            const current = useChatStore.getState();
            if (current.activeRequestId === steerTarget) {
              current.setActive(null, null, null);
            }
          }
          // 回退后这是一条普通消息，不再显示插话标记。
          updateOutgoing(clientMessageId, { steer: false });
        }
      }

      try {
        const result = await sendMessage({
          clientMessageId,
          text: trimmed,
          ...(attachmentIds ? { attachmentIds } : {}),
        });
        // SSE queued/running 与 POST 响应几乎同刻到达，事件可能先落地；
        // 此时不能无条件把状态写回 queued，否则会一直显示“排队中”直到 done。
        const current = useChatStore.getState();
        const local = current.outgoing.find(
          (item) => item.clientMessageId === clientMessageId,
        );
        let status: OutgoingStatus = "queued";
        if (
          local?.status === "done" ||
          local?.status === "failed" ||
          local?.status === "aborted"
        ) {
          status = local.status;
        } else if (
          local?.status === "running" ||
          (current.activeRequestId === result.requestId &&
            current.activeStatus === "running")
        ) {
          status = "running";
        }

        updateOutgoing(clientMessageId, {
          requestId: result.requestId,
          status,
        });
        // 已经 done/failed/aborted 的请求不能因为晚到的 POST 响应被重新激活。
        if (
          !current.activeRequestId &&
          (status === "queued" || status === "running")
        ) {
          current.setActive(result.requestId, status, clientMessageId);
        }
        if (status === "queued") {
          // 本端先乐观入队；queue.changed 到达后会整体替换并去重。
          const item: QueuedRequest = {
            requestId: result.requestId,
            clientMessageId,
            text: trimmed,
            createdAt: local?.createdAt ?? Date.now(),
            ...(attached ? { attachments: attached } : {}),
          };
          current.setQueue([
            ...current.queue.filter(
              (queued) =>
                queued.requestId !== item.requestId &&
                queued.clientMessageId !== item.clientMessageId,
            ),
            item,
          ]);
        }
        return true;
      } catch (error) {
        const apiError = toApiError(error);
        updateOutgoing(clientMessageId, {
          status: "failed",
          errorCode: apiError.code,
          errorMessage: apiError.message,
        });
        toast.error(errorText(apiError.code, apiError.message));
        return false;
      }
    },
    [addOutgoing, updateOutgoing],
  );
}

export function useStopRequest() {
  const activeRequestId = useChatStore((state) => state.activeRequestId);

  return useCallback(async () => {
    if (!activeRequestId) return;
    try {
      await abortRequest(activeRequestId);
      toast.success("已停止");
    } catch (error) {
      toast.error(userFacingMessage(error));
    }
  }, [activeRequestId]);
}

export function useQueueActions() {
  const queryClient = useQueryClient();

  const refresh = useCallback(async () => {
    try {
      const { items } = await getQueue();
      useChatStore.getState().setQueueFromServer(items);
    } catch {
      // 队列接口失败时仍刷新历史；下一次 queue.changed 会纠正队列。
    }
    await queryClient.invalidateQueries({ queryKey: ["messages"] });
  }, [queryClient]);

  const promote = useCallback(
    async (item: QueuedRequest) => {
      useChatStore.getState().markPromoting(item.requestId);
      try {
        const result = await promoteRequest(item.requestId);
        const state = useChatStore.getState();
        state.removeQueued(item.requestId);
        if (result.mode === "steered") {
          // 该条从队列转为本轮插话；本端 outgoing 同步标记，历史刷新后按
          // requestId 去重，不会多出第二条气泡。
          state.updateOutgoing(item.clientMessageId, {
            requestId: result.steerId ?? `steer:${item.clientMessageId}`,
            steer: true,
            status: "done",
          });
          toast.success("已插入本轮");
        } else {
          // 没有运行中的回复：服务端直接开始执行，按普通发送成功处理。
          state.updateOutgoing(item.clientMessageId, {
            requestId: result.requestId,
            status: "running",
            steer: false,
          });
          state.setActive(result.requestId, "running", item.clientMessageId);
          toast.success("已开始执行");
        }
      } catch (error) {
        const apiError = toApiError(error);
        const state = useChatStore.getState();
        if (apiError.code === "QUEUE_ITEM_NOT_QUEUED") {
          // 已被其他端领取/插入/取消：重拉队列与历史，以服务端为准。
          state.clearPromoting(item.requestId);
          await refresh();

          const requestStatus = apiError.requestStatus;
          const latest = useChatStore.getState();
          if (requestStatus === "running") {
            latest.updateOutgoing(item.clientMessageId, {
              requestId: item.requestId,
              status: "running",
              steer: false,
            });
            latest.setActive(item.requestId, "running", item.clientMessageId);
          } else if (requestStatus === "done" || requestStatus === "failed") {
            latest.updateOutgoing(item.clientMessageId, {
              requestId: item.requestId,
              status: requestStatus,
              steer: false,
            });
          } else if (requestStatus === "aborted") {
            latest.removeOutgoing(item.clientMessageId);
          }

          toast.info(
            requestStatus === "running"
              ? "该消息已开始执行"
              : requestStatus === "done" || requestStatus === "failed"
                ? "该消息已结束"
                : requestStatus === "aborted"
                  ? "该消息已取消"
                  : "队列已更新",
          );
          return;
        }
        state.clearPromoting(item.requestId);
        toast.error(errorText(apiError.code, apiError.message));
      }
    },
    [refresh],
  );

  const cancel = useCallback(
    async (item: QueuedRequest) => {
      try {
        await abortRequest(item.requestId);
        const state = useChatStore.getState();
        state.removeQueued(item.requestId);
        state.removeOutgoing(item.clientMessageId);
        toast.success("已取消排队");
      } catch (error) {
        const apiError = toApiError(error);
        if (
          apiError.code === "REQUEST_NOT_ACTIVE" ||
          apiError.code === "REQUEST_NOT_FOUND"
        ) {
          await refresh();
          toast.info("该消息已开始或已结束");
          return;
        }
        toast.error(errorText(apiError.code, apiError.message));
      }
    },
    [refresh],
  );

  return { promote, cancel, refresh };
}

export function useRetryMessage() {
  const removeOutgoing = useChatStore((state) => state.removeOutgoing);
  const send = useSendMessage();

  return useCallback(
    async (message: DisplayMessage) => {
      if (message.outgoing) {
        removeOutgoing(message.outgoing.clientMessageId);
      }
      // 重试使用新的 clientMessageId，避免与失败请求混淆。
      await send(message.text, "queue", message.attachments);
    },
    [removeOutgoing, send],
  );
}
