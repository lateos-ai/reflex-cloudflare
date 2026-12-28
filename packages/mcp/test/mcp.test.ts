import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { BudgetLedger, forwardGuarded, type Route } from "@reflex-cloudflare/edge-router";
import contract from "../contract.json";
import claimsFile from "../../../apps/docs/claims.json";
import { serverJson } from "../../../apps/docs/scripts/build.mjs";
import worker from "../src/worker";
import { createWorker, HOSTED_LIMITS, type Env } from "../src/app";
import { ENDPOINT_HEADER, KEY_HEADER, parseEndpoint, resolveMode } from "../src/mode";
import { BUDGET_SPENT, DEMO_NOT_LIVE, type CallDeps } from "../src/upstream";

const KEY = "rpa_SECRETKEY_0123456789abcdef";
const ENDPOINT = "https://abc123xyz.api.runpod.ai";

const classifyBody = {
  id: "classify-reflex-1",
  object: "classify",
  created: 1,
  model: "qwen3-0.6b",
  label: " yes",
  label_index: 0,
  labels: [
    { label: " yes", probability: 0.9, score: 3, tokens: 1 },
    { label: " no", probability: 0.1, score: 1, tokens: 1 },
  ],
  entropy: 0.3,
  timings: { engine_ready_ms: 384.2, first_request: true, adapter_ms: 396.0, engine: { parse_ms: 0.1, model_ms: 10.3 } },
};

const systemoneBody = {
  model: "lev",
  answers: { q_spam: { type: "noul", noul: 0.12 }, q_topic: { type: "choice", choice: "billing", probabilities: { billing: 0.8, other: 0.2 }, confidence: 0.6 } },
  usage: { input_tokens: 40, output_tokens: 0 },
  timings: { engine_ready_ms: 1600, first_request: false, adapter_ms: 52, engine: { model_ms: 48 } },
};

type Call = { url: string; init: RequestInit; body: any };

/// A fake upstream and clock. `respond` decides the adapter's answer.
function fakeUpstream(respond: (c: Call) => Response) {
  let clock = 1_700_000_000_000;
  const calls: Call[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(new TextDecoder().decode(init.body as Uint8Array)) : undefined;
    const c = { url, init: init ?? {}, body };
    calls.push(c);
    clock += 45_000; // a cold request: 45 s at the edge
    return respond(c);
  }) as typeof fetch;
  return { fetchFn, calls, now: () => clock };
}

const routeByPath = (c: Call) =>
  c.url.endsWith("/v1/systemone") ? Response.json(systemoneBody) : Response.json(classifyBody);

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

function memoryCache() {
  const m = new Map<string, Response>();
  return {
    match: async (r: RequestInfo) => m.get(typeof r === "string" ? r : r.url)?.clone(),
    put: async (r: RequestInfo, res: Response) => void m.set(typeof r === "string" ? r : r.url, res),
  } as unknown as Cache;
}

