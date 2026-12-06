import {
  createContext,
  useContext,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  BarChart3,
  Brain,
  Link2,
  MessageCircle,
  Moon,
  Settings,
  Sun,
  X,
} from "lucide-react";
import { PikoLogo } from "@/components/PikoLogo";
import { SoundToggle } from "@/components/SoundToggle";
import { Badge } from "@/components/ui/badge";
import { useConnectors } from "@/features/connectors/use-connectors";
import { useMcpServers } from "@/features/connectors/use-mcp";
import { useMediaQuery } from "@/lib/use-media-query";
import { USE_MOCK } from "@/lib/env";
import { platformLabel } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/store/chat";
import { useThemeStore } from "@/store/theme";

const CONNECTION_META = {
  open: { label: "已连接", dot: "bg-online", text: "text-text-secondary" },
  connecting: { label: "连接中", dot: "bg-warning", text: "text-warning" },
  reconnecting: { label: "重连中", dot: "bg-warning", text: "text-warning" },
  closed: { label: "未连接", dot: "bg-destructive", text: "text-destructive" },
} as const;

type MobileNavContextValue = {
  openMobileNav: () => void;
};

const MobileNavContext = createContext<MobileNavContextValue>({
  openMobileNav: () => {},
});

export function useMobileNav() {
  return useContext(MobileNavContext);
}

