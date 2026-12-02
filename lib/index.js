/**
 * Host half of dsh-fans-session-recycle.
 *
 * This half owns the narrow Host route used by the recycle bin: archived
 * Session history summaries, permanent deletion, and the associated durable
 * cleanup. The route is protected by a client-registered capability token; the
 * client generates it before use and re-registers after a Host reload.
 *
 * @module dsh-fans-session-recycle
 */

import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Stable Cordis plugin name. */
const name = "session-recycle";

/** Host-side recycle endpoint. */
const ROUTE = "/session-recycle/recycle-bin";

/** Client-registered capability token. */
let registeredToken = null;
const CLIENT_TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

/** Session ids are UUID-like; reject path syntax before touching the disk. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** Host services this plugin needs before it can register the route. */
export const inject = ["webServer"];

/** @returns the DSH home directory used by the Host process. */
function dshHome() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh");
}

/**
 * All plausible spellings of one Session's directory / projection file.
 * The catalog id is normally the bare UUID, while storage prefixes `session-`.
 * @param id - session id.
 * @returns both candidate names, deduplicated.
 */
function sessionNames(id) {
  const bare = id.startsWith("session-") ? id.slice("session-".length) : id;
  // 必须把「裸 UUID」也列进来：磁盘上确实存在 sessions/<bucket>/<uuid>/ 这种形态，
  // 只列 id 与前缀名时，传 "session-<uuid>" 会被 Set 去重成一项，导致漏删。
  return [...new Set([id, bare, `session-${bare}`])];
}

/**
 * Move paths to the Windows Recycle Bin (never permanently delete).
 *
 * Powershell is used because Node has no Recycle Bin API and Electron's
 * `shell.trashItem` is unavailable when the Host runs outside the desktop app.
 * The script is passed as -EncodedCommand (UTF-16LE base64) so paths with
 * spaces, quotes or non-ASCII characters need no shell quoting.
 * @param paths - absolute paths to move.
 * @returns trashed paths and per-path failures.
 */
async function trashToRecycleBin(paths) {
  const list = [...new Set((paths ?? []).filter((item) => typeof item === "string" && item !== ""))];
  if (list.length === 0) return { trashed: [], failed: [], skipped: [] };
  if (process.platform !== "win32") {
    throw new Error("当前系统不支持“移到回收站”，已取消彻底删除（未删除任何文件）");
  }
  const quoted = list.map((item) => `'${item.replace(/'/g, "''")}'`).join(",");
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName Microsoft.VisualBasic",
    `$paths=@(${quoted})`,
    "foreach($p in $paths){",
    "  try {",
    "    if (Test-Path -LiteralPath $p -PathType Container) {",
    "      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p,'OnlyErrorDialogs','SendToRecycleBin')",
    "    } elseif (Test-Path -LiteralPath $p) {",
    "      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin')",
    "    } else { Write-Output ('SKIP' + [char]9 + $p); continue }",
    "    Write-Output ('OK' + [char]9 + $p)",
    "  } catch { Write-Output ('ERR' + [char]9 + $p + [char]9 + $_.Exception.Message) }",
    "}",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const run = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { encoding: "utf8", timeout: 120000, windowsHide: true },
  );
  if (run.error !== undefined && run.error !== null) {
    throw new Error(`调用系统回收站失败：${run.error.message}（未删除任何文件）`);
  }
  if (run.status !== 0) {
    const detail = (run.stderr ?? "").trim().split(/\r?\n/)[0] ?? "";
    throw new Error(`调用系统回收站失败（退出码 ${run.status}）${detail === "" ? "" : `：${detail}`}（未删除任何文件）`);
  }
  const trashed = [];
  const failed = [];
  const skipped = [];
  for (const line of (run.stdout ?? "").split(/\r?\n/)) {
    if (line === "") continue;
    const [tag, target, message] = line.split("\t");
    if (tag === "OK") trashed.push(target);
    else if (tag === "SKIP") skipped.push(target);
    else if (tag === "ERR") failed.push({ path: target, message: message ?? "移到回收站失败" });
  }
  // 复核：仍存在的路径视为失败（脚本静默失败时不能当成已删除）。
  for (const target of [...trashed]) {
    try {
      await fs.lstat(target);
      trashed.splice(trashed.indexOf(target), 1);
      failed.push({ path: target, message: "移到回收站后文件仍存在" });
    } catch {
      /* 已不存在，符合预期 */
    }
  }
  return { trashed, failed, skipped };
}