/// Connects an MCP client to the real Worker export, with the global fetch (the
/// upstream) replaced and `deps` patched in for the hosted path.
async function connect(opts: {
  headers?: Record<string, string>;
  env?: Partial<Env>;
  hosted?: (u: ReturnType<typeof fakeUpstream>) => CallDeps["hosted"];
  respond?: (c: Call) => Response;
}) {
  const up = fakeUpstream(opts.respond ?? routeByPath);
  vi.stubGlobal("fetch", up.fetchFn);
  vi.spyOn(Date, "now").mockImplementation(() => up.now());
  const env = { ASSETS: { fetch: async () => new Response("asset") }, MCP_HOSTNAMES: "mcp.lateos.ai", ...opts.env } as Env;
  // One hosted upstream (and so one cache and budget) for the whole test, as the
  // real bindings outlive a request.
  const hosted = opts.hosted?.(up);
  const w = hosted ? createWorker(() => hosted) : worker;
  // The Worker's own fetch handler, called in-process: a client request never
  // leaves the test, and the stubbed global fetch only sees upstream calls.
  // Workers always set Host; Node's Request does not, so add it from the URL.
  const handler = (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const headers = new Headers(req.headers);
    headers.set("host", new URL(req.url).host);
    return w.fetch(new Request(req, { headers }), env, ctx);
  };
  const transport = new StreamableHTTPClientTransport(new URL(`https://mcp.lateos.ai${contract.path}`), {
    fetch: handler as typeof fetch,
    requestInit: { headers: opts.headers ?? {} },
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  return { client, up, env, handler };
}

const byo = { [ENDPOINT_HEADER]: ENDPOINT, [KEY_HEADER]: KEY };
const textOf = (r: any) => (r.content as { text: string }[]).map((c) => c.text).join("\n");

let consoleCalls: unknown[][] = [];
beforeEach(() => {
  consoleCalls = [];
  for (const m of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void consoleCalls.push(a));
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("tools/list", () => {
  it("lists the three tools, each GPU tool warning about the platform cold start", async () => {
    const { client } = await connect({});
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["reflex_classify", "reflex_decide", "reflex_info"]);
    for (const t of tools.filter((t) => t.name !== "reflex_info")) {
      expect(t.description).toContain("about 45 s");
      expect(t.description).toContain("platform");
    }
    const decide = tools.find((t) => t.name === "reflex_decide")!;
    expect((decide.inputSchema as any).properties.questions.type).toBe("object");
  });

  it("reports the contract's name and version", async () => {
    const { client } = await connect({});
    expect(client.getServerVersion()).toMatchObject({ name: contract.name, version: contract.version });
  });
});

describe("BYO mode", () => {
  it("reflex_classify calls the caller's endpoint with timings and splits the wait", async () => {
    const { client, up } = await connect({ headers: byo });
    const r: any = await client.callTool({ name: "reflex_classify", arguments: { prompt: "Is the sky blue? Answer:", labels: [" yes", " no"] } });
    expect(r.isError).toBeFalsy();
    expect(up.calls).toHaveLength(1);
    const c = up.calls[0];
    expect(c.url).toBe(`${ENDPOINT}/v1/classify`);
    expect(new Headers(c.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(c.init.redirect).toBe("manual");
    expect(c.body).toEqual({ labels: [" yes", " no"], prompt: "Is the sky blue? Answer:", timings: true });
    const s = r.structuredContent;
    expect(s.mode).toBe("byo");
    expect(s.result.label).toBe(" yes");
    expect(s.result.timings).toBeUndefined(); // moved into `timing`, not duplicated
    expect(s.timing).toMatchObject({ caller_wall_ms: 45_000, adapter_ms: 396, outside_reflex_ms: 44_604, engine_ready_ms: 384.2, first_request: true, cached: false });
    expect(s.timing.engine.model_ms).toBe(10.3);
    const t = textOf(r);
    expect(t).toContain("You waited 45.0 s");
    expect(t).toContain("44.6 s of that was outside Reflex");
    expect(t).toContain("384 ms to start");
  });

  it("reflex_decide sends questions as an object, in order", async () => {
    const { client, up } = await connect({ headers: byo });
    const questions = {
      q_spam: { type: "noul", instructions: "Is this spam?" },
      q_topic: { type: "choice", instructions: "Topic?", criteria: { billing: "About money", other: "Anything else" } },
    };
    const r: any = await client.callTool({ name: "reflex_decide", arguments: { state: "My invoice is wrong", questions } });
    expect(r.isError).toBeFalsy();
    expect(up.calls[0].url).toBe(`${ENDPOINT}/v1/systemone`);
    expect(up.calls[0].body).toEqual({ state: "My invoice is wrong", questions, timings: true });
    expect(Object.keys(up.calls[0].body.questions)).toEqual(["q_spam", "q_topic"]);
    expect(textOf(r)).toContain('q_topic: "billing"');
    expect(r.structuredContent.timing).toMatchObject({ outside_reflex_ms: 44_948, first_request: false });
  });

  it("does not follow redirects", async () => {
    const { client, up } = await connect({
      headers: byo,
      respond: () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }),
    });
    const r: any = await client.callTool({ name: "reflex_classify", arguments: { prompt: "x", labels: [" a"] } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("redirect");
    expect(up.calls).toHaveLength(1);
  });
});

describe("key redaction", () => {
  const echoes: [string, (c: Call) => Response][] = [
    ["a 401 that echoes the key", () => Response.json({ error: { message: `bad key ${KEY}` } }, { status: 401 })],
    ["a 500 that echoes the key", () => new Response(`upstream saw Authorization: Bearer ${KEY}`, { status: 500 })],
    ["a success body that echoes the key", () => Response.json({ ...classifyBody, model: KEY })],
    ["a network failure", () => { throw new TypeError(`connect failed for ${KEY}`); }],
  ];
  for (const [name, respond] of echoes) {
    it(`keeps the key out of results and logs on ${name}`, async () => {
      const { client } = await connect({ headers: byo, respond });
      const r = await client.callTool({ name: "reflex_classify", arguments: { prompt: "x", labels: [" a"] } });
      const info = await client.callTool({ name: "reflex_info", arguments: {} });
      expect(JSON.stringify(r)).not.toContain(KEY);
      expect(JSON.stringify(info)).not.toContain(KEY);
      expect(JSON.stringify(consoleCalls)).not.toContain(KEY);
      expect(consoleCalls).toEqual([]);
    });
  }

  it("never puts the key in an invalid-headers message", () => {
    const m = resolveMode(new Headers({ [ENDPOINT_HEADER]: "https://evil.example/", [KEY_HEADER]: KEY }));
    expect(m.kind).toBe("invalid");
    expect(JSON.stringify(m)).not.toContain(KEY);
    expect(JSON.stringify(m)).not.toContain("evil.example");
  });
});

describe("SSRF allowlist", () => {
  const bad = [
    "http://abc123.api.runpod.ai",
    "https://abc123.api.runpod.ai.evil.com",
    "https://evil.com/abc123.api.runpod.ai",
    "https://abc123.api.runpod.ai:8443",
    "https://user:pw@abc123.api.runpod.ai",
    "https://abc123.api.runpod.ai/v1/classify",
    "https://abc123.api.runpod.ai/?x=1",
    "https://abc123.api.runpod.ai#x",
    "https://api.runpod.ai",
    "https://a.b.api.runpod.ai",
    "https://ABC_123.api.runpod.ai",
    "https://169.254.169.254",
    "https://localhost",
    "file:///etc/passwd",
    "not a url",
  ];
  it.each(bad)("rejects %s", (u) => expect(parseEndpoint(u)).toBeNull());

  it("accepts a Runpod endpoint, with or without a trailing slash", () => {
    expect(parseEndpoint("https://abc123xyz.api.runpod.ai")).toBe("https://abc123xyz.api.runpod.ai");
    expect(parseEndpoint("https://abc123xyz.api.runpod.ai/")).toBe("https://abc123xyz.api.runpod.ai");
  });

  it("refuses a bad endpoint as a tool error, without fetching", async () => {
    const { client, up } = await connect({ headers: { [ENDPOINT_HEADER]: "https://169.254.169.254", [KEY_HEADER]: KEY } });
    const r: any = await client.callTool({ name: "reflex_classify", arguments: { prompt: "x", labels: [" a"] } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("https://<endpoint-id>.api.runpod.ai");
    expect(up.calls).toHaveLength(0);
  });

  it("refuses one header without the other", async () => {
    for (const headers of [{ [ENDPOINT_HEADER]: ENDPOINT }, { [KEY_HEADER]: KEY }]) {
      const { client, up } = await connect({ headers });
      const r: any = await client.callTool({ name: "reflex_classify", arguments: { prompt: "x", labels: [" a"] } });
      expect(r.isError).toBe(true);
      expect(up.calls).toHaveLength(0);
    }
  });
});

describe("validation", () => {
  it("rejects both prompt and messages, too many labels or questions, before any fetch", async () => {
    const { client, up } = await connect({ headers: byo });
    const cases: [string, Record<string, unknown>][] = [
      ["reflex_classify", { prompt: "x", messages: [{ role: "user", content: "x" }], labels: [" a"] }],
      ["reflex_classify", { labels: [" a"] }],
      ["reflex_classify", { prompt: "x", labels: [] }],
      ["reflex_classify", { prompt: "x", labels: Array(65).fill(" a") }],
      ["reflex_decide", { state: "s", questions: {} }],
      ["reflex_decide", { state: "s", questions: [{ type: "noul", instructions: "x" }] }],
      ["reflex_decide", { state: "s", questions: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`q${i}`, { type: "noul", instructions: "x" }])) }],
    ];
    for (const [name, args] of cases) {
      const r: any = await client.callTool({ name, arguments: args }).catch((e) => ({ isError: true, thrown: String(e) }));
      expect(r.isError, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBe(true);
    }
    expect(up.calls).toHaveLength(0);
  });
});

describe("hosted demo", () => {
  it("says it is not live and points to BYO while unconfigured", async () => {
    const { client, up } = await connect({});
    const r: any = await client.callTool({ name: "reflex_classify", arguments: { prompt: "x", labels: [" a"] } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe(DEMO_NOT_LIVE);
    expect(textOf(r)).toContain(ENDPOINT_HEADER);
    expect(up.calls).toHaveLength(0);
  });

  /// The hosted path through the real edge-router guard, with in-memory bindings.
  function guarded(limitSeconds: number) {
    return (up: ReturnType<typeof fakeUpstream>) => {
      const store = new Map<string, number>();
      const ledger = new BudgetLedger({ get: async (k) => store.get(k), put: async (k, v) => void store.set(k, v) }, limitSeconds);
      const cache = memoryCache();
      return (route: Route, bytes: Uint8Array) =>
        forwardGuarded(route, bytes, { RUNPOD_BASE_URL: "https://demo0001.api.runpod.ai", RUNPOD_API_KEY: "demo-key", CACHE_TTL_SECONDS: "60" }, {
          fetch: up.fetchFn,
          cache,
          budget: ledger,
          now: up.now,
          waitUntil: () => {},
          limits: HOSTED_LIMITS,
        });
    };
  }

  it("refuses with a clear, BYO-pointing error once the budget is spent", async () => {
    const { client, up } = await connect({ hosted: guarded(0) });
    const r: any = await client.callTool({ name: "reflex_classify", arguments: { prompt: "x", labels: [" a"] } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe(BUDGET_SPENT);
    expect(textOf(r)).toContain(ENDPOINT_HEADER);
    expect(up.calls).toHaveLength(0);
  });

  it("applies the demo's caps on labels, questions and prompt length", async () => {
    const { client, up } = await connect({ hosted: guarded(1000) });
    const over = [
      ["reflex_classify", { prompt: "x", labels: Array(HOSTED_LIMITS.maxLabels + 1).fill(" a") }],
      ["reflex_classify", { prompt: "x".repeat(HOSTED_LIMITS.maxPromptChars! + 1), labels: [" a"] }],
      ["reflex_decide", { state: "s", questions: Object.fromEntries(Array.from({ length: HOSTED_LIMITS.maxQuestions + 1 }, (_, i) => [`q${i}`, { type: "noul", instructions: "x" }])) }],
    ] as const;
    for (const [name, args] of over) {
      const r: any = await client.callTool({ name, arguments: args as Record<string, unknown> });
      expect(r.isError).toBe(true);
    }
    expect(up.calls).toHaveLength(0);
  });

  it("answers inside the budget, then serves the same request from cache", async () => {
    const { client, up } = await connect({ hosted: guarded(1000) });
    const args = { prompt: "x", labels: [" a", " b"] };
    const first: any = await client.callTool({ name: "reflex_classify", arguments: args });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent.mode).toBe("hosted");
    expect(up.calls[0].url).toBe("https://demo0001.api.runpod.ai/v1/classify");
    const second: any = await client.callTool({ name: "reflex_classify", arguments: args });
    expect(second.structuredContent.timing.cached).toBe(true);
    expect(textOf(second)).toContain("no GPU ran");
    expect(up.calls).toHaveLength(1);
  });

  it("applies the per-IP limit", async () => {
    const { client, up } = await connect({
      hosted: guarded(1000),
      env: { DEMO_IP_LIMITER: { limit: async () => ({ success: false }) } as unknown as RateLimit },
    });
    const r: any = await client.callTool({ name: "reflex_classify", arguments: { prompt: "x", labels: [" a"] } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Too many demo calls");
    expect(up.calls).toHaveLength(0);
  });
});

describe("reflex_info", () => {
  it("uses no GPU and carries every claim from claims.json, with its source", async () => {
    const { client, up } = await connect({});
    const r: any = await client.callTool({ name: "reflex_info", arguments: {} });
    expect(up.calls).toHaveLength(0);
    const info = r.structuredContent;
    const all = (claimsFile.sections as any[]).flatMap((s) => s.claims) as any[];
    expect(info.measurements).toHaveLength(all.length);
    for (const c of all) {
      const got = info.measurements.find((m: any) => m.id === c.id);
      expect(got).toMatchObject({ value: c.value, n: c.n, date: c.date, gpu: c.gpu });
      expect(got.source).toMatch(new RegExp(`^https://github\\.com/lateos-ai/reflex/blob/[0-9a-f]{40}/${c.source.file.replace(/[.]/g, "\\.")}#${c.source.anchor}$`));
    }
    expect(info.models.architectures.length).toBeGreaterThan(5);
    expect(info.cold_start.rule).toContain("~42-51 s end to end");
    expect(info.modes.bring_your_own_endpoint.headers).toHaveProperty(ENDPOINT_HEADER);
    expect(info.modes.hosted_demo.live).toBe(false);
  });
});

describe("Worker routing", () => {
  it("sends /mcp to the server and everything else to the assets", async () => {
    const { handler } = await connect({});
    expect(await (await handler("https://mcp.lateos.ai/")).text()).toBe("asset");
    expect(await (await handler("https://mcp.lateos.ai/llms.txt")).text()).toBe("asset");
    const res = await handler("https://mcp.lateos.ai/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("reflex_info");
  });

  it("serves a 2025-era (stateless legacy) BYO tools/call with the headers", async () => {
    const { handler, up } = await connect({});
    const post = (body: unknown, extra: Record<string, string> = {}) =>
      handler("https://mcp.lateos.ai/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...extra },
        body: JSON.stringify(body),
      });
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    expect(init.status).toBe(200);
    const res = await post(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reflex_classify", arguments: { prompt: "x", labels: [" yes", " no"] } } },
      byo,
    );
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain("outside Reflex");
    expect(text).not.toContain(KEY);
    expect(up.calls[0].url).toBe(`${ENDPOINT}/v1/classify`);
  });

  it("refuses an unknown Host", async () => {
    const { handler } = await connect({});
    const res = await handler("https://attacker.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe("server.json contract", () => {
  it("matches what this server serves: URL path, header names, secrecy and version", async () => {
    const doc = serverJson("mcp.lateos.ai");
    expect(doc.name).toBe(contract.name);
    expect(doc.version).toBe(contract.version);
    expect(doc.remotes).toHaveLength(1);
    expect(doc.remotes[0].type).toBe("streamable-http");
    expect(new URL(doc.remotes[0].url).pathname).toBe(contract.path);
    expect(doc.remotes[0].headers.map((h: any) => [h.name, h.isSecret])).toEqual([
      [ENDPOINT_HEADER, false],
      [KEY_HEADER, true],
    ]);
    const { client } = await connect({});
    expect(client.getServerVersion()?.version).toBe(doc.version);
  });
});

describe("deploy config", () => {
  it("keeps logs off, routes only /mcp to the script and has no dev override", async () => {
    const { readFile } = await import("node:fs/promises");
    const toml = await readFile(new URL("../../../apps/docs/wrangler.toml", import.meta.url), "utf8");
    expect(toml).toMatch(/\[observability\]\s*\nenabled = false/);
    expect(toml).toContain('run_worker_first = ["/mcp"]');
    expect(toml).not.toMatch(/^\s*DEV_BYO_UPSTREAM/m);
    expect(toml).not.toMatch(/^\s*head_sampling_rate/m);
  });

  it("rewrites only the fake dev endpoint, and only while DEV_BYO_UPSTREAM is set", async () => {
    const dev = { [ENDPOINT_HEADER]: "https://localtest.api.runpod.ai", [KEY_HEADER]: KEY };
    const args = { name: "reflex_classify", arguments: { prompt: "x", labels: [" a"] } };
    let c = await connect({ headers: dev });
    await c.client.callTool(args);
    expect(c.up.calls[0].url).toBe("https://localtest.api.runpod.ai/v1/classify");
    c = await connect({ headers: dev, env: { DEV_BYO_UPSTREAM: "http://127.0.0.1:9" } });
    await c.client.callTool(args);
    expect(c.up.calls[0].url).toBe("http://127.0.0.1:9/v1/classify");
    c = await connect({ headers: byo, env: { DEV_BYO_UPSTREAM: "http://127.0.0.1:9" } });
    await c.client.callTool(args);
    expect(c.up.calls[0].url).toBe(`${ENDPOINT}/v1/classify`);
  });
});
