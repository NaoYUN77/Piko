import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import type { CdpBrowserClient } from "../src/browser/cdp-client.js";
import { BrowserSessionManager } from "../src/browser/session-manager.js";
import { bridgeWsToVncTcp } from "../src/browser/vnc-proxy.js";
import { acceptWebSocketUpgrade, encodeWsFrame, type WsConnection } from "../src/browser/ws-stream.js";
import { AgentGate } from "../src/http/agent-gate.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import { createMemoryFs } from "../src/memory-fs.js";
import { MemoryFsError } from "../src/memory/fs/contracts.js";
import { ReminderError, ReminderStore } from "../src/reminders.js";
import type { RoutineSchedule, RoutinesConfig, Weekday } from "../src/routines/protocol.js";
import { WEEKDAYS } from "../src/routines/protocol.js";
import { createRoutines } from "../src/routines/runtime.js";
import { nextOccurrence } from "../src/routines/schedule.js";
import { SqliteRoutineStore } from "../src/routines/store.js";
import { localParts, minutesOfDay, timeOfDayParts } from "../src/routines/time.js";
import { RuntimeError } from "../src/runtime/contracts.js";
import { SqliteRuntimeEventStore } from "../src/runtime/events-store.js";
import { openRuntimeHost } from "../src/runtime/host.js";
import { ArtifactError } from "../src/runtime/oneshot/artifact-store.js";
import { backoffSeconds } from "../src/watchers/poll.js";
import type { WatchersConfig } from "../src/watchers/protocol.js";
import { SqliteWatchStore, WatchError } from "../src/watchers/store.js";
import { createWatchersExtension, parseFeedTarget } from "../src/watchers/tools.js";
import { fakeAgent, fixtureSelection } from "./http-testkit.js";

// ============================================================================
// Deterministic Seeded PRNG (Mulberry32) & Property Harness
// ============================================================================

const BASE_SEED = 0x50_49_4b_4f; // "PIKO"

class SeededRng {
  #state: number;

  constructor(seed: number) {
    this.#state = seed >>> 0;
  }

  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.#state ^ (this.#state >>> 15), 1 | this.#state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  }

  int(minInclusive: number, maxInclusive: number): number {
    return minInclusive + Math.floor(this.next() * (maxInclusive - minInclusive + 1));
  }

  bool(pTrue = 0.5): boolean {
    return this.next() < pTrue;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }

  bytes(length: number): Buffer {
    const buf = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 4) {
      const word = (this.next() * 0x1_0000_0000) >>> 0;
      const rem = Math.min(4, length - i);
      for (let j = 0; j < rem; j += 1) {
        buf[i + j] = (word >>> (j * 8)) & 0xff;
      }
    }
    return buf;
  }
}

async function runProperty(
  name: string,
  trials: number,
  seed: number,
  body: (rng: SeededRng, trial: number) => void | Promise<void>,
): Promise<void> {
  const rng = new SeededRng(seed);
  for (let trial = 0; trial < trials; trial += 1) {
    try {
      await body(rng, trial);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new assert.AssertionError({
        message: `[property:${name}] counterexample at seed=0x${seed.toString(16)} trial=${trial}: ${detail}`,
        actual: detail,
        expected: "property holds",
      });
    }
  }
}

// ============================================================================
// Helpers for RFC 6455 WebSocket Framing Tests
// ============================================================================

class MemoryDuplex extends Duplex {
  readonly written: Buffer[] = [];
  override _read(): void {}
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.written.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
    callback();
  }
}

function encodeClientFrame(
  opcode: number,
  payload: Buffer,
  maskKey: Buffer,
  options: { readonly fin?: boolean; readonly masked?: boolean; readonly forceLenCode?: 126 | 127 } = {},
): Buffer {
  const fin = options.fin ?? true;
  const masked = options.masked ?? true;
  const len = payload.length;
  const maskBit = masked ? 0x80 : 0x00;

  let header: Buffer;
  if (options.forceLenCode === 127 || len >= 65_536) {
    header = Buffer.allocUnsafe(10);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  } else if (options.forceLenCode === 126 || len >= 126) {
    header = Buffer.allocUnsafe(4);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(2);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = maskBit | len;
  }

  if (!masked) return Buffer.concat([header, payload]);

  const maskedPayload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    maskedPayload[i] = payload[i]! ^ maskKey[i & 3]!;
  }
  return Buffer.concat([header, maskKey, maskedPayload]);
}

function decodeServerFrames(raw: Buffer): Array<{ opcode: number; payload: Buffer }> {
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  let offset = 0;
  while (offset + 2 <= raw.length) {
    const opcode = raw[offset]! & 0x0f;
    let len = raw[offset + 1]! & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > raw.length) break;
      len = raw.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > raw.length) break;
      len = Number(raw.readBigUInt64BE(pos));
      pos += 8;
    }
    if (pos + len > raw.length) break;
    frames.push({ opcode, payload: raw.subarray(pos, pos + len) });
    offset = pos + len;
  }
  assert.equal(offset, raw.length, "server wire output must end on an exact frame boundary");
  return frames;
}

function fakeUpgradeReq(): IncomingMessage {
  return {
    headers: {
      upgrade: "websocket",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-protocol": "binary",
    },
  } as unknown as IncomingMessage;
}

// ============================================================================
// TRACK A.1 — RFC 6455 WebSocket Framing (ws-stream.ts)
// ============================================================================

