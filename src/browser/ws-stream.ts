import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_INCOMING_FRAME_BYTES = 64 * 1024;
const DEFAULT_MAX_BACKPRESSURE_BYTES = 512 * 1024;

export type WsUpgradeOptions = {
  /** Optional Sec-WebSocket-Protocol value to echo back when offered by the client (e.g. "binary" for noVNC). */
  readonly subprotocol?: string;
  /** Maximum incoming single-message bytes (defaults to 64 KiB; raise for VNC clipboard transfers). */
  readonly maxIncomingBytes?: number;
  /** Drop sendBinary when socket buffer exceeds this threshold; set 0 to never drop (for stateful byte streams like RFB). */
  readonly maxBackpressureBytes?: number;
};

export type WsConnection = {
  readonly sendBinary: (payload: Buffer) => boolean;
  readonly sendText: (text: string) => boolean;
  readonly sendJson: (payload: unknown) => boolean;
  readonly sendPing: () => void;
  readonly close: (code?: number) => void;
  readonly isClosed: () => boolean;
  readonly writableLength: () => number;
  onText: ((text: string) => void) | null;
  onBinary: ((payload: Buffer) => void) | null;
  onDrain: (() => void) | null;
  onClose: (() => void) | null;
};

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

export function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  try {
    socket.end(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer = Buffer.alloc(0),
  options: WsUpgradeOptions = {},
): WsConnection | null {
  const upgrade = req.headers.upgrade;
  const key = req.headers["sec-websocket-key"];
  if (typeof upgrade !== "string" || upgrade.toLowerCase() !== "websocket") return null;
  if (typeof key !== "string" || key.trim() === "") return null;

  const maxIncomingBytes = options.maxIncomingBytes ?? DEFAULT_MAX_INCOMING_FRAME_BYTES;
  const maxBackpressureBytes = options.maxBackpressureBytes ?? DEFAULT_MAX_BACKPRESSURE_BYTES;

  const accept = createHash("sha1")
    .update(`${key.trim()}${WS_MAGIC_GUID}`)
    .digest("base64");

  const offeredProtocols = typeof req.headers["sec-websocket-protocol"] === "string"
    ? req.headers["sec-websocket-protocol"].split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const chosenProtocol = options.subprotocol !== undefined && offeredProtocols.includes(options.subprotocol)
    ? options.subprotocol
    : undefined;

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      ...(chosenProtocol === undefined ? [] : [`Sec-WebSocket-Protocol: ${chosenProtocol}`]),
      "",
      "",
    ].join("\r\n"),
  );

  let closed = false;
  let recvBuffer: Buffer = Buffer.alloc(0);
  let recvQueue: Buffer[] = [];
  let recvQueuedBytes = 0;
  let expectedFrameBytes = 2;
  let fragmentedOpcode: number | null = null;
  let fragmentedChunks: Buffer[] = [];
  let fragmentedBytes = 0;

  function flushRecvQueue(): void {
    if (recvQueue.length === 0) return;
    if (recvBuffer.length === 0) {
      recvBuffer = recvQueue.length === 1 ? recvQueue[0]! : Buffer.concat(recvQueue, recvQueuedBytes);
    } else {
      recvBuffer = Buffer.concat([recvBuffer, ...recvQueue], recvBuffer.length + recvQueuedBytes);
    }
    recvQueue = [];
    recvQueuedBytes = 0;
  }

  const conn: WsConnection = {
    sendBinary(payload: Buffer): boolean {
      if (closed || socket.destroyed) return false;
      if (maxBackpressureBytes > 0 && socket.writableLength > maxBackpressureBytes) return false;
      try {
        return socket.write(encodeWsFrame(0x2, payload));
      } catch {
        markClosed();
        return false;
      }
    },
    sendText(text: string): boolean {
      if (closed || socket.destroyed) return false;
      try {
        socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
        return true;
      } catch {
        markClosed();
        return false;
      }
    },
    sendJson(payload: unknown): boolean {
      return conn.sendText(JSON.stringify(payload));
    },
    sendPing(): void {
      if (closed || socket.destroyed) return;
      try {
        socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
      } catch {
        markClosed();
      }
    },
    close(code = 1000): void {
      if (closed) return;
      const body = Buffer.allocUnsafe(2);
      body.writeUInt16BE(code, 0);
      try {
        if (!socket.destroyed) socket.write(encodeWsFrame(0x8, body));
      } catch {
      }
      markClosed();
      try {
        socket.end();
        socket.destroy();
      } catch {
      }
    },
    isClosed: () => closed,
    writableLength: () => socket.writableLength,
    onText: null,
    onBinary: null,
    onDrain: null,
    onClose: null,
  };

  function markClosed(): void {
    if (closed) return;
    closed = true;
    conn.onClose?.();
    if (!socket.destroyed) {
      socket.destroy();
    }
  }

  function dispatchMessage(opcode: number, payload: Buffer): void {
    if (opcode === 0x1) {
      try {
        conn.onText?.(payload.toString("utf8"));
      } catch {
      }
    } else if (opcode === 0x2) {
      try {
        conn.onBinary?.(payload);
      } catch {
      }
    }
  }

  function processBuffer(): void {
    flushRecvQueue();
    while (recvBuffer.length >= 2) {
      const byte0 = recvBuffer[0]!;
      const byte1 = recvBuffer[1]!;
      const fin = (byte0 & 0x80) !== 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (recvBuffer.length < 4) {
          expectedFrameBytes = 4;
          return;
        }
        payloadLen = recvBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (recvBuffer.length < 10) {
          expectedFrameBytes = 10;
          return;
        }
        const bigLen = recvBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(maxIncomingBytes)) {
          conn.close(1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > maxIncomingBytes) {
        conn.close(1009);
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const totalLength = offset + maskBytes + payloadLen;
      if (recvBuffer.length < totalLength) {
        expectedFrameBytes = totalLength;
        return;
      }
      expectedFrameBytes = 2;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const mask = recvBuffer.subarray(offset, offset + 4);
        const data = recvBuffer.subarray(offset + 4, totalLength);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = data[i]! ^ mask[i & 3]!;
        }
      } else {
        recvBuffer.copy(payload, 0, offset, totalLength);
      }

      recvBuffer = recvBuffer.subarray(totalLength);

      if (opcode === 0x8) {
        conn.close(1000);
        return;
      }
      if (opcode === 0x9) {
        if (!closed && !socket.destroyed) {
          try {
            socket.write(encodeWsFrame(0xa, payload));
          } catch {
            markClosed();
            return;
          }
        }
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x0) {
        if (fragmentedOpcode === null) {
          conn.close(1002);
          return;
        }
        fragmentedBytes += payload.length;
        if (fragmentedBytes > maxIncomingBytes) {
          conn.close(1009);
          return;
        }
        fragmentedChunks.push(payload);
        if (fin) {
          const fullOpcode = fragmentedOpcode;
          const fullPayload = Buffer.concat(fragmentedChunks);
          fragmentedOpcode = null;
          fragmentedChunks = [];
          fragmentedBytes = 0;
          dispatchMessage(fullOpcode, fullPayload);
        }
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          dispatchMessage(opcode, payload);
        } else {
          fragmentedOpcode = opcode;
          fragmentedChunks = [payload];
          fragmentedBytes = payload.length;
        }
      }
    }
  }

  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    if (chunk.length > 0) {
      recvQueue.push(chunk);
      recvQueuedBytes += chunk.length;
    }
    const totalPending = recvBuffer.length + recvQueuedBytes;
    if (totalPending >= expectedFrameBytes) {
      processBuffer();
    }
    if (!closed && recvBuffer.length + recvQueuedBytes > maxIncomingBytes * 2) {
      conn.close(1009);
      return;
    }
  });
  socket.on("drain", () => {
    if (!closed) conn.onDrain?.();
  });
  socket.on("close", markClosed);
  socket.on("end", markClosed);
  socket.on("error", markClosed);

  if (head.length > 0) {
    recvBuffer = Buffer.from(head);
    queueMicrotask(() => {
      if (!closed && recvBuffer.length > 0) processBuffer();
    });
  }

  return conn;
}
