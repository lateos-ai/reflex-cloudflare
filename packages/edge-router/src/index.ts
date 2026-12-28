// Edge router in front of a scale-to-zero Reflex endpoint (a Runpod
// load-balancing endpoint running reflex-openai-adapter).
//
// Per request: client key -> size/shape caps -> edge cache -> daily GPU budget
// -> forward the original bytes -> pass the adapter's answer through. Only a
// cache miss inside the budget reaches the GPU.

import { BudgetLedger, GpuBudget } from "./budget";
import { checkBody, cacheKey, DEFAULT_LIMITS, isRoute, type Limits, type Route } from "./validate";

export { BudgetLedger, GpuBudget };
export { checkBody, DEFAULT_LIMITS, type Limits, type Route } from "./validate";

export interface Env {
  RUNPOD_BASE_URL: string;
  RUNPOD_API_KEY: string;
  CLIENT_KEYS: string;
  BUDGET: DurableObjectNamespace;
  DAILY_GPU_SECONDS?: string;
  PER_REQUEST_OVERHEAD_SECONDS?: string;
  CACHE_TTL_SECONDS?: string;
  /// Change to invalidate cached answers when the endpoint's model changes.
  MODEL_TAG?: string;
}

/// What the handler needs from the runtime, injected so tests can fake it.
export interface Deps {
  fetch: typeof fetch;
  cache: Pick<Cache, "match" | "put">;
  budget: Pick<BudgetLedger, "allows" | "charge">;
  now: () => number;
  waitUntil: (p: Promise<unknown>) => void;
  limits?: Limits;
}

const UPSTREAM_TIMEOUT_MS = 180_000;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers });

const error = (status: number, message: string) => json(status, { error: { message } });

function timingSafeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function authorized(header: string | null, clientKeys: string): boolean {
  const keys = clientKeys
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
  if (keys.length === 0 || !header?.startsWith("Bearer ")) return false;
  const given = header.slice("Bearer ".length).trim();
  let ok = false;
  for (const k of keys) ok = timingSafeEqual(given, k) || ok;
  return ok;
}

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/healthz" && request.method === "GET") {
    return json(200, { ok: true });
  }
  if (!isRoute(url.pathname)) return error(404, "unknown route");
  if (request.method !== "POST") return error(405, "use POST");
  if (!env.RUNPOD_BASE_URL || !env.RUNPOD_API_KEY) return error(503, "router is not configured");
  if (!authorized(request.headers.get("authorization"), env.CLIENT_KEYS ?? "")) {
    return error(401, "missing or unknown API key");
  }

  const bytes = new Uint8Array(await request.arrayBuffer());
  return forwardGuarded(url.pathname, bytes, env, deps);
}

/// Everything after the caller's key: caps, cache, budget, forward. Exported so the
/// MCP server's hosted demo (packages/mcp) goes through this same guard.
export async function forwardGuarded(
  route: Route,
  bytes: Uint8Array,
  env: Pick<Env, "RUNPOD_BASE_URL" | "RUNPOD_API_KEY" | "PER_REQUEST_OVERHEAD_SECONDS" | "CACHE_TTL_SECONDS" | "MODEL_TAG">,
  deps: Deps,
): Promise<Response> {
  if (!env.RUNPOD_BASE_URL || !env.RUNPOD_API_KEY) return error(503, "router is not configured");
  const check = checkBody(route, bytes, deps.limits ?? DEFAULT_LIMITS);
  if (!check.ok) return error(check.status, check.message);

  const model = `${env.RUNPOD_BASE_URL}#${env.MODEL_TAG ?? ""}`;
  const key = await cacheKey(route, model, bytes);
  const cacheRequest = new Request(`https://reflex-edge-cache.invalid/${key}`);
  const hit = await deps.cache.match(cacheRequest);
  if (hit) {
    const out = new Response(hit.body, hit);
    out.headers.set("x-reflex-cache", "HIT");
    return out;
  }

  const start = deps.now();
  if (!(await deps.budget.allows(start))) {
    return error(429, "today's GPU budget for this router is spent; try again after 00:00 UTC");
  }

  let upstream: Response;
  try {
    upstream = await deps.fetch(env.RUNPOD_BASE_URL.replace(/\/+$/, "") + route, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.RUNPOD_API_KEY}`,
      },
      body: bytes,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    await deps.budget.charge(deps.now(), (deps.now() - start) / 1000);
    return error(504, "the GPU endpoint did not answer in time");
  }
  const body = await upstream.arrayBuffer();
  const wallMs = deps.now() - start;
  await deps.budget.charge(deps.now(), wallMs / 1000 + Number(env.PER_REQUEST_OVERHEAD_SECONDS ?? "5"));

  const headers = new Headers({
    "content-type": upstream.headers.get("content-type") ?? "application/json",
    // What the caller waited at the edge, including any platform cold start.
    // It is not the engine's own time to first token.
    "x-reflex-edge-wall-ms": String(Math.round(wallMs)),
    "x-reflex-cache": "MISS",
  });
  if (upstream.ok) {
    const ttl = Number(env.CACHE_TTL_SECONDS ?? "3600");
    if (ttl > 0) {
      const cached = new Response(body, { status: 200, headers: new Headers(headers) });
      cached.headers.set("cache-control", `max-age=${ttl}`);
      deps.waitUntil(deps.cache.put(cacheRequest, cached));
    }
  }
  return new Response(body, { status: upstream.status, headers });
}

export function budgetClient(env: Pick<Env, "BUDGET">): Pick<BudgetLedger, "allows" | "charge"> {
  const stub = () => env.BUDGET.get(env.BUDGET.idFromName("global"));
  return {
    allows: async () => {
      const r = await stub().fetch("https://budget/allows", { method: "POST" });
      return ((await r.json()) as { allows: boolean }).allows;
    },
    charge: async (_now, seconds) => {
      const r = await stub().fetch("https://budget/charge", {
        method: "POST",
        body: JSON.stringify({ seconds }),
      });
      return ((await r.json()) as { used: number }).used;
    },
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handle(request, env, {
      fetch: (input, init) => fetch(input, init),
      cache: caches.default,
      budget: budgetClient(env),
      now: () => Date.now(),
      waitUntil: (p) => ctx.waitUntil(p),
    });
  },
} satisfies ExportedHandler<Env>;