/**
 * Find the Session log directory and projection-cache file on disk.
 * @param id - session id.
 * @returns existing paths to remove.
 */
async function findSessionPaths(id) {
  const home = dshHome();
  const names = sessionNames(id);
  const found = new Set();

  const sessionsRoot = path.join(home, "sessions");
  const buckets = await fs.readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue;
    const bucketPath = path.join(sessionsRoot, bucket.name);
    for (const sessionName of names) {
      const candidate = path.join(bucketPath, sessionName);
      const stat = await fs.stat(candidate).catch(() => null);
      if (stat !== null && (stat.isDirectory() || stat.isFile())) found.add(candidate);
    }
  }
  for (const sessionName of names) {
    const direct = path.join(sessionsRoot, sessionName);
    const stat = await fs.stat(direct).catch(() => null);
    if (stat !== null && (stat.isDirectory() || stat.isFile())) found.add(direct);
  }

  const projectionRoot = path.join(home, "storages", "session_projcache", "sessions");
  for (const sessionName of names) {
    const candidate = path.join(projectionRoot, `${sessionName}.json`);
    const stat = await fs.stat(candidate).catch(() => null);
    if (stat !== null && stat.isFile()) found.add(candidate);
  }

  return [...found];
}

/**
 * Locate one Session's projection-cache JSON.
 * @param id - session id.
 * @returns the existing path, or null.
 */
async function findProjectionPath(id) {
  const root = path.join(dshHome(), "storages", "session_projcache", "sessions");
  for (const sessionName of sessionNames(id)) {
    const candidate = path.join(root, `${sessionName}.json`);
    const stat = await fs.stat(candidate).catch(() => null);
    if (stat !== null && stat.isFile()) return candidate;
  }
  return null;
}

/**
 * Locate leftover atomic-write temp files of one Session's projection.
 *
 * DSH writes `.<id>.tmp` before renaming it into place; an interrupted write
 * leaves it behind and it can still carry the full projection (title, prompts),
 * so a permanent deletion must move those to the Recycle Bin as well.
 * @param id - session id.
 * @returns existing temp paths.
 */
async function findProjectionTemps(id) {
  const root = path.join(dshHome(), "storages", "session_projcache", "sessions");
  const found = [];
  for (const sessionName of sessionNames(id)) {
    const candidate = path.join(root, `.${sessionName}.tmp`);
    const stat = await fs.stat(candidate).catch(() => null);
    if (stat !== null && stat.isFile()) found.push(candidate);
  }
  return found;
}

/**
 * Read a compact history summary from the projection cache. The cache's
 * turnOutline already carries each turn's prompt and response; no session log
 * decompression is needed, and nothing beyond short clips leaves the Host.
 * @param id - session id.
 * @returns summary or null when the cache has no turn outline.
 */
