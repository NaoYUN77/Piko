import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { fetchWeb, parseWebFetchInput, WebFetchError } from "../src/web-fetch.js";
import { createWebExtension } from "../src/web-tools.js";
import { createToolRegistry } from "../src/tools.js";

function errorCode(error: unknown): string | undefined {
  return error instanceof WebFetchError ? error.code : undefined;
}

function jsonResponse(value: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

test("web fetch accepts public page URLs and rejects ambiguous network targets", () => {
  assert.deepEqual(parseWebFetchInput({ url: " https://Example.com/a?q=1#part " }), {
    url: "https://example.com/a?q=1#part",
  });
  for (const value of [
    null,
    {},
    { url: "" },
    { url: "file:///etc/passwd" },
    { url: "https://user:pass@example.com" },
    { url: "http://127.0.0.1/admin" },
    { url: "http://[::1]/" },
    { url: "http://localhost/" },
    { url: "https://service.internal/" },
    { url: "https://example.com:8443/" },
    { url: "https://example.com", extra: true },
    { url: `https://example.com/${"x".repeat(8_193)}` },
    { url: `https://example.com/${"é".repeat(4_090)}` },
    { url: "https://example.com/\ud800" },
  ]) assert.throws(() => parseWebFetchInput(value), (error) => errorCode(error) === "INVALID_ARGUMENT");
});

test("DeepSeek fetch request keeps credentials in headers and normalizes Markdown", async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  const output = await fetchWeb({ url: "https://example.com/article" }, {
    apiKey: "test-secret",
    fetch: async (input, init) => {
      request = { url: String(input), init };
      return jsonResponse({ title: "  Example\n article ", content: "# Heading\r\n\r\nBody\u0000 text.  " });
    },
  });
  assert.equal(request?.url, "https://api.deepseek.com/v1/tools/fetch");
  assert.equal(request?.init?.redirect, "manual");
  assert.equal(new Headers(request?.init?.headers).get("authorization"), "Bearer test-secret");
  assert.deepEqual(JSON.parse(String(request?.init?.body)), { url: "https://example.com/article" });
  assert.doesNotMatch(String(request?.init?.body), /test-secret/);
  assert.deepEqual(output, {
    ok: true,
    provider: "deepseek",
    url: "https://example.com/article",
    title: "Example article",
    content: "# Heading\n\nBody  text.",
    truncated: false,
  });
});

test("large page content is explicitly marked and bounded at a Unicode boundary", async () => {
  const output = await fetchWeb({ url: "https://example.com/large" }, {
    apiKey: "key",
    fetch: async () => jsonResponse({ title: "Large", content: "😀".repeat(100_000) }),
  });
  assert.equal(output.truncated, true);
  assert.equal(output.content.includes("�"), false);
  assert.ok(Buffer.byteLength(JSON.stringify(output)) <= 24 * 1024);
});

test("empty or malformed provider content fails instead of pretending fetch succeeded", async () => {
  for (const response of [
    {},
    { title: null, content: "body" },
    { title: "title", content: "" },
    { title: "title", content: " \n " },
    { title: "x".repeat(1_001), content: "body" },
    { title: "title", content: "\ud800" },
  ]) {
    await assert.rejects(
      fetchWeb({ url: "https://example.com" }, { apiKey: "key", fetch: async () => jsonResponse(response) }),
      (error) => errorCode(error) === "UPSTREAM_PROTOCOL_ERROR",
    );
  }
});

test("Fetch statuses are categorized without exposing response bodies or credentials", async () => {
  const cases = [
    [400, "UPSTREAM_REQUEST_REJECTED"],
    [401, "PROVIDER_AUTH_FAILED"],
    [402, "PROVIDER_BALANCE_REQUIRED"],
    [403, "FETCH_BLOCKED"],
    [404, "CONTENT_UNAVAILABLE"],
    [429, "RATE_LIMITED"],
    [504, "PROVIDER_UNAVAILABLE"],
    [418, "UPSTREAM_HTTP_ERROR"],
  ] as const;
  for (const [status, expected] of cases) {
    await assert.rejects(
      fetchWeb({ url: "https://example.com" }, {
        apiKey: "secret-never-returned",
        fetch: async () => new Response("body secret-never-returned", { status }),
      }),
      (error) => errorCode(error) === expected && !String(error).includes("secret-never-returned"),
    );
  }
});

