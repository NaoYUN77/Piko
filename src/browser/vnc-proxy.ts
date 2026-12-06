import { createConnection, type Socket } from "node:net";
import type { WsConnection } from "./ws-stream.js";

const VNC_HIGH_WATER_BYTES = 512 * 1024;
const CONNECT_RETRY_ATTEMPTS = 15;
const CONNECT_RETRY_DELAY_MS = 200;

export type VncBridgeOptions = {
  readonly host: string;
  readonly port: number;
  readonly onClose?: () => void;
};

async function connectTcpWithRetry(host: string, port: number, shouldAbort: () => boolean): Promise<Socket> {
  let lastError: unknown;
  for (let attempt = 0; attempt < CONNECT_RETRY_ATTEMPTS; attempt += 1) {
    if (shouldAbort()) throw new Error("WebSocket closed before VNC TCP connected");
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const tcp = createConnection({ host, port });
        const onConnect = () => {
          tcp.off("error", onError);
          tcp.setNoDelay(true);
          resolve(tcp);
        };
        const onError = (err: Error) => {
          tcp.off("connect", onConnect);
          tcp.destroy();
          reject(err);
        };
        tcp.once("connect", onConnect);
        tcp.once("error", onError);
      });
    } catch (error) {
      lastError = error;
      if (attempt + 1 < CONNECT_RETRY_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_DELAY_MS));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Failed to connect to VNC server");
}

/**
 * Raw RFC 6455 binary WebSocket <-> RFB TCP proxy (websockify equivalent, zero deps).
 * Preserves byte ordering with TCP pause/resume backpressure so stateful VNC frames
 * are never dropped or corrupted.
 */
export async function bridgeWsToVncTcp(ws: WsConnection, options: VncBridgeOptions): Promise<void> {
  let cleaned = false;
  let tcp: Socket | null = null;
  let queuedFromClient: Buffer[] = [];

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    queuedFromClient = [];
    if (tcp !== null && !tcp.destroyed) {
      tcp.destroy();
    }
    tcp = null;
    if (!ws.isClosed()) {
      ws.close(1000);
    }
    options.onClose?.();
  };

  ws.onBinary = (payload) => {
    if (cleaned) return;
    if (tcp === null) {
      if (queuedFromClient.length >= 32) {
        cleanup();
        return;
      }
      queuedFromClient.push(payload);
      return;
    }
    if (!tcp.destroyed) {
      try {
        tcp.write(payload);
      } catch {
        cleanup();
      }
    }
  };
  ws.onClose = cleanup;

  try {
    const connected = await connectTcpWithRetry(options.host, options.port, () => cleaned || ws.isClosed());
    if (cleaned || ws.isClosed()) {
      connected.destroy();
      cleanup();
      return;
    }
    tcp = connected;

    for (const pending of queuedFromClient) {
      if (!tcp.destroyed) tcp.write(pending);
    }
    queuedFromClient = [];

    ws.onDrain = () => {
      if (tcp !== null && !tcp.destroyed && tcp.isPaused()) {
        tcp.resume();
      }
    };

    tcp.on("data", (chunk: Buffer) => {
      if (cleaned || ws.isClosed()) return;
      const ok = ws.sendBinary(chunk);
      if (!ok || ws.writableLength() > VNC_HIGH_WATER_BYTES) {
        tcp?.pause();
      }
    });
    tcp.on("end", cleanup);
    tcp.on("close", cleanup);
    tcp.on("error", cleanup);
  } catch {
    if (!ws.isClosed()) {
      ws.close(1011);
    }
    cleanup();
  }
}
