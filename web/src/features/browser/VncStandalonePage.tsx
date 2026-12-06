import { useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { BrowserVncViewport } from "./BrowserVncViewport";

/**
 * Full-bleed standalone VNC page mounted at `/vnc` for Android native WebView
 * fullscreen takeover or direct browser-tab viewing without sidebar chrome.
 */
export function VncStandalonePage() {
  const [params] = useSearchParams();
  const interactive = useMemo(() => params.get("viewOnly") !== "1", [params]);
  const resizeSession = useMemo(() => params.get("resize") === "1", [params]);

  return (
    <div className="fixed inset-0 flex h-dvh w-screen flex-col overflow-hidden bg-[#0b0b0d]">
      <BrowserVncViewport
        interactive={interactive}
        resizeSession={resizeSession}
        className="rounded-none border-0"
      />
    </div>
  );
}
