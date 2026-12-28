// One adapter call per tool call, with the caller's wall clock measured here and
// the engine's own timings (the adapter's opt-in `"timings": true`) kept apart.
//
// A Runpod serverless cold request is ~42-51 s end to end, mostly the platform;
// Reflex's own process-start-to-first-token is ~0.4-0.5 s on a T4. A result never
// presents the engine number as the caller's wait, and always shows the split.

import type { Route } from "@reflex-cloudflare/edge-router";
import { scrub, type Mode } from "./mode";

export const UPSTREAM_TIMEOUT_MS = 180_000;
const MAX_ERROR_CHARS = 400;

export interface CallDeps {
  fetch: typeof fetch;
  now: () => number;
  /// The hosted demo: the edge-router guard (caps, cache, GPU budget) in front of
  /// our own endpoint. Undefined while no demo endpoint is configured.
  hosted?: (route: Route, bytes: Uint8Array) => Promise<Response>;
  /// Per-IP limit for the hosted demo; true when this call may go ahead.
  hostedRateLimit?: () => Promise<boolean>;
}

/// The adapter's `timings` object (sidecar `timings.rs`).
export interface AdapterTimings {
  engine_ready_ms: number | null;
  first_request: boolean;
  adapter_ms: number;
  engine: Record<string, unknown> | null;
}

export interface Timing {
  /// Milliseconds this Worker waited for the endpoint's answer: platform queue, GPU
  /// and container start on a cold request, network, adapter and engine. Not
  /// counted: the hop between your MCP client and this Worker.
  caller_wall_ms: number;
  /// caller_wall_ms - adapter_ms: time outside the Reflex process (platform + network).
  outside_reflex_ms: number | null;
  /// The adapter's time for this request, including any wait for the model to load.
  adapter_ms: number | null;
  /// Reflex's cold start in this worker: process spawn to model ready. The same on
  /// every request a worker serves.
  engine_ready_ms: number | null;
  /// True when this request was the one that waited for the model to load.
  first_request: boolean | null;
  /// The engine's own per-request timings, as it reported them.
  engine: Record<string, unknown> | null;
  /// True when the hosted demo answered from its edge cache: no GPU ran, and the
  /// adapter/engine numbers are the original request's.
  cached: boolean;
}

export type CallResult =
  | { ok: true; mode: "byo" | "hosted"; body: Record<string, unknown>; timing: Timing }
  | { ok: false; message: string };

export const BUDGET_SPENT =
  "The hosted demo's GPU budget for today is spent (it resets at 00:00 UTC). To keep going now, " +
  "use your own endpoint: deploy reflex-openai-adapter on Runpod and send the X-Reflex-Endpoint and " +
  "X-Reflex-Endpoint-Key headers (see reflex_info).";

export const DEMO_NOT_LIVE =
  "The hosted demo is not live yet. Use your own endpoint: deploy reflex-openai-adapter on Runpod and " +
  "send the X-Reflex-Endpoint and X-Reflex-Endpoint-Key headers (see reflex_info).";

const RATE_LIMITED =
  "Too many demo calls from your address in the last minute; wait a minute, or use your own endpoint " +
  "with the X-Reflex-Endpoint and X-Reflex-Endpoint-Key headers.";

function upstreamMessage(status: number, text: string, key: string | undefined): string {
  let detail = text;
  try {
    const j = JSON.parse(text) as { error?: { message?: unknown } | string };
    const m = typeof j.error === "string" ? j.error : j.error?.message;
    if (typeof m === "string") detail = m;
  } catch {
    // not JSON: keep the text
  }
  detail = scrub(detail, key).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_CHARS);
  if (status === 401 || status === 403) return `The endpoint refused the key (HTTP ${status}).`;
  if (status === 404) return `The endpoint has no such route (HTTP 404). Is it running reflex-openai-adapter?${detail ? ` ${detail}` : ""}`;
  return `The endpoint answered HTTP ${status}${detail ? `: ${detail}` : ""}`;
}

