import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { decryptCredential, encryptCredential } from "./crypto.js";
import { ConnectorError } from "./errors.js";
import type { ProviderSpec } from "./providers.js";
import type { SecretProvider } from "./secrets.js";
import { isOAuthProvider, type OAuthProvider } from "./store.js";

export type OAuthAppRecord = {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly callbackBaseUrl?: string;
};

export type OAuthAppSource = {
  get(provider: OAuthProvider): Promise<OAuthAppRecord | undefined>;
};

export type OAuthAppWriter = OAuthAppSource & {
  put(provider: OAuthProvider, record: OAuthAppRecord): Promise<void>;
};

const AAD = "connector-oauth-apps";
const MAX_FILE_BYTES = 64 * 1024;

export type ConnectorOAuthAppsOptions = {
  readonly path: string;
  readonly secrets: SecretProvider;
};

export class ConnectorOAuthApps implements OAuthAppSource {
  readonly #path: string;
  readonly #secrets: SecretProvider;

  constructor(options: ConnectorOAuthAppsOptions) {
    this.#path = options.path;
    this.#secrets = options.secrets;
  }

  async get(provider: OAuthProvider): Promise<OAuthAppRecord | undefined> {
    const all = await this.#readAll();
    return all[provider];
  }

  async put(provider: OAuthProvider, record: OAuthAppRecord): Promise<void> {
    if (!isOAuthProvider(provider)) {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    const all = await this.#readAll();
    const existing = all[provider];
    const merged: OAuthAppRecord = {
      clientId: record.clientId,
      ...(record.clientSecret !== undefined
        ? { clientSecret: record.clientSecret }
        : existing?.clientSecret !== undefined
          ? { clientSecret: existing.clientSecret }
          : {}),
      ...(record.callbackBaseUrl !== undefined
        ? { callbackBaseUrl: record.callbackBaseUrl }
        : existing?.callbackBaseUrl !== undefined
          ? { callbackBaseUrl: existing.callbackBaseUrl }
          : {}),
    };
    const next = { ...all, [provider]: merged };
    await this.#writeAll(next);
  }

  async #readAll(): Promise<Partial<Record<OAuthProvider, OAuthAppRecord>>> {
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new ConnectorError("CONNECTOR_SECRET_UNREADABLE", "a required connector secret file cannot be read");
    }
    if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) {
      throw new ConnectorError("CONNECTOR_SECRET_UNREADABLE", "a required connector secret file cannot be read");
    }
    const plaintext = decryptCredential(await this.#secrets.masterKey(), text.trim(), AAD);
    let raw: unknown;
    try {
      raw = JSON.parse(plaintext);
    } catch {
      throw new ConnectorError("CONNECTOR_SECRET_UNREADABLE", "a required connector secret file cannot be read");
    }
    if (typeof raw !== "object" || raw === null || typeof (raw as { apps?: unknown }).apps !== "object"
      || (raw as { apps: unknown }).apps === null || Array.isArray((raw as { apps: unknown }).apps)) {
      return {};
    }
    const out: Partial<Record<OAuthProvider, OAuthAppRecord>> = {};
    for (const [name, value] of Object.entries((raw as { apps: Record<string, unknown> }).apps)) {
      if (!isOAuthProvider(name) || typeof value !== "object" || value === null || Array.isArray(value)) continue;
      const record = value as Record<string, unknown>;
      if (typeof record.clientId !== "string" || record.clientId === "") continue;
      out[name] = {
        clientId: record.clientId,
        ...(typeof record.clientSecret === "string" && record.clientSecret !== "" ? { clientSecret: record.clientSecret } : {}),
        ...(typeof record.callbackBaseUrl === "string" && record.callbackBaseUrl !== "" ? { callbackBaseUrl: record.callbackBaseUrl } : {}),
      };
    }
    return out;
  }

  async #writeAll(apps: Partial<Record<OAuthProvider, OAuthAppRecord>>): Promise<void> {
    const ciphertext = encryptCredential(
      await this.#secrets.masterKey(),
      JSON.stringify({ version: 1, apps }),
      AAD,
    );
    await mkdir(dirname(this.#path), { recursive: true });
    const tmp = `${this.#path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${ciphertext}\n`, { mode: 0o600 });
    await rename(tmp, this.#path);
  }
}

export async function resolveOAuthApp(
  provider: OAuthProvider,
  spec: ProviderSpec,
  secrets: SecretProvider,
  apps: OAuthAppSource | undefined,
): Promise<{ clientId: string; clientSecret?: string; callbackBaseUrl?: string }> {
  const stored = await apps?.get(provider);
  if (stored !== undefined) {
    return {
      clientId: stored.clientId,
      ...(stored.clientSecret === undefined ? {} : { clientSecret: stored.clientSecret }),
      ...(stored.callbackBaseUrl === undefined ? {} : { callbackBaseUrl: stored.callbackBaseUrl }),
    };
  }
  const clientId = await secrets.readText(spec.clientIdSecret);
  if (spec.secretOptional === true) {
    const secret = await secrets.readOptional(spec.clientSecretSecret);
    const clientSecret = secret?.toString("utf8").trim();
    return { clientId, ...(clientSecret === undefined || clientSecret === "" ? {} : { clientSecret }) };
  }
  return { clientId, clientSecret: await secrets.readText(spec.clientSecretSecret) };
}

export function parseOAuthAppInput(body: unknown): OAuthAppRecord {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", "oauth app config must be an object");
  }
  const input = body as Record<string, unknown>;
  const clientId = input.clientId;
  if (typeof clientId !== "string" || clientId.trim() === "" || clientId.length > 200) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", "clientId must be 1-200 characters");
  }
  const clientSecret = input.clientSecret;
  if (clientSecret !== undefined && clientSecret !== null
    && (typeof clientSecret !== "string" || clientSecret.length > 200)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", "clientSecret must be at most 200 characters");
  }
  const callbackBaseUrl = input.callbackBaseUrl;
  if (callbackBaseUrl !== undefined && callbackBaseUrl !== null && callbackBaseUrl !== ""
    && !isSafeCallbackBase(callbackBaseUrl)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", "callbackBaseUrl must be an https origin or a loopback http origin");
  }
  return {
    clientId: clientId.trim(),
    ...(typeof clientSecret === "string" && clientSecret !== "" ? { clientSecret } : {}),
    ...(typeof callbackBaseUrl === "string" && callbackBaseUrl !== "" ? { callbackBaseUrl: callbackBaseUrl.replace(/\/+$/, "") } : {}),
  };
}

export function isHttpIpOrLoopbackHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare === "127.0.0.1" || bare === "::1") return true;
  // IPv4 literal (e.g. self-hosted server public/private IP such as 43.138.154.136)
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(bare)) {
    return bare.split(".").every((octet) => Number(octet) >= 0 && Number(octet) <= 255);
  }
  // IPv6 literal
  return bare.includes(":") && /^[0-9a-fA-F:]+$/.test(bare);
}

function isSafeCallbackBase(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.hash || url.search) return false;
    if (url.pathname !== "" && url.pathname !== "/") return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && isHttpIpOrLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}
