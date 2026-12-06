#!/usr/bin/env node
// On-demand headful Chromium + TigerVNC lifecycle controller (zero external dependencies).
// Listens on loopback (default 127.0.0.1:9223) with ~10MB idle RSS; Xtigervnc + openbox + Chromium
// (or xvfb-run fallback when Xtigervnc is not installed) are only spawned on POST /start and
// gracefully stopped (SIGTERM, flushing profile) on POST /stop while preserving /browser-profile.

import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { pathToFileURL } from "node:url";

const DEFAULT_CONTROL_HOST = "127.0.0.1";
const DEFAULT_CONTROL_PORT = 9223;
const DEFAULT_CDP_HOST = "127.0.0.1";
const DEFAULT_CDP_PORT = 9222;
const DEFAULT_VNC_HOST = "127.0.0.1";
const DEFAULT_VNC_PORT = 5900;
const DEFAULT_DISPLAY_NUM = 99;
const DEFAULT_PROFILE_DIR = "/browser-profile";
const DEFAULT_WINDOW_SIZE = "1280,800";
const DEFAULT_XVFB_SCREEN = "1280x800x24";
const START_POLL_INTERVAL_MS = 200;
const START_TIMEOUT_MS = 25_000;
const STOP_GRACE_MS = 8_000;

