import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { BrowserVncViewport } from "./BrowserVncViewport";

declare global {
  interface Window {
    __pikoSetVncInteractive?: (interactive: boolean) => void;
  }
}

/**
 * Full-bleed standalone VNC page mounted at `/vnc` for Android native WebView
 * fullscreen takeover or direct browser-tab viewing without sidebar chrome.
 */
export function VncStandalonePage() {
  const [params] = useSearchParams();
  const initialInteractive = useMemo(() => params.get("viewOnly") !== "1", [params]);
  const resizeSession = useMemo(() => params.get("resize") === "1", [params]);
  const [interactive, setInteractive] = useState(initialInteractive);

  useEffect(() => {
    setInteractive(initialInteractive);
  }, [initialInteractive]);

  // Allow Android native WebView to toggle view-only mode live without reloading the VNC socket.
  useEffect(() => {
    window.__pikoSetVncInteractive = (next: boolean) => {
      setInteractive(Boolean(next));
    };
    return () => {
      delete window.__pikoSetVncInteractive;
    };
  }, []);

  return (
    <div className="fixed inset-0 flex h-full w-full flex-col overflow-hidden bg-[#0b0b0d]">
      <BrowserVncViewport
        interactive={interactive}
        resizeSession={resizeSession}
        className="rounded-none border-0"
      />
    </div>
  );
}