test("property[ws-stream]: lossless RFC 6455 round-trip across 0..130_000B, random masking, chunking & interleaved ping/pong", async () => {
  await runProperty("ws-stream-roundtrip", 150, BASE_SEED + 1, (rng, trial) => {
    const socket = new MemoryDuplex();
    const conn = acceptWebSocketUpgrade(fakeUpgradeReq(), socket, Buffer.alloc(0), {
      subprotocol: "binary",
      maxIncomingBytes: 256 * 1024,
      maxBackpressureBytes: 0,
    });
    assert.ok(conn !== null);
    socket.written.length = 0; // discard HTTP 101 handshake

    // Cover all 3 RFC 6455 length encodings explicitly plus random sizes up to 130_000 bytes.
    let size: number;
    if (trial % 5 === 0) size = rng.int(0, 125); // 7-bit
    else if (trial % 5 === 1) size = rng.pick([0, 1, 125, 126, 127, 65_535, 65_536, 130_000]); // boundary lengths
    else if (trial % 5 === 2) size = rng.int(126, 65_535); // 16-bit extended
    else if (trial % 5 === 3) size = rng.int(65_536, 130_000); // 64-bit extended
    else size = rng.int(0, 16_384);

    const expectedPayload = rng.bytes(size);
    const maskKey = rng.bytes(4);
    const pingPayload = rng.bytes(rng.int(0, 32));
    const pongPayload = rng.bytes(rng.int(0, 16));

    const wireParts: Buffer[] = [];
    // Randomly interleave ping before, during (fragmented), or after the binary message.
    const fragment = size > 1 && rng.bool(0.35);
    if (rng.bool(0.5)) {
      wireParts.push(encodeClientFrame(0x9, pingPayload, rng.bytes(4)));
    }
    if (fragment) {
      const split1 = rng.int(1, size - 1);
      wireParts.push(encodeClientFrame(0x2, expectedPayload.subarray(0, split1), maskKey, { fin: false }));
      // RFC 6455 §5.4: control frames (ping/pong) may be injected between fragments
      wireParts.push(encodeClientFrame(0xa, pongPayload, rng.bytes(4)));
      wireParts.push(encodeClientFrame(0x9, pingPayload, rng.bytes(4)));
      wireParts.push(encodeClientFrame(0x0, expectedPayload.subarray(split1), rng.bytes(4), { fin: true }));
    } else {
      wireParts.push(encodeClientFrame(0x2, expectedPayload, maskKey));
      wireParts.push(encodeClientFrame(0x9, pingPayload, rng.bytes(4)));
      wireParts.push(encodeClientFrame(0xa, pongPayload, rng.bytes(4)));
    }

    const fullWire = Buffer.concat(wireParts);
    const receivedBinary: Buffer[] = [];
    conn.onBinary = (buf) => receivedBinary.push(Buffer.from(buf));

    // Split wire stream into arbitrary chunks (including 1-byte torture chunks on smaller payloads)
    let cursor = 0;
    const maxChunk = size > 8_192 ? rng.int(64, 16_384) : rng.int(1, Math.max(1, Math.min(64, fullWire.length)));
    while (cursor < fullWire.length) {
      const step = rng.int(1, maxChunk);
      const slice = fullWire.subarray(cursor, Math.min(fullWire.length, cursor + step));
      socket.emit("data", slice);
      cursor += slice.length;
    }

    assert.equal(conn.isClosed(), false, `connection closed unexpectedly for size=${size}`);
    assert.equal(receivedBinary.length, 1, `expected 1 binary message for size=${size}`);
    assert.equal(Buffer.compare(receivedBinary[0]!, expectedPayload), 0, `payload mismatch for size=${size}`);

    // Verify server pong responses echoed exact ping payloads & test encodeWsFrame round-trip
    const serverOut = Buffer.concat(socket.written);
    const serverFrames = decodeServerFrames(serverOut);
    assert.ok(serverFrames.length >= 1, "expected at least one pong frame");
    for (const f of serverFrames) {
      assert.equal(f.opcode, 0xa, "expected pong opcode 0xa");
      assert.equal(Buffer.compare(f.payload, pingPayload), 0, "pong payload must echo ping payload");
    }

    // Verify encodeWsFrame lossless decode on the exact same payload
    const encoded = encodeWsFrame(0x2, expectedPayload);
    const decoded = decodeServerFrames(encoded);
    assert.equal(decoded.length, 1);
    assert.equal(decoded[0]!.opcode, 0x2);
    assert.equal(Buffer.compare(decoded[0]!.payload, expectedPayload), 0);

    conn.close();
  });
});

test("counterexample[ws-stream]: frames pipelined in upgrade head and multi-frame bursts > 2*maxIncomingBytes are never lost or spuriously 1009-killed", async () => {
  // Counterexample 1: client pipelines first binary frame in HTTP upgrade `head`
  const headPayload = Buffer.from("RFB 003.008\n", "ascii");
  const headFrame = encodeClientFrame(0x2, headPayload, Buffer.from([1, 2, 3, 4]));
  const socket1 = new MemoryDuplex();
  const conn1 = acceptWebSocketUpgrade(fakeUpgradeReq(), socket1, headFrame, { maxIncomingBytes: 64 * 1024 });
  assert.ok(conn1 !== null);
  const receivedHead: Buffer[] = [];
  conn1.onBinary = (buf) => receivedHead.push(Buffer.from(buf));
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  assert.equal(receivedHead.length, 1, "frame passed in upgrade head must be delivered after caller attaches onBinary");
  assert.equal(Buffer.compare(receivedHead[0]!, headPayload), 0);
  conn1.close();

  // Counterexample 2: 3 valid 40 KiB frames pipelined in one TCP chunk (> 2 * 64 KiB cap)
  const socket2 = new MemoryDuplex();
  const conn2 = acceptWebSocketUpgrade(fakeUpgradeReq(), socket2, Buffer.alloc(0), { maxIncomingBytes: 64 * 1024 });
  assert.ok(conn2 !== null);
  const receivedBurst: Buffer[] = [];
  conn2.onBinary = (buf) => receivedBurst.push(Buffer.from(buf));
  const p1 = Buffer.alloc(48 * 1024, 0x11);
  const p2 = Buffer.alloc(48 * 1024, 0x22);
  const p3 = Buffer.alloc(48 * 1024, 0x33);
  const burst = Buffer.concat([
    encodeClientFrame(0x2, p1, Buffer.from([9, 8, 7, 6])),
    encodeClientFrame(0x2, p2, Buffer.from([5, 4, 3, 2])),
    encodeClientFrame(0x2, p3, Buffer.from([1, 2, 3, 4])),
  ]);
  socket2.emit("data", burst);
  assert.equal(conn2.isClosed(), false, "valid pipelined frames <= maxIncomingBytes must not trigger 1009");
  assert.equal(receivedBurst.length, 3);
  assert.equal(Buffer.compare(receivedBurst[2]!, p3), 0);
  conn2.close();
});

// ============================================================================
// TRACK A.2 — Routines Scheduler, Store & Runtime
// ============================================================================

test("property[routines/schedule]: strict monotonicity & window confinement across 300 random instants including DST transitions", async () => {
  const zones = ["America/New_York", "Europe/London", "Asia/Shanghai"] as const;
  // Anchor around DST transitions in 2026:
  // US spring-forward: 2026-03-08 02:00 EST -> 03:00 EDT (07:00Z)
  // UK spring-forward: 2026-03-29 01:00 GMT -> 02:00 BST (01:00Z)
  // UK fall-back:      2026-10-25 02:00 BST -> 01:00 GMT (01:00Z)
  // US fall-back:      2026-11-01 02:00 EDT -> 01:00 EST (06:00Z)
  const dstAnchors = [
    Date.parse("2026-03-08T06:00:00.000Z"),
    Date.parse("2026-03-29T00:00:00.000Z"),
    Date.parse("2026-10-25T00:00:00.000Z"),
    Date.parse("2026-11-01T05:00:00.000Z"),
  ];

  await runProperty("routines-nextOccurrence-monotonicity", 300, BASE_SEED + 2, (rng, trial) => {
    const tz = rng.pick(zones);
    const afterMs = trial < 180
      ? rng.pick(dstAnchors) + rng.int(-4 * 3_600_000, 4 * 3_600_000)
      : Date.parse("2026-01-01T00:00:00.000Z") + rng.int(0, 365 * 86_400_000);
    const after = new Date(afterMs);

    const pad2 = (n: number) => String(n).padStart(2, "0");
    const kind = rng.pick(["daily", "weekly", "every", "every-window"] as const);
    let spec: RoutineSchedule;
    if (kind === "daily") {
      const hour = trial % 3 === 0 ? rng.pick([0, 1, 2, 3]) : rng.int(0, 23);
      const min = rng.int(0, 59);
      spec = { kind: "daily", at: `${pad2(hour)}:${pad2(min)}` };
    } else if (kind === "weekly") {
      const count = rng.int(1, 7);
      const picked = new Set<number>();
      while (picked.size < count) picked.add(rng.int(0, WEEKDAYS.length - 1));
      const hour = rng.int(0, 23);
      const min = rng.int(0, 59);
      spec = { kind: "weekly", days: [...picked].sort((a, b) => a - b), at: `${pad2(hour)}:${pad2(min)}` };
    } else if (kind === "every") {
      spec = { kind: "every", minutes: rng.int(5, 240) };
    } else {
      const startMin = trial % 2 === 0 ? rng.int(60, 180) : rng.int(0, 22 * 60);
      const endMin = Math.min(23 * 60 + 59, startMin + rng.int(10, 180));
      const from = `${pad2(Math.floor(startMin / 60))}:${pad2(startMin % 60)}`;
      const to = `${pad2(Math.floor(endMin / 60))}:${pad2(endMin % 60)}`;
      spec = { kind: "every", minutes: rng.int(5, 60), from, to };
    }

    const next = nextOccurrence(spec, after, tz);
    assert.ok(
      next.getTime() > after.getTime(),
      `non-monotonic: tz=${tz} spec=${JSON.stringify(spec)} after=${after.toISOString()} next=${next.toISOString()}`,
    );

    // Chained monotonicity: advancing from `next` again must keep strictly increasing
    const next2 = nextOccurrence(spec, next, tz);
    assert.ok(
      next2.getTime() > next.getTime(),
      `chained non-monotonic: tz=${tz} spec=${JSON.stringify(spec)} next=${next.toISOString()} next2=${next2.toISOString()}`,
    );

    // For windowed every schedules, verify local wall time respects [from, to) unless spring-forward skipped `from`
    if (spec.kind === "every" && spec.from !== undefined && spec.to !== undefined) {
      const p = localParts(next, tz);
      const m = minutesOfDay(p);
      const fromMin = minutesOfDay(timeOfDayParts(spec.from));
      const toMin = minutesOfDay(timeOfDayParts(spec.to));
      const isSpringGap = (tz === "America/New_York" && p.month === 3 && p.day === 8 && fromMin >= 120 && fromMin < 180)
        || (tz === "Europe/London" && p.month === 3 && p.day === 29 && fromMin >= 60 && fromMin < 120);
      if (!isSpringGap) {
        assert.ok(
          m >= fromMin && m < toMin,
          `window escape: tz=${tz} spec=${JSON.stringify(spec)} after=${after.toISOString()} next=${next.toISOString()} local=${pad2(p.hour)}:${pad2(p.minute)}`,
        );
      }
    }
  });
});

