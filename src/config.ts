import { readFileSync } from "node:fs";
import { setGlobalProxyFromEnv } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { ConfigurationError } from "./errors.js";
import { MODEL_FAILOVER_DEFAULTS, type ModelRef } from "./model-failover.js";
import type { WatchersConfig } from "./watchers/protocol.js";
import { DREAMING_DEFAULTS, MEMORY_LIMITS, type DreamingBehavior, type DreamingConfig } from "./memory/fs/contracts.js";
import { isProviderId, PROVIDER_IDS, providerApiKeyEnv } from "./providers.js";
import type { CustomProviderDeclaration } from "./provider-config.js";
import { ROUTINE_DEFAULTS, type RoutinesConfig } from "./routines/protocol.js";
import { assertTimeZone, isValidTimeOfDay, normalizeTimeOfDay } from "./routines/time.js";
import {
  assertSchema,
  eventDate,
  MEMORY_BUDGET_DEFAULTS,
  MemoryBudgetSchema,
  MemoryError,
  SOFT_CONTEXT_CAP_TOKENS_DEFAULT,
  type MemoryBudget,
} from "./memory/contracts.js";

export { ConfigurationError };

const VAULT_PLACEHOLDER = /^__vault_[A-Z][A-Z0-9_]*__$/;

export function isVaultPlaceholder(value: string): boolean {
  return VAULT_PLACEHOLDER.test(value);
}

function assertValidCredentialShape(key: string, value: string): void {
  if (value.includes("__vault_") && !isVaultPlaceholder(value)) {
    throw new ConfigurationError(`${key} has a malformed vault placeholder; expected __vault_${key}__`);
  }
}

export function hasProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || env.HTTP_PROXY?.trim() || env.http_proxy?.trim(),
  );
}

const PROXY_VARS = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] as const;
const MITM_TOKEN_FILE = "ASTER_MITM_TOKEN_FILE";
const MITM_TOKEN_SHAPE = /^[A-Za-z0-9._~-]{16,256}$/;

export function withProxyToken(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const path = env[MITM_TOKEN_FILE]?.trim();
  if (!path) return env;
  let token: string;
  try {
    token = readFileSync(path, "utf8").trim();
  } catch {
    throw new ConfigurationError(`${MITM_TOKEN_FILE} could not be read`);
  }
  if (!MITM_TOKEN_SHAPE.test(token)) {
    throw new ConfigurationError(`${MITM_TOKEN_FILE} must contain 16-256 characters of [A-Za-z0-9._~-]`);
  }
  const effective: NodeJS.ProcessEnv = { ...env };
  for (const key of PROXY_VARS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    const url = new URL(raw);
    url.username = "aster";
    url.password = token;
    effective[key] = url.toString();
  }
  return effective;
}

function validateProxyEnv(env: NodeJS.ProcessEnv): void {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new ConfigurationError(
      "NODE_TLS_REJECT_UNAUTHORIZED=0 is not allowed; trust the MITM CA via NODE_EXTRA_CA_CERTS",
    );
  }
  for (const key of PROXY_VARS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new ConfigurationError(`${key} must be a valid HTTP(S) URL`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new ConfigurationError(`${key} must use http: or https:`);
    }
  }
}

export function configureEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  validateProxyEnv(env);
  if (!hasProxyEnv(env)) return false;
  const effective = withProxyToken(env);
  for (const key of PROXY_VARS) {
    const value = effective[key];
    if (value) env[key] = value;
  }
  setGlobalProxyFromEnv(effective);
  return true;
}

export function resolveMcpConfigPaths(env: NodeJS.ProcessEnv = process.env) {
  const dataDir = resolve(env.DATA_DIR || "data");
  const mcpConfig = env.MCP_CONFIG?.trim();
  return {
    dataDir,
    mcpConfigPath: mcpConfig ? resolve(mcpConfig) : join(dataDir, "mcp.json"),
    mcpConfigExplicit: Boolean(mcpConfig),
  };
}

export function resolveProviderConfigPath(env: NodeJS.ProcessEnv = process.env) {
  const dataDir = resolve(env.DATA_DIR || "data");
  const configured = env.PROVIDERS_CONFIG?.trim();
  return {
    providerConfigPath: configured ? resolve(configured) : join(dataDir, "providers.json"),
    providerConfigExplicit: Boolean(configured),
  };
}

