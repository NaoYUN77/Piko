import { useCallback, useEffect, useRef, useState } from "react";
import type RFB from "@novnc/novnc";
import { RefreshCw } from "lucide-react";
import { browserVncWsUrl } from "@/api/browser";
import { getApiConfig } from "@/api/client";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

export type BrowserVncViewportProps = {
  /** True allows direct mouse/keyboard/clipboard interaction; false locks canvas to view-only. */
  interactive: boolean;
  /** Allow TigerVNC dynamic desktop resize to match container (enable on desktop, disable on tiny phone screens). */
  resizeSession?: boolean;
  /** Optional ref callback exposing clipboardPaste(text) for toolbar paste button. */
  onReadyApi?: (api: { pasteText: (text: string) => void; focus: () => void } | null) => void;
  /** Optional fallback callback when VNC is unavailable. */
  onFallbackToScreencast?: () => void;
  className?: string;
};

type ConnState = "connecting" | "connected" | "reconnecting" | "error";

const MAX_AUTO_RETRIES = 4;

export function BrowserVncViewport({
  interactive,
  resizeSession = true,
  onReadyApi,
  onFallbackToScreencast,
  className,
}: BrowserVncViewportProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<RFB | null>(null);
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;

  const [connState, setConnState] = useState<ConnState>("connecting");
  const [errorDetail, setErrorDetail] = useState<string>("");
  const [attempt, setAttempt] = useState(0);

  const reconnect = useCallback(() => {
    setErrorDetail("");
    setConnState("connecting");
    setAttempt((n) => n + 1);
  }, []);

  // Update viewOnly live without tearing down the RFB connection.
  useEffect(() => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.viewOnly = !interactive;
    if (interactive) {
      rfb.focus();
    }
  }, [interactive]);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let disposed = false;
    let retryTimer: number | undefined;
    let autoRetries = 0;

    const connect = () => {
      if (disposed) return;
      container.innerHTML = "";
      const url = browserVncWsUrl(getApiConfig().baseUrl);
      setConnState(autoRetries > 0 ? "reconnecting" : "connecting");

      void import("@novnc/novnc")
        .then(({ default: RfbCtor }) => {
          if (disposed) return;
          let rfb: RFB;
          try {
            rfb = new RfbCtor(container, url, { wsProtocols: ["binary"], shared: true });
          } catch (err) {
            setConnState("error");
            setErrorDetail(err instanceof Error ? err.message : "VNC 初始化失败");
            return;
          }

          rfb.scaleViewport = true;
          rfb.resizeSession = resizeSession;
          rfb.clipViewport = false;
          rfb.dragViewport = false;
          rfb.showDotCursor = true;
          rfb.focusOnClick = true;
          rfb.qualityLevel = 8;
          rfb.compressionLevel = 2;
          rfb.background = "#0b0b0d";
          rfb.viewOnly = !interactiveRef.current;
          rfbRef.current = rfb;

          rfb.addEventListener("connect", () => {
            if (disposed) return;
            autoRetries = 0;
            setConnState("connected");
            setErrorDetail("");
            onReadyApi?.({
              pasteText: (text: string) => {
                rfbRef.current?.clipboardPasteFrom(text);
              },
              focus: () => {
                rfbRef.current?.focus();
              },
            });
            if (interactiveRef.current) {
              rfb.focus();
            }
          });

          rfb.addEventListener("clipboard", (event: Event) => {
            const detail = (event as CustomEvent<{ text?: string }>).detail;
            if (detail?.text && navigator.clipboard?.writeText) {
              void navigator.clipboard.writeText(detail.text).catch(() => undefined);
            }
          });

          rfb.addEventListener("disconnect", (event: Event) => {
            if (disposed) return;
            onReadyApi?.(null);
            const clean = Boolean((event as CustomEvent<{ clean?: boolean }>).detail?.clean);
            if (clean) {
              setConnState("error");
              setErrorDetail("VNC 会话已断开");
              return;
            }
            if (autoRetries < MAX_AUTO_RETRIES) {
              autoRetries += 1;
              setConnState("reconnecting");
              retryTimer = window.setTimeout(connect, 1200 * autoRetries);
            } else {
              setConnState("error");
              setErrorDetail("无法连接到云端 VNC（浏览器可能正在启动或未启用 TigerVNC）");
            }
          });
        })
        .catch((err) => {
          if (disposed) return;
          setConnState("error");
          setErrorDetail(err instanceof Error ? err.message : "VNC 模块加载失败");
        });
    };

    connect();

    // Ensure noVNC recomputes canvas scale whenever the flex/WebView container settles or resizes.
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        if (!disposed && rfbRef.current) {
          window.dispatchEvent(new Event("resize"));
        }
      });
      ro.observe(container);
    }

    return () => {
      disposed = true;
      ro?.disconnect();
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      onReadyApi?.(null);
      const current = rfbRef.current;
      rfbRef.current = null;
      if (current) {
        try {
          current.disconnect();
        } catch {
          // Ignore disconnect errors on unmount.
        }
      }
      container.innerHTML = "";
    };
  }, [attempt, onReadyApi, resizeSession]);

  return (
    <div
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-xl border border-border bg-[#0b0b0d]",
        className,
      )}
    >
      {/* noVNC canvas mount target */}
      <div
        ref={hostRef}
        className="absolute inset-0 overflow-hidden [&>div]:!h-full [&>div]:!w-full [&_canvas]:!outline-none"
      />

      {/* View-only subtle indicator while agent is driving */}
      {connState === "connected" && !interactive && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-white/15 bg-black/70 px-3 py-1 text-[11px] font-medium text-white/90 backdrop-blur-sm">
          观察模式（只读）· 点击上方「人工接管」可操控
        </div>
      )}

      {/* Connecting / Reconnecting overlay */}
      {(connState === "connecting" || connState === "reconnecting") && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#0b0b0d]/90 text-xs text-zinc-300">
          <Spinner className="size-5" />
          <span>
            {connState === "reconnecting"
              ? "正在等待云端浏览器 VNC 就绪并重连…"
              : "正在连接云端浏览器 VNC 高清画面…"}
          </span>
        </div>
      )}

      {/* Disconnected / error overlay */}
      {connState === "error" && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#0b0b0d]/92 p-6 text-center">
          <p className="max-w-sm text-xs text-zinc-300">{errorDetail || "VNC 连接已断开"}</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={reconnect}
              className="inline-flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-xs font-medium text-zinc-950 transition-opacity hover:opacity-90"
            >
              <RefreshCw className="size-3.5" />
              重新连接 VNC
            </button>
            {onFallbackToScreencast && (
              <button
                type="button"
                onClick={onFallbackToScreencast}
                className="inline-flex items-center gap-1.5 rounded-full border border-white/20 px-3 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/10"
              >
                切换截帧模式
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
