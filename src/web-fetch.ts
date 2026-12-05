import { isIP } from "node:net";
import {
  checkedTimeout,
  hasUnpairedSurrogate,
  isRecord,
  postProviderJson,
  providerText,
  requireApiKey,
  upstreamStatus,
  UpstreamError,
  type UpstreamErrors,
} from "./web-http-shared.js";

const DEEPSEEK_FETCH_URL = "https://api.deepseek.com/v1/tools/fetch";
const MAX_URL_CHARS = 8_192;
const MAX_TITLE_CHARS = 1_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 24 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

export type WebFetchInput = {
  readonly url: string;
};

export type WebFetchOutput = {
  readonly ok: true;
  readonly provider: "deepseek" | "direct";
  readonly url: string;
  readonly title: string;
  readonly content: string;
  readonly truncated: boolean;
};

export type WebFetchErrorCode =
  | "INVALID_ARGUMENT"
  | "BUSY"
  | "UPSTREAM_REQUEST_REJECTED"
  | "PROVIDER_AUTH_FAILED"
  | "PROVIDER_BALANCE_REQUIRED"
  | "FETCH_BLOCKED"
  | "CONTENT_UNAVAILABLE"
  | "RATE_LIMITED"
  | "PROVIDER_UNAVAILABLE"
  | "UPSTREAM_HTTP_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "CANCELLED"
  | "UPSTREAM_PROTOCOL_ERROR"
  | "RESULT_TOO_LARGE";

export type WebFetchFailure = {
  readonly ok: false;
  readonly error: {
    readonly code: WebFetchErrorCode;
    readonly message: string;
    readonly retryable: boolean;
  };
};

export class WebFetchError extends UpstreamError<WebFetchErrorCode> {
  constructor(code: WebFetchErrorCode, message: string, retryable = false) {
    super(code, message, retryable);
    this.name = "WebFetchError";
  }

  failure(): WebFetchFailure {
    return { ok: false, error: { code: this.code, message: this.message, retryable: this.retryable } };
  }
}

type WebFetchOptions = {
  readonly apiKey?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly endpoint?: string;
  readonly directFallback?: boolean;
};

const invalidInput = (message: string) => new WebFetchError("INVALID_ARGUMENT", message);

const errors: UpstreamErrors<WebFetchError> = {
  isOwn: (error): error is WebFetchError => error instanceof WebFetchError,
  cancelled: () => new WebFetchError("CANCELLED", "Web fetch was cancelled."),
  timeout: () => new WebFetchError("TIMEOUT", "Web fetch timed out.", true),
  unreachable: () => new WebFetchError("NETWORK_ERROR", "Web fetch could not reach the provider.", true),
  unreadable: () => new WebFetchError("NETWORK_ERROR", "Web fetch response could not be read.", true),
  tooLarge: () => new WebFetchError("RESULT_TOO_LARGE", "Web fetch response exceeds the size limit."),
  protocol: () => new WebFetchError("UPSTREAM_PROTOCOL_ERROR", "Web fetch provider returned an invalid response."),
  http: (status) => upstreamStatus(
    status,
    (code, message, retryable) => new WebFetchError(code as WebFetchErrorCode, message, retryable),
    "Web fetch",
    (code) => code === 403
      ? new WebFetchError("FETCH_BLOCKED", "Web fetch was blocked by the provider safety policy.")
      : code === 404
        ? new WebFetchError("CONTENT_UNAVAILABLE", "The page did not provide fetchable content.")
        : undefined,
  ),
};

export function parseWebFetchInput(value: unknown): Required<WebFetchInput> {
  if (!isRecord(value)) throw invalidInput("Arguments must be an object.");
  const unknown = Object.keys(value).find((key) => key !== "url");
  if (unknown !== undefined) throw invalidInput(`Unknown argument: ${unknown}.`);
  if (typeof value.url !== "string") throw invalidInput("url must be a string.");
  const raw = value.url.trim();
  if (!raw) throw invalidInput("url must not be empty.");
  if (hasUnpairedSurrogate(raw) || [...raw].length > MAX_URL_CHARS) {
    throw invalidInput(`url must be valid Unicode and at most ${MAX_URL_CHARS} characters.`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalidInput("url must be an absolute public HTTP(S) URL.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if ((url.protocol !== "https:" && url.protocol !== "http:")
    || url.username || url.password || url.port
    || !hostname || isIP(hostname) !== 0
    || hostname === "localhost" || hostname.endsWith(".localhost")
    || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw invalidInput("url must be an absolute public HTTP(S) URL without credentials, a custom port, or an IP-literal host.");
  }
  const normalized = url.toString();
  if ([...normalized].length > MAX_URL_CHARS) {
    throw invalidInput(`url must be at most ${MAX_URL_CHARS} characters after normalization.`);
  }
  return { url: normalized };
}

const MAX_DIRECT_REDIRECTS = 3;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'");
}

function extractDirectContent(rawText: string, contentType: string, url: string): { title: string; content: string } {
  const lowerType = contentType.toLowerCase();
  const hostname = new URL(url).hostname;
  const isHtml = lowerType.includes("text/html") || lowerType.includes("application/xhtml");
  if (!isHtml) {
    const xmlTitle = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(rawText)?.[1]?.trim();
    return {
      title: (xmlTitle ? decodeHtmlEntities(xmlTitle) : hostname).slice(0, MAX_TITLE_CHARS),
      content: rawText,
    };
  }
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawText);
  const title = (titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : hostname)
    .slice(0, MAX_TITLE_CHARS);
  const stripped = rawText
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|br)\s*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const content = decodeHtmlEntities(stripped)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { title: title || hostname, content };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw errors.tooLarge();
  if (!response.body) return await response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw errors.tooLarge();
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (errors.isOwn(cause)) throw cause;
    throw errors.unreadable();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

