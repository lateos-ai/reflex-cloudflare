// @ts-check
// Build public/ for Workers static assets:
//   /llms.txt            the engine repo's llms.txt, byte for byte, at the pinned commit
//   /server.json         MCP registry entry for the planned remote MCP server
//   /benchmarks/         claims.json rendered, every claim linked to its source
//   /, /404.html, /style.css, /_headers
//
//   node scripts/build.mjs                       needs site.config.json "domain" (deploys use this)
//   node scripts/build.mjs --allow-unset-domain  placeholder domain, for CI and tests only

import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  APP_DIR,
  PUBLIC_DIR,
  UPSTREAM_DIR,
  blobUrl,
  esc,
  inline,
  readSiteConfig,
} from "./lib.mjs";
import { sync } from "./sync.mjs";

export const PLACEHOLDER_DOMAIN = "reflex-docs.invalid";
export const SERVER_JSON_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";
const ENGINE_REPO = "https://github.com/lateos-ai/reflex";
const SITE_REPO = "https://github.com/lateos-ai/reflex-cloudflare";

/**
 * @typedef {import("./lib.mjs").Lock} Lock
 * @typedef {{ id: string, label: string, value: string, seconds?: number, n: string, date: string,
 *   gpu: string, command: string, source: { file: string, anchor: string }, quotes: string[],
 *   caveat?: string, detail?: string }} Claim
 * @typedef {{ id: string, title: string, intro: string, claims: Claim[], notes?: string[],
 *   split?: { total: string, platform: string, engine: string } }} Section
 * @typedef {{ sections: Section[] }} Claims
 */

/** @param {string} domain */
export function serverJson(domain) {
  return {
    $schema: SERVER_JSON_SCHEMA,
    name: "io.github.lateos-ai/reflex",
    title: "Reflex",
    description: "Single cold decisions (classify labels, answer questions) on a scale-to-zero GPU engine",
    version: "0.1.0",
    websiteUrl: `https://${domain}/`,
    repository: {
      url: SITE_REPO,
      source: "github",
      subfolder: "packages/mcp",
    },
    remotes: [
      {
        type: "streamable-http",
        url: `https://mcp.${domain}/mcp`,
        headers: [
          {
            name: "X-Reflex-Endpoint",
            description:
              "Optional. Your own Runpod endpoint URL running reflex-openai-adapter. Without it, calls go to the rate-limited demo. Never logged or stored.",
            isRequired: false,
            isSecret: false,
          },
          {
            name: "X-Reflex-Endpoint-Key",
            description: "Optional. API key for the endpoint in X-Reflex-Endpoint. Never logged or stored.",
            isRequired: false,
            isSecret: true,
          },
        ],
      },
    ],
  };
}

