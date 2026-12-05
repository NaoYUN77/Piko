import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, UserEntry } from "@earendil-works/pi-durable";
import { buildUserInput, openAgent } from "../src/agent.js";
import type { readConfig, WebConfig } from "../src/config.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { sanitizeUploadFilename, UploadError, UploadStore } from "../src/http/uploads.js";
import { RequestWorker } from "../src/http/worker.js";
import type { TextRequest } from "../src/messages.js";
import { fakeAgent, fixtureSelection, waitFor } from "./http-testkit.js";

// Valid 1x1 PNG image bytes.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG = Buffer.from(TINY_PNG_BASE64, "base64");

const HEADERS = { "x-aster-client": "test" } as const;

async function startUploadServer(options: {
  maxImageBytes?: number;
  maxFileBytes?: number;
  onReply?: (request: TextRequest) => Promise<string> | string;
} = {}) {
  const fixture = await fixtureSelection();
  const directory = await mkdtemp(join(tmpdir(), "aster-uploads-test-"));
  const store = new WebRequestStore(join(directory, "web.sqlite"));
  const uploads = new UploadStore({
    dataDir: directory,
    ...(options.maxImageBytes === undefined ? {} : { maxImageBytes: options.maxImageBytes }),
    ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
  });
  const hub = new EventHub(() => {});
  const received: TextRequest[] = [];
  const agent = fakeAgent({
    service: fixture.service,
    reply: async (request) => {
      received.push(request as TextRequest);
      if (options.onReply !== undefined) return await options.onReply(request as TextRequest);
      return `ack:${request.text}`;
    },
  });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent, uploads });
  const config: WebConfig = {
    port: 0,
    host: "127.0.0.1",
    allowedOrigins: ["http://localhost:5173"],
    staticDir: join(directory, "web-dist"),
    trustProxy: false,
  };
  const app = await createWebServer({
    config,
    ownerId: "owner",
    version: "test",
    store,
    hub,
    worker,
    agent,
    modelService: fixture.service,
    modelVersion: () => 0,
    uploads,
    log: () => {},
  });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  worker.start();

  return {
    app,
    url,
    directory,
    store,
    uploads,
    worker,
    received,
    async close() {
      await app.close();
      await worker.stop();
      hub.close();
      uploads.close();
      store.close();
      await rm(fixture.directory, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("sanitizeUploadFilename handles CJK, strips unsafe chars, infers extension, and rejects null bytes", () => {
  assert.equal(sanitizeUploadFilename(encodeURIComponent("季度报告 2026.pdf"), "application/pdf"), "季度报告_2026.pdf");
  assert.equal(sanitizeUploadFilename(undefined, "image/png"), "image.png");
  assert.equal(sanitizeUploadFilename("screenshot", "image/webp"), "screenshot.webp");
  assert.equal(sanitizeUploadFilename("weird<>:name?.txt", "text/plain"), "weird___name_.txt");
  assert.throws(
    () => sanitizeUploadFilename(encodeURIComponent("bad\0name.png"), "image/png"),
    (error: unknown) => error instanceof UploadError && error.code === "UPLOAD_INVALID_NAME",
  );
});

test("POST /api/v1/uploads streams binary images, files, and raw JSON; GET streams back with safe headers", async () => {
  const server = await startUploadServer();
  try {
    // Missing X-Aster-Client CSRF header is rejected with 403.
    const noCsrf = await fetch(`${server.url}/api/v1/uploads`, {
      method: "POST",
      headers: { "Content-Type": "image/png", "X-File-Name": "clip.png" },
      body: TINY_PNG,
    });
    assert.equal(noCsrf.status, 403);

    // Upload PNG image via raw binary stream.
    const imgRes = await fetch(`${server.url}/api/v1/uploads`, {
      method: "POST",
      headers: {
        ...HEADERS,
        "Content-Type": "image/png",
        "X-File-Name": encodeURIComponent("屏幕截图 1.png"),
      },
      body: TINY_PNG,
    });
    assert.equal(imgRes.status, 201);
    const imgBody = (await imgRes.json()) as {
      upload: { id: string; name: string; mimeType: string; bytes: number; kind: string; workspacePath: string; url: string };
    };
    assert.equal(imgBody.upload.kind, "image");
    assert.equal(imgBody.upload.mimeType, "image/png");
    assert.equal(imgBody.upload.bytes, TINY_PNG.length);
    assert.equal(imgBody.upload.name, "屏幕截图_1.png");
    assert.equal(imgBody.upload.url, `/api/v1/uploads/${imgBody.upload.id}`);
    assert.match(imgBody.upload.workspacePath, /^uploads\/upl_[A-Za-z0-9_-]{16}_屏幕截图_1\.png$/);

    // Download image: inline disposition + nosniff + exact binary bytes.
    const dlImg = await fetch(`${server.url}${imgBody.upload.url}`);
    assert.equal(dlImg.status, 200);
    assert.equal(dlImg.headers.get("content-type"), "image/png");
    assert.equal(dlImg.headers.get("x-content-type-options"), "nosniff");
    assert.match(dlImg.headers.get("content-disposition") ?? "", /^inline;/);
    const downloadedPng = Buffer.from(await dlImg.arrayBuffer());
    assert.deepEqual(downloadedPng, TINY_PNG);

    // Upload raw application/json file (must NOT be JSON-parsed by Fastify!).
    const rawJson = '{"key": "value", "broken_intentionally": ';
    const jsonRes = await fetch(`${server.url}/api/v1/uploads`, {
      method: "POST",
      headers: {
        ...HEADERS,
        "Content-Type": "application/json",
        "X-File-Name": "partial.json",
      },
      body: rawJson,
    });
    assert.equal(jsonRes.status, 201);
    const jsonBody = (await jsonRes.json()) as {
      upload: { id: string; kind: string; mimeType: string; bytes: number; url: string };
    };
    assert.equal(jsonBody.upload.kind, "file");
    assert.equal(jsonBody.upload.mimeType, "application/json");
    assert.equal(jsonBody.upload.bytes, Buffer.byteLength(rawJson));

    // Download file: attachment disposition + exact bytes.
    const dlFile = await fetch(`${server.url}${jsonBody.upload.url}`);
    assert.equal(dlFile.status, 200);
    assert.match(dlFile.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.equal(await dlFile.text(), rawJson);

    // Path traversal attempt is rejected with 400.
    const traversal = await fetch(`${server.url}/api/v1/uploads`, {
      method: "POST",
      headers: {
        ...HEADERS,
        "Content-Type": "text/plain",
        "X-File-Name": encodeURIComponent("../../etc/passwd"),
      },
      body: "nope",
    });
    assert.equal(traversal.status, 400);
    assert.equal(((await traversal.json()) as { error: { code: string } }).error.code, "UPLOAD_INVALID_NAME");

    // Empty body is rejected with 400.
    const empty = await fetch(`${server.url}/api/v1/uploads`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "text/plain", "X-File-Name": "empty.txt" },
      body: new Uint8Array(0),
    });
    assert.equal(empty.status, 400);
    assert.equal(((await empty.json()) as { error: { code: string } }).error.code, "UPLOAD_EMPTY");

    // Missing / invalid IDs on GET return 404 / 400.
    assert.equal((await fetch(`${server.url}/api/v1/uploads/not-valid`)).status, 400);
    assert.equal((await fetch(`${server.url}/api/v1/uploads/upl_0000000000000000`)).status, 404);
  } finally {
    await server.close();
  }
});

test("POST /api/v1/uploads enforces 413 size limits and cleans up partial files", async () => {
  const server = await startUploadServer({ maxImageBytes: 128, maxFileBytes: 256 });
  try {
    // Image larger than 128 bytes -> 413 (streamed without content-length header via ReadableStream).
    const bigImageChunk = new Uint8Array(200).fill(0x41);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bigImageChunk.subarray(0, 100));
        controller.enqueue(bigImageChunk.subarray(100));
        controller.close();
      },
    });
    const res = await fetch(`${server.url}/api/v1/uploads`, {
      method: "POST",
      headers: {
        ...HEADERS,
        "Content-Type": "image/png",
        "X-File-Name": "too-big.png",
      },
      body: stream,
      // @ts-expect-error Node fetch duplex option for streaming request body
      duplex: "half",
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, "UPLOAD_TOO_LARGE");

    // Partial file must have been deleted from uploads directory.
    const files = await readdir(server.uploads.uploadsDir);
    assert.deepEqual(files, []);
  } finally {
    await server.close();
  }
});

