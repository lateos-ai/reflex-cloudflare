# reflex-docs

A static site for agents and tools, served by Cloudflare Workers static assets (no
Worker script):

| Path | What it is |
|---|---|
| `/llms.txt` | The engine repo's [`llms.txt`](https://github.com/lateos-ai/reflex/blob/master/llms.txt), byte for byte, at the commit pinned in `upstream.lock.json` |
| `/server.json` | MCP registry entry for the planned remote MCP server (`packages/mcp`, not built yet) |
| `/benchmarks/` | `claims.json` rendered: each figure with n, date, GPU, command and a link to its source |

## Where the content comes from

Nothing from the engine repo is copied by hand. `npm run build` fetches each file
listed in `upstream.lock.json` from `raw.githubusercontent.com` at the pinned commit
into `.upstream/`, checks its sha256 against the lock, and builds from that.

To move to a newer engine commit:

```sh
npm run sync -- --pin <40-hex-sha>   # rewrites the hashes in upstream.lock.json
npm test                              # every claim's quotes must still be in its source
```

Review the diff of the upstream files before committing the new lock.

## Benchmark claims

Each entry in `claims.json` has `n`, `date`, `gpu`, `command`, a source file and
heading, and `quotes`: text that must appear in that source at the pinned commit
(whitespace collapsed). The tests fail if a quote, the date or the GPU is missing from
the source, or if the heading anchor doesn't exist, so a figure can't drift from the
doc it cites.

The page keeps two numbers apart. What a caller waits on a scale-to-zero endpoint is
mostly the platform starting a GPU container (~42–44 s on Runpod). Reflex's own process
start to first token is ~0.47 s on a T4. The serverless wait and its split come first,
and the engine figures are labelled as engine-only.

## Commands

```sh
npm run build:ci       # build with a placeholder domain (CI, local checks)
npm test               # build:ci + vitest (needs network)
npm run check:links    # every link in public/ and llms.txt (needs network)
npm run dev            # build:ci + wrangler dev
npm run deploy         # needs "domain" in site.config.json
```

`npm test` checks `llms.txt` against a fresh fetch of the pinned upstream file, and
validates `server.json` against the official MCP registry schema
(`2025-12-11`, fetched at test time) plus the registry's extra rules.