/** @param {{ title: string, body: string, lock: Lock, description: string }} p */
function page({ title, body, lock, description }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="stylesheet" href="/style.css">
<link rel="alternate" type="text/plain" title="llms.txt" href="/llms.txt">
</head>
<body>
<header><a class="home" href="/">Reflex</a><nav><a href="/benchmarks/">Benchmarks</a><a href="/llms.txt">llms.txt</a><a href="/server.json">server.json</a><a href="${ENGINE_REPO}">GitHub</a></nav></header>
<main>
${body}
</main>
<footer>Built from <a href="${ENGINE_REPO}/tree/${lock.commit}"><code>${esc(lock.repo)}@${lock.commit.slice(0, 7)}</code></a>. Site source: <a href="${SITE_REPO}">reflex-cloudflare</a>.</footer>
</body>
</html>
`;
}

/** @param {Lock} lock @param {Claim} c */
function claimCard(lock, c) {
  return `<article class="claim" id="${esc(c.id)}">
<h3>${inline(c.label)}</h3>
<p class="value">${esc(c.value)}</p>${c.detail ? `\n<p class="detail">${inline(c.detail)}</p>` : ""}
<dl>
<div><dt>n</dt><dd>${esc(c.n)}</dd></div>
<div><dt>Date</dt><dd>${esc(c.date)}</dd></div>
<div><dt>GPU</dt><dd>${esc(c.gpu)}</dd></div>
<div class="wide"><dt>Command</dt><dd>${inline(c.command)}</dd></div>
</dl>${c.caveat ? `\n<p class="caveat">${inline(c.caveat)}</p>` : ""}
<p class="src">Source: <a href="${esc(blobUrl(lock, c.source.file, c.source.anchor))}"><code>${esc(c.source.file)}</code></a></p>
</article>`;
}

/** The honest split: what the caller waits, and how little of it is the engine.
 * @param {Section} s */
function splitBar(s) {
  if (!s.split) return "";
  /** @param {string} id */
  const get = (id) => {
    const c = s.claims.find((x) => x.id === id);
    if (!c || typeof c.seconds !== "number") throw new Error(`split: claim ${id} needs "seconds"`);
    return c;
  };
  const total = get(s.split.total);
  const platform = get(s.split.platform);
  const engine = get(s.split.engine);
  const t = /** @type {number} */ (total.seconds);
  const pct = (/** @type {number} */ x) => ((x / t) * 100).toFixed(1);
  const e = /** @type {number} */ (engine.seconds);
  // The source derives the platform share as total minus Reflex's load, so the bar
  // does the same rather than inventing a third segment out of rounding.
  return `<figure class="split" aria-label="Where a cold request's time goes">
<div class="bar">
<span class="platform" style="width:${pct(t - e)}%"></span><span class="engine" style="width:${pct(e)}%"></span>
</div>
<figcaption>
<span><i class="platform"></i>Platform ${esc(platform.value)}</span>
<span><i class="engine"></i>Reflex ${esc(engine.value)}</span>
<span>Total ${esc(total.value)}, of which Reflex is ${esc(engine.value)}</span>
</figcaption>
</figure>`;
}

/** @param {Lock} lock @param {Claims} claims */
export function benchmarksPage(lock, claims) {
  const sections = claims.sections
    .map(
      (s) => `<section id="${esc(s.id)}">
<h2>${esc(s.title)}</h2>
<p>${inline(s.intro)}</p>
${splitBar(s)}
<div class="claims">
${s.claims.map((c) => claimCard(lock, c)).join("\n")}
</div>${
        s.notes?.length ? `\n<ul class="notes">\n${s.notes.map((n) => `<li>${inline(n)}</li>`).join("\n")}\n</ul>` : ""
      }
</section>`,
    )
    .join("\n");
  const sources = [...new Set(claims.sections.flatMap((s) => s.claims.map((c) => c.source.file)))];
  const all = claims.sections.flatMap((s) => s.claims);
  /** @param {string} id */
  const claim = (id) => {
    const c = all.find((x) => x.id === id);
    if (!c) throw new Error(`lede: no claim ${id}`);
    return c;
  };
  const wait = claim("runpod-total");
  const own = claim("t4-wall");
  const cite = (/** @type {Claim} */ c) => `<a href="#${esc(c.id)}">n=${esc(c.n)}, ${esc(c.date)}, ${esc(c.gpu)}</a>`;
  const body = `<h1>Benchmarks</h1>
<p class="lede">Two different numbers get called “cold start”. <strong>What you wait</strong> on a scale-to-zero endpoint is mostly the platform starting a GPU container: ${esc(wait.value)} end to end on Runpod (${cite(wait)}). <strong>Reflex's own start</strong>, from process launch to first token on a machine that is already up, is ${esc(own.value)} (${cite(own)}). Both are below, kept apart.</p>
${sections}
<section id="sources">
<h2>Sources</h2>
<p>Every figure above is quoted from these files at <code>${lock.commit.slice(0, 7)}</code>, where the setup, method and caveats are written out. A build fails if a quoted figure is no longer in its source.</p>
<ul>
${sources.map((f) => `<li><a href="${esc(blobUrl(lock, f))}"><code>${esc(f)}</code></a></li>`).join("\n")}
</ul>
</section>`;
  return page({
    title: "Reflex benchmarks: cold start, platform wait vs engine",
    description:
      "Measured cold-start numbers for Reflex, each with n, date, GPU and command. Serverless wait and engine time shown separately.",
    body,
    lock,
  });
}

/** @param {Lock} lock */
function indexPage(lock) {
  const body = `<h1>Reflex</h1>
<p class="lede">A GGUF inference engine for NVIDIA GPUs, built for cold start: one process, one request, the first token as soon as possible. Every CUDA kernel is compiled when Reflex is built, so nothing compiles at start-up.</p>
<h2>For agents and tools</h2>
<ul class="links">
<li><a href="/llms.txt"><code>/llms.txt</code></a>: commands to build, run and deploy Reflex on each platform. An exact copy of <a href="${esc(blobUrl(lock, "llms.txt"))}"><code>llms.txt</code></a> at <code>${lock.commit.slice(0, 7)}</code>.</li>
<li><a href="/server.json"><code>/server.json</code></a>: the MCP registry entry for a remote MCP server (classify and decide tools). <strong>The server is planned and not live yet.</strong></li>
<li><a href="/benchmarks/">Benchmarks</a>: measured cold-start numbers, with what the caller waits and what the engine takes shown apart.</li>
</ul>
<h2>Code</h2>
<ul class="links">
<li><a href="${ENGINE_REPO}">lateos-ai/reflex</a>: the engine, its HTTP adapter and the serverless images.</li>
<li><a href="${SITE_REPO}">lateos-ai/reflex-cloudflare</a>: a Cloudflare Worker that puts auth, limits, a cache and a daily GPU budget in front of a scale-to-zero Reflex endpoint, and this site.</li>
</ul>`;
  return page({
    title: "Reflex: GGUF inference built for cold start",
    description: "Reflex docs for agents: llms.txt, MCP server.json and measured cold-start benchmarks.",
    body,
    lock,
  });
}

/** @param {Lock} lock */
function notFoundPage(lock) {
  return page({
    title: "Not found",
    description: "Page not found.",
    body: `<h1>Not found</h1><p>Try <a href="/">the start page</a> or <a href="/llms.txt">/llms.txt</a>.</p>`,
    lock,
  });
}

const HEADERS = `/llms.txt
  Content-Type: text/plain; charset=utf-8
  Access-Control-Allow-Origin: *
/server.json
  Content-Type: application/json; charset=utf-8
  Access-Control-Allow-Origin: *
/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
`;

/** @param {string[]} argv */
export async function build(argv = []) {
  const config = await readSiteConfig();
  let domain = config.domain;
  if (!domain) {
    if (!argv.includes("--allow-unset-domain")) {
      throw new Error('site.config.json: set "domain" before building for a deploy');
    }
    domain = PLACEHOLDER_DOMAIN;
  }
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new Error(`bad domain: ${domain}`);

  const lock = await sync();
  /** @type {Claims} */
  const claims = JSON.parse(await readFile(path.join(APP_DIR, "claims.json"), "utf8"));

  // Empty public/ rather than removing it: `wrangler dev` watches the folder, and on
  // Windows a watched folder can't be removed.
  await mkdir(PUBLIC_DIR, { recursive: true });
  for (const entry of await readdir(PUBLIC_DIR)) {
    await rm(path.join(PUBLIC_DIR, entry), { recursive: true, force: true });
  }
  await mkdir(path.join(PUBLIC_DIR, "benchmarks"), { recursive: true });
  await copyFile(path.join(UPSTREAM_DIR, "llms.txt"), path.join(PUBLIC_DIR, "llms.txt"));
  await writeFile(path.join(PUBLIC_DIR, "server.json"), JSON.stringify(serverJson(domain), null, 2) + "\n");
  await writeFile(path.join(PUBLIC_DIR, "index.html"), indexPage(lock));
  await writeFile(path.join(PUBLIC_DIR, "benchmarks", "index.html"), benchmarksPage(lock, claims));
  await writeFile(path.join(PUBLIC_DIR, "404.html"), notFoundPage(lock));
  await copyFile(path.join(APP_DIR, "style.css"), path.join(PUBLIC_DIR, "style.css"));
  await writeFile(path.join(PUBLIC_DIR, "_headers"), HEADERS);
  console.log(`built public/ for ${domain}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  build(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