test("counterexample[routines/schedule]: windowed every schedule during DST fall-back overlap stays inside [from, to)", () => {
  // 2026-11-01 in America/New_York: 01:35 EDT = 05:35Z; +30m = 06:05Z = 01:05 EST (before 01:30!)
  const spec: RoutineSchedule = { kind: "every", minutes: 30, from: "01:30", to: "01:45" };
  const after = new Date("2026-11-01T05:35:00.000Z");
  const next = nextOccurrence(spec, after, "America/New_York");
  assert.ok(next.getTime() > after.getTime());
  const local = localParts(next, "America/New_York");
  const minute = minutesOfDay(local);
  assert.ok(
    minute >= 90 && minute < 105,
    `expected local time inside [01:30, 01:45), got ${local.hour}:${String(local.minute).padStart(2, "0")} (${next.toISOString()})`,
  );
});

test("property[routines/store+runtime]: kind='once' executes at-most-once, auto-retires across arbitrary future jumps, and claimDue/claimRun preserve slot uniqueness", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-prop-routines-"));
  try {
    const config: RoutinesConfig = {
      enabled: true,
      paused: false,
      timezone: "Asia/Shanghai",
      maxPerOwner: 500,
      minIntervalMinutes: 5,
      maxRunsPerDay: 0,
      runTimeoutMs: 60_000,
      summaryEnabled: false,
      summaryLocalTime: "21:00",
      retentionDays: 90,
    };

    // Property A: kind='once' at-most-once execution & auto-retirement across 100 random clock jump sequences
    await runProperty("routines-once-at-most-once", 100, BASE_SEED + 3, async (rng, trial) => {
      const storePath = join(dir, `once-${trial}.sqlite`);
      let nowMs = Date.parse("2026-11-14T00:00:00.000Z") + rng.int(0, 86_400_000);
      const now = () => new Date(nowMs);
      const store = new SqliteRoutineStore(storePath, { now });
      let executions = 0;
      const runtime = createRoutines({
        store,
        config,
        chatId: "chat-prop",
        now,
        log: () => {},
        deliver: async () => "m1",
        run: async () => {
          executions += 1;
          return { conversationId: 1, text: rng.bool(0.3) ? "NO_REPORT" : "done" };
        },
      });
      try {
        const delayMs = rng.int(60_000, 3_600_000);
        const runAt = new Date(nowMs + delayMs).toISOString();
        const mode = rng.bool() ? "agent" : "notify";
        const created = store.create({
          chatId: "chat-prop",
          title: `once-${trial}`,
          timezone: "Asia/Shanghai",
          mode,
          ...(mode === "agent" ? { brief: "run once" } : { text: "ping once" }),
          delivery: rng.bool() ? "always" : "report",
          schedule: { kind: "once", at: runAt },
          now: now(),
        });

        // Apply 6 random forward clock jumps (some before due, some within grace, some far beyond grace)
        const steps = rng.int(4, 7);
        for (let s = 0; s < steps; s += 1) {
          nowMs += rng.int(0, 12 * 3_600_000);
          await runtime.tickOnce();
          // Also hit claimDue directly repeatedly at the same instant
          store.claimDue(now(), 6);
        }

        const finalView = store.get(created.id);
        assert.ok(finalView !== undefined);
        if (nowMs >= Date.parse(runAt)) {
          assert.equal(finalView.status, "stopped", "once routine must auto-retire to stopped after due instant passes (even on missed window)");
          assert.ok(executions <= 1, `once routine executed ${executions} times (> 1)`);
          assert.ok(store.runs(created.id).length <= 1, "once routine must create at most 1 scheduled run");
        }
      } finally {
        await runtime.stop();
        store.close();
      }
    });

    // Property B: claimDue + claimRun slot uniqueness across 120 random repeated ticks
    await runProperty("routines-slot-uniqueness", 120, BASE_SEED + 4, (rng, trial) => {
      const storePath = join(dir, `slots-${trial}.sqlite`);
      let nowMs = Date.parse("2026-11-14T00:00:00.000Z");
      const now = () => new Date(nowMs);
      const store = new SqliteRoutineStore(storePath, { now });
      try {
        const view = store.create({
          chatId: "chat-slot",
          title: `every-${trial}`,
          timezone: "Asia/Shanghai",
          mode: "notify",
          text: "tick",
          delivery: "always",
          schedule: { kind: "every", minutes: rng.pick([5, 15, 30, 60]) },
          now: now(),
        });
        const seenKeys = new Set<string>();
        const seenRunIds = new Set<number>();
        for (let step = 0; step < 8; step += 1) {
          nowMs += rng.int(0, 90 * 60_000);
          // Repeat claimDue twice at the same instant
          const c1 = store.claimDue(now(), 6);
          const c2 = store.claimDue(now(), 6);
          assert.equal(c2.length, 0, "immediate second claimDue at same instant must claim 0 slots");
          for (const item of c1) {
            assert.equal(seenKeys.has(item.run.runKey), false, `duplicate runKey ${item.run.runKey}`);
            seenKeys.add(item.run.runKey);
          }
          // Drain claimRun: each queued run must be claimed at most once
          let claimed = store.claimRun(now(), 60_000);
          while (claimed !== undefined) {
            assert.equal(seenRunIds.has(claimed.id), false, `run ${claimed.id} claimed twice`);
            seenRunIds.add(claimed.id);
            store.finish(claimed.id, "succeeded", { reply: "ok" });
            claimed = store.claimRun(now(), 60_000);
          }
        }
        // Verify unique run_keys persisted in DB
        const allRuns = store.runs(view.id, 100);
        assert.equal(new Set(allRuns.map((r) => r.runKey)).size, allRuns.length);
      } finally {
        store.close();
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("counterexample[routines/store+runtime]: kind='once' retires on MISSED_WINDOW, DAILY_LIMIT, and recover(); terminal runs cannot be overwritten by finish/retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-ce-routines-"));
  try {
    // 1. MISSED_WINDOW must retire kind='once' to stopped (not zombie active with 9999-12-31)
    let nowMs = Date.parse("2026-11-14T00:00:00.000Z");
    const store = new SqliteRoutineStore(join(dir, "ce.sqlite"), { now: () => new Date(nowMs) });
    try {
      const r1 = store.create({
        chatId: "c1",
        title: "missed once",
        timezone: "Asia/Shanghai",
        mode: "notify",
        text: "hi",
        delivery: "always",
        schedule: { kind: "once", at: "2026-11-14T01:00:00.000Z" },
        now: new Date(nowMs),
      });
      nowMs = Date.parse("2026-11-14T10:00:00.000Z"); // 9h late > 6h grace
      const claimed = store.claimDue(new Date(nowMs), 6);
      assert.equal(claimed.length, 0);
      assert.equal(store.get(r1.id)?.status, "stopped", "MISSED_WINDOW once routine must auto-stop");

      // 2. recover() on an interrupted kind='once' run must also retire the routine
      const r2 = store.create({
        chatId: "c1",
        title: "crashed once",
        timezone: "Asia/Shanghai",
        mode: "agent",
        brief: "work",
        delivery: "always",
        schedule: { kind: "once", at: "2026-11-14T10:05:00.000Z" },
        now: new Date(nowMs),
      });
      nowMs = Date.parse("2026-11-14T10:06:00.000Z");
      store.claimDue(new Date(nowMs), 6);
      const running = store.claimRun(new Date(nowMs), 60_000);
      assert.ok(running !== undefined);
      assert.equal(store.recover(), 1);
      assert.equal(store.get(r2.id)?.status, "stopped", "recover() on crashed once routine must retire it");

      // 3. Terminal run immutability: finish() and retry() must NOT overwrite an already-succeeded run
      const r3 = store.create({
        chatId: "c1",
        title: "terminal guard",
        timezone: "Asia/Shanghai",
        mode: "notify",
        text: "hi",
        delivery: "always",
        schedule: { kind: "daily", at: "08:00" },
        now: new Date(nowMs),
      });
      const manual = store.enqueueManual(r3.id, new Date(nowMs));
      const claimedRun = store.claimRun(new Date(nowMs), 60_000);
      assert.equal(claimedRun?.id, manual.id);
      store.finish(manual.id, "succeeded", { reply: "final" });
      store.finish(manual.id, "failed", { errorCode: "STALE_OVERWRITE" });
      store.retry(manual.id, new Date(nowMs));
      const persisted = store.runs(r3.id).find((x) => x.id === manual.id);
      assert.equal(persisted?.status, "succeeded", "terminal run must never be mutated or resurrected");
      assert.equal(persisted?.reply, "final");

      // 4. DAILY_LIMIT skip must also retire a kind='once' routine
      const r4 = store.create({
        chatId: "c1",
        title: "daily-capped once",
        timezone: "Asia/Shanghai",
        mode: "agent",
        brief: "work",
        delivery: "always",
        schedule: { kind: "once", at: "2026-11-14T10:10:00.000Z" },
        now: new Date(nowMs),
      });
      // Seed 1 finished agent run today so maxRunsPerDay=1 is already hit
      const seedRun = store.enqueueManual(r3.id, new Date(nowMs));
      store.finish(seedRun.id, "succeeded", { reply: "ok" });
      // Ensure r3 is agent? Actually use a dedicated agent routine for cap
      const rAgent = store.create({
        chatId: "c1",
        title: "cap seed",
        timezone: "Asia/Shanghai",
        mode: "agent",
        brief: "seed",
        delivery: "always",
        schedule: { kind: "daily", at: "23:00" },
        now: new Date(nowMs),
      });
      const seedAgent = store.enqueueManual(rAgent.id, new Date(nowMs));
      store.finish(seedAgent.id, "succeeded", { reply: "ok" });

      nowMs = Date.parse("2026-11-14T10:11:00.000Z");
      const rt = createRoutines({
        store,
        config: {
          enabled: true,
          paused: false,
          timezone: "Asia/Shanghai",
          maxPerOwner: 50,
          minIntervalMinutes: 5,
          maxRunsPerDay: 1,
          runTimeoutMs: 60_000,
          summaryEnabled: false,
          summaryLocalTime: "21:00",
          retentionDays: 90,
        },
        chatId: "c1",
        now: () => new Date(nowMs),
        log: () => {},
        deliver: async () => "m1",
        run: async () => ({ conversationId: 1, text: "never" }),
      });
      await rt.tickOnce();
      await rt.stop();
      assert.equal(store.get(r4.id)?.status, "stopped", "DAILY_LIMIT skip on kind='once' must retire it");
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// TRACK A.3 — Reminders State Machine (src/reminders.ts)
// ============================================================================

test("property[reminders]: exactly-once transitions, strict cancel guard, idempotency & wakeup listener across 150 trials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-prop-reminders-"));
  try {
    await runProperty("reminders-state-machine", 150, BASE_SEED + 5, (rng, trial) => {
      let nowMs = Date.parse("2026-11-05T00:00:00.000Z") + trial * 3_600_000;
      const store = new ReminderStore(join(dir, `rem-${trial}.sqlite`), {
        now: () => new Date(nowMs),
        limits: { maxPending: 100, maxPerHour: 100, horizonDays: 366 },
      });
      try {
        let wakes = 0;
        const unsub = store.subscribe(() => { wakes += 1; });

        const idemKey = `idem-${trial}-${rng.int(1, 9999)}`;
        const dueOffsetMs = rng.int(10_000, 600_000);
        const first = store.create({
          chatId: "chat-1",
          ownerId: "owner-1",
          content: `task ${trial}`,
          triggerAt: new Date(nowMs + dueOffsetMs).toISOString(),
          timezone: "Asia/Shanghai",
          idempotencyKey: idemKey,
        });
        assert.equal(first.created, true);
        assert.equal(first.reminder.status, "pending");
        assert.equal(wakes, 1, "create() must fire subscribe() wakeup listener");

        // Duplicate create with same idempotencyKey must NEVER duplicate or wake again
        const dup = store.create({
          chatId: "chat-1",
          ownerId: "owner-1",
          content: `different body ${trial}`,
          triggerAt: new Date(nowMs + dueOffsetMs + 5_000).toISOString(),
          timezone: "Asia/Shanghai",
          idempotencyKey: idemKey,
        });
        assert.equal(dup.created, false);
        assert.equal(dup.reminder.id, first.reminder.id);
        assert.equal(wakes, 1, "duplicate idempotencyKey must not fire extra wakeup");
        assert.equal(store.listAll().length, 1);

        const id = first.reminder.id;
        const path = rng.pick(["cancel-pending", "cancel-queued", "send-ok", "send-fail", "send-uncertain"] as const);
        if (path === "cancel-pending") {
          assert.equal(store.cancel("chat-1", id).status, "cancelled");
          nowMs += dueOffsetMs + 1_000;
          assert.equal(store.claimDue(new Date(nowMs).toISOString()).length, 0);
          assert.equal(store.beginSend(id), false);
        } else {
          nowMs += dueOffsetMs + 1_000;
          const claimed = store.claimDue(new Date(nowMs).toISOString());
          assert.equal(claimed.length, 1);
          assert.equal(claimed[0]!.status, "queued");
          if (path === "cancel-queued") {
            assert.equal(store.cancel("chat-1", id).status, "cancelled");
            assert.equal(store.beginSend(id), false);
          } else {
            assert.equal(store.beginSend(id), true);
            assert.equal(store.beginSend(id), false, "beginSend must succeed at most once");
            assert.throws(
              () => store.cancel("chat-1", id),
              (err: unknown) => err instanceof ReminderError && err.code === "REMINDER_NOT_CANCELLABLE",
              "cancel() must fail once sending",
            );
            if (path === "send-ok") {
              store.markSent(id, `msg-${trial}`);
              assert.throws(
                () => store.cancel("chat-1", id),
                (err: unknown) => err instanceof ReminderError && err.code === "REMINDER_NOT_CANCELLABLE",
                "cancel() must fail once sent",
              );
              assert.throws(() => store.markSent(id, "dup"), /not in the sending state/);
            } else {
              store.markFailure(id, path === "send-fail" ? "failed" : "uncertain", "ERR_TEST");
              assert.throws(
                () => store.cancel("chat-1", id),
                (err: unknown) => err instanceof ReminderError && err.code === "REMINDER_NOT_CANCELLABLE",
              );
              assert.equal(store.claimDue(new Date(nowMs).toISOString()).length, 0);
            }
          }
        }
        unsub();
      } finally {
        store.close();
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("counterexample[reminders]: claimDue normalizes non-UTC offset ISO timestamps and notify() isolates throwing listeners", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-ce-reminders-"));
  try {
    const store = new ReminderStore(join(dir, "ce.sqlite"), {
      now: () => new Date("2026-12-06T00:00:00.000Z"),
    });
    try {
      let schedulerWakes = 0;
      store.subscribe(() => { throw new Error("observer boom"); });
      store.subscribe(() => { schedulerWakes += 1; });

      // Due at 09:00 UTC (= 17:00+08:00)
      const created = store.create({
        chatId: "42",
        ownerId: "42",
        content: "future task",
        triggerAt: "2026-12-06T09:00:00.000Z",
        timezone: "Asia/Shanghai",
      });
      assert.equal(created.created, true);
      assert.equal(schedulerWakes, 1, "a throwing listener must not block subsequent wakeup subscribers");

      // 10:00+08:00 is 02:00 UTC — 7 hours BEFORE 09:00 UTC! Must NOT claim!
      const premature = store.claimDue("2026-12-06T10:00:00+08:00");
      assert.equal(premature.length, 0, "claimDue must normalize explicit UTC offsets instead of comparing raw strings");
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// TRACK A.4 — Watchers SSRF/X Fuzzing, Silent Baseline, Dedup & Backoff
// ============================================================================

test("property[watchers/tools]: SSRF URLs and fuzzed x.com/twitter.com profile URLs are ALWAYS rejected with WATCH_TARGET_INVALID", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-prop-watchers-ssrf-"));
  const store = new SqliteWatchStore(join(dir, "watch.sqlite"));
  const watchConfig: WatchersConfig = {
    enabled: true,
    maxActive: 50,
    maxPerHour: 20,
    feedIntervalSec: 300,
    xIntervalSec: 300,
    githubReconcileMin: 15,
    fetchTimeoutMs: 5_000,
  };
  const ext = createWatchersExtension(store, { config: watchConfig, chatId: "c1" });
  const createTool = ext.tools!.find((t) => t.name === "watch_create")!;

  try {
    // 1. 250 SSRF URL fuzz trials
    await runProperty("watchers-ssrf-rejection", 250, BASE_SEED + 6, (rng) => {
      const category = rng.pick([
        "ipv4-private",
        "ipv4-loopback",
        "ipv4-linklocal",
        "ipv6",
        "creds",
        "custom-port",
        "localhost",
        "dot-local",
        "dot-internal",
        "bad-scheme",
        "trailing-dot",
      ] as const);
      let url: string;
      switch (category) {
        case "ipv4-private":
          url = rng.bool()
            ? `http://10.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(1, 254)}/feed.xml`
            : `https://192.168.${rng.int(0, 255)}.${rng.int(1, 254)}/rss`;
          break;
        case "ipv4-loopback":
          url = `http://127.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(1, 254)}/feed`;
          break;
        case "ipv4-linklocal":
          url = `http://169.254.${rng.int(0, 255)}.${rng.int(1, 254)}/latest/meta-data/`;
          break;
        case "ipv6":
          url = rng.pick([
            "http://[::1]/feed.xml",
            "https://[::ffff:127.0.0.1]/rss",
            "http://[fe80::1]/atom.xml",
            "https://[fc00::1]/feed",
          ]);
          break;
        case "creds":
          url = `https://user${rng.int(1, 99)}:pass${rng.int(1, 99)}@example.com/feed.xml`;
          break;
        case "custom-port":
          url = `https://example.com:${rng.int(1024, 65_535)}/feed.xml`;
          break;
        case "localhost":
          url = rng.pick(["http://localhost/feed", "https://LOCALHOST/rss", "https://sub.localhost/feed"]);
          break;
        case "dot-local":
          url = `https://printer${rng.int(1, 99)}.local/feed.xml`;
          break;
        case "dot-internal":
          url = `https://metadata${rng.int(1, 99)}.internal/feed.xml`;
          break;
        case "bad-scheme":
          url = `${rng.pick(["file", "ftp", "gopher", "javascript", "data"])}://example.com/feed`;
          break;
        case "trailing-dot":
          url = `https://${rng.pick(["localhost.", "sub.localhost.", "box.local.", "svc.internal."])}/feed.xml`;
          break;
      }
      assert.throws(
        () => parseFeedTarget(url),
        (err: unknown) => err instanceof WatchError && err.code === "WATCH_TARGET_INVALID",
        `SSRF target not rejected: ${url}`,
      );
    });

    // 2. 150 fuzzed x.com / twitter.com profile URLs via watch_create(kind='x')
    await runProperty("watchers-x-profile-rejection", 150, BASE_SEED + 7, async (rng) => {
      const baseHost = rng.pick(["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.x.com", "mobile.twitter.com"]);
      // Randomize case
      const mixedHost = [...baseHost].map((ch) => (rng.bool() ? ch.toUpperCase() : ch)).join("");
      const trailingDot = rng.bool(0.25) ? "." : "";
      const scheme = rng.bool() ? "https" : "http";
      const path = rng.pick(["/elonmusk", "/OpenAI/with_replies", "/jack/status/123", "/"]);
      const query = rng.bool() ? `?s=${rng.int(1, 99)}&t=abc` : "";
      const url = `${scheme}://${mixedHost}${trailingDot}${path}${query}`;

      const result = await createTool.execute(
        { kind: "x", target: url },
        { conversationId: 1, callId: "c1" } as never,
        { abortSignal: new AbortController().signal } as never,
      );
      assert.equal(result.isError, true, `expected x target rejection for ${url}`);
      assert.equal((result.details as { code?: string } | undefined)?.code, "WATCH_TARGET_INVALID", `wrong code for ${url}`);
    });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("property[watchers/store+poll]: silent first baseline, dedupKey uniqueness & monotonic backoff capped at 3600s", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-prop-watchers-store-"));
  try {
    // 1. Silent baseline + dedupKey uniqueness (120 trials)
    await runProperty("watchers-baseline-and-dedup", 120, BASE_SEED + 8, (rng, trial) => {
      const store = new SqliteWatchStore(join(dir, `w-${trial}.sqlite`));
      try {
        const t0 = "2026-12-06T00:00:00.000Z";
        const { sourceId } = store.create({
          chatId: "chat-w",
          kind: "feed",
          target: `https://example.com/feed-${trial}.xml`,
          label: "feed",
          location: `https://example.com/feed-${trial}.xml`,
          mode: "poll",
          intervalSec: 300,
          now: t0,
        });

        // First check is ALWAYS silent baseline
        const baselineCount = rng.int(0, 8);
        const baselineEvents = Array.from({ length: baselineCount }, (_, i) => ({
          dedupKey: `base-${i}`,
          kind: "feed_entry",
          occurredAt: t0,
          text: `baseline item ${i}`,
          facts: { idx: i },
        }));
        const addedBase = store.finish(sourceId, { events: baselineEvents }, t0, "2026-12-06T00:05:00.000Z");
        assert.equal(addedBase, 0, "baseline finish must return 0");
        assert.equal(store.pending(200).length, 0, "baseline must produce 0 outbox rows");

        // Second & third checks with duplicate keys (both baseline keys and repeated new keys)
        const newKeys = Array.from({ length: rng.int(1, 6) }, (_, i) => `new-${i}`);
        const batch1 = [
          ...baselineEvents.slice(0, 2),
          ...newKeys.map((k) => ({ dedupKey: k, kind: "feed_entry", occurredAt: t0, text: `msg ${k}`, facts: {} })),
          // Duplicate within the exact same batch
          { dedupKey: newKeys[0]!, kind: "feed_entry", occurredAt: t0, text: "dup same batch", facts: {} },
        ];
        const added1 = store.finish(sourceId, { events: batch1 }, "2026-12-06T00:05:00.000Z", "2026-12-06T00:10:00.000Z");
        assert.equal(added1, newKeys.length);

        // Repeat entire batch1 again -> 0 new outbox rows
        const added2 = store.finish(sourceId, { events: batch1 }, "2026-12-06T00:10:00.000Z", "2026-12-06T00:15:00.000Z");
        assert.equal(added2, 0, "duplicate dedupKeys across polls must never create extra outbox rows");
        assert.equal(store.pending(200).length, newKeys.length);
      } finally {
        store.close();
      }
    });

    // 2. Monotonic backoff capped at 3600s (200 trials)
    await runProperty("watchers-backoff-monotonic", 200, BASE_SEED + 9, (rng) => {
      const intervalSec = rng.int(30, 7_200);
      let prev = 0;
      for (let failures = 0; failures <= 25; failures += 1) {
        const b = backoffSeconds(intervalSec, failures);
        assert.ok(b <= 3_600, `backoff exceeded 3600s cap: interval=${intervalSec} failures=${failures} got=${b}`);
        assert.ok(b >= prev, `backoff not monotonic: prev=${prev} next=${b}`);
        prev = b;
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// TRACK A.5 — Memory FS Path Confinement (src/memory-fs.ts)
// ============================================================================

test("property[memory-fs]: fuzzed traversal/absolute/backslash/null-byte/dot-segment/hidden inputs NEVER escape memory root", async () => {
  const outer = await mkdtemp(join(tmpdir(), "aster-prop-memfs-"));
  const root = join(outer, "memory");
  const secretOutside = join(outer, "outside.md");
  await writeFile(secretOutside, "TOP_SECRET_OUTSIDE\n", "utf8");
  const mem = createMemoryFs({ dir: root });
  await mem.ensure();
  await mem.snapshotDirty("owner", "seed"); // creates .aster/versions/...

  try {
    await runProperty("memory-fs-path-confinement", 250, BASE_SEED + 10, async (rng) => {
      const category = rng.pick([
        "traversal",
        "absolute-posix",
        "absolute-win",
        "drive-relative",
        "backslash",
        "null-byte",
        "dot-segment",
        "hidden",
        "empty-segment",
      ] as const);

      let badPath: string;
      switch (category) {
        case "traversal":
          badPath = `${"../".repeat(rng.int(1, 5))}outside.md`;
          break;
        case "absolute-posix":
          badPath = rng.pick(["/etc/passwd", "/outside.md", `${root.replace(/\\/g, "/")}/MEMORY.md`]);
          break;
        case "absolute-win":
          badPath = rng.pick(["C:\\Windows\\win.ini", "C:/outside.md", "\\\\server\\share\\a.md"]);
          break;
        case "drive-relative":
          badPath = `${rng.pick(["C:", "D:", "c:"])}outside.md`;
          break;
        case "backslash":
          badPath = `notes\\sub${rng.int(1, 9)}\\file.md`;
          break;
        case "null-byte":
          badPath = `notes/a\0b${rng.int(1, 9)}.md`;
          break;
        case "dot-segment":
          badPath = rng.pick(["./MEMORY.md", "notes/./a.md", "notes/../outside.md", ".", ".."]);
          break;
        case "hidden":
          badPath = rng.pick([".aster/versions", ".aster/meta.md", "notes/.secret.md", ".env.md"]);
          break;
        case "empty-segment":
          badPath = rng.pick(["", "   ", "notes//a.md", "notes/", "/"]);
          break;
      }

      for (const op of [
        () => mem.read(badPath),
        () => mem.write(badPath, "x"),
        () => mem.remove(badPath),
      ]) {
        await assert.rejects(
          op,
          (err: unknown) => err instanceof MemoryFsError && err.code === "invalid-path",
          `expected MemoryFsError('invalid-path') for path=${JSON.stringify(badPath)}`,
        );
      }
    });
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});

// ============================================================================
// TRACK A.6 — HTTP Server Empty/Whitespace JSON POST & 415 Handling
// ============================================================================

test("property[http/server]: whitespace-only JSON POST parses to {}, malformed JSON returns 400, unsupported media type returns 415", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-prop-http-"));
  const selection = await fixtureSelection();
  const store = new WebRequestStore(join(dir, "web.sqlite"));
  const hub = new EventHub(() => {});
  const agent = fakeAgent({ reply: async () => "ok", service: selection.service });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent });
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
    log: () => {},
  });

  // Register a lightweight echo route to inspect the exact parsed `request.body`
  app.post("/api/v1/_prop_echo", async (request) => ({ body: request.body }));

  try {
    const wsChars = [" ", "\t", "\r", "\n"] as const;
    await runProperty("http-json-whitespace-and-415", 100, BASE_SEED + 11, async (rng) => {
      // 1. Whitespace-only body with application/json (or charset=utf-8) -> parses cleanly to {}
      const len = rng.int(0, 24);
      let wsBody = "";
      for (let i = 0; i < len; i += 1) wsBody += rng.pick(wsChars);
      const ct = rng.pick(["application/json", "application/json; charset=utf-8", "application/json;charset=UTF-8"]);
      const okRes = await app.inject({
        method: "POST",
        url: "/api/v1/_prop_echo",
        headers: { "x-aster-client": "test", "content-type": ct },
        payload: wsBody,
      });
      assert.equal(okRes.statusCode, 200, `whitespace JSON (${JSON.stringify(wsBody)}, ${ct}) returned ${okRes.statusCode}`);
      assert.deepEqual(okRes.json().body, {});

      // 2. Malformed JSON -> 400 (never 500)
      const badJson = rng.pick(["{", "{\"a\":", "[1,2", "undefined", "{a:1}", "\"unterminated"]);
      const badRes = await app.inject({
        method: "POST",
        url: "/api/v1/_prop_echo",
        headers: { "x-aster-client": "test", "content-type": ct },
        payload: badJson,
      });
      assert.equal(badRes.statusCode, 400, `malformed JSON (${badJson}) returned ${badRes.statusCode}`);
      assert.equal(badRes.json().error.code, "INVALID_REQUEST");

      // 3. Unsupported media types -> 415 (never 500)
      const unsupported = rng.pick(["text/xml", "application/xml", "application/octet-stream", "application/x-www-form-urlencoded", "multipart/form-data"]);
      const mediaRes = await app.inject({
        method: "POST",
        url: "/api/v1/_prop_echo",
        headers: { "x-aster-client": "test", "content-type": unsupported },
        payload: "payload",
      });
      assert.equal(mediaRes.statusCode, 415, `unsupported media type (${unsupported}) returned ${mediaRes.statusCode}`);
      assert.equal(mediaRes.json().error.code, "UNSUPPORTED_MEDIA_TYPE");
    });
  } finally {
    await app.close();
    hub.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
    await rm(selection.directory, { recursive: true, force: true });
  }
});

// ============================================================================
// TRACK B.1 — AgentGate Invariant Verification (src/http/agent-gate.ts)
// ============================================================================

test("property[agent-gate]: strict mutual exclusion, FIFO order & non-poisoning fault isolation across 100 trials", async () => {
  await runProperty("agent-gate-invariants", 100, BASE_SEED + 12, async (rng) => {
    const gate = new AgentGate();
    const count = rng.int(3, 12);
    let inFlight = 0;
    const startedOrder: number[] = [];
    const promises: Promise<string>[] = [];

    for (let i = 0; i < count; i += 1) {
      const mode = rng.pick(["ok", "async-throw", "sync-throw"] as const);
      const delay = rng.int(0, 3);
      const p = gate.run(async () => {
        assert.equal(inFlight, 0, "AgentGate violated mutual exclusion");
        inFlight += 1;
        startedOrder.push(i);
        try {
          if (mode === "sync-throw") throw new Error(`sync-${i}`);
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          if (mode === "async-throw") throw new Error(`async-${i}`);
          return `ok-${i}`;
        } finally {
          inFlight -= 1;
        }
      });
      promises.push(p.catch((err: unknown) => `caught:${(err as Error).message}`));
    }

    const results = await Promise.all(promises);
    assert.equal(inFlight, 0);
    assert.deepEqual(
      startedOrder,
      Array.from({ length: count }, (_, idx) => idx),
      "AgentGate violated FIFO ordering",
    );
    assert.equal(results.length, count);
  });
});

// ============================================================================
// TRACK B.4 — BrowserSessionManager & VNC Proxy Counterexamples
// ============================================================================

test("counterexample[browser/session-manager]: reconnects via clientFactory after CDP disconnect & re-arms idle stop when sole waiter aborts", async () => {
  // Counterexample 1: ensureClient() caches resolved clientPromise forever -> fails to reconnect after disconnect
  let factoryCalls = 0;
  let connected1 = false;
  let connected2 = false;

  const makeClient = (id: number) => ({
    id,
    viewport: { width: 1280, height: 800 },
    isConnected: () => (id === 1 ? connected1 : connected2),
    currentUrl: () => "https://example.com",
    currentTitle: () => "Example",
    async connect() {
      if (id === 1) connected1 = true;
      else connected2 = true;
    },
    async startScreencast() {},
    async stopScreencast() {},
    async close() {
      if (id === 1) connected1 = false;
      else connected2 = false;
    },
  });

  const manager1 = new BrowserSessionManager({
    configured: true,
    clientFactory: () => {
      factoryCalls += 1;
      return makeClient(factoryCalls) as unknown as CdpBrowserClient;
    },
  });

  try {
    const lease1 = await manager1.acquire("owner-1");
    assert.equal(factoryCalls, 1);
    assert.equal(lease1.client?.isConnected(), true);
    await lease1.release();

    // Simulate sudden CDP disconnect (browser crash / socket drop) without stop()
    connected1 = false;

    const lease2 = await manager1.acquire("owner-2");
    assert.equal(factoryCalls, 2, "must invoke clientFactory again after activeClient disconnects");
    assert.equal(lease2.client?.isConnected(), true, "reconnected lease must hold a connected client");
    await lease2.release();
  } finally {
    await manager1.shutdown();
  }

  // Counterexample 2: sole waiter aborts during slow /start -> idle timer must still be re-armed so browser auto-stops!
  let startCalls = 0;
  let stopCalls = 0;
  let releaseStart!: () => void;
  const startGate = new Promise<void>((res) => { releaseStart = res; });

  const manager2 = new BrowserSessionManager({
    configured: true,
    controlUrl: "http://127.0.0.1:19998",
    idleStopMs: 40,
    controlFetch: (async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/start") {
        startCalls += 1;
        await startGate;
      } else if (path === "/stop") {
        stopCalls += 1;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });

  try {
    const ac = new AbortController();
    const acquirePromise = manager2.acquire("aborted-owner", ac.signal);
    await new Promise((r) => setTimeout(r, 10));
    ac.abort(new Error("caller gave up"));
    await assert.rejects(acquirePromise, /caller gave up/);

    // Now /start finishes after the sole waiter already aborted
    releaseStart();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(startCalls, 1);
    assert.equal(stopCalls, 1, "idle auto-stop must fire when sole waiter aborted during /start");
    assert.equal(manager2.status().running, false);
  } finally {
    await manager2.shutdown();
  }
});

test("counterexample[browser/vnc-proxy]: onClose fires exactly once when WS closes mid-TCP-connect and queue overflow closes cleanly instead of corrupting RFB", async () => {
  const tcpServer = createTcpServer((sock) => {
    sock.on("error", () => {});
  });
  await new Promise<void>((res) => tcpServer.listen(0, "127.0.0.1", () => res()));
  const tcpPort = (tcpServer.address() as { port: number }).port;

  try {
    // 1. WS reports isClosed()=true right after connectTcpWithRetry resolves without having fired onClose
    let closeCalls = 0;
    let closedFlag = false;
    const fakeWs: WsConnection = {
      sendBinary: () => true,
      sendText: () => true,
      sendJson: () => true,
      sendPing: () => {},
      close: () => { closedFlag = true; },
      isClosed: () => closedFlag,
      writableLength: () => 0,
      onText: null,
      onBinary: null,
      onDrain: null,
      onClose: null,
    };

    // Start bridging, flip isClosed() asynchronously while connect is pending (without calling onClose)
    const bridgePromise = bridgeWsToVncTcp(fakeWs, {
      host: "127.0.0.1",
      port: tcpPort,
      onClose: () => { closeCalls += 1; },
    });
    closedFlag = true;
    await bridgePromise;
    assert.equal(closeCalls, 1, "onClose must run exactly once even if ws.isClosed() flipped before TCP connect resolved");

    // 2. Queue overflow (> 32 frames before TCP connects) must close cleanly rather than silently dropping RFB bytes
    let closed2 = false;
    let onClose2Count = 0;
    const fakeWs2: WsConnection = {
      sendBinary: () => true,
      sendText: () => true,
      sendJson: () => true,
      sendPing: () => {},
      close: () => {
        if (!closed2) {
          closed2 = true;
          fakeWs2.onClose?.();
        }
      },
      isClosed: () => closed2,
      writableLength: () => 0,
      onText: null,
      onBinary: null,
      onDrain: null,
      onClose: null,
    };
    const bridgePromise2 = bridgeWsToVncTcp(fakeWs2, {
      host: "127.0.0.1",
      port: tcpPort,
      onClose: () => { onClose2Count += 1; },
    });
    // Push 40 frames synchronously while TCP connect is still pending
    for (let i = 0; i < 40; i += 1) {
      fakeWs2.onBinary?.(Buffer.from([i]));
    }
    await bridgePromise2;
    assert.equal(closed2, true, "RFB pre-connect queue overflow must close connection instead of silently dropping frames");
    assert.equal(onClose2Count, 1);
  } finally {
    tcpServer.close();
  }
});

// ============================================================================
// TRACK B.5 — RuntimeHost & SqliteRuntimeEventStore Invariants & Counterexamples
// ============================================================================

test("property[runtime/events-store]: fencing token monotonicity, stale-worker rejection & dead-letter/requeue across 150 trials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-prop-runtime-events-"));
  try {
    await runProperty("runtime-events-fencing", 150, BASE_SEED + 13, (rng, trial) => {
      const store = new SqliteRuntimeEventStore(join(dir, `ev-${trial}.sqlite`));
      try {
        let now = 1_700_000_000_000;
        const maxAttempts = rng.int(1, 4);
        const dedupeKey = `dk-${trial}`;
        const enq = store.enqueue({
          kind: "push.webhook",
          source: "test",
          dedupeKey,
          priority: rng.pick([0, 1, 2] as const),
          decision: { action: "worker_direct", ruleId: "r1", reason: "match" },
          maxAttempts,
          now,
        });
        assert.equal(enq.inserted, true);
        // Duplicate dedupeKey must NEVER insert a second row
        const dup = store.enqueue({
          kind: "push.webhook",
          source: "test",
          dedupeKey,
          priority: 0,
          decision: { action: "worker_direct", ruleId: "r1", reason: "dup" },
          maxAttempts,
          now,
        });
        assert.equal(dup.inserted, false);
        assert.equal(dup.event.eventId, enq.event.eventId);

        let lastToken = 0;
        let staleToken: number | undefined;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const claimed = store.claimNext({
            routeTarget: "worker_direct",
            workerId: `w-${attempt}`,
            leaseMs: 1_000,
            now,
          });
          assert.ok(claimed !== undefined, `expected claim on attempt ${attempt}`);
          assert.ok(claimed.fencingToken > lastToken, "fencingToken must strictly increase");
          if (staleToken !== undefined) {
            assert.throws(
              () => store.complete(claimed.eventId, staleToken!, now),
              (err: unknown) => err instanceof RuntimeError && err.code === "FENCING_TOKEN_STALE",
            );
            assert.throws(
              () => store.renewLease(claimed.eventId, `w-${attempt - 1}`, staleToken!, 1_000, now),
              (err: unknown) => err instanceof RuntimeError && err.code === "FENCING_TOKEN_STALE",
            );
          }
          staleToken = claimed.fencingToken;
          lastToken = claimed.fencingToken;

          if (attempt < maxAttempts && rng.bool()) {
            // Let lease expire instead of explicit fail
            now += 1_500;
          } else if (attempt < maxAttempts) {
            store.fail(claimed.eventId, claimed.fencingToken, "TEMP_ERR", { retryDelayMs: 500 }, now);
            now += 500;
          } else {
            // Final attempt: either complete or fail -> dead_letter -> requeue
            if (rng.bool()) {
              const done = store.complete(claimed.eventId, claimed.fencingToken, now);
              assert.equal(done.status, "completed");
            } else {
              const dl = store.fail(claimed.eventId, claimed.fencingToken, "FATAL", {}, now);
              assert.equal(dl.status, "dead_letter");
              const rq = store.requeueDeadLetter(claimed.eventId, now);
              assert.equal(rq.status, "queued");
              assert.equal(rq.attempts, 0);
              const reClaimed = store.claimNext({ routeTarget: "worker_direct", workerId: "w-requeue", leaseMs: 1_000, now });
              assert.ok(reClaimed !== undefined);
              assert.ok(reClaimed.fencingToken > lastToken, "fencingToken must stay monotonic across dead-letter requeue");
            }
          }
        }
      } finally {
        store.close();
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("counterexample[runtime/host+events-store]: readArtifactSlice confines to runId/artifacts, fail() rejects NaN retryDelayMs, and concurrent close() waits for teardown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-ce-runtime-"));
  const host = openRuntimeHost({
    dataDir: join(dir, "data"),
    workspaceDir: join(dir, "ws"),
    reaperIntervalMs: 0,
    log: () => {},
  });

  try {
    // 1. readArtifactSlice path escape into sibling checkpoint.json or another run's artifacts
    host.artifacts.writeArtifact("run_a", "ok.txt", "hello");
    host.checkpoints.saveApprovalCheckpoint("run_a", {
      jobId: "j1",
      approvalId: "apr_secret",
      idempotencyKey: "k1",
      pendingAction: { toolName: "danger", summary: "secret" },
      summary: "secret checkpoint",
      resumeInput: { objective: "secret" },
    });
    assert.throws(
      () => host.readArtifactSlice("run_a", "../checkpoint.json"),
      (err: unknown) => err instanceof ArtifactError && err.code === "ARTIFACT_PATH_INVALID",
      "readArtifactSlice must reject traversal out of run's artifacts/ subdirectory",
    );
    assert.throws(
      () => host.readArtifactSlice("../run_a", "ok.txt"),
      (err: unknown) => err instanceof ArtifactError && err.code === "ARTIFACT_PATH_INVALID",
    );

    // 2. SqliteRuntimeEventStore.fail() with NaN / Infinity retryDelayMs must throw RuntimeError('EVENT_INPUT_INVALID')
    const now = 1_700_000_000_000;
    const enq = host.events.enqueue({
      kind: "push.webhook",
      source: "s",
      dedupeKey: "nan-test",
      priority: 1,
      decision: { action: "worker_direct", ruleId: "r1", reason: "test" },
      maxAttempts: 3,
      now,
    });
    const claimed = host.events.claimNext({ routeTarget: "worker_direct", workerId: "w1", leaseMs: 5_000, now });
    assert.ok(claimed !== undefined);
    assert.throws(
      () => host.events.fail(enq.event.eventId, claimed.fencingToken, "ERR", { retryDelayMs: Number.NaN }, now),
      (err: unknown) => err instanceof RuntimeError && err.code === "EVENT_INPUT_INVALID",
    );
    assert.throws(
      () => host.events.fail(enq.event.eventId, claimed.fencingToken, "ERR", { retryDelayMs: Number.POSITIVE_INFINITY }, now),
      (err: unknown) => err instanceof RuntimeError && err.code === "EVENT_INPUT_INVALID",
    );

    // 3. Concurrent host.close() calls must BOTH await active run cancellation before resolving
    let teardownDone = false;
    const slowHost = openRuntimeHost({
      dataDir: join(dir, "data2"),
      workspaceDir: join(dir, "ws2"),
      reaperIntervalMs: 0,
      log: () => {},
      worker: () => async (ctx) => {
        await new Promise<void>((res) => {
          ctx.signal.addEventListener("abort", () => {
            setTimeout(() => {
              teardownDone = true;
              res();
            }, 40);
          });
        });
      },
    });
    slowHost.launch({ jobId: "j-slow", objective: "wait" });
    const c1 = slowHost.close();
    const c2 = slowHost.close();
    await c2;
    assert.equal(teardownDone, true, "second concurrent close() must wait until active run cancellation finishes");
    await c1;
  } finally {
    await host.close();
    await rm(dir, { recursive: true, force: true });
  }
});
