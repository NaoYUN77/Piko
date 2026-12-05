import {
  MAX_CONTEXT_WINDOW,
  MAX_OUTPUT_TOKENS,
  MODEL_ID,
  SUPPORTED_APIS,
} from "../provider-config.js";
import { checkedBaseUrl, checkedCatalogPath, ModelConfigError } from "./store.js";
import type { DynamicModelEntry, ModelModality, ProviderTestResult, SupportedApi } from "./types.js";
import { isRecord } from "../records.js";

const TEST_TIMEOUT_MS = 10_000;
const DEFAULT_TEST_PATH = "/models";
const ANTHROPIC_VERSION = "2023-06-01";
const GOOGLE_NAME_PREFIX = "models/";
const MAX_DISCOVERED_MODELS = 200;
const SAMPLE_MODEL_LIMIT = 5;
const DEFAULT_DISCOVERED_CONTEXT_WINDOW = 128_000;
const DEFAULT_DISCOVERED_MAX_TOKENS = 8_192;
const MODALITIES: readonly string[] = ["text", "image"];

export type ProviderTestEndpointInput = {
  readonly baseUrl: string;
  readonly catalogPath?: string;
  readonly defaultApi: SupportedApi;
  readonly apiKey?: string;
  readonly testModelId?: string;
};

export type ProviderTestEndpointOptions = {
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
};

function probeHeaders(input: ProviderTestEndpointInput): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  switch (input.defaultApi) {
    case "anthropic-messages":
      headers["anthropic-version"] = ANTHROPIC_VERSION;
      if (input.apiKey !== undefined) headers["x-api-key"] = input.apiKey;
      return headers;
    case "google-generative-ai":
      if (input.apiKey !== undefined) headers["x-goog-api-key"] = input.apiKey;
      return headers;
    default:
      if (input.apiKey !== undefined) headers.authorization = `Bearer ${input.apiKey}`;
      return headers;
  }
}

function listEntries(body: unknown, api: SupportedApi): unknown[] | undefined {
  const list = api === "google-generative-ai"
    ? (body as { models?: unknown }).models
    : (body as { data?: unknown }).data;
  return Array.isArray(list) ? list : undefined;
}

function entryListsModel(entry: unknown, api: SupportedApi, testModelId: string): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  if (api === "google-generative-ai") {
    const name = (entry as { name?: unknown }).name;
    return typeof name === "string"
      && (name === testModelId || name === `${GOOGLE_NAME_PREFIX}${testModelId}`);
  }
  return (entry as { id?: unknown }).id === testModelId;
}

function readPositiveInteger(...candidates: unknown[]): number | undefined {
  for (const value of candidates) {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  }
  return undefined;
}

function readNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const value of candidates) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function readModalities(value: unknown): ModelModality[] | undefined {
  const list = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.input)
      ? value.input
      : undefined;
  if (list === undefined) return undefined;
  const allowed = list.filter((item): item is ModelModality => typeof item === "string" && MODALITIES.includes(item));
  return allowed.length === 0 ? undefined : [...new Set(allowed)];
}

