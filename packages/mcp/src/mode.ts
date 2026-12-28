// Which upstream a request's tool calls go to, from its headers.
//
//   X-Reflex-Endpoint + X-Reflex-Endpoint-Key -> the caller's own Runpod endpoint (BYO)
//   neither                                   -> the hosted demo, behind the edge-router guard
//   only one of them, or a bad endpoint       -> refused, before anything is fetched
//
// The key is a secret. It is read here and nowhere else, kept in the returned object
// for the one upstream fetch, and never logged, stored, cached on or put into a
// message. Messages never repeat the endpoint value either: it is caller input.

import contract from "../contract.json";

export const ENDPOINT_HEADER = contract.headers.endpoint.name;
export const KEY_HEADER = contract.headers.key.name;

export type Mode =
  | { kind: "byo"; origin: string; key: string }
  | { kind: "hosted" }
  | { kind: "invalid"; message: string };

/// A Runpod serverless endpoint id: lowercase letters and digits.
const RUNPOD_HOST = /^[a-z0-9]{1,64}\.api\.runpod\.ai$/;

export const ENDPOINT_FORMAT = "https://<endpoint-id>.api.runpod.ai";

/// The endpoint's origin if `raw` is exactly `https://<id>.api.runpod.ai` (one
/// trailing slash allowed): no other host, port, credentials, path, query or
/// fragment. Anything else would let this server fetch arbitrary URLs (SSRF).
export function parseEndpoint(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "") return null;
  if (u.pathname !== "/" || u.search !== "" || u.hash !== "") return null;
  if (raw.trim().replace(/\/$/, "").toLowerCase() !== `https://${u.hostname}`) return null;
  if (!RUNPOD_HOST.test(u.hostname)) return null;
  return `https://${u.hostname}`;
}

export function resolveMode(headers: Headers): Mode {
  const endpoint = headers.get(ENDPOINT_HEADER);
  const key = headers.get(KEY_HEADER);
  const hasEndpoint = endpoint !== null && endpoint.trim() !== "";
  const hasKey = key !== null && key.trim() !== "";
  if (!hasEndpoint && !hasKey) return { kind: "hosted" };
  if (!hasEndpoint) {
    return { kind: "invalid", message: `${KEY_HEADER} was sent without ${ENDPOINT_HEADER}; send both, or neither for the demo.` };
  }
  if (!hasKey) {
    return { kind: "invalid", message: `${ENDPOINT_HEADER} needs ${KEY_HEADER} (your Runpod API key).` };
  }
  const origin = parseEndpoint(endpoint);
  if (!origin) {
    return { kind: "invalid", message: `${ENDPOINT_HEADER} must be exactly ${ENDPOINT_FORMAT}; no other host, path or port is accepted.` };
  }
  return { kind: "byo", origin, key: key.trim() };
}

/// Removes every occurrence of `secret` from `text`. Used on anything an upstream
/// sends back before it goes into a tool result, in case an endpoint echoes headers.
export function scrub(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("[redacted]");
}
