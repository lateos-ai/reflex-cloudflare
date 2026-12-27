// @ts-check
// Fetch the engine docs this site is built from, at the commit pinned in
// upstream.lock.json, into .upstream/ (gitignored). Each file's sha256 must match
// the lock, so a build never serves bytes nobody reviewed.
//
//   node scripts/sync.mjs                 fetch and verify
//   node scripts/sync.mjs --pin <sha>     move the pin to <sha> and rewrite the hashes
//                                          (review the diff, then rerun the tests)

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { APP_DIR, UPSTREAM_DIR, fetchPinned, readLock, sha256 } from "./lib.mjs";

/** @param {string[]} argv */
export async function sync(argv = []) {
  const lock = await readLock();
  const pinAt = argv.indexOf("--pin");
  const repin = pinAt >= 0;
  if (repin) {
    const sha = argv[pinAt + 1] ?? "";
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("--pin needs a full 40-hex commit SHA");
    lock.commit = sha;
  }
  for (const [file, expected] of Object.entries(lock.files)) {
    const bytes = await fetchPinned(lock, file);
    const got = sha256(bytes);
    if (repin) {
      lock.files[file] = got;
    } else if (got !== expected) {
      throw new Error(
        `${file} at ${lock.commit}: sha256 ${got}, lock says ${expected}. ` +
          "The pinned commit's file changed or the lock is wrong; do not edit the hash by hand, use --pin.",
      );
    }
    const out = path.join(UPSTREAM_DIR, file);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, bytes);
  }
  if (repin) {
    await writeFile(path.join(APP_DIR, "upstream.lock.json"), JSON.stringify(lock, null, 2) + "\n");
    console.log(`pinned ${lock.repo}@${lock.commit}`);
  }
  console.log(`synced ${Object.keys(lock.files).length} files from ${lock.repo}@${lock.commit.slice(0, 7)}`);
  return lock;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  sync(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
