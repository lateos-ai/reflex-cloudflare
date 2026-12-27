// @ts-check
// Runs after `build --allow-unset-domain` (the package's `test` script does that).
// Needs network: it fetches the pinned upstream files and the MCP registry schema.

import { describe, expect, it } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import AjvModule from "ajv";
import addFormatsModule from "ajv-formats";
import { APP_DIR, PUBLIC_DIR, UPSTREAM_DIR, fetchPinned, headingAnchors, readLock, sha256 } from "../scripts/lib.mjs";
import { SERVER_JSON_SCHEMA, serverJson } from "../scripts/build.mjs";

// Both are CommonJS with a `default` export; take whichever form the loader hands over.
const Ajv = /** @type {any} */ (AjvModule).default ?? AjvModule;
const addFormats = /** @type {any} */ (addFormatsModule).default ?? addFormatsModule;
const lock = await readLock();
/** @type {import("../scripts/build.mjs").Claims} */
const claims = JSON.parse(await readFile(path.join(APP_DIR, "claims.json"), "utf8"));
const norm = (/** @type {string} */ s) => s.replace(/\s+/g, " ").trim();
const upstream = (/** @type {string} */ f) => readFile(path.join(UPSTREAM_DIR, f), "utf8");

/** @param {string} dir @returns {Promise<string[]>} */
async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out.push(...(e.isDirectory() ? await walk(p) : [p]));
  }
  return out;
}

describe("llms.txt", () => {
  it("is the pinned upstream file, byte for byte", async () => {
    const served = new Uint8Array(await readFile(path.join(PUBLIC_DIR, "llms.txt")));
    const fresh = await fetchPinned(lock, "llms.txt"); // independent of the build's copy
    expect(Buffer.from(served).equals(Buffer.from(fresh))).toBe(true);
    expect(sha256(served)).toBe(lock.files["llms.txt"]);
  });

  it("is pinned to a full commit SHA", () => {
    expect(lock.commit).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("server.json", () => {
  it("validates against the official MCP registry schema", async () => {
    const res = await fetch(SERVER_JSON_SCHEMA);
    expect(res.ok).toBe(true);
    const schema = await res.json();
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const doc = JSON.parse(await readFile(path.join(PUBLIC_DIR, "server.json"), "utf8"));
    const ok = validate(doc);
    expect(validate.errors ?? []).toEqual([]);
    expect(ok).toBe(true);
    expect(doc.$schema).toBe(SERVER_JSON_SCHEMA);
  });

  it("meets the official registry's extra rules", async () => {
    const raw = await readFile(path.join(PUBLIC_DIR, "server.json"), "utf8");
    const doc = JSON.parse(raw);
    expect(Buffer.byteLength(raw)).toBeLessThan(131072);
    // io.github.<owner>/ is proven by GitHub login as <owner>; keep it tied to the repo.
    const owner = /^io\.github\.([^/]+)\//.exec(doc.name)?.[1];
    expect(doc.repository.url.startsWith(`https://github.com/${owner}/`)).toBe(true);
    for (const r of doc.remotes) {
      expect(r.url).toMatch(/^https:\/\//);
      for (const s of JSON.stringify(r).match(/"(?:[^"\\]|\\.)*"/g) ?? []) {
        expect(Buffer.byteLength(s)).toBeLessThanOrEqual(4096);
      }
    }
  });

  it("puts the domain in every URL", () => {
    const doc = serverJson("example.com");
    expect(doc.websiteUrl).toBe("https://example.com/");
    expect(doc.remotes[0].url).toBe("https://mcp.example.com/mcp");
  });
});

describe("benchmark claims", () => {
  const all = claims.sections.flatMap((s) => s.claims);

  it("have unique ids and every required field", () => {
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length);
    for (const c of all) {
      for (const k of /** @type {const} */ (["label", "value", "n", "date", "gpu", "command"])) {
        expect(c[k], `${c.id}.${k}`).toBeTruthy();
      }
      expect(c.date, c.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Object.keys(lock.files), c.id).toContain(c.source.file);
      expect(c.quotes.length, c.id).toBeGreaterThan(0);
    }
  });

  it("quote their sources verbatim, with the same date and GPU", async () => {
    for (const c of all) {
      const src = norm(await upstream(c.source.file));
      for (const q of [...c.quotes, c.date, c.gpu]) {
        expect(src.includes(norm(q)), `${c.id}: "${q}" not in ${c.source.file}`).toBe(true);
      }
    }
  });

  it("link to headings that exist", async () => {
    for (const c of all) {
      const anchors = headingAnchors(await upstream(c.source.file));
      expect(anchors.has(c.source.anchor), `${c.id}: #${c.source.anchor}`).toBe(true);
    }
  });
});

describe("benchmarks page", () => {
  it("shows the serverless wait, with its split, before the engine number", async () => {
    const html = await readFile(path.join(PUBLIC_DIR, "benchmarks", "index.html"), "utf8");
    const lede = /<p class="lede">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "";
    expect(lede.indexOf("~42–44 s")).toBeGreaterThan(-1);
    expect(lede.indexOf("~42–44 s")).toBeLessThan(lede.indexOf("0.47 s"));
    expect(html).toContain('<figure class="split"');
    expect(html.indexOf('id="serverless"')).toBeLessThan(html.indexOf('id="engine"'));
    expect(html).toContain("They are not what a serverless caller waits");
  });

  it("links every source at the pinned commit", async () => {
    const html = await readFile(path.join(PUBLIC_DIR, "benchmarks", "index.html"), "utf8");
    const links = [...html.matchAll(/href="(https:\/\/github\.com\/[^"]+\/blob\/[^"]+)"/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l).toContain(`/blob/${lock.commit}/`);
  });
});

describe("public files", () => {
  it("never name the private-only docs", async () => {
    const files = [...(await walk(PUBLIC_DIR)), path.join(APP_DIR, "claims.json"), path.join(APP_DIR, "README.md")];
    for (const f of files) {
      const text = await readFile(f, "utf8");
      expect(text, f).not.toMatch(/\b(HISTORY|STATUS|DECISIONS|CLAUDE)\.md\b/);
    }
  });
});

describe("headingAnchors", () => {
  it("matches GitHub's slugs", () => {
    const md = "# A\n## Methodology caveats — read before citing this number\n### Current default: QR on a T4 (2026-10-30)\n```\n# not a heading\n```\n## A\n";
    const a = headingAnchors(md);
    expect(a.has("methodology-caveats--read-before-citing-this-number")).toBe(true);
    expect(a.has("current-default-qr-on-a-t4-2026-10-30")).toBe(true);
    expect(a.has("a")).toBe(true);
    expect(a.has("a-1")).toBe(true);
    expect(a.has("not-a-heading")).toBe(false);
  });
});