function splitTiming(body: Record<string, unknown>, wallMs: number, cached: boolean): Timing {
  const t = body.timings as Partial<AdapterTimings> | undefined;
  const adapter = typeof t?.adapter_ms === "number" ? t.adapter_ms : null;
  return {
    caller_wall_ms: Math.round(wallMs),
    outside_reflex_ms: adapter === null || cached ? null : Math.max(0, Math.round(wallMs - adapter)),
    adapter_ms: adapter,
    engine_ready_ms: typeof t?.engine_ready_ms === "number" ? t.engine_ready_ms : null,
    first_request: typeof t?.first_request === "boolean" ? t.first_request : null,
    engine: t?.engine && typeof t.engine === "object" ? t.engine : null,
    cached,
  };
}

/// POSTs `payload` (with `"timings": true` added) to the adapter route, through
/// the caller's endpoint or the hosted guard.
export async function callAdapter(
  route: Route,
  payload: Record<string, unknown>,
  mode: Mode,
  deps: CallDeps,
): Promise<CallResult> {
  if (mode.kind === "invalid") return { ok: false, message: mode.message };
  const bytes = new TextEncoder().encode(JSON.stringify({ ...payload, timings: true }));
  const key = mode.kind === "byo" ? mode.key : undefined;
  const start = deps.now();
  let res: Response;
  try {
    if (mode.kind === "byo") {
      res = await deps.fetch(mode.origin + route, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${mode.key}` },
        body: bytes,
        // A redirect could point anywhere; the allowlist only covers the first hop.
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } else {
      if (!deps.hosted) return { ok: false, message: DEMO_NOT_LIVE };
      if (deps.hostedRateLimit && !(await deps.hostedRateLimit())) return { ok: false, message: RATE_LIMITED };
      res = await deps.hosted(route, bytes);
    }
  } catch (e) {
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return {
      ok: false,
      message: timeout
        ? `The endpoint did not answer within ${UPSTREAM_TIMEOUT_MS / 1000} s. A cold start can take about 45 s; try again.`
        : "Could not reach the endpoint.",
    };
  }
  const wallMs = deps.now() - start;
  if (res.status >= 300 && res.status < 400) {
    return { ok: false, message: `The endpoint answered with a redirect (HTTP ${res.status}); redirects are not followed.` };
  }
  const text = await res.text();
  if (mode.kind === "hosted" && res.status === 429) return { ok: false, message: BUDGET_SPENT };
  if (!res.ok) return { ok: false, message: upstreamMessage(res.status, text, key) };
  let body: unknown;
  try {
    body = JSON.parse(scrub(text, key));
  } catch {
    return { ok: false, message: "The endpoint's answer was not JSON." };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, message: "The endpoint's answer was not a JSON object." };
  }
  const cached = res.headers.get("x-reflex-cache") === "HIT";
  return { ok: true, mode: mode.kind, body: body as Record<string, unknown>, timing: splitTiming(body as Record<string, unknown>, wallMs, cached) };
}

const s = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

/// The split, in words, for the tool result's text.
export function describeTiming(t: Timing): string {
  if (t.cached) {
    return `Served from the demo's edge cache in ${s(t.caller_wall_ms)}: no GPU ran. The engine numbers in "timing" are from the original request.`;
  }
  const parts = [`You waited ${s(t.caller_wall_ms)} for the endpoint (measured in the Worker).`];
  if (t.outside_reflex_ms !== null && t.adapter_ms !== null) {
    parts.push(
      `${s(t.outside_reflex_ms)} of that was outside Reflex (platform queue, GPU and container start, network); ${s(t.adapter_ms)} was inside the Reflex adapter.`,
    );
  } else {
    parts.push("The endpoint sent no timings, so the split is unknown.");
  }
  const model = typeof t.engine?.model_ms === "number" ? (t.engine.model_ms as number) : null;
  if (t.first_request && t.engine_ready_ms !== null) {
    parts.push(`This was the worker's first request: Reflex took ${s(t.engine_ready_ms)} to start and load the model${model !== null ? `, then ${s(model)} for the model call` : ""}.`);
  } else if (model !== null) {
    parts.push(`The model call took ${s(model)} (warm worker).`);
  }
  return parts.join(" ");
}