test("fetch timeout and caller cancellation abort provider I/O", async () => {
  let timeoutSignal: AbortSignal | undefined;
  await assert.rejects(fetchWeb({ url: "https://example.com/timeout" }, {
    apiKey: "key",
    timeoutMs: 10,
    fetch: async (_input, init) => {
      timeoutSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        timeoutSignal?.addEventListener("abort", () => reject(timeoutSignal?.reason), { once: true });
      });
    },
  }), (error) => errorCode(error) === "TIMEOUT");
  assert.equal(timeoutSignal?.aborted, true);

  const caller = new AbortController();
  let callerSignal: AbortSignal | undefined;
  const pending = fetchWeb({ url: "https://example.com/cancel" }, {
    apiKey: "key",
    signal: caller.signal,
    fetch: async (_input, init) => {
      callerSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        callerSignal?.addEventListener("abort", () => reject(callerSignal?.reason), { once: true });
      });
    },
  });
  caller.abort();
  await assert.rejects(pending, (error) => errorCode(error) === "CANCELLED");
  assert.equal(callerSignal?.aborted, true);
});

test("oversized upstream Fetch responses fail before parsing", async () => {
  await assert.rejects(fetchWeb({ url: "https://example.com/large" }, {
    apiKey: "key",
    fetch: async () => new Response("x", { headers: { "content-length": String(512 * 1024 + 1) } }),
  }), (error) => errorCode(error) === "RESULT_TOO_LARGE");
});

test("built-in cancellation rejects the tool attempt instead of committing an error result", async () => {
  const controller = new AbortController();
  const registry = createToolRegistry([createWebExtension({
    deepseekApiKey: "key",
    fetch: async (_input, init) => await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }),
  })], { log: () => {} });
  const tool = registry.snapshot().tools().find(({ tool }) => tool.name === "web_fetch")!.tool;
  const pending = tool.execute({ url: "https://example.com" }, {
    conversationId: 1, taskId: 2, callId: "cancel",
  } as ToolExecutionApi, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
  controller.abort();
  await assert.rejects(pending);
});

test("built-in web extension exposes both read-only tools with shared bounded concurrency", async () => {
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const registry = createToolRegistry([createWebExtension({
    deepseekApiKey: "host-secret",
    fetch: async (input, init) => {
      await held;
      return String(input).endsWith("/fetch")
        ? jsonResponse({ title: "Title", content: "Body" })
        : jsonResponse({ results: [] });
    },
  })], { authority: "restricted", log: () => {} });
  assert.deepEqual(registry.records().map(({ name }) => name), ["web_search", "web_fetch"]);
  for (const name of ["web_search", "web_fetch"]) {
    assert.equal(registry.lookup(name)?.authz, "read");
    assert.equal(registry.lookup(name)?.replay, "unsafe");
  }
  const tools = Object.fromEntries(registry.snapshot().tools().map(({ tool }) => [tool.name, tool]));
  const api = (callId: string) => ({ conversationId: 1, taskId: 2, callId }) as ToolExecutionApi;
  const first = tools.web_search!.execute({ query: "one" }, api("one"), BACKGROUND_CONTEXT);
  const second = tools.web_fetch!.execute({ url: "https://example.com/two" }, api("two"), BACKGROUND_CONTEXT);
  const busy = await tools.web_fetch!.execute({ url: "https://example.com/three" }, api("three"), BACKGROUND_CONTEXT);
  assert.equal(busy.isError, true);
  assert.equal((busy.structuredOutput as { error?: { code?: string } }).error?.code, "BUSY");
  release!();
  assert.equal((await first).isError, undefined);
  assert.equal((await second).isError, undefined);
});