test("POST /api/v1/messages accepts attachmentIds with empty text and resolves diskPath for RequestWorker", async () => {
  const server = await startUploadServer();
  try {
    const imgRes = await fetch(`${server.url}/api/v1/uploads`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "image/png", "X-File-Name": "diagram.png" },
      body: TINY_PNG,
    });
    const { upload: img } = (await imgRes.json()) as { upload: { id: string; workspacePath: string } };

    const docRes = await fetch(`${server.url}/api/v1/uploads`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "text/plain", "X-File-Name": "notes.txt" },
      body: "hello from file",
    });
    const { upload: doc } = (await docRes.json()) as { upload: { id: string; workspacePath: string } };

    // Empty text with attachments is allowed.
    const msgRes = await fetch(`${server.url}/api/v1/messages`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        clientMessageId: "cmid-attach-1",
        text: "",
        attachmentIds: [img.id, doc.id],
      }),
    });
    assert.equal(msgRes.status, 202);
    const { requestId } = (await msgRes.json()) as { requestId: string };

    await waitFor(() => server.store.get(requestId)?.status === "done");
    assert.equal(server.received.length, 1);
    const delivered = server.received[0]!;
    assert.equal(delivered.text, "");
    assert.equal(delivered.attachments?.length, 2);
    assert.equal(delivered.attachments?.[0]?.id, img.id);
    assert.ok(delivered.attachments?.[0]?.diskPath && existsSync(delivered.attachments[0].diskPath));
    assert.equal(delivered.attachments?.[1]?.id, doc.id);

    // buildUserInput produces native multimodal content blocks + file note!
    const userInput = await buildUserInput(delivered);
    assert.ok(Array.isArray(userInput), "expected multimodal content block array");
    assert.equal(userInput.length, 2);
    assert.equal(userInput[0]!.type, "text");
    assert.match(
      (userInput[0] as { type: "text"; text: string }).text,
      new RegExp(`\\[已上传文件: notes\\.txt \\(15 B\\), 路径: ${doc.workspacePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`),
    );
    assert.equal(userInput[1]!.type, "image");
    assert.equal((userInput[1] as { type: "image"; mimeType: string; data: string }).mimeType, "image/png");
    assert.equal((userInput[1] as { type: "image"; data: string }).data, TINY_PNG_BASE64);

    // Unknown attachment ID returns 404.
    const missingRes = await fetch(`${server.url}/api/v1/messages`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        clientMessageId: "cmid-missing",
        text: "check",
        attachmentIds: ["upl_0000000000000000"],
      }),
    });
    assert.equal(missingRes.status, 404);

    // > 6 attachments rejected with 400.
    const tooManyRes = await fetch(`${server.url}/api/v1/messages`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        clientMessageId: "cmid-too-many",
        text: "check",
        attachmentIds: Array.from({ length: 7 }, (_, i) => `upl_000000000000000${i}`),
      }),
    });
    assert.equal(tooManyRes.status, 400);
  } finally {
    await server.close();
  }
});

