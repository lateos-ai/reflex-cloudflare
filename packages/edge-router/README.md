# reflex-edge-router

A Cloudflare Worker in front of a scale-to-zero
[Reflex](https://github.com/lateos-ai/reflex) endpoint: a Runpod load-balancing
endpoint running `reflex-openai-adapter`
([deploy guide](https://github.com/lateos-ai/reflex/blob/master/docs/deploy-serverless.md)).

For each request to `POST /v1/classify` or `POST /v1/systemone`, the Worker:

1. Checks the caller's key (`Authorization: Bearer <key>`, from `CLIENT_KEYS`).
2. Applies size and shape caps (64 KiB body, ≤16 labels, ≤8 questions (an object keyed by name), no streaming).
3. **Serves a cached answer** if the exact same request bytes were seen within
   `CACHE_TTL_SECONDS`. Both endpoints score deterministically, so a cached answer
   equals a fresh one. A hit never wakes a GPU.
4. Refuses with `429` once the day's GPU-second budget (`DAILY_GPU_SECONDS`) is spent.
5. Forwards the original bytes unchanged and passes the adapter's response through.

## Quickstart

```sh
npm install
npx wrangler secret put RUNPOD_API_KEY
npx wrangler secret put CLIENT_KEYS        # e.g. "key-for-app-a,key-for-app-b"
# set RUNPOD_BASE_URL in wrangler.toml to https://<endpoint-id>.api.runpod.ai
npx wrangler deploy
```

```sh
curl https://reflex-edge-router.<you>.workers.dev/v1/classify \
  -H "Authorization: Bearer key-for-app-a" \
  -d '{"prompt":"Is this message spam? \"WIN A FREE CRUISE\"\nAnswer:","labels":[" yes"," no"]}'
```

## What the timing header means

`x-reflex-edge-wall-ms` is how long the caller waited at the edge. When the endpoint
has scaled to zero, that includes the platform starting a container. Measured on
Runpod serverless, that wait is tens of seconds end to end. Reflex's own share is
under a second (see the engine's
[benchmarks](https://github.com/lateos-ai/reflex/blob/master/docs/benchmarks.md)).
So don't read this header as the engine's time to first token.

## Budget

The daily budget is an **estimate**: each forwarded request is charged its wall-clock
time plus `PER_REQUEST_OVERHEAD_SECONDS` for idle-timeout billing. The hard cost
limit is the endpoint's own settings on Runpod (`workersMax`, idle timeout). Set
those first.

## Tests

`npm test` (vitest) runs the router against a mocked endpoint, cache and budget.