export function readConfig(env: NodeJS.ProcessEnv = process.env, customProviders: readonly CustomProviderDeclaration[] = []) {
  validateProxyEnv(env);
  const paths = resolveMcpConfigPaths(env);
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new ConfigurationError(`Missing configuration: ${key}`);
    return value;
  };
  const ownerId = readWebOwnerId(env);
  const provider = required("MODEL_PROVIDER");
  const providerKeyEnv = providerApiKeyEnv(provider, customProviders);
  if (providerKeyEnv === undefined) {
    const detail = isProviderId(provider) ? "" : "; declared providers come from the provider config file";
    throw new ConfigurationError(`MODEL_PROVIDER must be one of: ${PROVIDER_IDS.join(", ")}${detail}`);
  }
  const providerKey = required(providerKeyEnv);
  assertValidCredentialShape(providerKeyEnv, providerKey);
  const deepseekWebApiKey = env.DEEPSEEK_WEB_API_KEY?.trim();
  if (deepseekWebApiKey) assertValidCredentialShape("DEEPSEEK_WEB_API_KEY", deepseekWebApiKey);
  const exaApiKey = env.EXA_API_KEY?.trim();
  if (exaApiKey) assertValidCredentialShape("EXA_API_KEY", exaApiKey);
  const reminders = readReminderConfig(env);
  const watchers = readWatchersConfig(env);
  const routines = readRoutinesConfig(env);
  const skills = readSkillsConfig(env);
  const browser = readBrowserConfig(env);
  const channel: ChannelConfig = { kind: "web", ownerId };
  const model = required("MODEL_ID");
  const failover = readModelFailoverConfig(
    env,
    { provider, modelId: model },
    (id) => providerApiKeyEnv(id, customProviders) !== undefined,
  );
  for (const fallbackProvider of new Set(failover?.fallbacks.map((fallback) => fallback.provider) ?? [])) {
    if (fallbackProvider === provider) continue;
    const fallbackKeyEnv = providerApiKeyEnv(fallbackProvider, customProviders);
    if (fallbackKeyEnv === undefined) continue;
    const fallbackKey = required(fallbackKeyEnv);
    assertValidCredentialShape(fallbackKeyEnv, fallbackKey);
  }
  return {
    channel,
    provider,
    model,
    ...(failover === undefined ? {} : { failover }),
    ...(deepseekWebApiKey ? { deepseekWebApiKey } : {}),
    ...(exaApiKey ? { exaApiKey } : {}),
    ...paths,
    ...(reminders.enabled ? { reminders } : {}),
    ...(watchers.enabled ? { watchers } : {}),
    ...(routines.enabled ? { routines } : {}),
    ...(skills.enabled ? { skills } : {}),
    ...(browser === undefined ? {} : { browser }),
    memoryFs: readMemoryFsConfig(env),
    dreaming: readDreamingConfig(env),
    trace: readTraceConfig(env),
    memory: readMemoryConfig(env),
    web: readWebConfig(env),
    connectors: readConnectorsConfig(env),
  };
}

const REMOVED_ENV_KEYS = ["CHANNEL", "STYLE_LEARNING", "MEMORY_ENABLED", "DREAMING_REVIEW", "DREAMING_TURNS"] as const;
const REMOVED_ENV_PREFIXES = ["TELEGRAM_", "SLACK_"] as const;

export function removedConfigKeys(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return Object.keys(env)
    .filter((key) => (REMOVED_ENV_KEYS as readonly string[]).includes(key)
      || REMOVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)))
    .sort();
}

export const REMOVED_CONFIG_LINE = "REMOVED_CONFIG: CHANNEL, TELEGRAM_*, SLACK_*, STYLE_LEARNING, MEMORY_ENABLED, DREAMING_REVIEW, DREAMING_TURNS are no longer read";

const MAX_MODEL_FALLBACKS = 5;

export type ModelFailoverConfig = {
  readonly fallbacks: readonly ModelRef[];
  readonly requestTimeoutMs: number;
};

export function readModelFailoverConfig(
  env: NodeJS.ProcessEnv,
  primary: ModelRef,
  knownProvider: (id: string) => boolean,
): ModelFailoverConfig | undefined {
  const raw = env.MODEL_FALLBACKS?.trim();
  const timeoutConfigured = env.MODEL_REQUEST_TIMEOUT_MS?.trim();
  if (raw === undefined || raw === "") {
    if (timeoutConfigured !== undefined && timeoutConfigured !== "") {
      throw new ConfigurationError("MODEL_REQUEST_TIMEOUT_MS requires MODEL_FALLBACKS");
    }
    return undefined;
  }
  const entries = raw.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  if (entries.length === 0) {
    throw new ConfigurationError("MODEL_FALLBACKS must name at least one provider:model");
  }
  if (entries.length > MAX_MODEL_FALLBACKS) {
    throw new ConfigurationError(`MODEL_FALLBACKS must list at most ${MAX_MODEL_FALLBACKS} models`);
  }
  const fallbacks: ModelRef[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    if (separator <= 0 || separator === entry.length - 1) {
      throw new ConfigurationError(`MODEL_FALLBACKS entry "${entry}" must be provider:model`);
    }
    const provider = entry.slice(0, separator).trim();
    const modelId = entry.slice(separator + 1).trim();
    if (provider === "" || modelId === "" || /\s/.test(provider) || /\s/.test(modelId)) {
      throw new ConfigurationError(`MODEL_FALLBACKS entry "${entry}" must be provider:model without spaces`);
    }
    if (!knownProvider(provider)) {
      throw new ConfigurationError(`MODEL_FALLBACKS names an unknown provider: ${provider}`);
    }
    const key = `${provider}:${modelId}`;
    if (seen.has(key)) {
      throw new ConfigurationError(`MODEL_FALLBACKS lists ${key} more than once`);
    }
    seen.add(key);
    if (provider === primary.provider && modelId === primary.modelId) {
      throw new ConfigurationError(
        `MODEL_FALLBACKS lists the primary model ${key}; the primary is already the first model in the chain`,
      );
    }
    fallbacks.push({ provider, modelId });
  }
  return {
    fallbacks,
    requestTimeoutMs: boundedInteger(
      env,
      "MODEL_REQUEST_TIMEOUT_MS",
      MODEL_FAILOVER_DEFAULTS.requestTimeoutMs,
      10_000,
      600_000,
    ),
  };
}