async function summarizeSession(id) {
  const projection = await findProjectionPath(id);
  if (projection === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(projection, "utf8"));
  } catch {
    return null;
  }
  const rows = parsed?.record?.rows;
  const turns = rows?.turnOutline?.val?.turns;
  if (!Array.isArray(turns) || turns.length === 0) return null;
  const clean = (text) => (typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "");
  const promptOf = (turn) => clean(turn?.prompt);
  const responseOf = (turn) => (typeof turn?.response === "string" ? turn.response.trim() : "");
  const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}…` : text);
  const greeting = (text) =>
    /^(?:hello|hi|hey|你好|您好|嗨|在吗|在么|谢谢|thanks)[!！。.,，\s]*$/i.test(text);

  // turnOutline clips prompts to ~50 chars; titleInput.first.text carries the
  // full first user prompt and is much better for recall.
  const fullFirst = clean(rows?.titleInput?.val?.first?.text);
  const raw = [];
  if (fullFirst !== "") raw.push(fullFirst);
  for (const turn of turns) {
    const prompt = promptOf(turn);
    if (prompt !== "") raw.push(prompt);
  }
  const seen = new Set();
  const unique = [];
  for (const prompt of raw) {
    // The turnOutline copy is a clipped prefix of the full titleInput prompt.
    const key = prompt.replace(/…$/, "").slice(0, 48);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(prompt);
  }
  const substantive = unique.filter((prompt) => !greeting(prompt));
  const prompts = (substantive.length > 0 ? substantive : unique).slice(0, 6).map((prompt, index) => clip(prompt, index === 0 ? 1200 : 400));
  if (prompts.length === 0) return null;

  const lastTurn = [...turns].reverse().find((turn) => promptOf(turn) !== "" || responseOf(turn) !== "");
  const responses = turns.map(responseOf).filter((text) => text !== "").map((text) => clip(text, 300));
  return {
    turns: turns.length,
    firstPrompt: prompts[0] ?? "",
    prompts,
    lastPrompt: clean(lastTurn?.prompt) || prompts[prompts.length - 1] || "",
    responses: responses.slice(-3),
    lastResponse: responses[responses.length - 1] ?? "",
  };
}

/**
 * Close a live Session handle when the Host exposes a close hook, so Windows
 * does not keep the log file locked while the files are removed.
 * @param ctx - Host plugin context.
 * @param id - session id.
 */
async function closeActive(ctx, id) {
  const sessions = ctx.get("sessions") ?? ctx.sessions;
  const active = sessions?.get?.(id);
  if (active === undefined || active === null) return;
  if (typeof active.close === "function") {
    await active.close("session-recycle move to recycle bin");
  } else if (typeof active.dispose === "function") {
    await active.dispose();
  }
}

/**
 * Remove every reference to one session id from a JSON value.
 * Removes matching strings from arrays, objects whose `dshSessionId` is the id
 * (Synapse threads), and object fields whose value is exactly the id.
 * @param value - parsed JSON.
 * @param id - session id.
 * @returns scrubbed value and whether anything changed.
 */
function scrubSessionReferences(value, id) {
  // Storage mixes `session-<uuid>` and bare-uuid spellings across plugins.
  const ids = new Set([id]);
  if (id.startsWith("session-")) ids.add(id.slice("session-".length));
  else ids.add(`session-${id}`);
  const matches = (candidate) => typeof candidate === "string" && ids.has(candidate);
  let changed = false;
  const walk = (node) => {
    if (Array.isArray(node)) {
      const next = [];
      for (const item of node) {
        if (item !== null && typeof item === "object" && matches(item.dshSessionId)) {
          changed = true;
          continue;
        }
        next.push(walk(item));
      }
      return next;
    }
    if (node !== null && typeof node === "object") {
      for (const key of Object.keys(node)) {
        const current = node[key];
        if (Array.isArray(current)) {
          const filtered = current.filter((item) => !matches(item));
          if (filtered.length !== current.length) changed = true;
          node[key] = walk(filtered);
        } else if (current !== null && typeof current === "object" && matches(current.dshSessionId)) {
          // Synapse may store threads in a map instead of an array.
          delete node[key];
          changed = true;
        } else if (matches(current)) {
          delete node[key];
          changed = true;
        } else {
          node[key] = walk(current);
        }
      }
    }
    return node;
  };
  return { value: walk(value), changed };
}

/**
 * Scrub one JSON state file, writing atomically only when it changed.
 * @param file - absolute path.
 * @param id - session id.
 * @returns true when at least one reference was removed.
 */
async function scrubJsonFile(file, id) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`无法解析关联状态文件: ${file}`);
  }
  const result = scrubSessionReferences(parsed, id);
  if (!result.changed) return false;
  const temporary = `${file}.busy-purge-${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(result.value, null, 2), "utf8");
  await fs.rename(temporary, file);
  return true;
}

/**
 * Remove schedule tasks whose target is this Session.
 * @param ctx - Host plugin context.
 * @param id - session id.
 * @returns removed count and non-fatal warnings.
 */
