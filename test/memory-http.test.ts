import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebServer } from "../src/http/server.js";
import { EventHub } from "../src/http/events.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import { createMemoryFs, MEMORY_LIMITS } from "../src/memory/integration.js";
import { fakeAgent, fixtureSelection } from "./http-testkit.js";

async function startServerWithMemory(withMemory = true) {
  const dir = await mkdtemp(join(tmpdir(), "aster-memory-http-"));
  const selection = await fixtureSelection();
  const store = new WebRequestStore(join(dir, "web.sqlite"));
  const hub = new EventHub(() => {});
  const agent = fakeAgent({
    reply: async () => "ok",
    service: selection.service,
  });
  const worker = new RequestWorker({
    store,
    agent,
    hub,
    ownerId: "owner",
  });
  const memoryFs = withMemory ? createMemoryFs({ dir: join(dir, "memory-fs") }) : undefined;
  if (memoryFs) await memoryFs.ensure();
  const app = await createWebServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: [],
      staticDir: join(dir, "no-static"),
      trustProxy: false,
    },
    ownerId: "owner",
    version: "0.6.9",
    store,
    hub,
    worker,
    agent,
    modelService: selection.service,
    modelVersion: () => 1,
    ...(memoryFs === undefined
      ? {}
      : {
          memory: {
            fs: memoryFs,
            coreTokens: MEMORY_LIMITS.coreTokens,
            readWorking: async () => ({
              version: 1 as const,
              revision: 2,
              updatedAt: 1700000000000,
              task: {
                status: "active" as const,
                goal: "Ship memory management panel",
                scope: "Web + Android",
                constraints: [],
                progress: [],
                blockers: [],
                nextStep: "Wire UI",
                notes: null,
                sources: [],
              },
              preferences: [
                {
                  id: "pref-reply-style",
                  text: "Prefer concise Chinese replies",
                  scope: "global",
                  source: { conversationId: 1 as never, entryId: 10 as never },
                  expiresAt: null,
                },
              ],
            }),
          },
        }),
  });
  const auth = { "x-aster-client": "test" };
  return {
    app,
    auth,
    memoryFs,
    async close() {
      await app.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
      await rm(selection.directory, { recursive: true, force: true });
    },
  };
}

test("memory HTTP API supports overview, CRUD, search, path guard, and snapshot restore", async () => {
  const ctx = await startServerWithMemory(true);
  try {
    // 1. Initial overview
    const ov1 = await ctx.app.inject({ method: "GET", url: "/api/v1/memory/overview", headers: ctx.auth });
    assert.equal(ov1.statusCode, 200);
    const ov1Body = ov1.json();
    assert.equal(ov1Body.enabled, true);
    assert.equal(ov1Body.files.length, 1);
    assert.equal(ov1Body.files[0].path, "MEMORY.md");
    assert.equal(ov1Body.files[0].isCore, true);
    assert.equal(ov1Body.working.task.goal, "Ship memory management panel");
    assert.equal(ov1Body.working.preferences.length, 1);

    // 2. Edit MEMORY.md and create a linked note
    const putCore = await ctx.app.inject({
      method: "PUT",
      url: "/api/v1/memory/file",
      headers: ctx.auth,
      payload: { path: "MEMORY.md", content: "# Core\n- See notes/prefs.md\n" },
    });
    assert.equal(putCore.statusCode, 200);
    assert.equal(putCore.json().file.path, "MEMORY.md");

    const putNote = await ctx.app.inject({
      method: "PUT",
      url: "/api/v1/memory/file",
      headers: ctx.auth,
      payload: { path: "notes/prefs.md", content: "# Owner Preferences\nPrefer concise Chinese replies.\n" },
    });
    assert.equal(putNote.statusCode, 200);
    assert.equal(putNote.json().file.path, "notes/prefs.md");

    // 3. Read back & search
    const readRes = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/memory/file?path=notes/prefs.md",
      headers: ctx.auth,
    });
    assert.equal(readRes.statusCode, 200);
    assert.match(readRes.json().content, /Prefer concise Chinese replies/);

    const searchRes = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/memory/search?q=concise",
      headers: ctx.auth,
    });
    assert.equal(searchRes.statusCode, 200);
    assert.equal(searchRes.json().hits.length, 1);
    assert.equal(searchRes.json().hits[0].path, "notes/prefs.md");

    // 4. Reject invalid paths & deleting MEMORY.md
    for (const badPath of ["../escape.md", ".aster/meta.md", "notes/raw.txt"]) {
      const bad = await ctx.app.inject({
        method: "PUT",
        url: "/api/v1/memory/file",
        headers: ctx.auth,
        payload: { path: badPath, content: "nope" },
      });
      assert.equal(bad.statusCode, 400, `expected 400 for ${badPath}`);
    }
    const delCore = await ctx.app.inject({
      method: "DELETE",
      url: "/api/v1/memory/file?path=MEMORY.md",
      headers: ctx.auth,
    });
    assert.equal(delCore.statusCode, 400);

    // 5. Delete note, then restore snapshot that had notes/prefs.md
    await ctx.app.inject({
      method: "PUT",
      url: "/api/v1/memory/file",
      headers: ctx.auth,
      payload: { path: "notes/prefs.md", content: "# Owner Preferences\nUpdated version 2.\n" },
    });
    const delNote = await ctx.app.inject({
      method: "DELETE",
      url: "/api/v1/memory/file?path=notes/prefs.md",
      headers: ctx.auth,
    });
    assert.equal(delNote.statusCode, 200);

    const missing = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/memory/file?path=notes/prefs.md",
      headers: ctx.auth,
    });
    assert.equal(missing.statusCode, 404);

    const snaps = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/memory/snapshots",
      headers: ctx.auth,
    });
    assert.equal(snaps.statusCode, 200);
    const snapWithNote = snaps.json().snapshots.find((s: { reason: string }) => s.reason === "ui-delete");
    assert.ok(snapWithNote, "expected pre-delete snapshot");

    const restored = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/memory/snapshots/${snapWithNote.id}/restore`,
      headers: ctx.auth,
    });
    assert.equal(restored.statusCode, 200);

    const readAfterRestore = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/memory/file?path=notes/prefs.md",
      headers: ctx.auth,
    });
    assert.equal(readAfterRestore.statusCode, 200);
    assert.match(readAfterRestore.json().content, /Updated version 2/);
  } finally {
    await ctx.close();
  }
});

test("memory overview gracefully reports enabled=false when memory is disabled", async () => {
  const ctx = await startServerWithMemory(false);
  try {
    const ov = await ctx.app.inject({ method: "GET", url: "/api/v1/memory/overview", headers: ctx.auth });
    assert.equal(ov.statusCode, 200);
    assert.equal(ov.json().enabled, false);

    const read = await ctx.app.inject({ method: "GET", url: "/api/v1/memory/file?path=MEMORY.md", headers: ctx.auth });
    assert.equal(read.statusCode, 503);
  } finally {
    await ctx.close();
  }
});