export const NAV_ITEMS = [
  { path: "/", label: "对话", shortLabel: "对话", icon: MessageCircle },
  { path: "/memory", label: "记忆", shortLabel: "记忆", icon: Brain },
  { path: "/connectors", label: "连接器", shortLabel: "连接", icon: Link2 },
  { path: "/usage", label: "用量", shortLabel: "用量", icon: BarChart3 },
  { path: "/settings", label: "设置", shortLabel: "设置", icon: Settings },
] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const [mobileOpen, setMobileOpen] = useState(false);

  const location = useLocation();
  const navigate = useNavigate();

  const sseState = useChatStore((state) => state.sseState);
  const resolvedTheme = useThemeStore((state) => state.resolved);
  const toggleTheme = useThemeStore((state) => state.toggle);
  // 连接器绿点只出现在桌面图标轨；移动端底栏不展示，因此 <768px 且不在
  // /connectors 页时完全不发起这两个列表请求（ConnectorsPage 会自行拉取）。
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const connectorBadgesEnabled =
    isDesktop || location.pathname.startsWith("/connectors");
  const connectorsQuery = useConnectors(connectorBadgesEnabled);
  const mcpQuery = useMcpServers(connectorBadgesEnabled);

  const connectedCount =
    connectorsQuery.data?.connectors.filter((c) => c.status === "connected")
      .length ?? 0;
  const mcpAuthRequiredCount =
    mcpQuery.data?.items.filter((s) => s.hasOAuth && s.authStatus === "auth_required")
      .length ?? 0;
  const mcpReadyCount =
    mcpQuery.data?.items.filter((s) => s.available).length ?? 0;

  const conn = CONNECTION_META[sseState];
  const pulsing = sseState === "connecting" || sseState === "reconnecting";

  const handleNav = (to: string) => {
    setMobileOpen(false);
    navigate(to);
  };

  const isActive = (path: string) =>
    path === "/" ? location.pathname === "/" : location.pathname.startsWith(path);

  return (
    <MobileNavContext.Provider value={{ openMobileNav: () => setMobileOpen(true) }}>
      <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-shell text-foreground md:flex-row">
        {/* Desktop 60px Radical Calm slim icon rail */}
        <aside
          className="hidden h-full w-[60px] shrink-0 flex-col border-r border-hairline bg-shell md:flex"
          aria-label="主导航"
        >
          <nav className="flex min-h-0 flex-1 flex-col items-center gap-1.5 overflow-y-auto px-1.5 pt-3" aria-label="主导航">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.path);
              return (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => handleNav(item.path)}
                  title={item.label}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "relative flex w-full flex-col items-center justify-center gap-1 rounded-xl py-2 text-[11px] font-medium transition-colors",
                    active
                      ? "bg-selected text-foreground"
                      : "text-text-muted hover:bg-selected/60 hover:text-foreground",
                  )}
                >
                  {active && (
                    <span
                      className="absolute left-0 top-1/2 h-4 w-[2px] -translate-y-1/2 rounded-r-full bg-primary"
                      aria-hidden
                    />
                  )}
                  <Icon
                    className={cn(
                      "size-[18px] shrink-0",
                      active ? "text-foreground" : "text-text-muted",
                    )}
                  />
                  <span>{item.shortLabel}</span>
                  {item.path === "/connectors" && mcpAuthRequiredCount > 0 ? (
                    <span
                      className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-attention animate-pulse"
                      title={`${mcpAuthRequiredCount} 个 MCP 服务需授权`}
                    />
                  ) : item.path === "/connectors" && (connectedCount > 0 || mcpReadyCount > 0) ? (
                    <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-online" />
                  ) : null}
                </button>
              );
            })}
          </nav>

          <div className="flex flex-col items-center gap-2 border-t border-hairline px-2 py-3">
            <span
              className={cn("size-2 rounded-full", conn.dot, pulsing && "animate-pulse")}
              title={`Piko 实时通道：${conn.label} · ${platformLabel()}`}
              aria-label={`${conn.label} · ${platformLabel()}`}
            />
            <button
              type="button"
              onClick={toggleTheme}
              className="flex size-8 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-selected hover:text-foreground"
              aria-label={resolvedTheme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
              title={resolvedTheme === "dark" ? "浅色模式" : "深色模式"}
            >
              {resolvedTheme === "dark" ? (
                <Sun className="size-4" />
              ) : (
                <Moon className="size-4" />
              )}
            </button>
            <SoundToggle className="size-8 rounded-lg text-text-muted hover:bg-selected hover:text-foreground" />
          </div>
        </aside>

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {children}
        </div>

        {/* Mobile bottom 4-tab bar */}
        <nav
          className="flex shrink-0 items-stretch justify-around border-t border-hairline bg-shell px-1 pb-[max(env(safe-area-inset-bottom),0px)] pt-1 md:hidden"
          aria-label="主导航"
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isActive(item.path);
            return (
              <button
                key={item.path}
                type="button"
                onClick={() => handleNav(item.path)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors",
                  active ? "text-foreground" : "text-text-muted",
                )}
              >
                {active && (
                  <span
                    className="absolute top-0 left-1/2 h-[2px] w-6 -translate-x-1/2 rounded-b-full bg-primary"
                    aria-hidden
                  />
                )}
                <Icon className="size-[19px]" />
                <span className="truncate">{item.shortLabel}</span>
              </button>
            );
          })}
        </nav>

        {/* Mobile overflow drawer */}
        {mobileOpen && (
          <div
            className="fixed inset-0 z-50 flex bg-black/50 backdrop-blur-[2px] md:hidden"
            onClick={(event) => {
              if (event.target === event.currentTarget) setMobileOpen(false);
            }}
          >
            <div className="flex h-full w-[272px] max-w-[82vw] flex-col border-r border-border bg-shell shadow-2xl safe-top safe-bottom">
              <div className="flex items-center justify-between border-b border-hairline px-4 py-3.5">
                <div className="flex items-center gap-2.5">
                  <PikoLogo mode="idle" size={26} className="text-foreground" />
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[15px] font-semibold tracking-tight">Piko</span>
                      {USE_MOCK && (
                        <Badge
                          variant="secondary"
                          className="border border-border bg-chip px-1.5 py-0 text-[10px] font-mono text-text-secondary"
                        >
                          Mock
                        </Badge>
                      )}
                    </div>
                    <div className={cn("mt-0.5 flex items-center gap-1.5 text-[11px]", conn.text)}>
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          conn.dot,
                          pulsing && "animate-pulse",
                        )}
                      />
                      <span>
                        {conn.label} · {platformLabel()}
                      </span>
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileOpen(false)}
                  className="flex size-9 items-center justify-center rounded-lg text-text-muted hover:bg-selected hover:text-foreground"
                  aria-label="关闭导航"
                >
                  <X className="size-4" />
                </button>
              </div>

              <nav className="flex-1 space-y-1 p-3" aria-label="移动导航">
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active = isActive(item.path);
                  return (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => handleNav(item.path)}
                      className={cn(
                        "flex min-h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm font-medium transition-colors",
                        active
                          ? "bg-selected text-foreground"
                          : "text-text-secondary hover:bg-selected/60 hover:text-foreground",
                      )}
                    >
                      <Icon className="size-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
                    </button>
                  );
                })}
              </nav>

              <div className="space-y-1.5 border-t border-hairline p-3">
                <div className="flex items-center justify-between rounded-xl border border-hairline bg-card px-3.5 py-2">
                  <span className="text-xs font-medium text-text-secondary">外观</span>
                  <button
                    type="button"
                    onClick={toggleTheme}
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-shell px-3 text-xs font-medium text-foreground"
                  >
                    {resolvedTheme === "dark" ? (
                      <>
                        <Sun className="size-3.5" />
                        <span>切换浅色</span>
                      </>
                    ) : (
                      <>
                        <Moon className="size-3.5" />
                        <span>切换深色</span>
                      </>
                    )}
                  </button>
                </div>
                <div className="flex items-center justify-between rounded-xl border border-hairline bg-card px-3.5 py-2">
                  <span className="text-xs font-medium text-text-secondary">提示音</span>
                  <SoundToggle className="size-8 rounded-lg" />
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </MobileNavContext.Provider>
  );
}