async function removeSessionSchedules(ctx, id) {
  const schedule = ctx.get("schedule") ?? ctx.schedule;
  if (schedule === undefined || schedule === null || typeof schedule.catalog !== "function" || typeof schedule.edit !== "function") {
    return { removed: 0, warnings: ["定时任务服务不可用，未检查关联定时任务"] };
  }
  let catalog;
  try {
    if (typeof schedule.catalog === "function") {
      catalog = await schedule.catalog();
    } else if (typeof schedule.list === "function") {
      const page = await schedule.list({ limit: 500 });
      catalog = page?.items ?? [];
    } else {
      return { removed: 0, warnings: ["定时任务服务缺少读取接口，未清理关联定时任务"] };
    }
  } catch {
    return { removed: 0, warnings: ["读取定时任务失败，未清理关联定时任务"] };
  }
  let removed = 0;
  const warnings = [];
  const bare = (value) => (value.startsWith("session-") ? value.slice("session-".length) : value);
  for (const entry of catalog) {
    const target = entry?.target;
    if (target?.kind !== "session" || typeof target.sessionId !== "string" || bare(target.sessionId) !== bare(id)) continue;
    try {
      const result = await schedule.edit({ id: entry.id, action: "delete" });
      if (result?.deleted === true) removed += 1;
      else if (result?.code !== "schedule_not_found") warnings.push(`定时任务 ${entry.id} 未删除`);
    } catch {
      warnings.push(`定时任务 ${entry.id} 删除失败`);
    }
  }
  return { removed, warnings };
}

/**
 * Remove the session from Synapse workspace/thread mappings.
 * @param ctx - Host plugin context.
 * @param id - session id.
 * @returns true when the file changed.
 */
async function scrubSynapse(ctx, id) {
  const file = path.join(dshHome(), "synapse", "workspaces.json");
  try {
    return await scrubJsonFile(file, id);
  } catch (error) {
    ctx.logger?.warn?.(`session-recycle: synapse cleanup failed: ${error?.message ?? error}`);
    throw error;
  }
}

/**
 * Remove the session from workspace registry backup snapshots.
 * @param ctx - Host plugin context.
 * @param id - session id.
 * @returns number of changed backup files.
 */
async function scrubWorkspaceBackups(ctx, id) {
  const directory = path.join(dshHome(), "storages");
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  let changed = 0;
  const warnings = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith("workspace.json.bak-")) continue;
    const file = path.join(directory, entry.name);
    try {
      if (await scrubJsonFile(file, id)) changed += 1;
    } catch (error) {
      warnings.push(`备份 ${entry.name} 清理失败: ${error?.message ?? error}`);
    }
  }
  return { changed, warnings };
}

/** @returns whether a path currently exists. */
async function pathExists(target) {
  const stat = await fs.lstat(target).catch(() => null);
  return stat !== null;
}

/**
 * Re-scan one Session's footprint and report what is still on disk.
 *
 * Runs after a purge so the UI can show evidence instead of a bare "done".
 * Shared state files are only reported (never rewritten here); migration
 * snapshots under `backup/` are reported as `reference` and intentionally kept.
 * @param id - session id.
 * @returns how many locations were checked and every remaining trace.
 */
async function residualReport(id) {
  const residual = [];
  let checked = 0;
  const home = dshHome();
  const names = sessionNames(id);

  const sessionsRoot = path.join(home, "sessions");
  const buckets = await fs.readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue;
    for (const sessionName of names) {
      const candidate = path.join(sessionsRoot, bucket.name, sessionName);
      checked += 1;
      if (await pathExists(candidate)) residual.push({ path: candidate, kind: "session-file" });
    }
  }
  for (const sessionName of names) {
    const candidate = path.join(sessionsRoot, sessionName);
    checked += 1;
    if (await pathExists(candidate)) residual.push({ path: candidate, kind: "session-file" });
  }

  const projectionRoot = path.join(home, "storages", "session_projcache", "sessions");
  for (const sessionName of names) {
    for (const file of [`${sessionName}.json`, `.${sessionName}.tmp`]) {
      const candidate = path.join(projectionRoot, file);
      checked += 1;
      if (await pathExists(candidate)) residual.push({ path: candidate, kind: "projection" });
    }
  }

  const textTargets = [path.join(home, "synapse", "workspaces.json")];
  const storagesDir = path.join(home, "storages");
  for (const entry of await fs.readdir(storagesDir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && entry.name.startsWith("workspace.json.bak-")) textTargets.push(path.join(storagesDir, entry.name));
  }
  const backupDir = path.join(home, "backup");
  for (const entry of await fs.readdir(backupDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(backupDir, entry.name);
    for (const file of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (file.isFile() && /\.json$/i.test(file.name)) textTargets.push(path.join(directory, file.name));
    }
  }
  for (const file of textTargets) {
    const text = await fs.readFile(file, "utf8").catch(() => null);
    if (text === null) continue;
    checked += 1;
    if (names.some((sessionName) => text.includes(sessionName))) residual.push({ path: file, kind: "reference" });
  }

  return { checked, residual };
}