export type BrowserConfig = {
  readonly cdp: string;
  readonly controlUrl?: string;
  readonly idleStopMs?: number;
  readonly vncHost?: string;
  readonly vncPort?: number;
};

export function readBrowserConfig(env: NodeJS.ProcessEnv = process.env): BrowserConfig | undefined {
  const raw = env.AGENT_BROWSER_CDP?.trim();
  if (raw === undefined || raw === "") return undefined;
  const shape = "AGENT_BROWSER_CDP must be an http(s) or ws(s) URL, such as http://172.18.0.1:9222";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigurationError(shape);
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
    throw new ConfigurationError(shape);
  }

  const rawControl = env.AGENT_BROWSER_CONTROL_URL?.trim();
  let controlUrl: string | undefined;
  if (rawControl !== undefined && rawControl !== "") {
    const controlShape = "AGENT_BROWSER_CONTROL_URL must be an http(s) URL, such as http://127.0.0.1:9223";
    let parsedControl: URL;
    try {
      parsedControl = new URL(rawControl);
    } catch {
      throw new ConfigurationError(controlShape);
    }
    if (!["http:", "https:"].includes(parsedControl.protocol)) {
      throw new ConfigurationError(controlShape);
    }
    controlUrl = rawControl;
  }

  const rawIdle = env.BROWSER_IDLE_STOP_MS?.trim();
  let idleStopMs: number | undefined;
  if (rawIdle !== undefined && rawIdle !== "") {
    if (!/^\d+$/.test(rawIdle)) {
      throw new ConfigurationError("BROWSER_IDLE_STOP_MS must be a non-negative integer in milliseconds");
    }
    idleStopMs = Number(rawIdle);
    if (!Number.isSafeInteger(idleStopMs) || idleStopMs > 86_400_000) {
      throw new ConfigurationError("BROWSER_IDLE_STOP_MS must be between 0 and 86400000");
    }
  }

  const rawVncPort = env.AGENT_BROWSER_VNC_PORT?.trim();
  let vncPort: number | undefined;
  if (rawVncPort !== undefined && rawVncPort !== "") {
    if (!/^\d+$/.test(rawVncPort)) {
      throw new ConfigurationError("AGENT_BROWSER_VNC_PORT must be a port number between 0 and 65535");
    }
    const parsedPort = Number(rawVncPort);
    if (!Number.isSafeInteger(parsedPort) || parsedPort > 65_535) {
      throw new ConfigurationError("AGENT_BROWSER_VNC_PORT must be a port number between 0 and 65535");
    }
    if (parsedPort > 0) vncPort = parsedPort;
  } else if (controlUrl !== undefined) {
    vncPort = 5900;
  }
  const rawVncHost = env.AGENT_BROWSER_VNC_HOST?.trim();
  const vncHost = vncPort !== undefined
    ? (rawVncHost && rawVncHost !== "" ? rawVncHost : "127.0.0.1")
    : undefined;

  return {
    cdp: raw,
    ...(controlUrl === undefined ? {} : { controlUrl }),
    ...(idleStopMs === undefined ? {} : { idleStopMs }),
    ...(vncHost === undefined ? {} : { vncHost }),
    ...(vncPort === undefined ? {} : { vncPort }),
  };
}

export type ReminderConfig = {
  readonly enabled: boolean;
  readonly maxPending: number;
  readonly maxPerHour: number;
  readonly horizonDays: number;
};

export function readReminderConfig(env: NodeJS.ProcessEnv = process.env): ReminderConfig {
  const enabledRaw = env.REMINDERS_ENABLED?.trim();
  if (enabledRaw !== undefined && enabledRaw !== "" && enabledRaw !== "0" && enabledRaw !== "1") {
    throw new ConfigurationError("REMINDERS_ENABLED must be 0 or 1");
  }
  return {
    enabled: enabledRaw !== "0",
    maxPending: boundedInteger(env, "REMINDERS_MAX_PENDING", 100, 1, 1_000),
    maxPerHour: boundedInteger(env, "REMINDERS_MAX_PER_HOUR", 20, 1, 1_000),
    horizonDays: boundedInteger(env, "REMINDERS_MAX_HORIZON_DAYS", 366, 1, 3_650),
  };
}

