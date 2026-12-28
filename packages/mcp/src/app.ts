// The reflex-docs Worker's logic (src/worker.ts is the entry): /mcp is the remote MCP server; every other path
// is a static asset (wrangler.toml's run_worker_first = ["/mcp"] sends only /mcp
// here, so the docs site never runs this code).
//
// Nothing in this file logs. Request headers carry a BYO key; observability is off
// in wrangler.toml, and the key header's name contains "key", which Workers Logs
// redacts even if someone turns logging on.

import { createMcpHandler } from "agents/mcp/server";
import {
  budgetClient,
  forwardGuarded,
  type Limits,
  type Route,
} from "@reflex-cloudflare/edge-router";
import contract from "../contract.json";
import { ENDPOINT_HEADER, KEY_HEADER, resolveMode } from "./mode";
import { buildServer, type ServerOptions } from "./tools";
import type { CallDeps } from "./upstream";


export interface Env {
  ASSETS: Fetcher;
  /// Comma-separated hostnames this server answers on (Host header check).
  MCP_HOSTNAMES?: string;
  // Hosted demo. Unset HOSTED_BASE_URL means no demo: calls without BYO headers
  // get a tool error that points to BYO mode.
  HOSTED_BASE_URL?: string;
  HOSTED_API_KEY?: string;
  HOSTED_MODEL?: string;
  BUDGET?: DurableObjectNamespace;
  DAILY_GPU_SECONDS?: string;
  PER_REQUEST_OVERHEAD_SECONDS?: string;
  CACHE_TTL_SECONDS?: string;
  /// Per-IP limit for demo calls (Workers rate limiting binding).
  DEMO_IP_LIMITER?: RateLimit;
  /// Local testing only: set it in `.dev.vars` (git-ignored, never uploaded by
  /// `wrangler deploy`), never in wrangler.toml or as a secret. BYO calls to
  /// https://localtest.api.runpod.ai then go to this origin instead. See devFetch.
  DEV_BYO_UPSTREAM?: string;
}

export const DEV_ENDPOINT = "https://localtest.api.runpod.ai";

/// For `wrangler dev` against a mock adapter: the SSRF allowlist only takes Runpod
/// hosts, so a local run rewrites the one fake endpoint above and nothing else.
/// (`wrangler dev` presents requests with the route's host, so the request's Host
/// can't tell a local run apart; the var's absence on deploys is the guard, and a
/// test fails if wrangler.toml ever sets it.)
function devFetch(env: Env): typeof fetch | undefined {
  if (!env.DEV_BYO_UPSTREAM) return undefined;
  const target = env.DEV_BYO_UPSTREAM.replace(/\/+$/, "");
  return (input, init) => {
    const url = String(input);
    return fetch(url.startsWith(DEV_ENDPOINT + "/") ? target + url.slice(DEV_ENDPOINT.length) : url, init);
  };
}

/// The hosted demo's caps, tighter than the adapter's own.
export const HOSTED_LIMITS: Limits = {
  maxBodyBytes: 8 * 1024,
  maxLabels: 8,
  maxQuestions: 4,
  maxPromptChars: 2000,
};

async function ipKey(request: Request): Promise<string> {
  // Hashed, so the limiter's key is not the address itself.
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`reflex-demo:${ip}`));
  return [...new Uint8Array(d).slice(0, 16)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/// The hosted demo's upstream: the edge-router guard (caps, cache, GPU budget) in
/// front of our own endpoint. Undefined while the demo is not configured.
export type HostedFactory = (env: Env, ctx: ExecutionContext) => CallDeps["hosted"];

export const guardedHosted: HostedFactory = (env, ctx) => {
  if (!(env.HOSTED_BASE_URL && env.HOSTED_API_KEY && env.BUDGET)) return undefined;
  const budget = budgetClient({ BUDGET: env.BUDGET });
  return (route: Route, bytes: Uint8Array) =>
    forwardGuarded(
      route,
      bytes,
      {
        RUNPOD_BASE_URL: env.HOSTED_BASE_URL!,
        RUNPOD_API_KEY: env.HOSTED_API_KEY!,
        PER_REQUEST_OVERHEAD_SECONDS: env.PER_REQUEST_OVERHEAD_SECONDS,
        CACHE_TTL_SECONDS: env.CACHE_TTL_SECONDS,
        MODEL_TAG: env.HOSTED_MODEL,
      },
      {
        fetch: (input, init) => fetch(input, init),
        cache: caches.default,
        budget,
        now: () => Date.now(),
        waitUntil: (p) => ctx.waitUntil(p),
        limits: HOSTED_LIMITS,
      },
    );
};

export function serverOptions(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  hostedFactory: HostedFactory = guardedHosted,
): ServerOptions {
  const hosted = hostedFactory(env, ctx);
  const live = hosted !== undefined;
  const deps: CallDeps = {
    fetch: devFetch(env) ?? ((input, init) => fetch(input, init)),
    now: () => Date.now(),
    hosted,
  };
  if (live && env.DEMO_IP_LIMITER) {
    const limiter = env.DEMO_IP_LIMITER;
    deps.hostedRateLimit = async () => (await limiter.limit({ key: await ipKey(request) })).success;
  }
  return {
    mode: resolveMode(request.headers),
    deps,
    hosted: {
      live,
      model: live ? (env.HOSTED_MODEL ?? null) : null,
      limits: live
        ? {
            max_labels: HOSTED_LIMITS.maxLabels,
            max_questions: HOSTED_LIMITS.maxQuestions,
            max_prompt_chars: HOSTED_LIMITS.maxPromptChars ?? 0,
            max_body_bytes: HOSTED_LIMITS.maxBodyBytes,
          }
        : null,
    },
  };
}

export function mcpHandler(request: Request, env: Env, ctx: ExecutionContext, hostedFactory?: HostedFactory) {
  const opts = serverOptions(request, env, ctx, hostedFactory);
  const hostnames = (env.MCP_HOSTNAMES ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  return createMcpHandler(() => buildServer(opts), {
    route: contract.path,
    ...(hostnames.length ? { allowedHostnames: [...hostnames, "localhost", "127.0.0.1"] } : {}),
    // No cookies or ambient credentials reach this server, so a browser Origin adds
    // nothing to check; browser-based MCP clients need CORS for the BYO headers.
    allowedOriginHostnames: "*",
    corsOptions: {
      origin: "*",
      methods: "GET, POST, DELETE, OPTIONS",
      headers: `Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, ${ENDPOINT_HEADER}, ${KEY_HEADER}`,
      exposeHeaders: "Mcp-Session-Id, Mcp-Protocol-Version",
    },
    // The SDK's default logs the error; an error can carry request data, so don't.
    onerror: () => {},
  })(request, env, ctx);
}

export function createWorker(hostedFactory: HostedFactory = guardedHosted) {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const { pathname } = new URL(request.url);
      if (pathname === contract.path) return mcpHandler(request, env, ctx, hostedFactory);
      return env.ASSETS.fetch(request);
    },
  } satisfies ExportedHandler<Env>;
}

