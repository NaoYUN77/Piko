import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readConnectorsConfig } from "../src/config.js";
import { ConnectorError } from "../src/connectors/errors.js";
import { ConnectorOAuth } from "../src/connectors/oauth.js";
import { ConnectorOAuthApps, parseOAuthAppInput, resolveOAuthApp } from "../src/connectors/oauth-apps.js";
import { specFor } from "../src/connectors/providers.js";
import { FileSecretProvider } from "../src/connectors/secrets.js";
import { ConnectorService } from "../src/connectors/service.js";
import { ConnectorStore } from "../src/connectors/store.js";
import { LocalTokenVault } from "../src/connectors/vault.js";

const KEY = "33".repeat(32);
const NOW = Date.parse("2026-11-18T00:00:00.000Z");

async function setup(options: { redirectBase?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "aster-oauth-apps-"));
  const secretDir = join(directory, "secrets");
  await mkdir(secretDir, { recursive: true });
  await writeFile(join(secretDir, "credential_master_key"), KEY);
  const config = readConnectorsConfig({
    ASTER_CONNECTOR_SECRET_DIR: secretDir,
    ...(options.redirectBase === undefined ? {} : { CONNECTOR_OAUTH_REDIRECT_BASE: options.redirectBase }),
  });
  const store = new ConnectorStore(join(directory, "connectors.sqlite"), { now: () => new Date(NOW) });
  const secrets = new FileSecretProvider(secretDir);
  const apps = new ConnectorOAuthApps({ path: join(directory, "connector-oauth-apps.json"), secrets });
  const oauth = new ConnectorOAuth({ secrets, config, apps, now: () => new Date(NOW) });
  const vault = new LocalTokenVault({ store, secrets, config, now: () => new Date(NOW) });
  const service = new ConnectorService({
    store, oauth, vault, config, ownerId: "owner", dataDir: directory,
    apps, now: () => new Date(NOW), log: () => {},
  });
  return {
    directory,
    appsPath: join(directory, "connector-oauth-apps.json"),
    apps,
    secrets,
    service,
    async close() {
      service.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("stored apps round-trip through an encrypted file that never holds the secret in plaintext", async () => {
  const env = await setup();
  try {
    await env.apps.put("slack", {
      clientId: "slack-app-id",
      clientSecret: "slack-app-secret",
      callbackBaseUrl: "https://cb.example",
    });
    const record = await env.apps.get("slack");
    assert.deepEqual(record, {
      clientId: "slack-app-id",
      clientSecret: "slack-app-secret",
      callbackBaseUrl: "https://cb.example",
    });
    assert.equal(await env.apps.get("github"), undefined);

    const onDisk = await readFile(env.appsPath, "utf8");
    assert.equal(onDisk.includes("slack-app-secret"), false);
    assert.equal(onDisk.includes("slack-app-id"), false);
  } finally {
    await env.close();
  }
});

test("put rejects providers that are not OAuth connectors", async () => {
  const env = await setup();
  try {
    await assert.rejects(
      env.apps.put("mcp_stdio" as never, { clientId: "x" }),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_INVALID_PROVIDER",
    );
  } finally {
    await env.close();
  }
});

test("parseOAuthAppInput validates and normalizes the stored record", async () => {
  assert.deepEqual(parseOAuthAppInput({ clientId: " id " }), { clientId: "id" });
  assert.deepEqual(
    parseOAuthAppInput({ clientId: "id", clientSecret: "s", callbackBaseUrl: "https://cb.example/" }),
    { clientId: "id", clientSecret: "s", callbackBaseUrl: "https://cb.example" },
  );
  assert.deepEqual(parseOAuthAppInput({ clientId: "id", callbackBaseUrl: "http://127.0.0.1:8787" }), {
    clientId: "id",
    callbackBaseUrl: "http://127.0.0.1:8787",
  });
  assert.deepEqual(parseOAuthAppInput({ clientId: "id", callbackBaseUrl: "http://localhost:3000" }), {
    clientId: "id",
    callbackBaseUrl: "http://localhost:3000",
  });
  assert.deepEqual(parseOAuthAppInput({ clientId: "id", callbackBaseUrl: "http://43.138.154.136:8787/" }), {
    clientId: "id",
    callbackBaseUrl: "http://43.138.154.136:8787",
  });

  for (const body of [
    "nope",
    {},
    { clientId: "" },
    { clientId: "x".repeat(201) },
    { clientId: "id", clientSecret: "s".repeat(201) },
    { clientId: "id", callbackBaseUrl: "http://evil.example" },       // non-loopback http
    { clientId: "id", callbackBaseUrl: "https://cb.example/path" },   // no paths
    { clientId: "id", callbackBaseUrl: "https://cb.example?q=1" },    // no query
    { clientId: "id", callbackBaseUrl: "https://u:p@cb.example" },    // no userinfo
  ]) {
    assert.throws(
      () => parseOAuthAppInput(body),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_INVALID_INPUT",
      `expected rejection for ${JSON.stringify(body)}`,
    );
  }
});

test("resolveOAuthApp prefers the stored app and falls back to secret files", async () => {
  const env = await setup();
  try {
    const spec = specFor("slack");
    await writeFile(join(env.directory, "secrets", spec.clientIdSecret), "env-client-id");
    await writeFile(join(env.directory, "secrets", spec.clientSecretSecret), "env-client-secret");

    const fallback = await resolveOAuthApp("slack", spec, env.secrets, env.apps);
    assert.equal(fallback.clientId, "env-client-id");
    assert.equal(fallback.clientSecret, "env-client-secret");

    await env.apps.put("slack", { clientId: "stored-id", clientSecret: "stored-secret" });
    const stored = await resolveOAuthApp("slack", spec, env.secrets, env.apps);
    assert.equal(stored.clientId, "stored-id");
    assert.equal(stored.clientSecret, "stored-secret");
  } finally {
    await env.close();
  }
});

test("oauthConfig reports the masked view; setOAuthConfig stores credentials", async () => {
  // No redirect base configured: the loopback default keeps OAuth usable on self-hosted installs.
  const env = await setup();
  try {
    const before = await env.service.oauthConfig("slack");
    assert.equal(before.provider, "slack");
    assert.equal(before.configured, false);
    assert.equal(before.source, "none");
    assert.equal(before.clientId, null);
    assert.equal(before.hasClientSecret, false);
    assert.equal(before.callbackUrl, "http://127.0.0.1:8787/api/v1/connectors/oauth/callback");

    const after = await env.service.setOAuthConfig("slack", {
      clientId: "stored-slack-id",
      clientSecret: "stored-slack-secret",
    });
    assert.equal(after.source, "stored");
    assert.equal(after.configured, true);
    assert.equal(after.clientId, "stored-slack-id");
    assert.equal(after.hasClientSecret, true);
    assert.equal("clientSecret" in after, false); // the secret never leaves the service

    // Updating clientId without re-sending clientSecret preserves the saved secret.
    const preserved = await env.service.setOAuthConfig("slack", { clientId: "stored-slack-id-2" });
    assert.equal(preserved.clientId, "stored-slack-id-2");
    assert.equal(preserved.hasClientSecret, true);
    assert.equal((await env.apps.get("slack"))?.clientSecret, "stored-slack-secret");

    const storedOnDisk = await readFile(env.appsPath, "utf8");
    assert.equal(storedOnDisk.includes("stored-slack-secret"), false);
  } finally {
    await env.close();
  }
});

test("a configured redirect base wins over the loopback default", async () => {
  const env = await setup({ redirectBase: "https://aster.example" });
  try {
    const view = await env.service.oauthConfig("github");
    assert.equal(view.callbackUrl, "https://aster.example/api/v1/connectors/oauth/callback");
  } finally {
    await env.close();
  }
});

test("setOAuthConfig rejects non-OAuth providers and invalid bodies", async () => {
  const env = await setup();
  try {
    await assert.rejects(env.service.setOAuthConfig("mcp_stdio", { clientId: "x" }),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_INVALID_PROVIDER");
    await assert.rejects(env.service.setOAuthConfig("slack", { clientSecret: "s" }),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_INVALID_INPUT");
  } finally {
    await env.close();
  }
});

test("completeOAuthUrl parses callback URLs and rejects unsafe or denied inputs", async () => {
  const env = await setup();
  try {
    // A well-formed URL reaches the shared exchange path — the unknown state is what rejects it.
    await assert.rejects(
      env.service.completeOAuthUrl("slack", {
        callbackUrl: "https://cb.example/api/v1/connectors/oauth/callback?code=code-1&state=unknown-state",
      }),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_OAUTH_STATE_INVALID",
    );
    // The raw code/state form takes the same path.
    await assert.rejects(
      env.service.completeOAuthUrl("slack", { code: "code-1", state: "unknown-state" }),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_OAUTH_STATE_INVALID",
    );
    // A loopback or self-hosted IP callback is accepted as well-formed (and fails only at state lookup).
    await assert.rejects(
      env.service.completeOAuthUrl("slack", { callbackUrl: "http://127.0.0.1:8787/cb?code=c&state=unknown-state" }),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_OAUTH_STATE_INVALID",
    );
    await assert.rejects(
      env.service.completeOAuthUrl("slack", {
        callbackUrl: "http://43.138.154.136:8787/api/v1/connectors/oauth/callback?code=c&state=unknown-state",
      }),
      (error) => error instanceof ConnectorError && error.code === "CONNECTOR_OAUTH_STATE_INVALID",
    );

    for (const [body, code] of [
      [{ callbackUrl: "http://evil.example/cb?code=c&state=s" }, "CONNECTOR_INVALID_INPUT"],
      [{ callbackUrl: "not a url" }, "CONNECTOR_INVALID_INPUT"],
      [{ callbackUrl: "https://cb.example/cb?code=c" }, "CONNECTOR_INVALID_INPUT"],
      [{ callbackUrl: "https://cb.example/cb?error=access_denied&state=s" }, "CONNECTOR_OAUTH_EXCHANGE_FAILED"],
      [{ state: "only-state" }, "CONNECTOR_INVALID_INPUT"],
      ["nope", "CONNECTOR_INVALID_INPUT"],
    ] as const) {
      await assert.rejects(
        env.service.completeOAuthUrl("slack", body),
        (error) => error instanceof ConnectorError && error.code === code,
        `expected ${code} for ${JSON.stringify(body)}`,
      );
    }
  } finally {
    await env.close();
  }
});