async function fetchDirect(
  initialUrl: string,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal; readonly fetch: typeof fetch },
): Promise<WebFetchOutput> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const combinedSignal = options.signal === undefined
    ? timeoutSignal
    : AbortSignal.any([options.signal, timeoutSignal]);
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_DIRECT_REDIRECTS; hop += 1) {
    let response: Response;
    try {
      response = await options.fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: combinedSignal,
        headers: {
          "accept": "text/markdown, text/plain, application/json, application/atom+xml, application/rss+xml, application/xml, text/html;q=0.9",
          "user-agent": "Piko/1.0 (+https://github.com/NaoYUN77/Piko)",
        },
      });
    } catch (cause) {
      if (options.signal?.aborted) throw errors.cancelled();
      if (timeoutSignal.aborted) throw errors.timeout();
      if (errors.isOwn(cause)) throw cause;
      throw errors.unreachable();
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_DIRECT_REDIRECTS) {
        throw new WebFetchError("UPSTREAM_HTTP_ERROR", `Direct web fetch hit redirect limit (${response.status}).`);
      }
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = parseWebFetchInput({ url: resolved }).url;
      continue;
    }

    if (!response.ok) {
      throw errors.http(response.status);
    }

    const contentType = response.headers.get("content-type") ?? "text/plain";
    const rawText = await readBoundedText(response, MAX_RESPONSE_BYTES);
    const extracted = extractDirectContent(rawText, contentType, currentUrl);
    return normalizeResponse(extracted, currentUrl, "direct");
  }

  throw errors.unreachable();
}

export async function fetchWeb(input: unknown, options: WebFetchOptions = {}): Promise<WebFetchOutput> {
  const parsed = parseWebFetchInput(input);
  const timeoutMs = checkedTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS, () => new WebFetchError("INVALID_ARGUMENT", "Web fetch timeout is invalid."));
  const trimmedKey = options.apiKey?.trim() ?? "";
  if (trimmedKey === "" && options.directFallback !== false) {
    return await fetchDirect(parsed.url, {
      timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      fetch: options.fetch ?? fetch,
    });
  }
  const apiKey = requireApiKey(options.apiKey, () => new WebFetchError("PROVIDER_AUTH_FAILED", "Web fetch credentials are not configured."));
  const raw = await postProviderJson(errors, {
    endpoint: options.endpoint ?? DEEPSEEK_FETCH_URL,
    apiKey,
    body: { url: parsed.url },
    timeoutMs,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    signal: options.signal,
    fetch: options.fetch,
  });
  return normalizeResponse(raw, parsed.url, "deepseek");
}

function normalizeResponse(
  value: unknown,
  url: string,
  provider: "deepseek" | "direct" = "deepseek",
): WebFetchOutput {
  if (!isRecord(value) || typeof value.title !== "string" || typeof value.content !== "string"
    || hasUnpairedSurrogate(value.title) || hasUnpairedSurrogate(value.content)
    || [...value.title].length > MAX_TITLE_CHARS) throw errors.protocol();
  const title = providerText(value.title);
  const content = value.content
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .trim();
  if (title === undefined || !content) throw errors.protocol();
  const full: WebFetchOutput = { ok: true, provider, url, title, content, truncated: false };
  if (Buffer.byteLength(JSON.stringify(full)) <= MAX_OUTPUT_BYTES) return full;

  const bounded = { ...full, content: "", truncated: true };
  let remaining = MAX_OUTPUT_BYTES - Buffer.byteLength(JSON.stringify(bounded));
  if (remaining <= 0) throw new WebFetchError("RESULT_TOO_LARGE", "Web fetch metadata exceeds the output limit.");
  let excerpt = "";
  for (const character of content) {
    const encoded = JSON.stringify(character);
    const bytes = Buffer.byteLength(encoded) - 2;
    if (bytes > remaining) break;
    excerpt += character;
    remaining -= bytes;
  }
  return { ...bounded, content: excerpt.trimEnd() };
}
