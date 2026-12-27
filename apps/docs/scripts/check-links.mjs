// @ts-check
// Check every link the built site serves. Run after a build.
//  - HTML pages: internal paths must exist in public/, `#id`s must exist on their page,
//    external URLs must answer 2xx, and GitHub blob anchors at the pinned commit must
//    match a heading in that file.
//  - llms.txt: relative links resolve against the engine repo at the pinned commit
//    (they are written for GitHub), and their anchors must exist there too.

import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  PUBLIC_DIR,
  UPSTREAM_DIR,
  fetchPinned,
  headingAnchors,
  htmlLinks,
  markdownLinks,
  readLock,
} from "./lib.mjs";

const lock = await readLock();
/** @type {string[]} */
const errors = [];
/** @type {Map<string, Set<string>>} anchors per upstream file, fetched once */
const anchorCache = new Map();

/** @param {string} file */
async function upstreamAnchors(file) {
  let a = anchorCache.get(file);
  if (!a) {
    let text;
    try {
      text = await readFile(path.join(UPSTREAM_DIR, file), "utf8");
    } catch {
      text = new TextDecoder().decode(await fetchPinned(lock, file));
    }
    a = headingAnchors(text);
    anchorCache.set(file, a);
  }
  return a;
}

/** @param {string} url @returns {Promise<number>} */
async function status(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        headers: { "user-agent": "reflex-docs-linkcheck" },
      });
      await res.body?.cancel();
      if (res.status !== 429 && res.status < 500) return res.status;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
  return 0;
}

/** @param {string} url @param {string} where */
async function checkExternal(url, where) {
  const s = await status(url);
  if (s < 200 || s >= 300) errors.push(`${where}: ${url} -> HTTP ${s || "no response"}`);
  const pinned = new RegExp(`^https://github\\.com/${lock.repo}/blob/${lock.commit}/([^#]+)#(.+)$`).exec(url);
  if (pinned) {
    const [, file, anchor] = pinned;
    if (!(await upstreamAnchors(file)).has(anchor)) errors.push(`${where}: ${url} -> no heading #${anchor}`);
  }
}

/** @param {string} dir @returns {Promise<string[]>} */
async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out.push(...(e.isDirectory() ? await walk(p) : [p]));
  }
  return out;
}

/** /x/ -> x/index.html, /x -> x or x.html @param {string} p */
async function internalExists(p) {
  const rel = decodeURIComponent(p).replace(/^\//, "");
  const tries = rel === "" || rel.endsWith("/") ? [`${rel}index.html`] : [rel, `${rel}.html`, `${rel}/index.html`];
  for (const t of tries) {
    try {
      if ((await stat(path.join(PUBLIC_DIR, t))).isFile()) return t;
    } catch {
      /* next */
    }
  }
  return null;
}

/** @type {Map<string, string>} external URL -> first place seen */
const external = new Map();

for (const file of (await walk(PUBLIC_DIR)).filter((f) => f.endsWith(".html"))) {
  const where = path.relative(PUBLIC_DIR, file).replace(/\\/g, "/");
  const html = await readFile(file, "utf8");
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const link of htmlLinks(html)) {
    if (/^https?:\/\//.test(link)) {
      if (!external.has(link)) external.set(link, where);
    } else if (link.startsWith("#")) {
      if (!ids.has(link.slice(1))) errors.push(`${where}: ${link} -> no such id`);
    } else if (link.startsWith("/")) {
      const [p, frag] = link.split("#");
      const target = await internalExists(p);
      if (!target) errors.push(`${where}: ${link} -> not in public/`);
      else if (frag) {
        const t = await readFile(path.join(PUBLIC_DIR, target), "utf8");
        if (!t.includes(`id="${frag}"`)) errors.push(`${where}: ${link} -> no such id`);
      }
    } else {
      errors.push(`${where}: ${link} -> relative links are not used on this site`);
    }
  }
}

const llms = await readFile(path.join(PUBLIC_DIR, "llms.txt"), "utf8");
const llmsLinks = [...markdownLinks(llms), ...[...llms.matchAll(/<(https?:\/\/[^>\s]+)>/g)].map((m) => m[1])];
for (const link of llmsLinks) {
  if (/^https?:\/\//.test(link)) {
    if (!external.has(link)) external.set(link, "llms.txt");
    continue;
  }
  const [file, anchor] = link.split("#");
  let anchors;
  try {
    anchors = await upstreamAnchors(file); // fetches the file at the pinned commit if needed
  } catch (e) {
    errors.push(`llms.txt: ${link} -> ${file} not in ${lock.repo}@${lock.commit.slice(0, 7)} (${e})`);
    continue;
  }
  if (anchor && !anchors.has(anchor)) errors.push(`llms.txt: ${link} -> no heading #${anchor} in ${file}`);
}

const queue = [...external];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) await checkExternal(item[0], item[1]);
  }),
);

if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`links ok: ${external.size} external, ${llmsLinks.length} in llms.txt`);
