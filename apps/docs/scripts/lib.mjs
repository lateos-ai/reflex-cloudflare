// @ts-check
// Shared helpers for the docs build, its tests and the link check.
// No dependencies: Node 20+ (global fetch, node:crypto).

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PUBLIC_DIR = path.join(APP_DIR, "public");
export const UPSTREAM_DIR = path.join(APP_DIR, ".upstream");

/**
 * @typedef {{ repo: string, commit: string, files: Record<string, string> }} Lock
 * @typedef {{ domain: string | null }} SiteConfig
 */

/** @returns {Promise<Lock>} */
export async function readLock() {
  return JSON.parse(await readFile(path.join(APP_DIR, "upstream.lock.json"), "utf8"));
}

/** @returns {Promise<SiteConfig>} */
export async function readSiteConfig() {
  return JSON.parse(await readFile(path.join(APP_DIR, "site.config.json"), "utf8"));
}

/** @param {Uint8Array} bytes */
export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** @param {Lock} lock @param {string} file */
export function rawUrl(lock, file) {
  return `https://raw.githubusercontent.com/${lock.repo}/${lock.commit}/${file}`;
}

/** Permanent GitHub link to a file (and optional heading) at the pinned commit.
 * @param {Lock} lock @param {string} file @param {string} [anchor] */
export function blobUrl(lock, file, anchor) {
  return `https://github.com/${lock.repo}/blob/${lock.commit}/${file}${anchor ? `#${anchor}` : ""}`;
}

/** Fetch one file's exact bytes at the pinned commit.
 * @param {Lock} lock @param {string} file @returns {Promise<Uint8Array>} */
export async function fetchPinned(lock, file) {
  if (!/^[0-9a-f]{40}$/.test(lock.commit)) {
    throw new Error(`upstream.lock.json: commit must be a full 40-hex SHA, got ${lock.commit}`);
  }
  // raw.githubusercontent.com first; the contents API (same blob, same commit) when the
  // CDN is having a bad day. Callers check the bytes against the lock's sha256 either way.
  /** @type {[string, Record<string, string>][]} */
  const sources = [
    [rawUrl(lock, file), {}],
    [
      `https://api.github.com/repos/${lock.repo}/contents/${file}?ref=${lock.commit}`,
      {
        accept: "application/vnd.github.raw",
        ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
      },
    ],
  ];
  const failures = [];
  for (const [url, headers] of sources) {
    let last = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      try {
        const res = await fetch(url, { headers: { "user-agent": "reflex-docs-build", ...headers } });
        if (res.ok) return new Uint8Array(await res.arrayBuffer());
        last = `HTTP ${res.status}`;
        if (res.status < 500 && res.status !== 429) break; // 404 etc.: retrying won't help
      } catch (e) {
        last = String(e);
      }
    }
    failures.push(`${url}: ${last}`);
  }
  throw new Error(`fetch ${file} at ${lock.commit}: ${failures.join("; ")}`);
}

/**
 * GitHub's heading anchor: lowercase, drop everything but letters, digits, spaces,
 * `-` and `_`, then spaces to `-`. Repeats get `-1`, `-2`, ...
 * @param {string} markdown @returns {Set<string>}
 */
export function headingAnchors(markdown) {
  const seen = new Map();
  const out = new Set();
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const text = m[1]
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") // links keep their text
      .replace(/<[^>]+>/g, "");
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  return out;
}

/** Markdown inline link targets, e.g. `[x](docs/a.md#b)` -> `docs/a.md#b`.
 * @param {string} markdown @returns {string[]} */
export function markdownLinks(markdown) {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
}

/** href/src values in an HTML document. @param {string} html @returns {string[]} */
export function htmlLinks(html) {
  return [...html.matchAll(/\s(?:href|src)="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
}

/** @param {string} s */
export function esc(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** `code` spans only; everything else escaped. @param {string} s */
export function inline(s) {
  return esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
}