test("WebRequestStore auto-migrates legacy web_requests table to add attachments_json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-store-migrate-"));
  const dbPath = join(dir, "web.sqlite");
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE web_requests (
        request_id TEXT PRIMARY KEY,
        client_message_id TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        reply TEXT,
        error_code TEXT,
        error_message TEXT,
        requested_model TEXT,
        actual_model TEXT,
        model_kind TEXT,
        degraded INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
    `);
    legacy.close();

    const store = new WebRequestStore(dbPath);
    try {
      const { row } = store.enqueue("c-mig", "hi", [{
        id: "upl_1234567890123456",
        name: "a.png",
        mimeType: "image/png",
        bytes: 42,
        kind: "image",
        workspacePath: "uploads/upl_1234567890123456_a.png",
        url: "/api/v1/uploads/upl_1234567890123456",
      }]);
      const loaded = store.attachmentsForRequest(row.request_id);
      assert.equal(loaded?.length, 1);
      assert.equal(loaded?.[0]?.name, "a.png");
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("end-to-end: openAgent receives native multimodal ImageContent + file path note and projects history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-e2e-upload-"));
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "vision-1", name: "Vision 1", contextWindow: 128_000, input: ["text", "image"] }],
  });
  const models = createModels();
  models.setProvider(faux.provider);

  let seenUserContent: unknown;
  faux.setResponses([
    (ctx) => {
      const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
      seenUserContent = lastUser?.content;
      return fauxAssistantMessage("I see the PNG image and the attached file.");
    },
  ]);

  const config = {
    provider: "faux",
    model: "vision-1",
    dataDir: dir,
    channel: { kind: "web", ownerId: "owner" },
    memory: {
      enabled: false,
      timezone: "UTC",
      reserveTokens: 4096,
      budget: { totalTokens: 32_000, workingTokens: 2_000, summaryTokens: 4_000, recentVerbatimTokens: 8_000 },
    },
    dreaming: { enabled: false },
    memoryFs: { dir: join(dir, "memory"), coreTokens: 2_000 },
    mcpConfigPath: join(dir, "mcp.json"),
    mcpConfigExplicit: false,
    web: { port: 0, host: "127.0.0.1", allowedOrigins: [], staticDir: join(dir, "web-dist"), trustProxy: false },
  } as unknown as ReturnType<typeof readConfig>;

  const uploads = new UploadStore({ dataDir: dir });
  const store = new WebRequestStore(join(dir, "web.sqlite"));
  const hub = new EventHub(() => {});
  const agent = await openAgent(config, models, new MemoryStorage());
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent, uploads });
  const app = await createWebServer({
    config: config.web,
    ownerId: "owner",
    version: "test",
    store,
    hub,
    worker,
    agent,
    modelService: agent.modelService,
    modelVersion: () => 0,
    uploads,
    log: () => {},
  });

  try {
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    worker.start();

    const imgUpload = await (await fetch(`${url}/api/v1/uploads`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "image/png", "X-File-Name": "shot.png" },
      body: TINY_PNG,
    })).json() as { upload: { id: string; workspacePath: string } };

    const txtUpload = await (await fetch(`${url}/api/v1/uploads`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "text/plain", "X-File-Name": "spec.txt" },
      body: "spec details",
    })).json() as { upload: { id: string; workspacePath: string } };

    const sendRes = await fetch(`${url}/api/v1/messages`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        clientMessageId: "e2e-mm-1",
        text: "请帮我分析这张图和文件",
        attachmentIds: [imgUpload.upload.id, txtUpload.upload.id],
      }),
    });
    assert.equal(sendRes.status, 202);
    const { requestId } = (await sendRes.json()) as { requestId: string };

    await waitFor(() => store.get(requestId)?.status === "done", 5_000);

    assert.ok(Array.isArray(seenUserContent), "model should receive multimodal content array");
    const blocks = seenUserContent as { type: string; text?: string; mimeType?: string; data?: string }[];
    const textBlock = blocks.find((b) => b.type === "text");
    const imageBlock = blocks.find((b) => b.type === "image");
    assert.ok(textBlock?.text?.includes("请帮我分析这张图和文件"));
    assert.ok(textBlock?.text?.includes(txtUpload.upload.workspacePath));
    assert.equal(imageBlock?.mimeType, "image/png");
    assert.equal(imageBlock?.data, TINY_PNG_BASE64);

    // History endpoint projects user message with lightweight attachment metadata.
    const histRes = await fetch(`${url}/api/v1/messages?limit=20`);
    assert.equal(histRes.status, 200);
    const hist = (await histRes.json()) as {
      messages: { role: string; text: string; requestId: string | null; attachments?: { id: string; kind: string }[] }[];
    };
    const userMsg = hist.messages.find((m) => m.role === "user" && m.requestId === requestId);
    assert.ok(userMsg, "expected projected user message");
    assert.equal(userMsg.attachments?.length, 2);
    assert.equal(userMsg.attachments?.[0]?.id, imgUpload.upload.id);
    assert.equal(userMsg.attachments?.[0]?.kind, "image");
    assert.equal(userMsg.attachments?.[1]?.id, txtUpload.upload.id);
    assert.equal(userMsg.attachments?.[1]?.kind, "file");

    // Verify stored file on disk matches workspacePath.
    const onDisk = await readFile(join(dir, "workspace", txtUpload.upload.workspacePath), "utf8");
    assert.equal(onDisk, "spec details");

    // Suppress unused import lint if any.
    assert.ok(UserEntry);
  } finally {
    await app.close();
    await worker.stop();
    await agent.close();
    hub.close();
    uploads.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
