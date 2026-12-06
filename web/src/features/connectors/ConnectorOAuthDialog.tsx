import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, Copy, KeyRound } from "lucide-react";
import {
  completeConnectorOAuthUrl,
  connectorErrorText,
  connectorsQueryKey,
  getConnectorOAuthConfig,
  putConnectorOAuthConfig,
  type Connector,
  type ConnectorId,
} from "@/api/connectors";
import { toApiError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { playCue } from "@/lib/sound";
import { useConnectionStore } from "@/store/connection";
import { connectorMeta } from "./catalog";
import { useConnectConnector, useDisconnectConnector } from "./use-connectors";

function CopyableUrl({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-1.5">
      <code className="min-w-0 flex-1 truncate rounded-lg border border-border bg-shell px-2.5 py-2 font-mono text-[11px] text-text-secondary">
        {value}
      </code>
      <button
        type="button"
        aria-label="复制回调 URL"
        className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-text-muted transition-colors hover:bg-selected hover:text-foreground"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch {
            toast.error("复制失败，请手动选择复制");
          }
        }}
      >
        {copied ? <Check className="size-3.5 text-online" /> : <Copy className="size-3.5" />}
      </button>
    </div>
  );
}

export function ConnectorOAuthDialog({
  connector,
  open,
  onOpenChange,
}: {
  connector: Connector | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const baseUrl = useConnectionStore((state) => state.baseUrl);
  const queryClient = useQueryClient();
  const connectMutation = useConnectConnector();
  const disconnectMutation = useDisconnectConnector();

  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [manualUrl, setManualUrl] = useState("");
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const id = connector?.id ?? null;
  const meta = id ? connectorMeta(id) : null;

  const configQuery = useQuery({
    queryKey: ["connector-oauth-config", baseUrl, id],
    queryFn: () => getConnectorOAuthConfig(id as ConnectorId),
    enabled: open && id !== null,
    staleTime: 10_000,
    retry: 1,
  });

  useEffect(() => {
    if (!open) return;
    setClientId("");
    setClientSecret("");
    setManualUrl("");
    setShowManualFallback(false);
  }, [open, id]);

  if (!connector || !meta) return null;

  const config = configQuery.data ?? null;
  const callbackUrl = config?.callbackUrl ?? "";
  const connected = connector.status === "connected";

  const handleSaveAndAuthorize = async () => {
    if (saving || connectMutation.isPending) return;
    setSaving(true);
    try {
      const trimmedId = clientId.trim();
      const trimmedSecret = clientSecret.trim();
      if (trimmedId !== "") {
        const saved = await putConnectorOAuthConfig(connector.id, {
          clientId: trimmedId,
          ...(trimmedSecret !== "" ? { clientSecret: trimmedSecret } : {}),
        });
        void configQuery.refetch();
        toast.success(`${meta.name} OAuth 应用已保存`, {
          description: `回调地址 ${saved.callbackUrl}`,
        });
      } else if (!config?.configured) {
        toast.error("请先填写 Client ID", {
          description: "或在环境变量中配置该应用的凭据",
        });
        return;
      }
      connectMutation.mutate(connector.id);
      onOpenChange(false);
    } catch (error) {
      playCue("error");
      toast.error(connectorErrorText(toApiError(error).code, toApiError(error).message));
    } finally {
      setSaving(false);
    }
  };

  const handleCompleteManual = async () => {
    const url = manualUrl.trim();
    if (url === "" || submitting) return;
    setSubmitting(true);
    try {
      await completeConnectorOAuthUrl(connector.id, url);
      playCue("success");
      toast.success(`${meta.name} 授权完成`, {
        description: connector.account ? "" : "连接状态已更新",
      });
      void queryClient.invalidateQueries({ queryKey: connectorsQueryKey(baseUrl) });
      onOpenChange(false);
    } catch (error) {
      playCue("error");
      const apiError = toApiError(error);
      toast.error(connectorErrorText(apiError.code, apiError.message));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDisconnect = () => {
    if (disconnectMutation.isPending) return;
    disconnectMutation.mutate(connector.id, {
      onSuccess: () => onOpenChange(false),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle className="flex items-center gap-2.5 text-sm font-semibold">
          <span className="flex size-8 items-center justify-center rounded-xl border border-border bg-white p-1.5">
            <img src={meta.icon} alt="" className="size-full object-contain" aria-hidden />
          </span>
          {meta.name}
        </DialogTitle>
        <DialogDescription className="sr-only">
          配置 {meta.name} 的 OAuth 应用凭据并完成授权
        </DialogDescription>

        <div className="mt-4 space-y-3.5">
          {connected && connector.account && (
            <div className="flex items-center justify-between rounded-xl border border-online/40 bg-online/10 px-3 py-2.5">
              <div className="min-w-0">
                <p className="truncate text-xs font-medium text-foreground">
                  {connector.account.label}
                </p>
                <p className="text-[11px] text-text-muted">已连接</p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 shrink-0 rounded-full px-3 text-xs text-destructive hover:text-destructive"
                disabled={disconnectMutation.isPending}
                onClick={handleDisconnect}
              >
                断开
              </Button>
            </div>
          )}

          <div>
            <span className="mb-1 block text-xs font-medium text-text-secondary">
              回调地址（唯一，填到平台应用后台）
            </span>
            {callbackUrl !== "" ? (
              <CopyableUrl value={callbackUrl} />
            ) : (
              <div className="h-8 animate-pulse rounded-lg bg-shell" />
            )}
            <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
              按当前部署服务器地址自动生成，所有连接器共用这一个回调地址；Client ID 与 Client Secret 请在对应平台开发者后台创建应用后填写。
            </p>
          </div>

          <div>
            <span className="mb-1 block text-xs font-medium text-text-secondary">
              Client ID
            </span>
            <Input
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
              placeholder={config?.clientId ?? "OAuth 应用的 Client ID"}
              className="h-9 font-mono text-xs"
              autoComplete="off"
            />
          </div>

          <div>
            <span className="mb-1 block text-xs font-medium text-text-secondary">
              Client Secret
            </span>
            <Input
              value={clientSecret}
              onChange={(event) => setClientSecret(event.target.value)}
              placeholder={
                config?.hasClientSecret ? "已保存（留空保持不变）" : "OAuth 应用的 Client Secret"
              }
              type="password"
              className="h-9 font-mono text-xs"
              autoComplete="new-password"
            />
          </div>

          <Button
            type="button"
            className="h-9 w-full rounded-full text-xs"
            disabled={saving || connectMutation.isPending || configQuery.isPending}
            onClick={() => void handleSaveAndAuthorize()}
          >
            <KeyRound className="size-3.5" />
            {saving || connectMutation.isPending ? "处理中…" : "保存并前往授权"}
          </Button>

          <div className="border-t border-hairline pt-2.5">
            <button
              type="button"
              className="text-[11px] text-text-muted transition-colors hover:text-foreground"
              onClick={() => setShowManualFallback((prev) => !prev)}
            >
              {showManualFallback ? "收起手动完成授权" : "授权后未自动返回？展开粘贴浏览器地址"}
            </button>
            {showManualFallback && (
              <div className="mt-2 flex items-center gap-1.5">
                <Input
                  value={manualUrl}
                  onChange={(event) => setManualUrl(event.target.value)}
                  placeholder="粘贴授权跳转后的完整地址（含 code 与 state）"
                  className="h-9 flex-1 font-mono text-xs"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-9 shrink-0 rounded-full px-3.5 text-xs"
                  disabled={manualUrl.trim() === "" || submitting}
                  onClick={() => void handleCompleteManual()}
                >
                  {submitting ? "提交中…" : "提交"}
                </Button>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
