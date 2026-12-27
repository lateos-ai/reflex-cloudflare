# reflex-cloudflare

Cloudflare-side pieces for [Reflex](https://github.com/lateos-ai/reflex), a GGUF
inference engine built for cold start. Reflex runs on a GPU (for example a
scale-to-zero Runpod endpoint). These run at the edge, in front of it.

| Package | Status |
|---|---|
| [`packages/edge-router`](packages/edge-router) | Worker: auth, caps, exact-request cache, daily GPU budget |
| `packages/mcp` | planned: remote MCP server (classify / decide tools) |
| `apps/playground` | planned: cold vs warm demo with the platform-vs-engine split |
| [`apps/docs`](apps/docs) | Static site: `llms.txt` synced from the engine repo, MCP `server.json`, benchmarks page |

Nothing here changes the engine. Reflex has no HTTP server of its own; network
serving lives outside it, as here.