export function extractDynamicModels(
  entries: readonly unknown[],
  api: SupportedApi,
): DynamicModelEntry[] {
  const models: DynamicModelEntry[] = [];
  const seen = new Set<string>();

  for (const rawEntry of entries) {
    if (models.length >= MAX_DISCOVERED_MODELS) break;
    if (!isRecord(rawEntry)) continue;

    let rawId: string | undefined;
    if (api === "google-generative-ai") {
      if (
        Array.isArray(rawEntry.supportedGenerationMethods)
        && !rawEntry.supportedGenerationMethods.includes("generateContent")
      ) {
        continue;
      }
      const candidate = readNonEmptyString(rawEntry.name, rawEntry.id);
      rawId = candidate?.startsWith(GOOGLE_NAME_PREFIX)
        ? candidate.slice(GOOGLE_NAME_PREFIX.length)
        : candidate;
    } else {
      rawId = readNonEmptyString(rawEntry.id);
    }

    if (rawId === undefined || !MODEL_ID.test(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);

    const rawContext = readPositiveInteger(
      rawEntry.context_window,
      rawEntry.context_length,
      rawEntry.max_model_len,
      rawEntry.input_token_limit,
      rawEntry.inputTokenLimit,
    );
    const contextWindow = Math.min(rawContext ?? DEFAULT_DISCOVERED_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW);

    const rawMaxTokens = readPositiveInteger(
      rawEntry.max_output_tokens,
      rawEntry.max_tokens,
      rawEntry.output_token_limit,
      rawEntry.outputTokenLimit,
    );
    const maxTokens = Math.min(
      rawMaxTokens ?? DEFAULT_DISCOVERED_MAX_TOKENS,
      MAX_OUTPUT_TOKENS,
      contextWindow,
    );

    const name = readNonEmptyString(
      rawEntry.display_name,
      rawEntry.displayName,
      api === "google-generative-ai" ? undefined : rawEntry.name,
    );
    const input = readModalities(rawEntry.modalities ?? rawEntry.input);

    const entry: DynamicModelEntry = {
      id: rawId,
      api,
      contextWindow,
      maxTokens,
    };
    if (name !== undefined && name !== rawId) entry.name = name;
    if (typeof rawEntry.reasoning === "boolean") entry.reasoning = rawEntry.reasoning;
    if (input !== undefined) entry.input = input;
    models.push(entry);
  }

  return models;
}

export async function testProviderEndpoint(
  input: ProviderTestEndpointInput,
  options: ProviderTestEndpointOptions = {},
): Promise<ProviderTestResult> {
  if (!(SUPPORTED_APIS as readonly string[]).includes(input.defaultApi)) {
    throw new ModelConfigError(
      "INVALID_PROVIDER_CONFIG",
      `defaultApi must be one of: ${SUPPORTED_APIS.join(", ")}`,
    );
  }
  const baseUrl = checkedBaseUrl(input.baseUrl, "baseUrl");
  const path = input.catalogPath === undefined
    ? DEFAULT_TEST_PATH
    : checkedCatalogPath(input.catalogPath, "catalogPath");
  const target = new URL(`${baseUrl}${path}`);
  if (target.origin !== new URL(baseUrl).origin) {
    throw new ModelConfigError("INVALID_BASE_URL", "catalogPath must resolve on the provider's own origin");
  }

  const deadline = AbortSignal.timeout(TEST_TIMEOUT_MS);
  const signal = options.signal === undefined ? deadline : AbortSignal.any([options.signal, deadline]);
  const started = Date.now();
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(target, {
      method: "GET",
      redirect: "manual",
      headers: probeHeaders(input),
      signal,
    });
  } catch (error) {
    const latencyMs = Date.now() - started;
    if (options.signal?.aborted) {
      return { ok: false, latencyMs, errorCode: "CANCELLED", message: "connectivity test was cancelled" };
    }
    if (deadline.aborted || (error instanceof Error && error.name === "TimeoutError")
      || (error instanceof Error && error.name === "AbortError")) {
      return { ok: false, latencyMs, errorCode: "TIMEOUT", message: "endpoint did not answer within 10 seconds" };
    }
    return { ok: false, latencyMs, errorCode: "NETWORK", message: "endpoint could not be reached" };
  }

  const latencyMs = Date.now() - started;
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, latencyMs, errorCode: "REDIRECT", message: "endpoint answered with a redirect" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return {
      ok: false,
      latencyMs,
      errorCode: `HTTP_${response.status}`,
      message: `endpoint answered with status ${response.status}`,
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, latencyMs, errorCode: "PROTOCOL", message: "endpoint did not return a model list" };
  }
  const entries = listEntries(body, input.defaultApi);
  if (entries === undefined) {
    return { ok: false, latencyMs, errorCode: "PROTOCOL", message: "endpoint did not return a model list" };
  }

  const models = extractDynamicModels(entries, input.defaultApi);
  const sampleModels = models.slice(0, SAMPLE_MODEL_LIMIT).map((model) => model.id);

  const testModelId = input.testModelId;
  if (testModelId !== undefined) {
    const listed = entries.some((entry) => entryListsModel(entry, input.defaultApi, testModelId));
    if (!listed) {
      return {
        ok: false,
        latencyMs,
        discoveredModels: entries.length,
        sampleModels,
        models,
        errorCode: "MODEL_NOT_FOUND",
        message: `model ${testModelId} not listed by endpoint`,
      };
    }
  }
  return {
    ok: true,
    latencyMs,
    discoveredModels: entries.length,
    sampleModels,
    models,
  };
}