/**
 * Permanently erase one archived Session: files, Workspace accounting, archive
 * membership, schedules, Synapse mappings, and workspace backup references.
 *
 * Session-owned files are MOVED TO THE WINDOWS RECYCLE BIN, never unlinked, so
 * the user can restore them. Shared state files are rewritten in place because
 * the Workspace registry owns them.
 * @param ctx - Host plugin context.
 * @param id - session id.
 * @returns removal counts, self-check report and non-fatal warnings.
 */
async function purgeSession(ctx, id) {
  const registry = ctx.get("workspaceRegistry") ?? ctx.workspaceRegistry;
  if (registry === undefined || registry === null) {
    throw new Error("Host Workspace registry is unavailable");
  }
  const archived = registry.archivedSessionIds;
  const isArchived = typeof archived?.has === "function" ? archived.has(id) : [...(archived ?? [])].includes(id);
  if (!isArchived) {
    throw Object.assign(new Error("该会话不在归档集合中，拒绝彻底删除"), { code: "NOT_ARCHIVED" });
  }

  await closeActive(ctx, id);

  // Capture owners before deleting the header: Workspace.sessionIds filters by
  // the session's cwd header, so an after-delete read could miss the account.
  const owners = registry
    .list()
    .filter((workspace) => workspace.sessionIds.includes(id))
    .map((workspace) => workspace.id);

  const paths = await findSessionPaths(id);
  const temps = await findProjectionTemps(id);
  const moved = await trashToRecycleBin([...paths, ...temps]);
  if (moved.failed.length > 0) {
    const detail = moved.failed.map((item) => `${item.path}（${item.message}）`).join("；");
    ctx.logger?.warn?.(`session-recycle: recycle-bin move failed for ${id}: ${detail}`);
    throw Object.assign(
      new Error(
        `有 ${moved.failed.length} 个文件未能移到回收站，已中止（已移走的仍在回收站，可重试）：${detail}`,
      ),
      { code: "TRASH_FAILED" },
    );
  }

  for (const ownerId of owners) {
    const workspace = registry.get(ownerId);
    if (workspace !== undefined) await workspace.detachSession(id);
  }
  await registry.unarchiveSession(id);

  const cleanup = { schedules: 0, synapse: false, workspaceBackups: 0, temps: moved.trashed.length };
  const warnings = [];

  try {
    const result = await removeSessionSchedules(ctx, id);
    cleanup.schedules = result.removed;
    warnings.push(...result.warnings);
  } catch (error) {
    warnings.push(`定时任务清理失败: ${error?.message ?? error}`);
  }

  try {
    cleanup.synapse = await scrubSynapse(ctx, id);
  } catch (error) {
    warnings.push(`Synapse 引用清理失败: ${error?.message ?? error}`);
  }

  try {
    const result = await scrubWorkspaceBackups(ctx, id);
    cleanup.workspaceBackups = result.changed;
    warnings.push(...result.warnings);
  } catch (error) {
    warnings.push(`工作区备份清理失败: ${error?.message ?? error}`);
  }

  // 删除后自检：把仍留在盘上的痕迹如实报出来，避免“界面已删除、磁盘还在”。
  let verified = { checked: 0, residual: [] };
  try {
    verified = await residualReport(id);
  } catch (error) {
    warnings.push(`删除后自检失败: ${error?.message ?? error}`);
  }
  const remaining = verified.residual.filter((item) => item.kind !== "reference");
  if (remaining.length > 0) {
    warnings.push(
      `自检发现 ${remaining.length} 处残留：${remaining.map((item) => item.path).join("；")}`,
    );
  }

  return { removed: moved.trashed.length, cleanup, verified, warnings };
}

