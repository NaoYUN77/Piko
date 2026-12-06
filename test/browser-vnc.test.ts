import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { BrowserHandoffService } from "../src/browser/handoff-service.js";
import { BrowserSessionManager } from "../src/browser/session-manager.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import { fakeAgent, fixtureSelection } from "./http-testkit.js";

test("VNC WebSocket proxy bridges binary RFB frames end-to-end and wakes browser on demand", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-vnc-proxy-"));
  const selection = await fixtureSelection();
  const store = new WebRequestStore(join(dir, "web.sqlite"));
  const hub = new EventHub(() => {});
  const agent = fakeAgent({ reply: async () => "ok", service: selection.service });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent });

  // Fake RFB/VNC TCP server: sends RFB 003.008 banner and echoes client bytes back.
  const receivedByTcp: Buffer[] = [];
  const tcpServer = createTcpServer((sock) => {
    sock.write(Buffer.from("RFB 003.008\n", "ascii"));
    sock.on("data", (chunk) => {
      receivedByTcp.push(Buffer.from(chunk));
      sock.write(Buffer.concat([Buffer.from("ECHO:"), chunk]));
    });
  });
  await new Promise<void>((res) => tcpServer.listen(0, "127.0.0.1", () => res()));
  const tcpPort = (tcpServer.address() as { port: number }).port;

  let startCalls = 0;
  let stopCalls = 0;
  const sessions = new BrowserSessionManager({
    configured: true,
    controlUrl: "http://127.0.0.1:19999",
    idleStopMs: 80,
    vncAvailable: true,
    controlFetch: (async (url: string | URL) => {
      if (String(url).endsWith("/start")) startCalls += 1;
      if (String(url).endsWith("/stop")) stopCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });
  const handoffs = new BrowserHandoffService({ hub, url: () => "https://example.com" });

  const app = await createWebServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [],
      staticDir: join(dir, "no-static"),
      trustProxy: false,
    },
    ownerId: "owner",
    version: "test",
    store,
    hub,
    worker,
    agent,
    modelService: selection.service,
    modelVersion: () => 0,
    browser: {
      sessions,
      handoffs,
      vnc: { host: "127.0.0.1", port: tcpPort },
    },
  });

  try {
    const addr = await app.listen({ host: "127.0.0.1", port: 0 });
    const httpPort = new URL(addr).port;

    // Status advertises vncAvailable: true
    const statusRes = await app.inject({ method: "GET", url: "/api/v1/browser/status" });
    assert.equal(statusRes.statusCode, 200);
    assert.equal(statusRes.json().vncAvailable, true);

    // Connect with standard WebSocket offering subprotocol "binary" (as noVNC does)
    const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/api/v1/browser/vnc`, ["binary"]);
    ws.binaryType = "arraybuffer";

    const received: Buffer[] = [];
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error("VNC WS handshake timed out")), 5_000);
      ws.addEventListener("open", () => {
        assert.equal(ws.protocol, "binary");
        ws.send(new TextEncoder().encode("RFB 003.008\n"));
      });
      ws.addEventListener("message", (ev) => {
        received.push(Buffer.from(ev.data as ArrayBuffer));
        const combined = Buffer.concat(received).toString("ascii");
        if (combined.includes("RFB 003.008\n") && combined.includes("ECHO:RFB 003.008\n")) {
          clearTimeout(timer);
          res();
        }
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        rej(new Error("WebSocket error"));
      });
    });

    assert.equal(startCalls, 1, "opening VNC must wake browser on demand");
    assert.equal(Buffer.concat(receivedByTcp).toString("ascii"), "RFB 003.008\n");

    // Idle auto-stop must NOT fire while VNC viewer is still open (wait > idleStopMs)
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(stopCalls, 0, "idle auto-stop must stay paused while VNC viewer is connected");

    // Closing VNC viewer re-arms idle auto-stop
    ws.close();
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(stopCalls, 1, "idle auto-stop should fire after VNC viewer disconnects");
  } finally {
    await sessions.shutdown();
    await app.close();
    tcpServer.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
    await rm(selection.directory, { recursive: true, force: true });
  }
});

test("browser-launcher spawns Xtigervnc + openbox + Chromium and stops all cleanly", async () => {
  const modUrl = pathToFileURL(resolve("scripts/browser-launcher.mjs")).href;
  const mod = (await import(modUrl)) as {
    createBrowserLauncherServer: (opts: Record<string, unknown>) => {
      startBrowser: () => Promise<{ ok: boolean; running: boolean; vncReady: boolean; vncPort: number | null }>;
      stopBrowser: () => Promise<{ ok: boolean; running: boolean }>;
      close: () => Promise<void>;
    };
  };

  const spawned: Array<{ cmd: string; args: string[]; killed: boolean }> = [];
  let cdpUp = false;
  let vncUp = false;

  const launcher = mod.createBrowserLauncherServer({
    controlPort: 0,
    vncPort: 5900,
    resolveChrome: () => "/usr/bin/chromium",
    resolveTigerVnc: () => "/usr/bin/Xtigervnc",
    resolveOpenbox: () => "/usr/bin/openbox",
    checkVncReady: async () => vncUp,
    fetchImpl: (async () => new Response(JSON.stringify({ Browser: "Chrome" }), { status: cdpUp ? 200 : 503 })) as typeof fetch,
    spawnImpl: (cmd: string, args: string[]) => {
      const rec = { cmd, args, killed: false };
      spawned.push(rec);
      const fake = Object.assign(new EventEmitter(), {
        pid: 10000 + spawned.length,
        exitCode: null as number | null,
        killed: false,
        kill() {
          rec.killed = true;
          fake.killed = true;
          fake.exitCode = 0;
          fake.emit("exit", 0);
          fake.emit("close", 0);
          return true;
        },
      });
      if (cmd.includes("Xtigervnc")) vncUp = true;
      if (cmd.includes("chromium")) cdpUp = true;
      return fake;
    },
  });

  try {
    const started = await launcher.startBrowser();
    assert.equal(started.ok, true);
    assert.equal(started.running, true);
    assert.equal(started.vncReady, true);
    assert.equal(started.vncPort, 5900);
    assert.deepEqual(
      spawned.map((s) => s.cmd),
      ["/usr/bin/Xtigervnc", "/usr/bin/openbox", "/usr/bin/chromium"],
    );
    assert.ok(spawned[0]!.args.includes("-AcceptSetDesktopSize=1"));
    assert.ok(spawned[2]!.args.includes("--start-maximized"));

    const stopped = await launcher.stopBrowser();
    assert.equal(stopped.running, false);
    assert.ok(spawned.every((s) => s.killed), "all three processes should be stopped cleanly");
  } finally {
    await launcher.close();
  }
});
