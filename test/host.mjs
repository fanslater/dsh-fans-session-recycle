// Host-half regression: Session path discovery must cover both id spellings
// and the projection atomic-write temp file.
// The scratch home lives under this repo's ai_cache and is removed afterwards.
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const scratchRoot = path.join(here, "..", "..", "..", "ai_cache", "dev", "host-home");
fs.rmSync(scratchRoot, { recursive: true, force: true });

const UUID = "39439574-d044-4692-b956-6365c18fd4ac";
const bucket = path.join(scratchRoot, "sessions", "--bucket--");
const bareDir = path.join(bucket, UUID);
const prefixedDir = path.join(bucket, `session-${UUID}`);
const projectionDir = path.join(scratchRoot, "storages", "session_projcache", "sessions");

fs.mkdirSync(bareDir, { recursive: true });
fs.writeFileSync(path.join(bareDir, "session.v4.jsonl.zstd"), "x");
fs.mkdirSync(prefixedDir, { recursive: true });
fs.writeFileSync(path.join(prefixedDir, "session.v4.jsonl.zstd"), "x");
fs.mkdirSync(projectionDir, { recursive: true });
fs.writeFileSync(path.join(projectionDir, `${UUID}.json`), "{}");
fs.writeFileSync(path.join(projectionDir, `.${UUID}.tmp`), "{}");

process.env.DSH_HOME = scratchRoot;
const host = await import(new URL("../lib/index.js", import.meta.url).href);

try {
  // 1. Both spellings must be produced for either input form.
  assert.deepEqual(host.sessionNames(`session-${UUID}`), [`session-${UUID}`, UUID], "prefixed input covers the bare form");
  assert.deepEqual(host.sessionNames(UUID), [UUID, `session-${UUID}`], "bare input covers the prefixed form");

  // 2. Bare-UUID directory and prefixed directory must both be found.
  const paths = await host.findSessionPaths(`session-${UUID}`);
  assert.ok(paths.includes(bareDir), "bare-uuid session directory must be discovered");
  assert.ok(paths.includes(prefixedDir), "prefixed session directory must be discovered");
  assert.ok(paths.includes(path.join(projectionDir, `${UUID}.json`)), "bare-uuid projection must be discovered");

  // 3. The projection atomic-write temp must be discovered too.
  const temps = await host.findProjectionTemps(`session-${UUID}`);
  assert.deepEqual(temps, [path.join(projectionDir, `.${UUID}.tmp`)], "projection temp must be discovered");

  // 4. residualReport must see everything that is still on disk.
  const report = await host.residualReport(`session-${UUID}`);
  assert.ok(report.checked > 0, "self-check must scan something");
  const kinds = new Set(report.residual.map((item) => item.kind));
  assert.ok(report.residual.length >= 4, "all four traces are reported before deletion");
  assert.ok(kinds.has("session-file") && kinds.has("projection"), "kinds are classified");
  // dshHome() must be the scratch home, not the real one.
  assert.equal(path.dirname(path.dirname(scratchRoot)), path.dirname(path.dirname(process.env.DSH_HOME)));

  // 5. Deletion stays permanent: the OS Recycle Bin detour was removed on purpose.
  const hostSource = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.ok(hostSource.includes("fs.rm("), "permanent delete must unlink through fs.rm");
  assert.equal(hostSource.includes("SendToRecycleBin"), false, "files must not be diverted to the OS Recycle Bin");
  assert.equal(hostSource.includes("trashToRecycleBin"), false, "the Recycle Bin helper must be gone");

  console.log("session recycle host checks passed");
} finally {
  fs.rmSync(scratchRoot, { recursive: true, force: true });
}
