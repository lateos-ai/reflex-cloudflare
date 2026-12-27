// Daily GPU-second budget. One Durable Object instance (named "global") holds
// the count, so every Worker isolate sees the same total. The charge is an
// estimate from wall-clock time plus a fixed overhead for idle-timeout billing;
// the hard cap is the Runpod endpoint's own workersMax and idle timeout.

export interface BudgetStore {
  get(key: string): Promise<number | undefined>;
  put(key: string, value: number): Promise<void>;
}

export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export class BudgetLedger {
  constructor(
    private readonly store: BudgetStore,
    private readonly limitSeconds: number,
  ) {}

  async used(nowMs: number): Promise<number> {
    return (await this.store.get(`used:${utcDay(nowMs)}`)) ?? 0;
  }

  /// True while today's charges are below the limit. A request that starts
  /// under the limit may finish over it; that one request is the overshoot.
  async allows(nowMs: number): Promise<boolean> {
    return (await this.used(nowMs)) < this.limitSeconds;
  }

  async charge(nowMs: number, seconds: number): Promise<number> {
    const key = `used:${utcDay(nowMs)}`;
    const total = ((await this.store.get(key)) ?? 0) + Math.max(0, seconds);
    await this.store.put(key, total);
    return total;
  }
}

interface BudgetEnv {
  DAILY_GPU_SECONDS?: string;
}

/// Durable Object wrapper. POST /allows -> {"allows":bool,"used":n};
/// POST /charge {"seconds":n} -> {"used":n}.
export class GpuBudget {
  private readonly ledger: BudgetLedger;

  constructor(state: DurableObjectState, env: BudgetEnv) {
    const storage = state.storage;
    this.ledger = new BudgetLedger(
      {
        get: (k) => storage.get<number>(k),
        put: (k, v) => storage.put(k, v),
      },
      Number(env.DAILY_GPU_SECONDS ?? "4000"),
    );
  }

  async fetch(request: Request): Promise<Response> {
    const now = Date.now();
    const path = new URL(request.url).pathname;
    if (path === "/allows") {
      return Response.json({ allows: await this.ledger.allows(now), used: await this.ledger.used(now) });
    }
    if (path === "/charge") {
      const { seconds } = (await request.json()) as { seconds: number };
      return Response.json({ used: await this.ledger.charge(now, Number(seconds) || 0) });
    }
    return new Response("not found", { status: 404 });
  }
}
