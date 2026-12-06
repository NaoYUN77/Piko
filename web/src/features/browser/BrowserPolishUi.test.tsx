/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 按需浏览器窗口 + 极简 4 入口导航 + 首帧防黑屏加载态回归：
 * - AppShell 严格仅保留 4 个主导航入口（对话 / 连接 / 用量 / 设置），无常驻「浏览器」入口
 * - 空闲休眠态（running=false && mode=idle && pendingHandoff=null）完全隐藏浏览器条与弹窗
 * - Agent 启动浏览器时默认以对话内联紧凑小窗展示（带真实地址栏、接管控制、收起、放大、关闭，不自动弹大窗）
 * - 点击「放大」打开 BrowserWindowModal（支持收起、清空登录态、关闭浏览器 POST /api/v1/browser/close）
 * - BrowserViewport 无帧时展示清晰中文加载态（绝不死黑屏），AI 光标仅指针+涟漪、人工接管态自动隐藏
 * - SecretInjectionCapsule 独立对话内联安全盲注凭据胶囊
 */
import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureApi } from "@/api/client";
import { useBrowserStore } from "@/store/browser";
import { useCredentialStore } from "@/store/credential";
import type { BrowserStatusSnapshot } from "@/api/browser";
import type { SecretInjectionRequestView } from "@/api/secrets";

const rendered: { type: unknown; props: Record<string, any> }[] = [];
vi.mock("react/jsx-runtime", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  const wrap =
    (fn: any) =>
    (type: unknown, props: Record<string, any>, ...rest: unknown[]) => {
      rendered.push({ type, props });
      return fn(type, props, ...rest);
    };
  return {
    ...orig,
    ...(typeof orig.jsx === "function" ? { jsx: wrap(orig.jsx) } : {}),
    ...(typeof orig.jsxs === "function" ? { jsxs: wrap(orig.jsxs) } : {}),
    ...(typeof orig.jsxDEV === "function" ? { jsxDEV: wrap(orig.jsxDEV) } : {}),
  };
});
vi.mock("react/jsx-dev-runtime", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  const wrap =
    (fn: any) =>
    (type: unknown, props: Record<string, any>, ...rest: unknown[]) => {
      rendered.push({ type, props });
      return fn(type, props, ...rest);
    };
  return {
    ...orig,
    ...(typeof orig.jsxDEV === "function" ? { jsxDEV: wrap(orig.jsxDEV) } : {}),
    ...(typeof orig.jsx === "function" ? { jsx: wrap(orig.jsx) } : {}),
    ...(typeof orig.jsxs === "function" ? { jsxs: wrap(orig.jsxs) } : {}),
  };
});

const slots: unknown[] = [];
let cursor = 0;
vi.mock("react", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  function fakeUseState(init: unknown) {
    const i = cursor++;
    if (i >= slots.length) slots[i] = typeof init === "function" ? (init as () => unknown)() : init;
    const set = (next: unknown) => {
      slots[i] = typeof next === "function" ? (next as (p: unknown) => unknown)(slots[i]) : next;
    };
    return [slots[i], set];
  }
  function fakeUseSyncExternalStore(_sub: unknown, getSnapshot: () => unknown) {
    return getSnapshot();
  }
  const patched = {
    ...(orig.default as object),
    useState: fakeUseState,
    useSyncExternalStore: fakeUseSyncExternalStore,
  };
  return {
    ...orig,
    useState: fakeUseState,
    useSyncExternalStore: fakeUseSyncExternalStore,
    default: patched,
  };
});

vi.mock("zustand", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  return {
    ...orig,
    create: (initializer: any) => {
      const store = orig.create(initializer);
      const hook = (selector?: (s: any) => any) =>
        selector ? selector(store.getState()) : store.getState();
      return Object.assign(hook, store);
    },
  };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/sound", () => ({ playCue: vi.fn() }));
vi.mock("@/features/connectors/use-connectors", () => ({ useConnectors: () => ({ data: { connectors: [] } }) }));
vi.mock("@/features/connectors/use-mcp", () => ({ useMcpServers: () => ({ data: { items: [] } }) }));

import { AppShell, NAV_ITEMS } from "@/app/AppShell";
import { BrowserDockedStrip } from "./BrowserDockedStrip";
import { BrowserViewport } from "./BrowserViewport";
import { BrowserWindowModal } from "./BrowserWindowModal";
import { SecretInjectionCapsule } from "../secrets/SecretInjectionCapsule";

function textOf(children: unknown): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(textOf).join("");
  if (typeof children === "object" && children !== null && "props" in children) {
    return textOf((children as { props?: { children?: unknown } }).props?.children);
  }
  return "";
}

