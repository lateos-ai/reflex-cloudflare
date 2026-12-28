# Reflex remote MCP server

A stateless, streamable-HTTP [MCP](https://modelcontextprotocol.io) server at
`https://mcp.lateos.ai/mcp`, in front of a scale-to-zero
[Reflex](https://github.com/lateos-ai/reflex) endpoint (a Runpod load-balancing
endpoint running `reflex-openai-adapter`).

```sh
claude mcp add --transport http reflex https://mcp.lateos.ai/mcp \
  --header "X-Reflex-Endpoint: https://<endpoint-id>.api.runpod.ai" \
  --header "X-Reflex-Endpoint-Key: <your Runpod API key>"
```

## Tools

| Tool | Does | GPU |
|---|---|---|
| `reflex_classify` | Scores candidate `labels` as continuations of a `prompt` (or chat `messages`) in one forward pass; returns each label's probability. Adapter route `POST /v1/classify`. | yes |
| `reflex_decide` | Typed answers about a `state` from a decision model: `questions` is an object keyed by question name (at most 64), not an array; each has `type` `choice`, `score` or `noul`. Adapter route `POST /v1/systemone`. | yes |
| `reflex_info` | Supported models, measured cold-start numbers (n, date, GPU, source link), the two modes, links. | no |

**Cold start.** The first call after the endpoint has been idle can take about 45 s.
That is the platform starting a GPU container. A Runpod serverless cold request is
~42-51 s end to end, mostly the platform; Reflex's own process-start-to-first-token is
~0.4-0.5 s on a T4. Every result keeps the two apart: `timing.caller_wall_ms` is
what this Worker waited for the endpoint, `timing.outside_reflex_ms` the part spent
outside the Reflex process, and `adapter_ms`, `engine_ready_ms` and `engine` are the
adapter's and engine's own timings (the adapter's opt-in `"timings": true`).

## Modes

**Bring your own endpoint.** Send both headers:

- `X-Reflex-Endpoint`: exactly `https://<endpoint-id>.api.runpod.ai`. Nothing else
  is accepted (other hosts, paths, ports, credentials, query strings), and redirects
  are not followed, so the server can't be used to fetch arbitrary URLs.
- `X-Reflex-Endpoint-Key`: your Runpod API key. It is used for the one upstream call
  and never logged, stored, cached on or echoed; an upstream answer that repeats it
  has it replaced with `[redacted]`. The Worker has invocation logs off, and Workers
  Logs would redact the header anyway (its name contains `key`).

These calls go to your endpoint and your Runpod bill and do not count against the
demo's budget. To deploy an endpoint, see the engine's
[deploy guide](https://github.com/lateos-ai/reflex/blob/master/docs/deploy-serverless.md).

**Hosted demo.** No headers. A fixed small model behind the edge-router guard
(`packages/edge-router`: the GpuBudget daily GPU-second budget, the edge cache) plus a
per-address rate limit and tighter caps (8 labels, 4 questions, 2,000 prompt
characters, 8 KiB). Once the day's budget is spent, tools return an error pointing to
BYO mode. **Not live yet**: until it is configured, calls without headers get that
error.

## Layout

- `contract.json`: server name, version, path and header names. `apps/docs` builds
  `server.json` from it, and a test checks the two agree.
- `src/app.ts`: routing (`/mcp` here, everything else to the docs site's assets),
  the hosted guard wiring; `src/worker.ts` is the entry.
- `src/tools.ts`: the tools. `src/mode.ts`: headers, the endpoint allowlist.
  `src/upstream.ts`: the adapter call and the timing split.
- `src/info.generated.json`: `reflex_info`'s data, written by the docs build from
  `apps/docs/claims.json` and the pinned engine README. CI fails if it is stale.

The server is deployed as the `reflex-docs` Worker (`apps/docs/wrangler.toml`): one
Worker serves the static site and runs this script only for `/mcp`
(`run_worker_first`).

## Local testing

`npm test` runs the vitest suite (mocked upstreams). For a live check, run
`wrangler dev --local-upstream 127.0.0.1:8787` in `apps/docs` with
`DEV_BYO_UPSTREAM=http://127.0.0.1:<port>` in `.dev.vars` (git-ignored, never
deployed) and a mock adapter on that port, then send
`X-Reflex-Endpoint: https://localtest.api.runpod.ai`: only that fake endpoint is
rewritten.

## Enabling the hosted demo

In `apps/docs/wrangler.toml`: `HOSTED_BASE_URL` and `HOSTED_MODEL` vars,
`DAILY_GPU_SECONDS`, a `BUDGET` Durable Object binding to `GpuBudget` (with a
`new_sqlite_classes` migration) and a `DEMO_IP_LIMITER` rate-limit binding; then
`wrangler secret put HOSTED_API_KEY`.
