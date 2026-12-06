/**
 * On-demand Chromium lifecycle, idle auto-stop, first-frame anti-black-screen,
 * POST /api/v1/browser/close, and standalone scripts/browser-launcher.mjs tests.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { CdpBrowserClient, type ScreencastFrame, type WebSocketLike } from "../src/browser/cdp-client.js";
import { BrowserHandoffService } from "../src/browser/handoff-service.js";
import { BrowserSessionManager } from "../src/browser/session-manager.js";
import type { BrowserStatusSnapshot } from "../src/browser/types.js";
import { readBrowserConfig } from "../src/config.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";

type LauncherModule = {
  createBrowserLauncherServer: (options?: Record<string, unknown>) => {
    listen: () => Promise<{ address: string; port: number } | string | null>;
    close: () => Promise<void>;
  };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("CdpBrowserClient proactively pushes Page.captureScreenshot first frame on static page", async () => {
  const sampleJpeg = Buffer.from("static-page-jpeg-frame").toString("base64");
  const sentMethods: string[] = [];
  let wsOnMessage: ((event: { data: unknown }) => void) | null = null;

  const fakeSocket: WebSocketLike = {
    readyState: 1,
    onopen: null,
    get onmessage() {
      return wsOnMessage;
    },
    set onmessage(fn) {
      wsOnMessage = fn;
    },
    onclose: null,
    onerror: null,
    send(raw: string) {
      const msg = JSON.parse(raw) as { id: number; method: string };
      sentMethods.push(msg.method);
      if (msg.method === "Target.attachToTarget") {
        queueMicrotask(() => wsOnMessage?.({ data: JSON.stringify({ id: msg.id, result: { sessionId: "s1" } }) }));
      } else if (msg.method === "Page.getLayoutMetrics") {
        queueMicrotask(() => wsOnMessage?.({
          data: JSON.stringify({
            id: msg.id,
            result: { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } },
          }),
        }));
      } else if (msg.method === "Page.captureScreenshot") {
        queueMicrotask(() => wsOnMessage?.({ data: JSON.stringify({ id: msg.id, result: { data: sampleJpeg } }) }));
      } else if (msg.method === "Runtime.evaluate") {
        queueMicrotask(() => wsOnMessage?.({ data: JSON.stringify({ id: msg.id, result: { result: { value: "https://static.example.com" } } }) }));
      } else {
        queueMicrotask(() => wsOnMessage?.({ data: JSON.stringify({ id: msg.id, result: {} }) }));
      }
    },
    close() {},
  };

  const client = new CdpBrowserClient({
    endpoint: "ws://127.0.0.1:9222/devtools/browser/static",
    fetchImpl: (async () =>
      new Response(
        JSON.stringify([{ id: "p1", type: "page", url: "https://static.example.com", title: "Static", webSocketDebuggerUrl: "ws://127.0.0.1:9222/p1" }]),
        { status: 200 },
      )) as typeof fetch,
    webSocketFactory: () => fakeSocket,
  });

  const frames: ScreencastFrame[] = [];
  await client.connect();
  await client.startScreencast((frame) => frames.push(frame));

  // Even without a single Page.screencastFrame event, viewer gets an immediate frame!
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.data, sampleJpeg);
  assert.equal(frames[0]!.mimeType, "image/jpeg");
  assert.equal(frames[0]!.width, 1280);
  assert.equal(frames[0]!.height, 800);
  assert.ok(sentMethods.includes("Page.captureScreenshot"));

  // Navigating to a new page also pushes a fresh frame proactively.
  await client.navigate("https://static.example.com/next");
  await sleep(15);
  assert.ok(frames.length >= 2, `expected post-navigate frame push, got ${frames.length}`);
  await client.close();
});

test("BrowserSessionManager starts on-demand via controlUrl, does NOT wake on passive viewer, and auto-stops after idleStopMs", async () => {
  const launcherCalls: string[] = [];
  const snapshots: BrowserStatusSnapshot[] = [];
  let connected = false;
  let screenshotCalls = 0;

  const makeStubClient = () => ({
    viewport: { width: 1280, height: 800 },
    isConnected: () => connected,
    currentUrl: () => "https://example.com",
    currentTitle: () => "Example",
    async connect() {
      connected = true;
    },
    async startScreencast() {},
    async reconfigureScreencast() {},
    async stopScreencast() {},
    async screenshot() {
      screenshotCalls += 1;
      return {
        mimeType: "image/jpeg",
        data: Buffer.from(`shot-${screenshotCalls}`).toString("base64"),
        width: 1280,
        height: 800,
      };
    },
    async close() {
      connected = false;
    },
  });

  const manager = new BrowserSessionManager({
    configured: true,
    controlUrl: "http://127.0.0.1:9223",
    idleStopMs: 80,
    controlFetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      launcherCalls.push(`${init?.method ?? "GET"} ${path}`);
      return new Response(JSON.stringify({ ok: true, running: path === "/start" }), { status: 200 });
    }) as typeof fetch,
    clientFactory: () => makeStubClient() as unknown as CdpBrowserClient,
  });

  manager.subscribe((s) => snapshots.push(s));

  try {
    // 1. Initially dormant: running=false, connected=false.
    assert.equal(manager.status().running, false);
    assert.equal(manager.status().connected, false);

    // 2. A passive viewer subscribing must NOT start Chromium.
    const frames: ScreencastFrame[] = [];
    const removeViewer = manager.addViewer((f) => frames.push(f));
    await sleep(20);
    assert.deepEqual(launcherCalls, []);
    assert.equal(manager.status().running, false);

    // 3. Agent acquires lease -> POST /start -> CDP connects -> running=true -> first frame pushed!
    const lease = await manager.acquire("sub_ondemand");
    assert.deepEqual(launcherCalls, ["POST /start"]);
    assert.equal(manager.status().running, true);
    assert.equal(manager.status().connected, true);
    assert.equal(manager.status().mode, "agent_running");
    await sleep(20);
    assert.ok(frames.length >= 1, "active viewer should receive immediate first frame once browser starts");

    // 4. While lease is held, idle auto-stop must NOT trigger.
    await sleep(110);
    assert.deepEqual(launcherCalls, ["POST /start"]);
    assert.equal(manager.status().running, true);

    // 5. While pendingHandoff is present or human_takeover is active, idle auto-stop must NOT trigger.
    manager.setPendingHandoff({
      id: "h1",
      subagentId: "sub_ondemand",
      kind: "qr_scan",
      title: "扫码",
      message: "请扫码",
      url: "https://example.com",
      snapshotDataUrl: null,
      createdAt: new Date().toISOString(),
      status: "pending",
    });
    await lease.release();
    await sleep(110);
    assert.deepEqual(launcherCalls, ["POST /start"], "pending handoff must block idle auto-stop");

    // 6. Clearing pendingHandoff + remaining idle arms idleStopMs -> POST /stop fires automatically!
    manager.setPendingHandoff(null);
    await sleep(130);
    assert.deepEqual(launcherCalls, ["POST /start", "POST /stop"]);
    assert.equal(manager.status().running, false);
    assert.equal(manager.status().connected, false);
    assert.equal(snapshots[snapshots.length - 1]?.running, false);

    removeViewer();
  } finally {
    await manager.shutdown();
  }
});

test("POST /api/v1/browser/close stops on-demand Chromium and broadcasts running=false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-browser-close-"));
  const store = new WebRequestStore(join(dir, "web.sqlite"));
  const hub = new EventHub(() => {});
  const launcherCalls: string[] = [];
  let connected = false;

  const sessions = new BrowserSessionManager({
    configured: true,
    controlUrl: "http://127.0.0.1:9223",
    idleStopMs: 0,
    controlFetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      launcherCalls.push(`${init?.method ?? "GET"} ${path}`);
      return new Response(JSON.stringify({ ok: true, running: path === "/start" }), { status: 200 });
    }) as typeof fetch,
    clientFactory: () => ({
      viewport: { width: 1280, height: 800 },
      isConnected: () => connected,
      currentUrl: () => "https://example.com",
      currentTitle: () => "Example",
      async connect() {
        connected = true;
      },
      async startScreencast() {},
      async stopScreencast() {},
      async close() {
        connected = false;
      },
    }) as unknown as CdpBrowserClient,
  });
  const handoffs = new BrowserHandoffService({ hub });

  const app = await createWebServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [],
      trustProxy: false,
      staticDir: join(dir, "web-dist"),
    },
    ownerId: "owner",
    version: "test",
    agent: {
      history: async () => ({ messages: [], hasMore: false }),
      prompt: async () => ({ output: "" }),
      abort: async () => {},
      clear: async () => {},
      getUsageSummary: async () => ({}),
    } as never,
    store,
    hub,
    worker: { notify() {}, running: () => null, cancel: async () => false } as never,
    modelService: {
      list: async () => ({ current: null, models: [], version: 1 }),
      select: async () => ({ current: null, version: 1 }),
    } as never,
    modelVersion: () => 0,
    browser: { sessions, handoffs },
    log: () => {},
  });

  try {
    const lease = await sessions.acquire("sub_close");
    assert.equal(sessions.status().running, true);

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/browser/close",
      headers: { "X-Aster-Client": "web" },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { ok: boolean; status: BrowserStatusSnapshot };
    assert.equal(body.ok, true);
    assert.equal(body.status.running, false);
    assert.equal(body.status.connected, false);
    assert.deepEqual(launcherCalls, ["POST /start", "POST /stop"]);
    await lease.release();
  } finally {
    await app.close();
    await sessions.shutdown();
    hub.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("scripts/browser-launcher.mjs exposes /status, /start (xvfb-run + profile), and graceful SIGTERM /stop", async () => {
  let spawnedCmd = "";
  let spawnedArgs: string[] = [];
  let cdpUp = false;
  const signals: string[] = [];

  class FakeChild extends EventEmitter {
    pid = 42424;
    exitCode: number | null = null;
    killed = false;
    kill(sig = "SIGTERM") {
      signals.push(sig);
      this.killed = true;
      this.exitCode = 0;
      cdpUp = false;
      queueMicrotask(() => {
        this.emit("exit", 0, sig);
        this.emit("close", 0, sig);
      });
      return true;
    }
  }

  const { createBrowserLauncherServer } = (await import(
    pathToFileURL(resolve(process.cwd(), "scripts/browser-launcher.mjs")).href
  )) as LauncherModule;

  const launcher = createBrowserLauncherServer({
    controlHost: "127.0.0.1",
    controlPort: 0,
    resolveChrome: () => "/usr/bin/chromium",
    spawnImpl: (cmd: string, args: string[]) => {
      spawnedCmd = cmd;
      spawnedArgs = args;
      cdpUp = true;
      return new FakeChild();
    },
    fetchImpl: (async () => new Response(JSON.stringify({ Browser: "Chrome/136" }), { status: cdpUp ? 200 : 503 })) as typeof fetch,
  });

  const addr = await launcher.listen();
  assert.ok(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const s0 = await (await fetch(`${base}/status`)).json() as { running: boolean; pid: number | null; cdpReady: boolean; vncReady: boolean; vncPort: number | null };
    assert.deepEqual(s0, { running: false, pid: null, cdpReady: false, vncReady: false, vncPort: null });

    const started = await (await fetch(`${base}/start`, { method: "POST" })).json() as { ok: boolean; running: boolean; pid: number };
    assert.equal(started.ok, true);
    assert.equal(started.running, true);
    assert.equal(spawnedCmd, "xvfb-run");
    assert.ok(spawnedArgs.includes("--user-data-dir=/browser-profile"));
    assert.ok(spawnedArgs.includes("--remote-debugging-address=127.0.0.1"));
    assert.ok(spawnedArgs.includes("--remote-debugging-port=9222"));

    const s1 = await (await fetch(`${base}/status`)).json() as { running: boolean; cdpReady: boolean };
    assert.equal(s1.running, true);
    assert.equal(s1.cdpReady, true);

    const stopped = await (await fetch(`${base}/stop`, { method: "POST" })).json() as { ok: boolean; running: boolean };
    assert.equal(stopped.ok, true);
    assert.equal(stopped.running, false);
    assert.ok(signals.includes("SIGTERM"), "must send SIGTERM for graceful profile flush");
  } finally {
    await launcher.close();
  }
});

test("readBrowserConfig parses optional AGENT_BROWSER_CONTROL_URL and BROWSER_IDLE_STOP_MS", () => {
  assert.deepEqual(
    readBrowserConfig({
      AGENT_BROWSER_CDP: "http://127.0.0.1:9222",
      AGENT_BROWSER_CONTROL_URL: "http://127.0.0.1:9223",
      BROWSER_IDLE_STOP_MS: "180000",
    }),
    {
      cdp: "http://127.0.0.1:9222",
      controlUrl: "http://127.0.0.1:9223",
      idleStopMs: 180000,
      vncHost: "127.0.0.1",
      vncPort: 5900,
    },
  );
  assert.throws(
    () => readBrowserConfig({ AGENT_BROWSER_CDP: "http://127.0.0.1:9222", AGENT_BROWSER_CONTROL_URL: "ftp://127.0.0.1:9223" }),
    /AGENT_BROWSER_CONTROL_URL/,
  );
  assert.throws(
    () => readBrowserConfig({ AGENT_BROWSER_CDP: "http://127.0.0.1:9222", BROWSER_IDLE_STOP_MS: "-5" }),
    /BROWSER_IDLE_STOP_MS/,
  );
});