export function readWatchersConfig(env: NodeJS.ProcessEnv = process.env): WatchersConfig {
  const enabledRaw = env.WATCHERS_ENABLED?.trim();
  if (enabledRaw !== undefined && enabledRaw !== "" && enabledRaw !== "0" && enabledRaw !== "1") {
    throw new ConfigurationError("WATCHERS_ENABLED must be 0 or 1");
  }
  const relayUrl = env.WATCHERS_RELAY_URL?.trim();
  if (relayUrl !== undefined && relayUrl !== "" && !/^https?:\/\/[^\s]+$/.test(relayUrl)) {
    throw new ConfigurationError("WATCHERS_RELAY_URL must be an absolute http(s) URL");
  }
  const relayToken = env.WATCHERS_RELAY_TOKEN?.trim();
  if (relayToken !== undefined && relayToken !== "" && relayToken.length < 16) {
    throw new ConfigurationError("WATCHERS_RELAY_TOKEN must be at least 16 characters");
  }
  const githubToken = env.WATCHERS_GITHUB_TOKEN?.trim();
  if (githubToken !== undefined && githubToken !== "" && githubToken.length < 16) {
    throw new ConfigurationError("WATCHERS_GITHUB_TOKEN must be at least 16 characters");
  }
  if ((relayUrl === undefined || relayUrl === "") !== (relayToken === undefined || relayToken === "")) {
    throw new ConfigurationError("WATCHERS_RELAY_URL and WATCHERS_RELAY_TOKEN must be set together");
  }
  const timezone = env.ROUTINES_TIMEZONE?.trim() || ROUTINE_DEFAULTS.timezone;
  try {
    assertTimeZone(timezone);
  } catch {
    throw new ConfigurationError("ROUTINES_TIMEZONE must be a valid IANA time zone name, such as Asia/Shanghai");
  }
  const quietRaw = env.WATCH_QUIET_HOURS?.trim();
  let quietHours: string | null = "23:00-08:00";
  if (quietRaw !== undefined && quietRaw !== "") {
    if (quietRaw.toLowerCase() === "off" || quietRaw === "0" || quietRaw.toLowerCase() === "none") {
      quietHours = null;
    } else {
      const parts = quietRaw.split("-");
      if (parts.length !== 2) {
        throw new ConfigurationError("WATCH_QUIET_HOURS must be HH:MM-HH:MM (e.g. 23:00-08:00) or 'off'");
      }
      const start = normalizeTimeOfDay(parts[0]!.trim());
      const end = normalizeTimeOfDay(parts[1]!.trim());
      if (!isValidTimeOfDay(start) || !isValidTimeOfDay(end)) {
        throw new ConfigurationError("WATCH_QUIET_HOURS must be HH:MM-HH:MM (e.g. 23:00-08:00) or 'off'");
      }
      quietHours = `${start}-${end}`;
    }
  }
  let digestTime = "08:30";
  const digestRaw = env.WATCH_DIGEST_TIME?.trim();
  if (digestRaw !== undefined && digestRaw !== "") {
    const normalized = normalizeTimeOfDay(digestRaw);
    if (!isValidTimeOfDay(normalized)) {
      throw new ConfigurationError("WATCH_DIGEST_TIME must be HH:MM (e.g. 08:30)");
    }
    digestTime = normalized;
  }
  const triageModel = env.WATCH_TRIAGE_MODEL?.trim();
  const triageTimeoutMs = boundedInteger(env, "WATCH_TRIAGE_TIMEOUT_MS", 45_000, 5_000, 180_000);

  return {
    enabled: enabledRaw !== "0",
    maxActive: boundedInteger(env, "WATCHERS_MAX_ACTIVE", 20, 1, 100),
    maxPerHour: boundedInteger(env, "WATCHERS_MAX_PER_HOUR", 10, 1, 100),
    feedIntervalSec: boundedInteger(env, "WATCHERS_FEED_INTERVAL_SEC", 600, 300, 86_400),
    xIntervalSec: boundedInteger(env, "WATCHERS_X_INTERVAL_SEC", 900, 300, 86_400),
    githubReconcileMin: boundedInteger(env, "WATCHERS_GITHUB_RECONCILE_MIN", 15, 0, 1_440),
    fetchTimeoutMs: boundedInteger(env, "WATCHERS_FETCH_TIMEOUT_MS", 15_000, 1_000, 60_000),
    timezone,
    quietHours,
    digestTime,
    triageTimeoutMs,
    ...(triageModel === undefined || triageModel === "" ? {} : { triageModel }),
    ...(relayUrl === undefined || relayUrl === "" ? {} : { relayUrl }),
    ...(relayToken === undefined || relayToken === "" ? {} : { relayToken }),
    ...(githubToken === undefined || githubToken === "" ? {} : { githubToken }),
  };
}

export function readRoutinesConfig(env: NodeJS.ProcessEnv = process.env): RoutinesConfig {
  const switchValue = (key: string, fallback: boolean): boolean => {
    const raw = env[key]?.trim();
    if (raw === undefined || raw === "") return fallback;
    if (raw !== "0" && raw !== "1") throw new ConfigurationError(`${key} must be 0 or 1`);
    return raw === "1";
  };
  const timezone = env.ROUTINES_TIMEZONE?.trim() || ROUTINE_DEFAULTS.timezone;
  try {
    assertTimeZone(timezone);
  } catch {
    throw new ConfigurationError("ROUTINES_TIMEZONE must be a valid IANA time zone name, such as Asia/Shanghai");
  }
  const summaryLocalTime = normalizeTimeOfDay(env.ROUTINES_SUMMARY_TIME?.trim() || ROUTINE_DEFAULTS.summaryLocalTime);
  if (!isValidTimeOfDay(summaryLocalTime)) {
    throw new ConfigurationError("ROUTINES_SUMMARY_TIME must be a 24-hour local time such as 21:00");
  }
  return {
    enabled: switchValue("ROUTINES_ENABLED", true),
    paused: switchValue("ROUTINES_PAUSED", false),
    timezone,
    maxPerOwner: boundedInteger(env, "ROUTINES_MAX_PER_OWNER", ROUTINE_DEFAULTS.maxPerOwner, 1, 500),
    minIntervalMinutes: boundedInteger(env, "ROUTINES_MIN_INTERVAL_MINUTES", ROUTINE_DEFAULTS.minIntervalMinutes, 1, 1_440),
    maxRunsPerDay: boundedInteger(env, "ROUTINES_MAX_RUNS_PER_DAY", ROUTINE_DEFAULTS.maxRunsPerDay, 0, 10_000),
    runTimeoutMs: boundedInteger(env, "ROUTINES_RUN_TIMEOUT_MS", ROUTINE_DEFAULTS.runTimeoutMs, 30_000, 3_600_000),
    summaryEnabled: switchValue("ROUTINES_SUMMARY_ENABLED", true),
    summaryLocalTime,
    retentionDays: boundedInteger(env, "ROUTINES_RETENTION_DAYS", ROUTINE_DEFAULTS.retentionDays, 7, 3_650),
  };
}

