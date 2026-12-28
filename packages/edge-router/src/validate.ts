// Cheap edge-side checks that keep oversized or malformed requests from waking a
// GPU. The adapter behind the endpoint does the real validation; these are only
// tighter caps. The parsed value is used for the checks alone: the request is
// forwarded as its original bytes (see index.ts).

export const ROUTES = ["/v1/classify", "/v1/systemone"] as const;
export type Route = (typeof ROUTES)[number];

export interface Limits {
  maxBodyBytes: number;
  maxLabels: number;
  maxQuestions: number;
  /// Characters of prompt text (classify's `prompt`, or every message's content).
  /// Unset: only `maxBodyBytes` bounds it.
  maxPromptChars?: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxBodyBytes: 64 * 1024,
  // The adapter allows 64 of each; a public edge keeps one request small.
  maxLabels: 16,
  maxQuestions: 8,
};

export type Check = { ok: true } | { ok: false; status: number; message: string };

const fail = (status: number, message: string): Check => ({ ok: false, status, message });

export function isRoute(path: string): path is Route {
  return (ROUTES as readonly string[]).includes(path);
}

export function checkBody(route: Route, bytes: Uint8Array, limits: Limits = DEFAULT_LIMITS): Check {
  if (bytes.byteLength > limits.maxBodyBytes) {
    return fail(413, `request body is over ${limits.maxBodyBytes} bytes`);
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return fail(400, "request body is not valid UTF-8 JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return fail(400, "request body must be a JSON object");
  }
  const b = body as Record<string, unknown>;
  if (b.stream === true) {
    return fail(400, "streaming is not supported by this router");
  }
  if (route === "/v1/classify") {
    if (!Array.isArray(b.labels) || b.labels.length === 0) {
      return fail(400, '"labels" must be a non-empty array');
    }
    if (b.labels.length > limits.maxLabels) {
      return fail(400, `at most ${limits.maxLabels} labels per request`);
    }
    if (b.prompt === undefined && b.messages === undefined) {
      return fail(400, 'one of "prompt" or "messages" is required');
    }
    if (limits.maxPromptChars !== undefined && promptChars(b) > limits.maxPromptChars) {
      return fail(400, `prompt is over ${limits.maxPromptChars} characters`);
    }
  } else {
    // The adapter takes questions as an object keyed by question name.
    const q = b.questions;
    if (typeof q !== "object" || q === null || Array.isArray(q) || Object.keys(q).length === 0) {
      return fail(400, '"questions" must be a non-empty object');
    }
    if (Object.keys(q).length > limits.maxQuestions) {
      return fail(400, `at most ${limits.maxQuestions} questions per request`);
    }
  }
  return { ok: true };
}

function promptChars(b: Record<string, unknown>): number {
  let n = typeof b.prompt === "string" ? b.prompt.length : 0;
  if (Array.isArray(b.messages)) {
    for (const m of b.messages) {
      const c = (m as { content?: unknown } | null)?.content;
      n += typeof c === "string" ? c.length : JSON.stringify(c ?? "").length;
    }
  }
  return n;
}

/// Cache key from the route and the exact request bytes. Not a canonical form:
/// the adapter's /v1/systemone keeps key order and tells `1` from `1.0`, so two
/// requests that parse to the same JS value can still be different requests.
/// Both endpoints score deterministically (classify's `temperature` only scales
/// the softmax over label scores), so equal bytes give an equal answer.
export async function cacheKey(route: Route, model: string, bytes: Uint8Array): Promise<string> {
  const prefix = new TextEncoder().encode(`${route}\n${model}\n`);
  const all = new Uint8Array(prefix.byteLength + bytes.byteLength);
  all.set(prefix, 0);
  all.set(bytes, prefix.byteLength);
  const digest = await crypto.subtle.digest("SHA-256", all);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