function sampleStatus(overrides: Partial<BrowserStatusSnapshot> = {}): BrowserStatusSnapshot {
  return {
    configured: true,
    connected: true,
    running: true,
    mode: "agent_running",
    url: "https://portal.example.com/orders/verify",
    title: "采购平台 — 订单中心",
    viewport: { width: 1280, height: 800 },
    activeSubagentId: "sub_1",
    steps: [],
    pendingHandoff: null,
    targetFps: 15,
    tabs: [
      { id: "t1", url: "https://portal.example.com/orders/verify", title: "采购平台 — 订单中心", active: true },
      { id: "t2", url: "https://github.com/aster", title: "GitHub · Aster", active: false },
    ],
    updatedAt: Date.now(),
    ...overrides,
  };
}

function sampleSecretRequest(overrides: Partial<SecretInjectionRequestView> = {}): SecretInjectionRequestView {
  return {
    id: "sinj_capsule_1",
    purpose: "调用采购平台 API 查询本周异常订单",
    targetDomains: ["api.portal.example.com"],
    usage: "http",
    fields: [
      { key: "token", label: "API Token", secret: true, placeholder: "Authorization: Bearer" },
    ],
    requestedBy: "agent",
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + 292_000,
    allowPersist: true,
    ...overrides,
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("按需浏览器窗口 · 极简 4 入口导航 · 首帧防黑屏回归", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    slots.length = 0;
    cursor = 0;
    rendered.length = 0;
    configureApi({ baseUrl: "https://aster.test" });
    useBrowserStore.setState({
      status: sampleStatus(),
      statusLoaded: true,
      pendingHandoff: null,
      frameBlob: null,
      frameDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg",
      frameVersion: 1,
      frameMeta: { width: 1280, height: 800, timestamp: Date.now() },
      cursor: {
        x: 0.65,
        y: 0.35,
        px: 832,
        py: 280,
        label: "@e15 点击中",
        clicking: true,
        visible: true,
        timestamp: Date.now(),
      },
      fps: 15,
      streamState: "open",
      stripExpanded: true,
      windowOpen: false,
    });
    useCredentialStore.setState({ pending: null, pendingInjection: null, settled: {} });
    fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, status: sampleStatus({ running: false, connected: false, mode: "idle" }) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("AppShell 保留极简 5 入口导航（对话 / 记忆 / 连接 / 用量 / 设置），无常驻浏览器入口", () => {
    expect(NAV_ITEMS.map((item) => item.shortLabel)).toEqual(["对话", "记忆", "连接", "用量", "设置"]);
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/"]}>
        <AppShell>
          <div>chat-body</div>
        </AppShell>
      </MemoryRouter>,
    );
    expect(html).toContain("对话");
    expect(html).toContain("记忆");
    expect(html).toContain("连接");
    expect(html).toContain("用量");
    expect(html).toContain("设置");
    expect(html).not.toContain("/browser");
    expect(html).not.toContain(">浏览<");
  });

  it("空闲休眠态（running=false && mode=idle）完全隐藏浏览器条与放大窗口", () => {
    useBrowserStore.setState({
      status: sampleStatus({ running: false, connected: false, mode: "idle" }),
      pendingHandoff: null,
      windowOpen: true,
    });
    const stripHtml = renderToStaticMarkup(
      <MemoryRouter>
        <BrowserDockedStrip />
      </MemoryRouter>,
    );
    const modalHtml = renderToStaticMarkup(<BrowserWindowModal />);
    expect(stripHtml).toBe("");
    expect(modalHtml).toBe("");
  });

  it("Agent 启动浏览器时默认展开对话内紧凑小窗（带真实地址栏与控制按钮），不自动弹全屏大窗", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <BrowserDockedStrip />
      </MemoryRouter>,
    );
    expect(html).toContain('data-browser-docked-strip="true"');
    expect(html).toContain("portal.example.com");
    expect(html).toContain("https://portal.example.com/orders/verify");
    expect(html).toContain("接管控制");
    expect(html).toContain("收起");
    expect(html).toContain("放大");
    expect(html).toContain("关闭");
    expect(html).toContain("aspect-video");
    // 不得自动弹出大窗模态框
    expect(renderToStaticMarkup(<BrowserWindowModal />)).toBe("");
    // 点击「放大」按钮才打开大窗
    const enlargeBtn = rendered.find((e) => e.type === "button" && /放大/.test(textOf(e.props.children)));
    expect(enlargeBtn).toBeTruthy();
    enlargeBtn!.props.onClick();
    expect(useBrowserStore.getState().windowOpen).toBe(true);
  });

  it("BrowserWindowModal 仅在用户点放大后渲染，支持关闭浏览器 POST /api/v1/browser/close", async () => {
    useBrowserStore.setState({ windowOpen: true });
    cursor = 0;
    rendered.length = 0;
    const html = renderToStaticMarkup(<BrowserWindowModal />);

    expect(html).toContain('data-browser-window-modal="true"');
    expect(html).toContain("实时浏览器");
    expect(html).toContain("VNC");
    expect(html).toContain("截帧");
    expect(html).toContain("人工接管");
    expect(html).toContain("截图发到对话");
    expect(html).toContain("清空登录态");
    expect(html).toContain("关闭浏览器");
    expect(html).not.toContain("操作步骤流");

    // 降级到截帧模式（vncAvailable=false）时完整展示 CDP Live 视口与地址栏
    useBrowserStore.setState({ status: sampleStatus({ vncAvailable: false }), windowOpen: true });
    slots.length = 0;
    cursor = 0;
    const fallbackHtml = renderToStaticMarkup(<BrowserWindowModal />);
    expect(fallbackHtml).toContain("采购平台 — 订单中心");
    expect(fallbackHtml).toContain("https://portal.example.com/orders/verify");
    expect(fallbackHtml).toContain("CDP Live");
    useBrowserStore.setState({ status: sampleStatus(), windowOpen: true });

    const closeBtn = rendered.find((e) => e.type === "button" && /关闭浏览器/.test(textOf(e.props.children)));
    expect(closeBtn).toBeTruthy();
    closeBtn!.props.onClick();
    await flush();

    const closeCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/api/v1/browser/close"));
    expect(closeCall).toBeTruthy();
    expect((closeCall![1] as RequestInit).method).toBe("POST");
  });

  it("BrowserWindowModal 待处理接管时主按钮为「交回 Agent 接管」并提供「中止任务」", async () => {
    const pendingHandoff = {
      id: "hand_modal_1",
      subagentId: "sub_1",
      kind: "qr_scan",
      title: "需要你介入 · 扫码登录",
      message: "请用手机扫码完成登录",
      url: "https://portal.example.com/login",
      snapshotDataUrl: null,
      createdAt: new Date().toISOString(),
      status: "pending",
    } as const;
    useBrowserStore.setState({ windowOpen: true, pendingHandoff });
    cursor = 0;
    rendered.length = 0;
    const html = renderToStaticMarkup(<BrowserWindowModal />);

    expect(html).toContain('data-browser-window-modal="true"');
    expect(html).toContain("交回 Agent 接管");
    expect(html).toContain("中止任务");
    expect(html).not.toContain("人工接管");

    const handBackBtn = rendered.find(
      (e) => e.type === "button" && /交回 Agent 接管/.test(textOf(e.props.children)),
    );
    expect(handBackBtn).toBeTruthy();
    handBackBtn!.props.onClick();
    await flush();

    const resolveCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith(`/api/v1/browser/handoffs/${pendingHandoff.id}/resolve`),
    );
    expect(resolveCall).toBeTruthy();
    expect((resolveCall![1] as RequestInit).method).toBe("POST");
    expect(JSON.parse(String((resolveCall![1] as RequestInit).body))).toEqual({ action: "continue" });
    expect(useBrowserStore.getState().pendingHandoff).toBeNull();
    expect(useBrowserStore.getState().windowOpen).toBe(false);
  });

  it("BrowserWindowModal 人工接管中主按钮为「交回 Agent 接管」→ POST /takeover {active:false}", async () => {
    useBrowserStore.setState({
      status: sampleStatus({ mode: "human_takeover" }),
      pendingHandoff: null,
      windowOpen: true,
    });
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(sampleStatus({ mode: "agent_running" })), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    cursor = 0;
    rendered.length = 0;
    const html = renderToStaticMarkup(<BrowserWindowModal />);

    expect(html).toContain("交回 Agent 接管");
    // 状态胶囊仍是「人工接管中」；只有独立的「人工接管」按钮文案不得出现。
    expect(html).not.toContain(">人工接管<");

    const handBackBtn = rendered.find(
      (e) => e.type === "button" && /交回 Agent 接管/.test(textOf(e.props.children)),
    );
    expect(handBackBtn).toBeTruthy();
    handBackBtn!.props.onClick();
    await flush();

    const takeoverCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/api/v1/browser/takeover"),
    );
    expect(takeoverCall).toBeTruthy();
    expect(JSON.parse(String((takeoverCall![1] as RequestInit).body))).toEqual({ active: false });
  });

  it("BrowserViewport 首帧未到达时渲染清晰中文加载态（绝不死黑屏），AI 光标仅指针+涟漪且人工接管态隐藏", () => {
    // 1. 正在按需启动 Chromium 时显示清晰启动加载态
    useBrowserStore.setState({
      status: sampleStatus({ running: true, connected: false, mode: "idle" }),
      frameDataUrl: null,
      frameBlob: null,
    });
    const startingHtml = renderToStaticMarkup(<BrowserViewport variant="compact" />);
    expect(startingHtml).toContain('data-browser-loading-state="true"');
    expect(startingHtml).toContain("正在启动浏览器…");

    // 2. 已连上但首帧未到时显示连接中加载态
    useBrowserStore.setState({
      status: sampleStatus({ running: true, connected: true, mode: "agent_running" }),
      frameDataUrl: null,
      frameBlob: null,
      streamState: "connecting",
    });
    const loadingHtml = renderToStaticMarkup(<BrowserViewport variant="compact" />);
    expect(loadingHtml).toContain("正在连接浏览器实时画面…");

    // 3. 有画面时仅渲染精致 AI 鼠标指针与点击涟漪（严禁笨重文字胶囊）
    useBrowserStore.setState({
      frameDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg",
      streamState: "open",
    });
    const runningHtml = renderToStaticMarkup(<BrowserViewport variant="workbench" />);
    expect(runningHtml).toContain('data-ai-cursor="true"');
    expect(runningHtml).toContain('data-ai-cursor-ripple="true"');
    expect(runningHtml).not.toContain("@e15 点击中");

    // 4. 人工接管态自动隐藏 AI 光标并升档至 30fps
    useBrowserStore.setState({
      status: sampleStatus({ mode: "human_takeover", targetFps: 30 }),
      fps: 30,
    });
    const takeoverHtml = renderToStaticMarkup(<BrowserViewport variant="workbench" />);
    expect(takeoverHtml).not.toContain('data-ai-cursor="true"');
    expect(takeoverHtml).toContain("30 fps");
  });

  it("AC-24: SecretInjectionCapsule 独立渲染安全盲注凭据胶囊，支持盲填提交与拒绝且零明文泄露", async () => {
    const req = sampleSecretRequest();
    useCredentialStore.setState({ pendingInjection: req });

    const renderCapsule = () => {
      cursor = 0;
      rendered.length = 0;
      return renderToStaticMarkup(<SecretInjectionCapsule />);
    };

    const html = renderCapsule();
    expect(html).toContain('data-secret-injection-capsule="true"');
    expect(html).toContain("安全盲注凭据");
    expect(html).toContain("仅限 api.portal.example.com");

    const tokenInput = rendered.find((e) => e.type === "input" && e.props.name === "token");
    expect(tokenInput?.props.type).toBe("password");
    const secretVal = "tok_demo_9988776655";
    tokenInput!.props.onChange({ target: { value: secretVal } });
    const checkbox = rendered.find((e) => e.type === "input" && e.props.type === "checkbox");
    expect(checkbox?.props.checked).toBe(false);
    checkbox!.props.onChange({ target: { checked: true } });

    renderCapsule();
    const form = rendered.find((e) => e.type === "form");
    form!.props.onSubmit({ preventDefault() {} });
    await flush();

    const submitCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith(`/api/v1/secret-injections/${req.id}/submit`),
    );
    expect(submitCall).toBeTruthy();
    expect(JSON.parse(String((submitCall![1] as RequestInit).body))).toEqual({
      values: { token: secretVal },
      persist: true,
    });

    const req2 = sampleSecretRequest({ id: "sinj_capsule_2" });
    useCredentialStore.setState({ pendingInjection: req2 });
    slots.length = 0;
    renderCapsule();
    const denyBtn = rendered.find(
      (e) => e.type === "button" && /拒绝/.test(textOf(e.props.children)),
    );
    expect(denyBtn).toBeTruthy();
    denyBtn!.props.onClick();
    await flush();

    const cancelCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith(`/api/v1/secret-injections/${req2.id}/cancel`),
    );
    expect(cancelCall).toBeTruthy();
    expect(JSON.parse(String((cancelCall![1] as RequestInit).body))).toEqual({ reason: "denied" });
  });
});
