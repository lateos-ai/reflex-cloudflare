import { describe, expect, it } from "vitest";
import { BudgetLedger, utcDay } from "../src/budget";
import { authorized, handle, type Deps, type Env } from "../src/index";
import { cacheKey, checkBody } from "../src/validate";

const enc = (s: string) => new TextEncoder().encode(s);

function memoryStore() {
  const m = new Map<string, number>();
  return { get: async (k: string) => m.get(k), put: async (k: string, v: number) => void m.set(k, v) };
}

function memoryCache() {
  const m = new Map<string, Response>();
  return {
    match: async (r: RequestInfo) => {
      const hit = m.get(typeof r === "string" ? r : r.url);
      return hit ? hit.clone() : undefined;
    },
    put: async (r: RequestInfo, res: Response) => void m.set(typeof r === "string" ? r : r.url, res),
  } as Deps["cache"];
}

const env: Env = {
  RUNPOD_BASE_URL: "https://ep.api.runpod.ai/",
  RUNPOD_API_KEY: "rp-secret",
  CLIENT_KEYS: "k1, k2",
  BUDGET: undefined as unknown as DurableObjectNamespace,
  PER_REQUEST_OVERHEAD_SECONDS: "5",
  CACHE_TTL_SECONDS: "60",
};

function setup(limitSeconds = 100) {
  let clock = 1_700_000_000_000;
  const calls: { url: string; init: RequestInit }[] = [];
  const pending: Promise<unknown>[] = [];
  const ledger = new BudgetLedger(memoryStore(), limitSeconds);
  const deps: Deps = {
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      clock += 2_000; // the endpoint takes 2 s
      return Response.json({ label: " yes" });
    }) as unknown as typeof fetch,
    cache: memoryCache(),
    budget: ledger,
    now: () => clock,
    waitUntil: (p) => void pending.push(p),
  };
  const send = async (body: string, key = "k1", path = "/v1/classify") => {
    const res = await handle(
      new Request(`https://edge.example${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body,
      }),
      env,
      deps,
    );
    await Promise.all(pending);
    return res;
  };
  return { send, calls, ledger, now: () => clock };
}

const classify = '{"prompt":"Is the sky blue?","labels":[" yes"," no"]}';

describe("checkBody", () => {
  it("accepts a classify and a systemone request", () => {
    expect(checkBody("/v1/classify", enc(classify)).ok).toBe(true);
    expect(checkBody("/v1/systemone", enc('{"state":{},"questions":{"spam":{"instructions":"x"}}}')).ok).toBe(true);
  });
  it("rejects oversized, malformed and over-cap bodies", () => {
    const limits = { maxBodyBytes: 10, maxLabels: 16, maxQuestions: 8 };
    expect(checkBody("/v1/classify", enc(classify), limits)).toMatchObject({ status: 413 });
    expect(checkBody("/v1/classify", enc("{"))).toMatchObject({ status: 400 });
    expect(checkBody("/v1/classify", enc('{"labels":[" a"]}'))).toMatchObject({ status: 400 });
    const many = JSON.stringify({ prompt: "x", labels: Array(17).fill(" a") });
    expect(checkBody("/v1/classify", enc(many))).toMatchObject({ status: 400 });
    expect(checkBody("/v1/systemone", enc('{"questions":{}}'))).toMatchObject({ status: 400 });
    expect(checkBody("/v1/systemone", enc('{"questions":[{"q":1}]}'))).toMatchObject({ status: 400 });
    const nine = Object.fromEntries([...Array(9).keys()].map((i) => [`q${i}`, { instructions: "x" }]));
    expect(checkBody("/v1/systemone", enc(JSON.stringify({ questions: nine })))).toMatchObject({ status: 400 });
    expect(checkBody("/v1/classify", enc('{"prompt":"x","labels":[" a"],"stream":true}'))).toMatchObject({
      status: 400,
    });
  });
});

describe("cacheKey", () => {
  it("separates requests that parse alike but differ in bytes", async () => {
    // /v1/systemone tells 1 from 1.0 and keeps key order.
    const a = await cacheKey("/v1/systemone", "m", enc('{"questions":{"a":{"n":1}}}'));
    const b = await cacheKey("/v1/systemone", "m", enc('{"questions":{"a":{"n":1.0}}}'));
    expect(a).not.toBe(b);
  });
  it("separates routes and models", async () => {
    const k = (r: "/v1/classify" | "/v1/systemone", m: string) => cacheKey(r, m, enc(classify));
    expect(await k("/v1/classify", "m")).not.toBe(await k("/v1/systemone", "m"));
    expect(await k("/v1/classify", "m")).not.toBe(await k("/v1/classify", "n"));
  });
});

describe("authorized", () => {
  it("needs a configured key", () => {
    expect(authorized("Bearer k2", "k1, k2")).toBe(true);
    expect(authorized("Bearer k3", "k1, k2")).toBe(false);
    expect(authorized("Bearer ", "")).toBe(false);
    expect(authorized(null, "k1")).toBe(false);
  });
});

describe("BudgetLedger", () => {
  it("resets each UTC day", async () => {
    const l = new BudgetLedger(memoryStore(), 10);
    const day1 = Date.UTC(2026, 11, 27, 23, 59);
    await l.charge(day1, 12);
    expect(await l.allows(day1)).toBe(false);
    expect(await l.allows(day1 + 60_000)).toBe(true);
    expect(utcDay(day1 + 60_000)).toBe("2026-12-28");
  });
});

describe("handle", () => {
  it("forwards the original bytes with the Runpod key", async () => {
    const t = setup();
    const body = '{"labels":[" yes"," no"],   "prompt":"Q"}';
    const res = await t.send(body);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-reflex-cache")).toBe("MISS");
    expect(res.headers.get("x-reflex-edge-wall-ms")).toBe("2000");
    expect(t.calls[0].url).toBe("https://ep.api.runpod.ai/v1/classify");
    expect(new TextDecoder().decode(t.calls[0].init.body as Uint8Array)).toBe(body);
    expect((t.calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer rp-secret");
  });

  it("serves an identical repeat from the cache without a GPU call or a charge", async () => {
    const t = setup();
    await t.send(classify);
    const used = await t.ledger.used(t.now());
    const res = await t.send(classify);
    expect(res.headers.get("x-reflex-cache")).toBe("HIT");
    expect(await res.json()).toEqual({ label: " yes" });
    expect(t.calls.length).toBe(1);
    expect(await t.ledger.used(t.now())).toBe(used);
  });

  it("charges wall time plus overhead and refuses once the day's budget is spent", async () => {
    const t = setup(10);
    await t.send(classify);
    expect(await t.ledger.used(t.now())).toBe(7); // 2 s + 5 s overhead
    await t.send('{"prompt":"other","labels":[" a"]}');
    const res = await t.send('{"prompt":"third","labels":[" a"]}');
    expect(res.status).toBe(429);
    expect(t.calls.length).toBe(2);
  });

  it("refuses unknown keys before reading the body", async () => {
    const t = setup();
    expect((await t.send(classify, "nope")).status).toBe(401);
    expect(t.calls.length).toBe(0);
  });

  it("does not cache upstream errors", async () => {
    const t = setup();
    let n = 0;
    const deps: Deps = {
      fetch: (async () => (n++, Response.json({ error: "x" }, { status: 500 }))) as unknown as typeof fetch,
      cache: memoryCache(),
      budget: new BudgetLedger(memoryStore(), 100),
      now: () => 0,
      waitUntil: () => {},
    };
    const req = () =>
      new Request("https://edge.example/v1/classify", {
        method: "POST",
        headers: { authorization: "Bearer k1" },
        body: classify,
      });
    expect((await handle(req(), env, deps)).status).toBe(500);
    expect((await handle(req(), env, deps)).status).toBe(500);
    expect(n).toBe(2);
    void t;
  });
});

describe("maxPromptChars", () => {
  it("caps classify prompt text, from prompt or messages", () => {
    const limits = { maxBodyBytes: 65536, maxLabels: 16, maxQuestions: 8, maxPromptChars: 10 };
    expect(checkBody("/v1/classify", enc('{"prompt":"0123456789","labels":[" a"]}'), limits).ok).toBe(true);
    expect(checkBody("/v1/classify", enc('{"prompt":"0123456789x","labels":[" a"]}'), limits)).toMatchObject({ status: 400 });
    const msgs = JSON.stringify({ messages: [{ role: "user", content: "012345" }, { role: "user", content: "6789x" }], labels: [" a"] });
    expect(checkBody("/v1/classify", enc(msgs), limits)).toMatchObject({ status: 400 });
    expect(checkBody("/v1/classify", enc('{"prompt":"0123456789x","labels":[" a"]}')).ok).toBe(true); // unset by default
  });
});