export type SkillsConfig = {
  readonly enabled: boolean;
  readonly dir: string;
};

export function readSkillsConfig(env: NodeJS.ProcessEnv = process.env): SkillsConfig {
  const enabledRaw = env.SKILLS_ENABLED?.trim();
  if (enabledRaw !== undefined && enabledRaw !== "" && enabledRaw !== "0" && enabledRaw !== "1") {
    throw new ConfigurationError("SKILLS_ENABLED must be 0 or 1");
  }
  const rawDir = env.SKILLS_DIR?.trim();
  const dir = rawDir === undefined || rawDir === ""
    ? join(resolve(env.DATA_DIR || "data"), "skills")
    : resolve(rawDir);
  return { enabled: enabledRaw !== "0", dir };
}

export type TraceConfig = {
  readonly enabled: boolean;
  readonly publicKey?: string;
  readonly secretKey?: string;
  readonly baseUrl?: string;
};

export function readTraceConfig(env: NodeJS.ProcessEnv = process.env): TraceConfig {
  const raw = env.LANGFUSE_TRACING_ENABLED?.trim().toLowerCase();
  if (raw !== undefined && raw !== "" && !["0", "1", "false", "true"].includes(raw)) {
    throw new ConfigurationError("LANGFUSE_TRACING_ENABLED must be 0, 1, false, or true");
  }
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  const baseUrl = env.LANGFUSE_BASE_URL?.trim() || env.LANGFUSE_HOST?.trim();
  const keysConfigured = Boolean(publicKey && secretKey);
  const enabled = (keysConfigured || raw === "1" || raw === "true")
    && raw !== "0"
    && raw !== "false";
  return {
    enabled,
    ...(publicKey ? { publicKey } : {}),
    ...(secretKey ? { secretKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

function boundedInteger(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigurationError(`${key} must be an integer in ${min}..${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigurationError(`${key} must be an integer in ${min}..${max}`);
  }
  return value;
}

export type ChannelConfig = { readonly kind: "web"; readonly ownerId: string };

export type WebConfig = {
  readonly port: number;
  readonly host: string;
  readonly allowedOrigins: readonly string[];
  readonly staticDir: string;
  readonly trustProxy: boolean;
};

const WEB_OWNER_ID_SHAPE = /^[A-Za-z0-9._-]{1,64}$/;
const ORIGIN_SHAPE = /^[a-z][a-z0-9+.-]*:\/\/[^\s/?#]+$/i;
const DEFAULT_WEB_ORIGINS = [
  "http://localhost",
  "http://localhost:5173",
  "https://localhost",
  "http://tauri.localhost",
  "tauri://localhost",
  "capacitor://localhost",
] as const;

function readWebOwnerId(env: NodeJS.ProcessEnv): string {
  const raw = env.WEB_OWNER_ID?.trim();
  const ownerId = raw === undefined || raw === "" ? "owner" : raw;
  if (!WEB_OWNER_ID_SHAPE.test(ownerId)) {
    throw new ConfigurationError("WEB_OWNER_ID must be 1-64 characters of [A-Za-z0-9._-]");
  }
  return ownerId;
}

function readOriginList(env: NodeJS.ProcessEnv, key: string): readonly string[] {
  const raw = env[key]?.trim();
  if (raw === undefined || raw === "") return DEFAULT_WEB_ORIGINS;
  const origins = raw.split(",").map((value) => value.trim()).filter((value) => value !== "");
  for (const origin of origins) {
    if (!ORIGIN_SHAPE.test(origin)) {
      throw new ConfigurationError(`${key} must list origins such as https://desktop.example (no path), comma-separated`);
    }
  }
  return [...new Set(origins)];
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function readWebConfig(env: NodeJS.ProcessEnv = process.env): WebConfig {
  const host = env.WEB_HOST?.trim() || "127.0.0.1";
  if (/\s/.test(host)) throw new ConfigurationError("WEB_HOST must not contain whitespace");
  if (!LOOPBACK_HOSTS.has(host) && env.ASTER_ALLOW_UNSAFE_BIND?.trim() !== "1") {
    throw new ConfigurationError(
      `WEB_HOST=${host} would expose the unauthenticated API beyond loopback; `
      + "use the EasyTier network instead, or set ASTER_ALLOW_UNSAFE_BIND=1 if you really mean it",
    );
  }
  const rawTrustProxy = env.WEB_TRUST_PROXY?.trim();
  if (rawTrustProxy !== undefined && rawTrustProxy !== "" && rawTrustProxy !== "0" && rawTrustProxy !== "1") {
    throw new ConfigurationError("WEB_TRUST_PROXY must be 0 or 1");
  }
  return {
    port: boundedInteger(env, "WEB_PORT", 8787, 1, 65_535),
    host,
    allowedOrigins: readOriginList(env, "WEB_ALLOWED_ORIGINS"),
    staticDir: env.WEB_STATIC_DIR?.trim() || "web/dist",
    trustProxy: rawTrustProxy === "1",
  };
}

export type SecretBackend = "file" | "cf";

export type SecretBrokerConfig = {
  readonly url: string;
  readonly accessClientId?: string;
  readonly accessClientSecret?: string;
  readonly accessTokenFile?: string;
};

export type ConnectorsConfig = {
  readonly enabled: boolean;
  readonly secretDir: string;
  readonly secretBackend: SecretBackend;
  readonly broker?: SecretBrokerConfig;
  readonly redirectBaseUrl?: string;
  readonly oauthReturnUrl?: string;
  readonly migrateCredentials: boolean;
  readonly httpTimeoutMs: number;
  readonly oauthStateTtlMs: number;
  readonly leaseTtlMs: number;
  readonly stdioAllowlist: readonly string[];
};

function readSecretBackend(env: NodeJS.ProcessEnv): SecretBackend {
  const raw = env.ASTER_SECRET_BACKEND?.trim();
  if (raw === undefined || raw === "") return "file";
  if (raw !== "file" && raw !== "cf") {
    throw new ConfigurationError("ASTER_SECRET_BACKEND must be file or cf");
  }
  return raw;
}

function readSecretBroker(env: NodeJS.ProcessEnv): SecretBrokerConfig {
  const raw = env.ASTER_SECRET_BROKER_URL?.trim();
  if (raw === undefined || raw === "") {
    throw new ConfigurationError("ASTER_SECRET_BROKER_URL is required when ASTER_SECRET_BACKEND=cf");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigurationError("ASTER_SECRET_BROKER_URL must be an absolute http(s) URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConfigurationError("ASTER_SECRET_BROKER_URL must be an absolute http(s) URL");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol === "http:" && !loopback) {
    throw new ConfigurationError("ASTER_SECRET_BROKER_URL must use https outside loopback");
  }
  if (url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    throw new ConfigurationError("ASTER_SECRET_BROKER_URL must be an origin without a path");
  }
  const accessTokenFile = env.ASTER_CF_ACCESS_TOKEN_FILE?.trim() || undefined;
  if (accessTokenFile !== undefined && (accessTokenFile.length > 4_096 || accessTokenFile.includes("\0"))) {
    throw new ConfigurationError("ASTER_CF_ACCESS_TOKEN_FILE is not a valid path");
  }
  const accessClientId = env.ASTER_CF_ACCESS_CLIENT_ID?.trim() || undefined;
  const accessClientSecret = env.ASTER_CF_ACCESS_CLIENT_SECRET?.trim() || undefined;
  for (const [key, value] of [
    ["ASTER_CF_ACCESS_CLIENT_ID", accessClientId],
    ["ASTER_CF_ACCESS_CLIENT_SECRET", accessClientSecret],
  ] as const) {
    if (value !== undefined && value.length > 4_096) {
      throw new ConfigurationError(`${key} is too long`);
    }
  }
  if (accessTokenFile === undefined && (accessClientId === undefined || accessClientSecret === undefined)) {
    throw new ConfigurationError(
      "ASTER_CF_ACCESS_TOKEN_FILE or both ASTER_CF_ACCESS_CLIENT_ID and ASTER_CF_ACCESS_CLIENT_SECRET are required when ASTER_SECRET_BACKEND=cf",
    );
  }
  return {
    url: url.origin,
    ...(accessClientId === undefined ? {} : { accessClientId }),
    ...(accessClientSecret === undefined ? {} : { accessClientSecret }),
    ...(accessTokenFile === undefined ? {} : { accessTokenFile }),
  };
}

const OAUTH_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "0.0.0.0", "::1", "::"]);

function urlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function envPort(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= 65_535 ? value : undefined;
}

function oauthPeerHost(raw: string | undefined): string | null {
  const value = raw?.trim() ?? "";
  if (value === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(value.includes("://") ? value : `tcp://${value}`);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host === "" || OAUTH_LOOPBACK_HOSTS.has(host)) return null;
  return host;
}

function oauthPublicHost(raw: string | undefined): string | null {
  const value = raw?.trim() ?? "";
  if (value === "" || /\s/.test(value)) return null;
  let host = value;
  if (host.includes("://")) {
    try {
      host = new URL(host).hostname;
    } catch {
      return null;
    }
  }
  host = host.replace(/^\[|\]$/g, "");
  const hostPort = /^([^:]+):\d+$/.exec(host);
  if (hostPort !== null) host = hostPort[1]!;
  return host === "" || /\s/.test(host) ? null : host;
}

export function resolveDefaultOAuthRedirectBase(env: NodeJS.ProcessEnv, webPort?: number): string {
  const explicit = env.CONNECTOR_OAUTH_REDIRECT_BASE?.trim();
  if (explicit !== undefined && explicit !== "") return explicit.replace(/\/+$/, "");
  const port = webPort ?? envPort(env, "ASTER_WEB_PORT") ?? envPort(env, "WEB_PORT") ?? 8787;
  const publicHost = oauthPublicHost(env.ASTER_PUBLIC_IP);
  if (publicHost !== null) return `http://${urlHost(publicHost)}:${port}`;
  const peerHost = oauthPeerHost(env.ASTER_NET_PEER_URL);
  if (peerHost !== null) return `http://${urlHost(peerHost)}:${port}`;
  return `http://127.0.0.1:${port}`;
}

function readOAuthReturnUrl(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.CONNECTOR_OAUTH_RETURN_URL?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (raw.length > 2_048) throw new ConfigurationError("CONNECTOR_OAUTH_RETURN_URL is too long");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigurationError("CONNECTOR_OAUTH_RETURN_URL must be an absolute URL");
  }
  if (!["aster:", "http:", "https:"].includes(url.protocol)) {
    throw new ConfigurationError("CONNECTOR_OAUTH_RETURN_URL must use aster:, http: or https:");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ConfigurationError("CONNECTOR_OAUTH_RETURN_URL must not contain credentials");
  }
  return url.toString();
}

export function readConnectorsConfig(env: NodeJS.ProcessEnv = process.env): ConnectorsConfig {
  const enabledRaw = env.CONNECTORS_ENABLED?.trim();
  if (enabledRaw !== undefined && enabledRaw !== "" && enabledRaw !== "0" && enabledRaw !== "1") {
    throw new ConfigurationError("CONNECTORS_ENABLED must be 0 or 1");
  }
  const secretDir = env.ASTER_CONNECTOR_SECRET_DIR?.trim() || "/run/secrets/aster-connectors";
  if (secretDir.length > 4_096 || secretDir.includes("\0")) {
    throw new ConfigurationError("ASTER_CONNECTOR_SECRET_DIR is not a valid directory");
  }
  const redirectRaw = env.CONNECTOR_OAUTH_REDIRECT_BASE?.trim();
  if (redirectRaw !== undefined && redirectRaw !== "") {
    let parsed: URL;
    try {
      parsed = new URL(redirectRaw);
    } catch {
      throw new ConfigurationError("CONNECTOR_OAUTH_REDIRECT_BASE must be an absolute http(s) URL");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new ConfigurationError("CONNECTOR_OAUTH_REDIRECT_BASE must be an absolute http(s) URL");
    }
    if (parsed.search !== "" || parsed.hash !== "" || (parsed.pathname !== "/" && parsed.pathname !== "")) {
      throw new ConfigurationError("CONNECTOR_OAUTH_REDIRECT_BASE must be an origin without a path");
    }
  }
  const secretBackend = readSecretBackend(env);
  const broker = secretBackend === "cf" ? readSecretBroker(env) : undefined;
  const oauthReturnUrl = readOAuthReturnUrl(env);
  const migrateRaw = env.ASTER_CONNECTOR_MIGRATE?.trim();
  if (migrateRaw !== undefined && migrateRaw !== "" && migrateRaw !== "0" && migrateRaw !== "1") {
    throw new ConfigurationError("ASTER_CONNECTOR_MIGRATE must be 0 or 1");
  }
  const migrateCredentials = migrateRaw === "1";
  if (migrateCredentials && secretBackend !== "cf") {
    throw new ConfigurationError("ASTER_CONNECTOR_MIGRATE requires ASTER_SECRET_BACKEND=cf");
  }
  const allowlist = (env.CONNECTOR_STDIO_ALLOWLIST ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "");
  for (const command of allowlist) {
    const bareName = /^[A-Za-z0-9._-]{1,256}$/.test(command);
    const absolutePath = command.startsWith("/") && /^[A-Za-z0-9._/-]{1,256}$/.test(command);
    if (!bareName && !absolutePath) {
      throw new ConfigurationError("CONNECTOR_STDIO_ALLOWLIST must list bare command names or absolute paths");
    }
  }
  return {
    enabled: enabledRaw !== "0",
    secretDir,
    secretBackend,
    ...(broker === undefined ? {} : { broker }),
    redirectBaseUrl: resolveDefaultOAuthRedirectBase(env),
    ...(oauthReturnUrl === undefined ? {} : { oauthReturnUrl }),
    migrateCredentials,
    httpTimeoutMs: boundedInteger(env, "CONNECTOR_HTTP_TIMEOUT_MS", 15_000, 1_000, 120_000),
    oauthStateTtlMs: boundedInteger(env, "CONNECTOR_OAUTH_STATE_TTL_MS", 600_000, 60_000, 3_600_000),
    leaseTtlMs: boundedInteger(env, "CONNECTOR_LEASE_TTL_MS", 30_000, 1_000, 300_000),
    stdioAllowlist: [...new Set(allowlist)],
  };
}
export type MemoryConfig = {
  readonly enabled: boolean;
  readonly budget: MemoryBudget;
  readonly reserveTokens: number;
  readonly timezone: string;
};

function memoryInteger(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigurationError(`${key} must be an integer in ${min}..${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigurationError(`${key} must be an integer in ${min}..${max}`);
  }
  return value;
}

export function readMemoryConfig(env: NodeJS.ProcessEnv = process.env): MemoryConfig {
  const budget: MemoryBudget = {
    backgroundTargetTokens: memoryInteger(env, "MEMORY_BACKGROUND_TARGET_TOKENS", MEMORY_BUDGET_DEFAULTS.backgroundTargetTokens, 1_024, 1_048_576),
    recentVerbatimTokens: memoryInteger(env, "MEMORY_RECENT_VERBATIM_TOKENS", MEMORY_BUDGET_DEFAULTS.recentVerbatimTokens, 512, 1_048_576),
    snapshotTokens: memoryInteger(env, "MEMORY_SNAPSHOT_TOKENS", MEMORY_BUDGET_DEFAULTS.snapshotTokens, 256, 262_144),
    narrativeTokens: memoryInteger(env, "MEMORY_NARRATIVE_TOKENS", MEMORY_BUDGET_DEFAULTS.narrativeTokens, 128, 262_144),
    instructionsTokens: memoryInteger(env, "MEMORY_INSTRUCTIONS_TOKENS", MEMORY_BUDGET_DEFAULTS.instructionsTokens, 256, 1_048_576),
    evaluateAfterUserTurns: memoryInteger(env, "MEMORY_EVALUATE_AFTER_USER_TURNS", MEMORY_BUDGET_DEFAULTS.evaluateAfterUserTurns, 1, 1_000),
    softContextCapTokens: memoryInteger(env, "MEMORY_SOFT_CONTEXT_CAP_TOKENS", SOFT_CONTEXT_CAP_TOKENS_DEFAULT, 1_024, 1_048_576),
  };
  try {
    assertSchema<MemoryBudget>(MemoryBudgetSchema, budget, "invalid-input");
  } catch (error) {
    if (error instanceof MemoryError) throw new ConfigurationError("MEMORY_* budget values do not satisfy the memory budget schema");
    throw error;
  }
  const timezone = env.MEMORY_TIMEZONE?.trim() || "UTC";
  try {
    eventDate(0, timezone);
  } catch {
    throw new ConfigurationError(`MEMORY_TIMEZONE is not a known time zone: ${timezone}`);
  }
  return {
    enabled: true,
    budget,
    reserveTokens: memoryInteger(env, "MEMORY_RESERVE_TOKENS", 16_384, 1, 1_048_576),
    timezone,
  };
}

export type MemoryFsConfig = {
  readonly enabled: boolean;
  readonly dir: string;
  readonly coreTokens: number;
};

export function readMemoryFsConfig(env: NodeJS.ProcessEnv = process.env): MemoryFsConfig {
  const enabledRaw = env.MEMORY_FS_ENABLED?.trim();
  if (enabledRaw !== undefined && enabledRaw !== "" && enabledRaw !== "0" && enabledRaw !== "1") {
    throw new ConfigurationError("MEMORY_FS_ENABLED must be 0 or 1");
  }
  const rawDir = env.MEMORY_FS_DIR?.trim();
  const dir = rawDir === undefined || rawDir === ""
    ? join(resolve(env.DATA_DIR || "data"), "memory-fs")
    : isAbsolute(rawDir)
      ? resolve(rawDir)
      : (() => { throw new ConfigurationError("MEMORY_FS_DIR must be an absolute path"); })();
  return {
    enabled: enabledRaw !== "0",
    dir,
    coreTokens: boundedInteger(
      env,
      "MEMORY_FS_CORE_TOKENS",
      MEMORY_LIMITS.coreTokens,
      MEMORY_LIMITS.minCoreTokens,
      MEMORY_LIMITS.maxCoreTokens,
    ),
  };
}

export function readDreamingConfig(env: NodeJS.ProcessEnv = process.env): DreamingConfig {
  const flag = (key: string, fallback: boolean): boolean => {
    const raw = env[key]?.trim();
    if (raw === undefined || raw === "") return fallback;
    if (raw !== "0" && raw !== "1") throw new ConfigurationError(`${key} must be 0 or 1`);
    return raw === "1";
  };
  const behaviorRaw = env.DREAMING_BEHAVIOR?.trim().toLowerCase();
  const behaviors: readonly DreamingBehavior[] = ["auto-launch", "reminder"];
  if (behaviorRaw !== undefined && behaviorRaw !== "" && !behaviors.includes(behaviorRaw as DreamingBehavior)) {
    throw new ConfigurationError(`DREAMING_BEHAVIOR must be one of: ${behaviors.join(", ")}`);
  }
  const atRaw = env.DREAMING_AT?.trim();
  if (atRaw !== undefined && atRaw !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(atRaw)) {
    throw new ConfigurationError("DREAMING_AT must be HH:MM on the 24-hour clock");
  }
  return {
    enabled: flag("DREAMING_ENABLED", DREAMING_DEFAULTS.enabled),
    at: atRaw === undefined || atRaw === "" ? DREAMING_DEFAULTS.at : atRaw,
    onCompaction: flag("DREAMING_ON_COMPACTION", DREAMING_DEFAULTS.onCompaction),
    behavior: (behaviorRaw === undefined || behaviorRaw === "" ? DREAMING_DEFAULTS.behavior : behaviorRaw) as DreamingBehavior,
    dryRun: flag("DREAMING_DRY_RUN", DREAMING_DEFAULTS.dryRun),
    timeoutMs: boundedInteger(env, "DREAMING_TIMEOUT_MS", DREAMING_DEFAULTS.timeoutMs, 1_000, 600_000),
  };
}
