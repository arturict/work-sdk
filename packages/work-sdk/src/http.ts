import {
  WorkAuthenticationError,
  WorkAuthorizationError,
  WorkConflictError,
  WorkError,
  WorkNotFoundError,
  WorkRateLimitError,
  WorkValidationError,
} from "./errors.js";
import type { WorkProvider } from "./types.js";

/** WHATWG-compatible fetch signature accepted by every first-party adapter. */
export type WorkFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Provider-specific wording and hints layered over the shared HTTP status mapping. */
export interface HttpErrorMapping {
  /** Human-readable provider name used in error messages, for example "GitHub". */
  label: string;
  /** Replaces the default 404 message. */
  notFound?: string;
  /** Replaces the default 409/412 message. */
  conflict?: string;
  /** Provider-specific retry hint parser for 429 responses. */
  retryAfterMs?: (response: Response) => number | undefined;
}

/** Throws the abort reason before any network access when the signal is already aborted. */
export function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

/** Reads a body once and returns parsed JSON, the raw text, or undefined for an empty body. */
export async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function isUsable(field: string, value: unknown): boolean {
  if (field === "fields") return typeof value === "object" && value !== null && !Array.isArray(value);
  if (/^(created|updated)|(_at|At)$/.test(field)) return typeof value === "string" && !Number.isNaN(Date.parse(value));
  if (/^(title|body|state)$/.test(field)) return typeof value === "string";
  return typeof value === "string" ? value !== "" : Number.isFinite(value);
}

/**
 * Rejects a successful answer that is not the expected record. A proxy or a changed API could otherwise
 * turn into an item or a receipt made of "undefined".
 */
export function requireFields<T>(provider: WorkProvider, label: string, value: T, fields: ReadonlyArray<keyof T & string>): T {
  const record = value as Record<string, unknown> | null | undefined;
  const invalid = fields.filter((field) => !isUsable(field, record?.[field]));
  if (invalid.length) {
    throw new WorkError(`${label} answered without a valid ${invalid.join(", ")}`, { code: "provider", provider, details: value });
  }
  return value;
}

/** Rejects a successful answer that is not a list. */
export function requireList<T>(provider: WorkProvider, label: string, value: T[]): T[] {
  if (!Array.isArray(value)) throw new WorkError(`${label} answered without a list`, { code: "provider", provider, details: value });
  return value;
}

/** Parses a standard Retry-After header expressed in seconds or as an HTTP date. */
export function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/**
 * Performs one provider request. Only reads follow redirects: after one, the answer of a write would be the answer
 * of another request, such as a 404 for the page that a finished POST pointed to. Already-aborted signals fail before the
 * network, transport failures become `network` errors, and WorkErrors thrown
 * by custom fetch implementations pass through unchanged.
 */
export async function providerFetch(
  fetcher: WorkFetch,
  provider: WorkProvider,
  label: string,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  throwIfAborted(init.signal);
  const reads = (init.method ?? "GET") === "GET";
  let response: Response;
  try {
    response = await fetcher(url, reads ? init : { ...init, redirect: "manual" });
  } catch (cause) {
    if (cause instanceof WorkError) throw cause;
    throw new WorkError(`Network request to ${label} failed`, { code: "network", provider, cause });
  }
  // Browsers hide the status of a redirect they do not follow.
  if (!reads && ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect" || response.redirected)) {
    throw new WorkError(`${label} redirected a request that is not repeated elsewhere. Check the configured address and project; it may have been renamed`, {
      code: "provider", provider, details: { redirectStatus: response.status },
    });
  }
  return response;
}

/** The texts in an error body. Providers send a string, a list, records with a message or a field and code, or texts by field. */
function errorTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(errorTexts);
  if (typeof value !== "object" || value === null) return [];
  const { message, field, code } = value as Record<string, unknown>;
  if (typeof message === "string" && message) return [message];
  if (typeof code === "string") return [typeof field === "string" ? `${field} ${code}` : code];
  return Object.entries(value).flatMap(([name, inner]) => errorTexts(inner).map((text) => `${name}: ${text}`));
}