function whichBinary(name) {
  try {
    const out = execFileSync("which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function findChromeBinary(env = process.env) {
  if (env.CHROME_BIN && existsSync(env.CHROME_BIN)) {
    return env.CHROME_BIN;
  }
  for (const name of ["chromium", "chromium-browser", "google-chrome"]) {
    const found = whichBinary(name);
    if (found) return found;
  }
  try {
    const found = execFileSync(
      "sh",
      ["-c", "find /ms-playwright -maxdepth 4 -type f -name chrome 2>/dev/null | head -n 1"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (found) return found;
  } catch {
    // Ignore when /ms-playwright does not exist.
  }
  return null;
}

export async function isCdpReady(cdpBaseUrl, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${cdpBaseUrl.replace(/\/+$/, "")}/json/version`, {
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function isTcpPortReady(host, port, timeoutMs = 400) {
  if (!port || port <= 0) return false;
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function geometryFromWindowSize(windowSize) {
  const m = /^(\d+)\s*[,xX]\s*(\d+)$/.exec(String(windowSize ?? "").trim());
  if (!m) return "1280x800";
  return `${m[1]}x${m[2]}`;
}

function signalProcessGroup(proc, sig) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (process.platform !== "win32" && typeof proc.pid === "number") {
      process.kill(-proc.pid, sig);
      return;
    }
  } catch {
    // Fallback to direct kill.
  }
  try {
    proc.kill(sig);
  } catch {
    // Process already exited.
  }
}

async function stopOneProcess(proc, graceMs) {
  if (!proc || proc.exitCode !== null) return;
  const exitWait = new Promise((resolve) => {
    proc.once("exit", () => resolve());
    proc.once("close", () => resolve());
  });
  signalProcessGroup(proc, "SIGTERM");
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve("timeout"), graceMs);
    timer.unref?.();
  });
  const outcome = await Promise.race([exitWait.then(() => "exited"), timeout]);
  clearTimeout(timer);
  if (outcome === "timeout" && proc.exitCode === null) {
    signalProcessGroup(proc, "SIGKILL");
    await Promise.race([exitWait, new Promise((resolve) => setTimeout(resolve, 1500))]);
  }
}

export function createBrowserLauncherServer(options = {}) {
  const controlHost = options.controlHost ?? process.env.BROWSER_CONTROL_HOST ?? DEFAULT_CONTROL_HOST;
  const controlPort = Number(options.controlPort ?? process.env.BROWSER_CONTROL_PORT ?? DEFAULT_CONTROL_PORT);
  const cdpHost = options.cdpHost ?? process.env.BROWSER_CDP_HOST ?? DEFAULT_CDP_HOST;
  const cdpPort = Number(options.cdpPort ?? process.env.BROWSER_CDP_PORT ?? DEFAULT_CDP_PORT);
  const vncHost = options.vncHost ?? process.env.BROWSER_VNC_HOST ?? DEFAULT_VNC_HOST;
  const vncPortRaw = options.vncPort ?? process.env.BROWSER_VNC_PORT ?? DEFAULT_VNC_PORT;
  const vncPort = Number.isFinite(Number(vncPortRaw)) ? Math.max(0, Math.trunc(Number(vncPortRaw))) : DEFAULT_VNC_PORT;
  const displayNum = Number(options.displayNum ?? process.env.BROWSER_DISPLAY_NUM ?? DEFAULT_DISPLAY_NUM);
  const profileDir = options.profileDir ?? process.env.BROWSER_PROFILE_DIR ?? DEFAULT_PROFILE_DIR;
  const windowSize = options.windowSize ?? process.env.BROWSER_WINDOW_SIZE ?? DEFAULT_WINDOW_SIZE;
  const xvfbScreen = options.xvfbScreen ?? process.env.BROWSER_XVFB_SCREEN ?? DEFAULT_XVFB_SCREEN;
  const cdpBaseUrl = `http://${cdpHost}:${cdpPort}`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const spawnImpl = options.spawnImpl ?? spawn;
  const resolveChrome = options.resolveChrome ?? (() => findChromeBinary(process.env));
  const resolveTigerVnc = options.resolveTigerVnc ?? (() => (options.spawnImpl ? null : whichBinary("Xtigervnc")));
  const resolveOpenbox = options.resolveOpenbox ?? (() => (options.spawnImpl ? null : whichBinary("openbox")));
  const checkVncReady = options.checkVncReady ?? ((h, p) => isTcpPortReady(h, p));
  const startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;

  let child = null; // Primary Chromium (or xvfb-run wrapper) process
  let vncProc = null;
  let wmProc = null;
  let startPromise = null;
  let stopPromise = null;

  const isChildAlive = () => child !== null && child.exitCode === null && !child.killed;

  async function waitForCdp(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isChildAlive()) {
        throw new Error("Chromium exited before CDP became ready.");
      }
      if (await isCdpReady(cdpBaseUrl, fetchImpl)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, START_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out waiting for CDP at ${cdpBaseUrl} after ${timeoutMs}ms.`);
  }

  async function waitForVnc(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (vncProc && vncProc.exitCode !== null) {
        throw new Error("Xtigervnc exited before VNC port became ready.");
      }
      if (await checkVncReady(vncHost, vncPort)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(`Timed out waiting for VNC at ${vncHost}:${vncPort} after ${timeoutMs}ms.`);
  }

  async function startBrowser() {
    if (stopPromise !== null) await stopPromise;
    if (startPromise !== null) return startPromise;

    startPromise = (async () => {
      if (isChildAlive() && (await isCdpReady(cdpBaseUrl, fetchImpl))) {
        const vncReady = vncPort > 0 && vncProc !== null ? await checkVncReady(vncHost, vncPort) : false;
        return { ok: true, running: true, pid: child.pid ?? null, vncReady, vncPort: vncReady ? vncPort : null };
      }

      const chromeBin = resolveChrome();
      if (!chromeBin) {
        throw new Error("Could not locate Chromium binary.");
      }

      const tigerVncBin = vncPort > 0 ? resolveTigerVnc() : null;
      const chromeCommonArgs = [
        "--no-sandbox",
        "--test-type",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--disable-session-crashed-bubble",
        "--hide-crash-restore-bubble",
        "--no-first-run",
        "--no-default-browser-check",
        `--window-size=${windowSize}`,
        "--window-position=0,0",
        `--remote-debugging-address=${cdpHost}`,
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
      ];

      if (tigerVncBin) {
        const display = `:${displayNum}`;
        // Clean stale X11 lock files from any previous abrupt container crash.
        for (const stale of [`/tmp/.X${displayNum}-lock`, `/tmp/.X11-unix/X${displayNum}`]) {
          try {
            unlinkSync(stale);
          } catch {
            // Ignore when absent.
          }
        }
        const geometry = geometryFromWindowSize(windowSize);
        const vncArgs = [
          display,
          "-geometry",
          geometry,
          "-depth",
          "24",
          "-rfbport",
          String(vncPort),
          "-SecurityTypes",
          "None",
          "-AlwaysShared",
          "-AcceptSetDesktopSize=1",
          ...(vncHost === "127.0.0.1" || vncHost === "localhost" ? ["-localhost", "yes"] : ["-localhost", "no"]),
        ];
        const vProc = spawnImpl(tigerVncBin, vncArgs, {
          detached: process.platform !== "win32",
          stdio: ["ignore", "inherit", "inherit"],
          env: { ...process.env },
        });
        vncProc = vProc;
        vProc.on("exit", () => {
          if (vncProc === vProc) vncProc = null;
        });

        try {
          await waitForVnc(Math.min(10_000, startTimeoutMs));

          const displayEnv = { ...process.env, DISPLAY: display };
          const openboxBin = resolveOpenbox();
          if (openboxBin) {
            const rcPath = "/tmp/piko-openbox-rc.xml";
            try {
              writeFileSync(
                rcPath,
                [
                  '<?xml version="1.0" encoding="UTF-8"?>',
                  '<openbox_config xmlns="http://openbox.org/3.4/rc">',
                  "  <applications>",
                  '    <application class="*">',
                  "      <decor>no</decor>",
                  "      <maximized>yes</maximized>",
                  "    </application>",
                  "  </applications>",
                  "</openbox_config>",
                  "",
                ].join("\n"),
                "utf8",
              );
            } catch {
              // Ignore config write errors; openbox falls back to defaults.
            }
            const wmArgs = existsSync(rcPath) ? ["--config-file", rcPath] : [];
            const wProc = spawnImpl(openboxBin, wmArgs, {
              detached: process.platform !== "win32",
              stdio: ["ignore", "inherit", "inherit"],
              env: displayEnv,
            });
            wmProc = wProc;
            wProc.on("exit", () => {
              if (wmProc === wProc) wmProc = null;
            });
            // Let openbox claim the EWMH window manager selection before Chromium opens so
            // --start-maximized + dynamic SetDesktopSize reflow fill 100% edge-to-edge.
            await new Promise((resolve) => setTimeout(resolve, 250));
          }

          const cProc = spawnImpl(chromeBin, [...chromeCommonArgs, "--start-maximized", "about:blank"], {
            detached: process.platform !== "win32",
            stdio: ["ignore", "inherit", "inherit"],
            env: displayEnv,
          });
          child = cProc;
          cProc.on("exit", () => {
            if (child === cProc) child = null;
          });
          cProc.on("error", () => {
            if (child === cProc) child = null;
          });

          await waitForCdp(startTimeoutMs);
        } catch (error) {
          await stopBrowser().catch(() => {});
          throw error;
        }

        return { ok: true, running: true, pid: child?.pid ?? null, vncReady: true, vncPort };
      }

      // Fallback: xvfb-run (used when Xtigervnc is absent or in unit tests).
      const args = [
        "--auto-servernum",
        `--server-args=-screen 0 ${xvfbScreen} -ac`,
        chromeBin,
        ...chromeCommonArgs,
        "about:blank",
      ];

      const proc = spawnImpl("xvfb-run", args, {
        detached: process.platform !== "win32",
        stdio: ["ignore", "inherit", "inherit"],
        env: { ...process.env, DISPLAY: process.env.DISPLAY || `:${displayNum}` },
      });

      child = proc;
      proc.on("exit", () => {
        if (child === proc) child = null;
      });
      proc.on("error", () => {
        if (child === proc) child = null;
      });

      try {
        await waitForCdp(startTimeoutMs);
      } catch (error) {
        await stopBrowser().catch(() => {});
        throw error;
      }

      return { ok: true, running: true, pid: proc.pid ?? null, vncReady: false, vncPort: null };
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function stopBrowser() {
    if (stopPromise !== null) return stopPromise;

    stopPromise = (async () => {
      const cProc = child;
      const wProc = wmProc;
      const vProc = vncProc;
      // Stop Chromium first so it flushes cookies/storage cleanly into /browser-profile.
      await stopOneProcess(cProc, stopGraceMs);
      if (child === cProc) child = null;
      await stopOneProcess(wProc, 2_000);
      if (wmProc === wProc) wmProc = null;
      await stopOneProcess(vProc, 2_000);
      if (vncProc === vProc) vncProc = null;
      return { ok: true, running: false, pid: null, vncReady: false, vncPort: null };
    })();

    try {
      return await stopPromise;
    } finally {
      stopPromise = null;
    }
  }

  const sendJson = (res, statusCode, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${controlHost}:${controlPort}`}`);
    const method = (req.method ?? "GET").toUpperCase();

    try {
      if (method === "GET" && url.pathname === "/status") {
        const running = isChildAlive();
        const cdpReady = running ? await isCdpReady(cdpBaseUrl, fetchImpl) : false;
        const vncReady = running && vncPort > 0 && vncProc !== null
          ? await checkVncReady(vncHost, vncPort)
          : false;
        sendJson(res, 200, {
          running,
          pid: running ? (child?.pid ?? null) : null,
          cdpReady,
          vncReady,
          vncPort: vncReady ? vncPort : null,
        });
        return;
      }

      if (method === "POST" && url.pathname === "/start") {
        const result = await startBrowser();
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && url.pathname === "/stop") {
        const result = await stopBrowser();
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: "NOT_FOUND" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { ok: false, running: isChildAlive(), error: message });
    }
  });

  return {
    server,
    startBrowser,
    stopBrowser,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(controlPort, controlHost, () => {
          server.removeListener("error", reject);
          resolve(server.address());
        });
      }),
    close: async () => {
      await stopBrowser().catch(() => {});
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const launcher = createBrowserLauncherServer();
  const addr = await launcher.listen();
  const host = typeof addr === "object" && addr ? addr.address : DEFAULT_CONTROL_HOST;
  const port = typeof addr === "object" && addr ? addr.port : DEFAULT_CONTROL_PORT;
  console.info(`[browser-launcher] on-demand controller listening on http://${host}:${port} (dormant until POST /start)`);

  const shutdown = async () => {
    await launcher.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
