/**
 * Host route regression: token gate, method/size validation, summaries and the
 * permanent-delete path including its effect on disk.
 *
 * The scratch home lives under this repo's ai_cache and is removed afterwards.
 * @module dsh-fans-session-recycle/test/route
 */

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = path.join(here, "..", "..", "..", "ai_cache", "dev", "route-home");
fs.rmSync(scratch, { recursive: true, force: true });

const UUID = "abcdef01-2345-4678-89ab-cdef01234567";
const sid = `session-${UUID}`;
const bucket = path.join(scratch, "sessions", "--bucket--");
fs.mkdirSync(path.join(bucket, sid), { recursive: true });
fs.writeFileSync(path.join(bucket, sid, "session.v4.jsonl.zstd"), "x");

const projectionDir = path.join(scratch, "storages", "session_projcache", "sessions");
fs.mkdirSync(projectionDir, { recursive: true });
fs.writeFileSync(
  path.join(projectionDir, `${sid}.json`),
  JSON.stringify({
    record: {
      rows: {
        titleInput: { val: { first: { text: "端到端测试的提问" } } },
        turnOutline: { val: { turns: [{ prompt: "端到端测试的提问", response: "回答" }] } },
      },
    },
  }),
  "utf8",
);
fs.mkdirSync(path.join(scratch, "synapse"), { recursive: true });
fs.writeFileSync(path.join(scratch, "synapse", "workspaces.json"), JSON.stringify({ threads: [{ dshSessionId: sid }] }), "utf8");

process.env.DSH_HOME = scratch;
const host = await import(new URL("../lib/index.js", import.meta.url).href);

/** Register the route with stub services and capture its handler. */
let route = null;
const archived = new Set([sid]);
const registry = {
  archivedSessionIds: archived,
  list: () => [{ id: "w1", sessionIds: [sid] }],
  get: (id) => (id === "w1" ? { detachSession: async () => archived.delete(sid) } : undefined),
  unarchiveSession: async (id) => archived.delete(id),
};
host.apply({
  get: (key) => (key === "webServer" ? { register: (spec) => { route = spec; return () => {}; } } : key === "workspaceRegistry" ? registry : undefined),
  effect: (fn) => fn(),
  logger: { info: () => {}, warn: () => {} },
});
assert.ok(route !== null, "the route must be registered");
assert.equal(route.auth, "anonymous", "the route must opt out of the 0.3.0 default auth, matching its own token gate");

const TOKEN = "0123456789abcdef0123456789abcdef";

/** Build a minimal Node request whose body is one chunk. */
function makeReq(method, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      if (text !== "") yield Buffer.from(text, "utf8");
    },
  };
}

/** Build a minimal Node response that records status and body. */
function makeRes() {
  return {
    status: 0,
    headers: {},
    body: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers ?? {};
    },
    end(text) {
      this.body = text ?? "";
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

/** Invoke the captured handler. */
async function call(method, body, headers) {
  const res = makeRes();
  await route.handler(makeReq(method, body, headers), res);
  return res;
}

try {
  assert.equal((await call("GET", "")).status, 405, "only POST is accepted");
  assert.equal((await call("POST", { action: "summaries", sessionIds: [sid] })).status, 403, "an unregistered token is rejected");
  assert.equal((await call("POST", { action: "register", token: "short" })).status, 400, "a malformed token is rejected");
  assert.equal((await call("POST", { action: "register", token: TOKEN })).status, 200, "registration succeeds");
  assert.equal((await call("POST", { action: "register", token: "x".repeat(20000) })).status, 413, "an oversized body is refused");
  assert.equal((await call("POST", "not-json")).status, 400, "a non-JSON body is refused");

  const summaries = await call("POST", { action: "summaries", sessionIds: [sid], token: TOKEN });
  assert.equal(summaries.status, 200, "summaries succeed");
  assert.equal(summaries.json().summaries[sid].firstPrompt, "端到端测试的提问", "the summary carries the first prompt");

  const tooMany = Array.from({ length: 101 }, (_, index) => `session-0000000${index}-1111-4111-8111-111111111111`);
  assert.equal((await call("POST", { action: "summaries", sessionIds: tooMany, token: TOKEN })).status, 400, "more than 100 ids are refused");

  const notArchived = await call("POST", { action: "purge", sessionId: "00000000-0000-4000-8000-000000000000", token: TOKEN });
  assert.equal(notArchived.status, 409, "an unarchived Session is refused");

  const purged = await call("POST", { action: "purge", sessionId: sid, token: TOKEN });
  assert.equal(purged.status, 200, "the purge succeeds");
  assert.deepEqual(purged.json().verified.residual, [], "a clean purge leaves no residual");
  assert.equal(fs.existsSync(path.join(bucket, sid)), false, "the session directory is gone");
  assert.equal(fs.existsSync(path.join(projectionDir, `${sid}.json`)), false, "the projection is gone");
  const synapse = JSON.parse(fs.readFileSync(path.join(scratch, "synapse", "workspaces.json"), "utf8"));
  assert.equal(synapse.threads.length, 0, "the Synapse reference is scrubbed");

  console.log("session recycle route checks passed");
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