/** What the provider says about a refusal, as one short line. An HTML page or an unknown shape says nothing. */
function reason(details: unknown): string {
  if (typeof details !== "object" || details === null) return "";
  const { message, error, errorMessages, errors } = details as Record<string, unknown>;
  const texts = [message, error, errorMessages, errors].flatMap(errorTexts).map((text) => text.replace(/\s+/g, " ").trim()).filter(Boolean);
  const line = [...new Set(texts)].join("; ");
  return line && `: ${line.length > 300 ? `${line.slice(0, 299)}…` : line}`;
}

/** Maps a non-successful HTTP response to the normalized error taxonomy. */
export function httpError(provider: WorkProvider, response: Response, details: unknown, mapping: HttpErrorMapping): never {
  const { label } = mapping;
  const common = { provider, status: response.status, details };
  switch (response.status) {
    case 401:
      throw new WorkAuthenticationError(`${label} rejected the credentials`, common);
    case 403:
      throw new WorkAuthorizationError(`${label} denied the operation`, common);
    case 404:
      throw new WorkNotFoundError(mapping.notFound ?? `${label} resource was not found`, common);
    case 410:
      throw new WorkNotFoundError(`${label} reports that this no longer exists${reason(details)}`, common);
    case 409:
    case 412:
      throw new WorkConflictError(mapping.conflict ?? `${label} reported a conflict`, common);
    case 400:
    case 422:
      throw new WorkValidationError(`${label} rejected the request${reason(details)}`, common);
    case 429: {
      const retry = (mapping.retryAfterMs ?? retryAfterMs)(response);
      throw new WorkRateLimitError(`${label} rate limit exceeded`, { ...common, ...(retry === undefined ? {} : { retryAfterMs: retry }) });
    }
    default:
      throw new WorkError(`${label} request failed with ${response.status}`, { ...common, code: "provider" });
  }
}

/** Answers that a provider gives instead of applying a request. A 408 or any 5xx can follow a write that arrived. */
const REFUSED = new Set([400, 401, 403, 404, 405, 409, 410, 412, 413, 415, 422, 429]);
/** Failures before a connection existed. A reset or a timeout can come after the request was delivered. */
const NEVER_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);

function neverSent(error: unknown): boolean {
  for (let cause = error, depth = 0; typeof cause === "object" && cause !== null && depth < 5; depth++) {
    const { code, errors } = cause as { code?: unknown; errors?: unknown };
    // One entry for each address of the host. A single one that got further could have delivered the request.
    if (Array.isArray(errors) && errors.length) return errors.every(neverSent);
    if (typeof code === "string" && NEVER_SENT.has(code)) return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

export function isRefusal(error: WorkError): boolean {
  if (error.code === "network") return neverSent(error.cause);
  // Azure DevOps refuses credentials with a sign-in page and the status 203.
  return error.status !== undefined && (REFUSED.has(error.status) || error.code === "authentication");
}

export type SendWrite = <T>(request: () => Promise<T>) => Promise<T>;

/**
 * Runs one adapter operation and records on its error whether the provider can have applied any part of it.
 * Every mutating request goes through `send`. Whatever is not certainly a refusal counts as possibly applied.
 */
export async function trackWrites<T>(run: (send: SendWrite) => Promise<T>, refused: (error: WorkError) => boolean = isRefusal): Promise<T> {
  let mayHaveApplied = false;
  try {
    return await run(async (request) => {
      const earlier = mayHaveApplied;
      mayHaveApplied = true;
      try {
        return await request();
      } catch (error) {
        if (error instanceof WorkError && refused(error)) mayHaveApplied = earlier;
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof WorkError) (error as { notApplied: boolean }).notApplied = !mayHaveApplied;
    throw error;
  }
}

/** Names an item that exists although a later step of its creation failed, so that nobody creates it again. */
export async function afterCreate<T>(provider: WorkProvider, label: string, identifier: string, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (cause) {
    throw new WorkError(`${label} created ${identifier}, but a later step failed: ${cause instanceof Error ? cause.message : String(cause)}`, {
      code: "provider", provider, cause, details: { created: identifier },
    });
  }
}