test("web extension FIFO semaphore queues concurrent requests, honors AbortSignal, and times out cleanly", async () => {
  const gates: Array<() => void> = [];
  let inFlight = 0;
  let maxSeen = 0;
  const registry = createToolRegistry([createWebExtension({
    deepseekApiKey: "host-secret",
    maxConcurrentRequests: 2,
    queueWaitTimeoutMs: 5_000,
    maxQueuedRequests: 8,
    fetch: async () => {
      inFlight += 1;
      maxSeen = Math.max(maxSeen, inFlight);
      await new Promise<void>((resolve) => { gates.push(resolve); });
      inFlight -= 1;
      return jsonResponse({ title: "OK", content: "Body" });
    },
  })], { authority: "restricted", log: () => {} });

  const webFetchTool = registry.snapshot().tools().find(({ tool }) => tool.name === "web_fetch")!.tool;
  const api = (callId: string) => ({ conversationId: 1, taskId: 2, callId }) as ToolExecutionApi;

  // Launch 3 concurrent requests (limit=2): first 2 run immediately, 3rd queues cleanly.
  const p1 = webFetchTool.execute({ url: "https://example.com/1" }, api("1"), BACKGROUND_CONTEXT);
  const p2 = webFetchTool.execute({ url: "https://example.com/2" }, api("2"), BACKGROUND_CONTEXT);
  const p3 = webFetchTool.execute({ url: "https://example.com/3" }, api("3"), BACKGROUND_CONTEXT);

  // Also queue a 4th request with an AbortController and abort it while still waiting in queue.
  const abortController = new AbortController();
  const p4 = webFetchTool.execute(
    { url: "https://example.com/4" },
    api("4"),
    withAbortSignal(abortController.signal, BACKGROUND_CONTEXT),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(inFlight, 2);
  abortController.abort(new Error("cancelled while queued"));
  await assert.rejects(p4);

  // Release first active slot -> p3 should dequeue and run.
  gates.shift()!();
  assert.equal((await p1).isError, undefined);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(gates.length, 2); // p2 and p3 are active

  // Release remaining active slots.
  gates.shift()!();
  gates.shift()!();
  assert.equal((await p2).isError, undefined);
  assert.equal((await p3).isError, undefined);
  assert.equal(maxSeen, 2);

  // Separate gate with short queueWaitTimeoutMs returns BUSY when timeout expires.
  let releaseTight!: () => void;
  const tightGate = new Promise<void>((resolve) => { releaseTight = resolve; });
  const tightRegistry = createToolRegistry([createWebExtension({
    deepseekApiKey: "host-secret",
    maxConcurrentRequests: 1,
    queueWaitTimeoutMs: 40,
    fetch: async () => {
      await tightGate;
      return jsonResponse({ title: "OK", content: "Body" });
    },
  })], { authority: "restricted", log: () => {} });
  const tightFetch = tightRegistry.snapshot().tools().find(({ tool }) => tool.name === "web_fetch")!.tool;
  const active = tightFetch.execute({ url: "https://example.com/hold" }, api("hold"), BACKGROUND_CONTEXT);
  const timedOut = await tightFetch.execute({ url: "https://example.com/wait" }, api("wait"), BACKGROUND_CONTEXT);
  assert.equal(timedOut.isError, true);
  assert.equal((timedOut.structuredOutput as { error?: { code?: string } }).error?.code, "BUSY");
  releaseTight();
  assert.equal((await active).isError, undefined);
});

test("direct HTTP fallback works without DeepSeek API key and rejects unsafe redirect targets", async () => {
  const html = await fetchWeb({ url: "https://example.com/post" }, {
    fetch: async () => new Response(
      "<html><head><title>Hello &amp; World</title><style>body{}</style></head><body><h1>Hi</h1><p>Content here.</p><script>bad()</script></body></html>",
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    ),
  });
  assert.equal(html.provider, "direct");
  assert.equal(html.title, "Hello & World");
  assert.match(html.content, /Hi/);
  assert.match(html.content, /Content here\./);
  assert.doesNotMatch(html.content, /bad\(\)/);

  const atom = await fetchWeb({ url: "https://example.com/atom" }, {
    fetch: async () => new Response(
      "<feed><title>Vercel News</title><entry><title>Release 1</title></entry></feed>",
      { status: 200, headers: { "content-type": "application/atom+xml" } },
    ),
  });
  assert.equal(atom.provider, "direct");
  assert.equal(atom.title, "Vercel News");
  assert.match(atom.content, /Release 1/);

  await assert.rejects(
    fetchWeb({ url: "https://example.com/redir" }, {
      fetch: async () => new Response("", {
        status: 302,
        headers: { location: "http://127.0.0.1/secret" },
      }),
    }),
    (error) => errorCode(error) === "INVALID_ARGUMENT",
  );

  // createWebExtension({}) exposes read-only web_fetch even when no external search keys are configured
  const reg = createToolRegistry([createWebExtension({})], { authority: "restricted", log: () => {} });
  assert.deepEqual(reg.records().map(({ name }) => name), ["web_fetch"]);
  assert.equal(reg.lookup("web_fetch")?.authz, "read");
});