/**
 * Write one JSON response.
 * @param res - Node response.
 * @param status - HTTP status.
 * @param body - JSON-serializable body.
 */
function sendJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

/**
 * Route handler: token, method, body, and the one supported action.
 * @param ctx - Host plugin context.
 * @param req - Node request.
 * @param res - Node response.
 */
async function handle(ctx, req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, message: "仅支持 POST" });
    return;
  }

  let raw = "";
  try {
    for await (const chunk of req) {
      raw += chunk;
      if (Buffer.byteLength(raw, "utf8") > 16 * 1024) {
        sendJson(res, 413, { ok: false, message: "请求体过大" });
        return;
      }
    }
  } catch {
    sendJson(res, 400, { ok: false, message: "无法读取请求体" });
    return;
  }

  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { ok: false, message: "请求体不是合法 JSON" });
    return;
  }
  if (request === null || typeof request !== "object") {
    sendJson(res, 400, { ok: false, message: "请求参数不合法" });
    return;
  }

  // Electron renders the SPA over file://, where tapIndex cannot inject a
  // token. The renderer registers its own random capability instead. This
  // branch only stores the token; it reads no session and deletes nothing.
  if (request.action === "register") {
    if (typeof request.token !== "string" || !CLIENT_TOKEN.test(request.token)) {
      sendJson(res, 400, { ok: false, message: "客户端令牌不合法" });
      return;
    }
    registeredToken = request.token;
    sendJson(res, 200, { ok: true });
    return;
  }

  const provided =
    (typeof request.token === "string" ? request.token : null) ??
    req.headers["x-session-recycle-token"];
  if (provided !== registeredToken) {
    sendJson(res, 403, { ok: false, message: "无效的回收站删除令牌" });
    return;
  }

  if (request.action === "summaries") {
    if (!Array.isArray(request.sessionIds) || request.sessionIds.length === 0 || request.sessionIds.length > 100) {
      sendJson(res, 400, { ok: false, message: "摘要请求参数不合法" });
      return;
    }
    const ids = [...new Set(request.sessionIds)].filter(
      (id) => typeof id === "string" && SESSION_ID.test(id),
    );
    const summaries = {};
    for (const id of ids) {
      try {
        summaries[id] = await summarizeSession(id);
      } catch {
        summaries[id] = null;
      }
    }
    sendJson(res, 200, { ok: true, summaries });
    return;
  }

  if (request.action !== "purge" || typeof request.sessionId !== "string" || !SESSION_ID.test(request.sessionId)) {
    sendJson(res, 400, { ok: false, message: "请求参数不合法" });
    return;
  }

  try {
    const result = await purgeSession(ctx, request.sessionId);
    sendJson(res, 200, { ok: true, ...result });
  } catch (error) {
    const code = error?.code;
    const message =
      code === "NOT_ARCHIVED"
        ? error.message
        : code === "EBUSY" || code === "EPERM"
          ? "会话文件仍被占用，请先切换到其他会话后再试"
          : error instanceof Error
            ? error.message
            : "彻底删除失败";
    ctx.logger?.warn?.(`session-recycle: purge ${request.sessionId} failed: ${message}`);
    sendJson(res, code === "NOT_ARCHIVED" ? 409 : 500, { ok: false, message });
  }
}

/**
 * Register the narrow recycle route.
 * @param ctx - Host plugin context.
 */
function apply(ctx) {
  const webServer = ctx.get("webServer") ?? ctx.webServer;
  if (webServer === undefined || webServer === null) {
    ctx.logger?.warn?.("session-recycle: webServer unavailable; recycle route disabled");
    return;
  }

  ctx.effect(
    () =>
      webServer.register({
        kind: "exact",
        path: ROUTE,
        handler: (req, res) => handle(ctx, req, res),
      }),
    "session-recycle: recycle route",
  );

  ctx.logger?.info?.("session-recycle: token-gated recycle route registered");
}

export { apply, name, scrubSessionReferences, summarizeSession, sessionNames, findSessionPaths, findProjectionTemps, residualReport, trashToRecycleBin };
