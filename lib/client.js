// DSH 0.3.0 的模块加载器按 boot row id（= npm 包名）查找 factory，不再对注册 id
// 做 /client 后缀归一；0.2.x 的 stripClientSuffix 对裸包名同样成立。
window.__ModuleLoader__.load({
  id: "dsh-fans-session-recycle",
  factory: (require) => {
    const exports = {};
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const h = React.createElement;

    const name = "session-recycle/client";
    const inject = ["slots", "contextMenus", "workspaces", "sessions"];

    const STORAGE_KEY = "dsh-plugin-session-recycle:state:v1";
    const LEGACY_KEY = "dsh-plugin-busy-workspace:recycle:v1";
    const WORKSPACE_STATE_KEY = "dsh-plugin-busy-workspace:state:v2";
    const OVERVIEW_SCENE_KEY = "dsh-session-overview.scene.v1";
    const RECYCLED_ATTR = "data-session-recycle";
    // 标记「这个分组里的『展开其余 N 个会话』是死按钮」：隐藏后它不该再显示。
    const DEAD_OVERFLOW_ATTR = "data-session-recycle-dead";
    const ROUTE = "/session-recycle/recycle-bin";
    const STYLE_ID = "dsh-session-recycle-style";
    const BUNDLE_NAME = "dsh-fans-session-recycle";
    const SETTINGS_KEY = "dsh-plugin-session-recycle:settings:v1";

    const DEFAULT_SETTINGS = {
      summaryCollapsed: true,
      summaryPrompts: 5,
      summaryResponses: 3,
      maxEntries: 200,
      autoPrune: true,
    };

    const NUMERIC_LIMITS = {
      // Host 最多返回 6 条 prompt，其中第 1 条已作为「任务」行展示，
      // 过程行可用上限是 5；再大就是死值。
      summaryPrompts: { min: 0, max: 5 },
      summaryResponses: { min: 0, max: 3 },
      maxEntries: { min: 10, max: 1000 },
    };

    // 与宿主 summaries 的 100 条上限保持一致：请求按此分批，既不会被拒，
    // 也保证单个请求体远小于宿主的 16 KB 限制。
    const SUMMARY_CHUNK_SIZE = 100;

    function mergeSettings(raw) {
      if (raw === null || typeof raw !== "object") return { ...DEFAULT_SETTINGS };
      const out = { ...DEFAULT_SETTINGS };
      for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
        const value = raw[key];
        const limits = NUMERIC_LIMITS[key];
        if (limits !== undefined) {
          if (typeof value === "number" && Number.isFinite(value)) {
            out[key] = Math.min(limits.max, Math.max(limits.min, Math.round(value)));
          }
        } else if (typeof value === "boolean") {
          out[key] = value;
        }
      }
      return out;
    }

    function loadSettings() {
      try {
        const text = window.localStorage.getItem(SETTINGS_KEY);
        return text === null ? { ...DEFAULT_SETTINGS } : mergeSettings(JSON.parse(text));
      } catch {
        return { ...DEFAULT_SETTINGS };
      }
    }

    let currentSettings = null;
    const settingsListeners = new Set();

    function getSettings() {
      if (currentSettings === null) currentSettings = loadSettings();
      return currentSettings;
    }

    function emitSettings() {
      for (const listener of [...settingsListeners]) {
        try {
          listener(currentSettings);
        } catch {
          /* a listener must not break the settings write */
        }
      }
    }

    function saveSettings(patch) {
      currentSettings = mergeSettings({ ...getSettings(), ...patch });
      try {
        window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(currentSettings));
      } catch {
        /* a full or disabled storage must not break the page */
      }
      emitSettings();
      return currentSettings;
    }

    function resetSettings() {
      currentSettings = { ...DEFAULT_SETTINGS };
      try {
        window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(currentSettings));
      } catch {
        /* ignore */
      }
      emitSettings();
      return currentSettings;
    }

    function subscribeSettings(listener) {
      settingsListeners.add(listener);
      return () => settingsListeners.delete(listener);
    }

    function useSettings() {
      const [value, setValue] = React.useState(getSettings);
      React.useEffect(() => subscribeSettings(() => setValue(getSettings())), []);
      return value;
    }

    function serviceOf(ctx, key) {
      try {
        return ctx.get(key);
      } catch {
        return undefined;
      }
    }

    function snapshotOf(store) {
      try {
        return store?.getSnapshot?.();
      } catch {
        return undefined;
      }
    }

    function toArray(value) {
      if (Array.isArray(value)) return value;
      if (value !== null && value !== undefined && typeof value[Symbol.iterator] === "function") {
        return [...value];
      }
      return [];
    }

    function setAttr(node, name, value) {
      if (node.getAttribute(name) !== value) node.setAttribute(name, value);
    }

    function dropAttr(node, name) {
      if (node.hasAttribute(name)) node.removeAttribute(name);
    }

    function sessionIdOf(row) {
      const key = row.getAttribute("data-row-key") ?? "";
      return key.startsWith("session:") ? key.slice("session:".length) : null;
    }

    function sessionIdVariants(id) {
      return id.startsWith("session-") ? [id, id.slice("session-".length)] : [id, `session-${id}`];
    }

    const css = `
[class*="_sessionRow"][data-session-recycle="true"] {
  display: none !important;
}

/* 分组里已没有可显示的会话时，DSH 仍按“总数 - 水位”渲染「展开其余 N 个会话」，
   点开也不会露出任何行；这里把这种死按钮一并藏掉。 */
[data-session-recycle-dead="true"] {
  display: none !important;
}

.bw-recycle-menu button:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}

.bw-recycle-expand:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
`;

    function insertStyle() {
      const existing = document.getElementById(STYLE_ID);
      if (existing !== null) existing.remove();
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = css;
      document.head.appendChild(style);
      return () => style.remove();
    }

    // ── Recycle state ────────────────────────────────────────────────
    const recycleListeners = new Set();
    let recycleState = null;
    let scheduled = false;
    let disposed = false;
    let observer = null;
    let tick = null;
    let startupPruneAt = 0;
    const purgedSessionIds = new Set();

    function emptyState() {
      return { version: 1, sessions: {} };
    }

    function normalizeState(input) {
      if (input === null || typeof input !== "object" || input.version !== 1) return emptyState();
      const sessions = {};
      for (const [id, entry] of Object.entries(input.sessions ?? {})) {
        if (typeof id !== "string" || id === "") continue;
        if (entry === null || typeof entry !== "object") continue;
        sessions[id] = { deletedAt: Number(entry.deletedAt) || Date.now() };
      }
      return { version: 1, sessions };
    }

    function loadRecycleState() {
      try {
        let raw = window.localStorage.getItem(STORAGE_KEY);
        if (raw === null) {
          const legacy = window.localStorage.getItem(LEGACY_KEY);
          if (legacy !== null) {
            raw = legacy;
            window.localStorage.removeItem(LEGACY_KEY);
          }
        }
        if (raw === null) return emptyState();
        const state = normalizeState(JSON.parse(raw));
        const maxEntries = getSettings().maxEntries;
        const ids = Object.keys(state.sessions);
        if (ids.length > maxEntries) {
          ids.sort((a, b) => (state.sessions[a].deletedAt || 0) - (state.sessions[b].deletedAt || 0));
          for (const oldest of ids.slice(0, ids.length - maxEntries)) delete state.sessions[oldest];
        }
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        return state;
      } catch {
        return emptyState();
      }
    }

    function getRecycleState() {
      if (recycleState === null) recycleState = loadRecycleState();
      return recycleState;
    }

    function persistRecycle() {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(getRecycleState()));
      } catch {
        /* the panel still works in memory */
      }
    }

    function notifyRecycle() {
      for (const listener of [...recycleListeners]) {
        try {
          listener();
        } catch {
          /* ignore */
        }
      }
    }

    function subscribeRecycle(listener) {
      recycleListeners.add(listener);
      return () => recycleListeners.delete(listener);
    }

    /**
     * 按当前 maxEntries 裁剪记录（保留最近删除的）。
     * 保存配置、添加记录、面板挂载都走这里，保证「保存即生效」，
     * 不再依赖面板是否已被打开。
     * @returns 是否真的删掉了记录
     */
    function trimToMaxEntries() {
      const state = getRecycleState();
      const maxEntries = getSettings().maxEntries;
      const ids = Object.keys(state.sessions);
      if (ids.length <= maxEntries) return false;
      ids.sort((a, b) => (state.sessions[a].deletedAt || 0) - (state.sessions[b].deletedAt || 0));
      for (const oldest of ids.slice(0, ids.length - maxEntries)) delete state.sessions[oldest];
      persistRecycle();
      return true;
    }

    function isRecycled(id) {
      const state = getRecycleState();
      return sessionIdVariants(id).some((variant) => state.sessions[variant] !== undefined);
    }

    function recycleAdd(id) {
      const state = getRecycleState();
      if (state.sessions[id] !== undefined) return;
      state.sessions[id] = { deletedAt: Date.now() };
      trimToMaxEntries();
      persistRecycle();
      notifyRecycle();
      schedulePaint();
    }

    function recycleRemove(id) {
      const state = getRecycleState();
      if (state.sessions[id] === undefined) return;
      delete state.sessions[id];
      persistRecycle();
      notifyRecycle();
      schedulePaint();
    }

    function purgeOverviewScene(id) {
      try {
        const raw = window.localStorage.getItem(OVERVIEW_SCENE_KEY);
        if (raw === null) return;
        const scene = JSON.parse(raw);
        if (scene === null || typeof scene !== "object" || scene.sessions === null || typeof scene.sessions !== "object") return;
        let changed = false;
        for (const variant of sessionIdVariants(id)) {
          if (!Object.prototype.hasOwnProperty.call(scene.sessions, variant)) continue;
          delete scene.sessions[variant];
          changed = true;
        }
        if (changed) window.localStorage.setItem(OVERVIEW_SCENE_KEY, JSON.stringify(scene));
      } catch {
        /* optional presentation cache */
      }
    }

    function purgeWorkspaceState(id) {
      try {
        const raw = window.localStorage.getItem(WORKSPACE_STATE_KEY);
        if (raw === null) return;
        const state = JSON.parse(raw);
        if (state === null || typeof state !== "object" || state.sessions === null || typeof state.sessions !== "object") return;
        let changed = false;
        for (const variant of sessionIdVariants(id)) {
          if (!Object.prototype.hasOwnProperty.call(state.sessions, variant)) continue;
          delete state.sessions[variant];
          changed = true;
        }
        if (changed) window.localStorage.setItem(WORKSPACE_STATE_KEY, JSON.stringify(state));
      } catch {
        /* the sorting plugin also prunes stale entries */
      }
    }

    // ── Host capability + summary/purge ───────────────────────────────
    let recycleCapability = "";
    let recycleCapabilityPromise = null;

    function newRecycleCapability() {
      const cryptoApi = globalThis.crypto;
      if (cryptoApi?.randomUUID !== undefined) return cryptoApi.randomUUID();
      const bytes = new Uint8Array(24);
      if (cryptoApi?.getRandomValues !== undefined) cryptoApi.getRandomValues(bytes);
      else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
      return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
    }

    async function ensureRecycleCapability(force = false) {
      if (force) {
        recycleCapability = "";
        recycleCapabilityPromise = null;
      }
      if (recycleCapability !== "") return recycleCapability;
      if (recycleCapabilityPromise !== null) return recycleCapabilityPromise;
      const token = newRecycleCapability();
      recycleCapabilityPromise = (async () => {
        const response = await fetch(ROUTE, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "register", token }),
        });
        if (!response.ok) throw new Error("无法初始化回收站安全令牌");
        recycleCapability = token;
        return token;
      })().finally(() => {
        recycleCapabilityPromise = null;
      });
      return recycleCapabilityPromise;
    }

    async function postRecycle(payload) {
      let token = await ensureRecycleCapability();
      let response = await fetch(ROUTE, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-session-recycle-token": token,
        },
        body: JSON.stringify({ ...payload, token }),
      });
      if (response.status === 403) {
        token = await ensureRecycleCapability(true);
        response = await fetch(ROUTE, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-session-recycle-token": token,
          },
          body: JSON.stringify({ ...payload, token }),
        });
      }
      return response;
    }

    async function purgeRecycled(id) {
      let response;
      try {
        response = await postRecycle({ action: "purge", sessionId: id });
      } catch {
        throw new Error("无法连接本机 DSH Host，彻底删除未执行");
      }
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok || payload?.ok !== true) {
        throw new Error(
          response.status === 403
            ? "删除令牌已失效，请刷新客户端窗口后再试"
            : payload?.message ?? `彻底删除失败（HTTP ${response.status}）`,
        );
      }
      purgedSessionIds.add(id);
      purgeWorkspaceState(id);
      purgeOverviewScene(id);
      try {
        window.dispatchEvent(new CustomEvent("dsh-busy-workspace:purged", { detail: { id } }));
      } catch {
        /* the sorting plugin may not be loaded */
      }
      recycleRemove(id);
      schedulePaint();
      return payload;
    }

    // ── Row hiding / pruning ─────────────────────────────────────────
    function pruneRecycle(archived, sessions) {
      if (!getSettings().autoPrune) return;
      if (Date.now() < startupPruneAt) return;
      if (archived.size === 0) return;
      const state = getRecycleState();
      let changed = false;
      for (const id of Object.keys(state.sessions)) {
        if (sessions.get(id) === undefined) continue;
        if (!archived.has(id)) {
          delete state.sessions[id];
          changed = true;
        }
      }
      if (changed) {
        persistRecycle();
        notifyRecycle();
      }
    }

    function paint() {
      if (disposed) return;
      const sessionsService = serviceOf(registerCtx, "sessions");
      const workspacesService = serviceOf(registerCtx, "workspaces");
      const sessionSnapshot = snapshotOf(sessionsService?.list);
      const workspaceSnapshot = snapshotOf(workspacesService?.list);
      const archived = new Set(toArray(workspaceSnapshot?.archivedSessionIds));
      const sessions = sessionSnapshot?.byId ?? {};
      pruneRecycle(archived, new Map(Object.entries(sessions)));
      const state = getRecycleState();
      // 归档集合就绪后才有资格判定「这个会话还在归档里」；未就绪时沿用按记录隐藏。
      const archivedReady = workspaceSnapshot?.phase === "ready";
      for (const row of document.querySelectorAll('[class*="_sessionRow"]')) {
        const id = sessionIdOf(row);
        const recycled = id === null ? false : shouldHideRecycled(id, state.sessions, archived, archivedReady, purgedSessionIds);
        setAttr(row, RECYCLED_ATTR, recycled ? "true" : "false");
      }
      applyOverflowGuard(state.sessions, archived, archivedReady, sessions, workspaceSnapshot);
    }

    /**
     * 判定某个分组的「展开其余 N 个会话」是否已经变成死按钮。
     *
     * DSH 的 watermark 只看分组里的会话条数（`hiddenCount = sessions.length - rows.length`），
     * 完全不知道我们有几行被 `display:none` 藏起来了。于是当一个分组里除已隐藏行之外
     * 没有更多可显示的会话时，这个按钮点了也不会有任何变化（展开后只是把「展开」变成
     * 「收起」）。此时把它藏掉。
     * @param visibleTotal - 分组里当前真正可见（未隐藏、非空白草稿）的会话数
     * @param mountedVisible - 已经挂载在 DOM 且未被隐藏的非空白会话行数
     * @param expanded - 该分组是否已经处于展开态（已展开则保留「收起」）；
     *   展开态由 aria-expanded 与「全部会话已挂载」两个信号共同判定
     * @returns 是否应隐藏这个控制
     */
    function overflowIsDead(visibleTotal, mountedVisible, expanded) {
      if (expanded) return false;
      return visibleTotal <= mountedVisible;
    }

    /**
     * 给每个分组的 overflow 控制打标记：死按钮隐藏，其余恢复显示。
     * 数据取自 DSH 的同一份快照，判定与行隐藏使用同一个 shouldHideRecycled。
     */
    function applyOverflowGuard(records, archived, archivedReady, sessions, workspaceSnapshot) {
      const items = toArray(workspaceSnapshot?.items);
      const sessionIdsOf = new Map();
      for (const workspace of items) sessionIdsOf.set(workspace.workspaceId, toArray(workspace.sessionIds));
      for (const group of document.querySelectorAll('[class*="_groupSection"]')) {
        const overflow = group.querySelector('[data-row-key^="overflow:"]');
        if (overflow === null) continue;
        const header = group.querySelector('[data-row-key^="workspace:"]');
        const key = header === null ? "" : header.getAttribute("data-row-key") ?? "";
        const workspaceId = key.startsWith("workspace:") ? key.slice("workspace:".length) : "";
        const ids = sessionIdsOf.get(workspaceId);
        if (ids === undefined) {
          setAttr(overflow, DEAD_OVERFLOW_ATTR, "false");
          continue;
        }
        // DSH 自己把展开态写在 aria-expanded 上（sessionsExpanded = 全部行已挂载）。
        const expandedAttr = overflow.getAttribute("aria-expanded") === "true";
        const rows = group.querySelectorAll('[class*="_sessionRow"]');
        let visibleTotal = 0;
        let totalSessions = 0;
        for (const id of ids) {
          if (sessions[id]?.blank === true) continue;
          totalSessions += 1;
          if (shouldHideRecycled(id, records, archived, archivedReady, purgedSessionIds)) continue;
          visibleTotal += 1;
        }
        let mountedVisible = 0;
        let mountedTotal = 0;
        for (const row of rows) {
          const id = sessionIdOf(row);
          if (id === null || sessions[id]?.blank === true) continue;
          mountedTotal += 1;
          if (row.getAttribute(RECYCLED_ATTR) === "true") continue;
          mountedVisible += 1;
        }
        // 展开态优先读 aria-expanded；该属性缺失时退化为「分组内所有会话都已挂载」。
        // 此时按钮只可能是「收起」，藏掉会把用户困在展开态；反之 DSH 若没超过
        // 水位就根本不会渲染这个按钮，所以「按钮存在 + 全部已挂载」必然是展开。
        const expanded = expandedAttr || (totalSessions > 0 && mountedTotal >= totalSessions);
        setAttr(overflow, DEAD_OVERFLOW_ATTR, overflowIsDead(visibleTotal, mountedVisible, expanded) ? "true" : "false");
      }
    }

    function schedulePaint() {
      if (disposed || scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(() => {
        scheduled = false;
        paint();
      });
    }

    let registerCtx = null;

    /**
     * 某条会话行是否应被回收站隐藏。
     *
     * 判据是「有回收站记录 **且** 会话仍在归档集合里」：会话被外部取消归档后
     * 必须重新显示，否则关掉 autoPrune 时（记录不会被自动清理）该会话会在侧栏
     * 永久消失，而回收站面板又因为「不再归档」不列它，用户无处可找。
     *
     * 归档集合尚未就绪（phase 未 ready）时退化为「按记录隐藏」，避免应用启动
     * 瞬间把本该隐藏的行闪出来。
     * @param id - 会话 id
     * @param records - 回收站记录表（state.sessions）
     * @param archived - 当前归档集合
     * @param archivedReady - 归档集合是否已就绪
     * @param purged - 已被彻底删除的会话 id 集合
     * @returns 是否隐藏该行
     */
    function shouldHideRecycled(id, records, archived, archivedReady, purged) {
      const variants = sessionIdVariants(id);
      if (variants.some((variant) => purged.has(variant))) return true;
      const recorded = variants.some((variant) => records[variant] !== undefined);
      if (!recorded) return false;
      if (!archivedReady) return true;
      return variants.some((variant) => archived.has(variant));
    }

    // ── 批量删除的选择与结果汇总（纯函数，便于单测）──────────────────
    /**
     * 把勾选集合收敛成「当前列表里真实存在的 id」，按 rows 的展示顺序返回。
     *
     * 勾选之后会话可能被别处还原或彻底删除，直接拿旧集合去删会指向不存在的
     * 条目；统一以当前 rows 为准过滤，重复 id 只保留一次。
     * @param rows - 当前回收站列表（`{ id }` 数组，已按删除时间排序）
     * @param selected - 勾选集合（Set 或数组）
     * @returns 去重且仍在列表中的会话 id 数组，顺序与 rows 一致
     */
    function normalizeSelection(rows, selected) {
      // 用鸭子类型判断 Set（不依赖 instanceof）：跨 realm 时 instanceof 会失效，
      // 用 has() 判型对 Set 与自定义集合都成立。
      const has =
        selected !== null && selected !== undefined && typeof selected.has === "function"
          ? (id) => selected.has(id)
          : (id) => Array.isArray(selected) && selected.includes(id);
      const seen = new Set();
      const out = [];
      for (const row of rows) {
        if (row === null || row === undefined || typeof row.id !== "string") continue;
        if (seen.has(row.id)) continue;
        if (!has(row.id)) continue;
        seen.add(row.id);
        out.push(row.id);
      }
      return out;
    }

    /**
     * 全选框的三态。
     * @param total - 当前列表条数
     * @param selectedCount - 已选条数（应已按 normalizeSelection 收敛）
     * @returns `all` / `partial` / `none`
     */
    function selectAllState(total, selectedCount) {
      if (!(total > 0)) return "none";
      if (!(selectedCount > 0)) return "none";
      return selectedCount >= total ? "all" : "partial";
    }

    /**
     * 批量彻底删除结束后的提示文案。
     * @param succeeded - 成功条数
     * @param failed - 失败清单 `{ title, message }`
     * @param warnings - 成功条目里汇总出的非致命告警（去重后传入）
     * @returns 写入 purgeNotice 的文案；无成功也无失败时返回空串
     */
    /**
     * 把 id 列表切成固定大小的批次。
     *
     * 宿主 summaries 一次最多接受 100 个 id，而回收站记录上限可配到 1000，
     * 不分批会让整批请求被拒、一条摘要都拿不到。
     * @param list - id 数组
     * @param size - 每批最大条数（必须为正整数）
     * @returns 批次数组；输入为空时返回空数组
     */
    function chunkIds(list, size) {
      if (!Array.isArray(list) || list.length === 0) return [];
      const limit = Number.isSafeInteger(size) && size > 0 ? size : 100;
      const chunks = [];
      for (let index = 0; index < list.length; index += limit) {
        chunks.push(list.slice(index, index + limit));
      }
      return chunks;
    }

    /**
     * 把宿主的删除后自检结果写成一句可读的补充说明。
     * @param verified - `{ checked, residual: [{ path, kind }] }`，缺省时返回空串
     * @returns 形如「自检：扫描 12 处，无残留」的说明；无数据时返回空串
     */
    function verifyNote(verified) {
      if (verified === null || verified === undefined || typeof verified !== "object") return "";
      const list = Array.isArray(verified.residual) ? verified.residual.filter((item) => item !== null && item !== undefined) : [];
      const leftovers = list.filter((item) => item.kind !== "reference");
      const references = list.filter((item) => item.kind === "reference");
      const checked = Number(verified.checked) || 0;
      const parts = [
        leftovers.length === 0
          ? `自检：扫描 ${checked} 处，无残留`
          : `自检：扫描 ${checked} 处，发现 ${leftovers.length} 处残留`,
      ];
      if (leftovers.length > 0) {
        const paths = leftovers.map((item) => item.path).filter((value) => typeof value === "string" && value !== "");
        const shown = paths.slice(0, 3).join("；");
        if (shown !== "") parts.push(paths.length > 3 ? `${shown} 等` : shown);
      }
      if (references.length > 0) parts.push(`备份快照中仍有 ${references.length} 处引用，按设计未清理`);
      return parts.join("；");
    }

    function batchPurgeSummary(succeeded, failed, warnings, note = "") {
      const failures = Array.isArray(failed) ? failed.filter((item) => item !== undefined && item !== null) : [];
      const warn = Array.isArray(warnings) ? warnings.filter((text) => typeof text === "string" && text !== "") : [];
      const detail = failures.map((item) => `${item.title} — ${item.message}`).join("；");
      const warnText = warn.length > 0 ? `；部分关联数据未清理：${warn.join("；")}` : "";
      const noteText = typeof note === "string" && note !== "" ? `（${note}）` : "";
      if (failures.length === 0) {
        return `已彻底删除 ${succeeded} 个会话：会话日志、投影缓存、工作区账户/归档、关联定时任务、Synapse 映射和工作区备份引用已清理${warnText}。${noteText}`;
      }
      if (succeeded > 0) {
        return `已删除 ${succeeded} 个；${failures.length} 个失败：${detail}${warnText}${noteText}`;
      }
      return `全部删除失败：${detail}${warnText}${noteText}`;
    }

    // 展开态判定：默认展开时「不在集合里」才是展开，默认折叠时反之。
    // 两个纯函数都放在面板外，便于测试同时覆盖两种默认模式。
    function summaryExpanded(expanded, id, defaultExpanded) {
      return defaultExpanded ? !expanded.has(id) : expanded.has(id);
    }

    // 两态互斥翻转：无论默认展开还是默认折叠，切换成员都能翻转折开状态。
    function toggleMembership(expanded, id) {
      const next = new Set(expanded);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    }

    function RecyclePanel({ ctx }) {
      const [, force] = React.useState(0);
      const [menu, setMenu] = React.useState(null);
      const [confirm, setConfirm] = React.useState(null);
      const [purging, setPurging] = React.useState(false);
      const [purgeError, setPurgeError] = React.useState("");
      const [summaries, setSummaries] = React.useState({});
      const [summaryState, setSummaryState] = React.useState("idle");
      const [expandedSummaries, setExpandedSummaries] = React.useState(() => new Set());
      const [purgeNotice, setPurgeNotice] = React.useState("");
      const [batchMode, setBatchMode] = React.useState(false);
      const [selected, setSelected] = React.useState(() => new Set());
      const [batchProgress, setBatchProgress] = React.useState(0);
      const settings = useSettings();
      const defaultExpanded = settings.summaryCollapsed === false;
      const isExpanded = (id) => summaryExpanded(expandedSummaries, id, defaultExpanded);

      React.useEffect(() => {
        // 面板挂载时兜底再裁一次；正常路径由 register 里的设置订阅在保存时就裁好。
        if (trimToMaxEntries()) notifyRecycle();
      }, [settings.maxEntries]);

      React.useEffect(() => {
        const sessionsService = serviceOf(ctx, "sessions");
        const workspacesService = serviceOf(ctx, "workspaces");
        const stores = [sessionsService?.list, workspacesService?.list].filter(
          (store) => store !== undefined && store !== null && typeof store.subscribe === "function",
        );
        const disposers = [];
        for (const store of stores) {
          try {
            disposers.push(store.subscribe(() => force((value) => value + 1)));
          } catch {
            /* the panel still refreshes on its own actions */
          }
        }
        const off = subscribeRecycle(() => force((value) => value + 1));
        return () => {
          off();
          for (const dispose of disposers) {
            try {
              dispose();
            } catch {
              /* ignore */
            }
          }
        };
      }, [ctx]);

      React.useEffect(() => {
        if (menu === null) return;
        const close = () => setMenu(null);
        const onKey = (event) => {
          if (event.key === "Escape") close();
        };
        document.addEventListener("click", close);
        document.addEventListener("contextmenu", close);
        document.addEventListener("keydown", onKey);
        window.addEventListener("scroll", close, true);
        return () => {
          document.removeEventListener("click", close);
          document.removeEventListener("contextmenu", close);
          document.removeEventListener("keydown", onKey);
          window.removeEventListener("scroll", close, true);
        };
      }, [menu]);

      const sessionsService = serviceOf(ctx, "sessions");
      const workspacesService = serviceOf(ctx, "workspaces");
      const sessionSnapshot = snapshotOf(sessionsService?.list) ?? { byId: {} };
      const workspaceSnapshot = snapshotOf(workspacesService?.list) ?? { items: [], archivedSessionIds: [] };
      const archived = new Set(toArray(workspaceSnapshot.archivedSessionIds));
      const recycle = getRecycleState().sessions;
      const workspaceName = new Map();
      for (const workspace of toArray(workspaceSnapshot.items)) {
        const label = workspace.title || "工作区";
        for (const id of toArray(workspace.sessionIds)) workspaceName.set(id, label);
      }

      const rows = [];
      for (const [id, entry] of Object.entries(recycle)) {
        if (!sessionIdVariants(id).some((variant) => archived.has(variant))) continue;
        const session = sessionSnapshot.byId?.[id] ?? sessionSnapshot.byId?.[sessionIdVariants(id).find((variant) => sessionSnapshot.byId?.[variant] !== undefined)];
        if (session === null || session === undefined || session.blank) continue;
        if (session.origin === "subagent") continue;
        rows.push({
          id,
          title: (session.title || "").trim() || "未命名会话",
          workspace: workspaceName.get(id) || "未分组",
          deletedAt: entry.deletedAt || 0,
          updatedAt: session.updatedAt || 0,
        });
      }
      rows.sort((a, b) => b.deletedAt - a.deletedAt);
      const summaryKey = rows.map((row) => row.id).join("|");

      // 列表被清空后退出批量模式并清空勾选，避免残留状态在下次新增条目时突然出现。
      React.useEffect(() => {
        if (purging || !batchMode || rows.length > 0) return;
        setBatchMode(false);
        setSelected(new Set());
      }, [purging, batchMode, rows.length]);

      // 勾选集合按当前列表收敛：会话被别处还原或彻底删除后，旧 id 不再参与计数与删除。
      const selectedIds = normalizeSelection(rows, selected);
      const allSelected = selectAllState(rows.length, selectedIds.length);

      const exitBatch = () => {
        if (purging) return;
        setBatchMode(false);
        setSelected(new Set());
      };

      const toggleBatchMode = () => {
        if (purging) return;
        if (batchMode) {
          exitBatch();
          return;
        }
        setBatchMode(true);
      };

      const toggleSelected = (id) => {
        if (purging) return;
        setSelected((previous) => toggleMembership(previous, id));
      };

      const toggleSelectAll = () => {
        if (purging) return;
        setSelected(allSelected === "all" ? new Set() : new Set(rows.map((row) => row.id)));
      };

      // 确认框同时服务于右键单条与批量：单条时 ids.length === 1，文案与行为保持原样。
      const confirmIds = confirm === null || confirm === undefined ? [] : confirm.ids;
      const confirmTitles = confirm === null || confirm === undefined ? [] : confirm.titles;
      const confirmIsBatch = confirmIds.length > 1;

      React.useEffect(() => {
        if (rows.length === 0) {
          setSummaries({});
          setSummaryState("idle");
          return;
        }
        let cancelled = false;
        setSummaryState("loading");
        // 宿主一次最多接受 100 个 id（同时把请求体压在 16 KB 以内），而回收站
        // 记录上限可配到 1000，因此必须分批请求再合并；否则超过 100 条时整批
        // 被拒绝，连一条摘要都拿不到。
        const chunks = chunkIds(rows.map((row) => row.id), SUMMARY_CHUNK_SIZE);
        (async () => {
          const merged = {};
          let failed = 0;
          for (const chunk of chunks) {
            if (cancelled) return;
            try {
              const response = await postRecycle({ action: "summaries", sessionIds: chunk });
              const payload = response.ok ? await response.json() : null;
              if (payload?.ok === true && payload.summaries !== undefined) Object.assign(merged, payload.summaries);
              else failed += 1;
            } catch {
              failed += 1;
            }
          }
          if (cancelled) return;
          setSummaries(merged);
          setSummaryState(failed === 0 ? "ready" : failed === chunks.length ? "error" : "partial");
        })();
        return () => {
          cancelled = true;
        };
      }, [summaryKey]);

      const formatWhen = (value) => {
        const ms = Number(value) || 0;
        if (ms === 0) return "";
        try {
          return new Date(ms).toLocaleString("zh-CN", {
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          });
        } catch {
          return "";
        }
      };

      const summaryLine = (label, text, clampLines = 3) =>
        h(
          "div",
          { style: { display: "flex", gap: 6, alignItems: "flex-start" } },
          h("span", { style: summaryLabelStyle }, label),
          h(
            "span",
            {
              style: {
                ...summaryValueStyle,
                display: "-webkit-box",
                WebkitLineClamp: clampLines,
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
              },
            },
            text,
          ),
        );

      const renderSummary = (row) => {
        const summary = summaries[row.id];
        if (summary === undefined || summary === null) {
          const message =
            summaryState === "loading"
              ? "正在读取历史摘要…"
              : summaryState === "error"
                ? "历史摘要读取失败"
                : summaryState === "partial"
                  ? "历史摘要部分读取失败"
                : summaryState === "unavailable"
                  ? "历史摘要暂不可用"
                  : "（没有可用的历史摘要）";
          return h("div", { style: summaryStyle }, h("div", { style: summaryValueStyle }, message));
        }
        const prompts = Array.isArray(summary.prompts)
          ? summary.prompts.filter((prompt) => typeof prompt === "string" && prompt.trim() !== "")
          : [];
        const first = (summary.firstPrompt || prompts[0] || "").trim();
        const rest =
          settings.summaryPrompts > 0
            ? prompts.filter((prompt) => prompt.trim() !== first).slice(-settings.summaryPrompts)
            : [];
        const last = (summary.lastPrompt || "").trim();
        const lastClean = last.replace(/…$/, "").trim();
        const lastIsPrefix = lastClean !== "" && (first.startsWith(lastClean) || lastClean.startsWith(first.slice(0, 50)));
        const responses = Array.isArray(summary.responses)
          ? summary.responses.filter((text) => typeof text === "string" && text.trim() !== "")
          : [];
        const result =
          settings.summaryResponses <= 0
            ? ""
            : responses.length > 0
              ? responses.slice(-settings.summaryResponses).join("　·　")
              : (summary.lastResponse || "").trim();
        const lines = [];
        if (first !== "") lines.push(summaryLine("任务", first, 4));
        if (rest.length > 0) lines.push(summaryLine("过程", rest.join("　·　"), 2));
        if (last !== "" && last !== first && !lastIsPrefix && !rest.includes(last)) lines.push(summaryLine("最近", last, 2));
        if (result !== "") lines.push(summaryLine("结果", result, 4));
        const when = formatWhen(row.updatedAt);
        lines.push(
          h(
            "div",
            { style: { fontSize: 10.5, lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary)" } },
            `共 ${summary.turns || 0} 轮${when === "" ? "" : ` · 最近活动 ${when}`}`,
          ),
        );
        return h("div", { style: summaryStyle }, lines);
      };

      const toggleSummary = (id) => {
        setExpandedSummaries((previous) => toggleMembership(previous, id));
      };

      const summaryPreviewOf = (row) => {
        const summary = summaries[row.id];
        if (summary === undefined || summary === null) {
          return summaryState === "loading"
            ? "正在读取历史摘要…"
            : summaryState === "error"
              ? "历史摘要读取失败"
              : summaryState === "partial"
                ? "历史摘要部分读取失败"
              : summaryState === "unavailable"
                ? "历史摘要暂不可用"
                : "（没有可用的历史摘要）";
        }
        const first = (summary.firstPrompt || (Array.isArray(summary.prompts) ? summary.prompts[0] : "") || "").trim();
        const result = (summary.lastResponse || "").trim();
        return first !== "" ? first : result !== "" ? result : "（没有可用的历史摘要）";
      };

      const summaryToggle = (id) => {
        const expanded = isExpanded(id);
        return h(
          "button",
          {
            type: "button",
            className: "bw-recycle-expand",
            "aria-expanded": expanded ? "true" : "false",
            onClick: (event) => {
              event.preventDefault();
              event.stopPropagation();
              toggleSummary(id);
            },
            style: summaryToggleStyle,
          },
          expanded ? "收起摘要" : "展开摘要",
        );
      };

      const rowStyle = {
        display: "block",
        padding: "10px 12px",
        borderTop: "1px solid var(--dsw-alias-border-l2)",
        cursor: "default",
      };
      const rowHeadStyle = { display: "flex", alignItems: "center", gap: 10, minWidth: 0 };
      const titleStyle = { flex: 1, minWidth: 0, fontSize: 13, fontWeight: 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
      const metaStyle = { fontSize: 11, color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap" };
      const summaryStyle = {
        marginTop: 7,
        padding: "7px 9px",
        border: "1px solid var(--dsw-alias-border-l2)",
        borderRadius: 8,
        background: "color-mix(in srgb, var(--dsw-alias-bg-layer-2, transparent) 55%, transparent)",
        display: "flex",
        flexDirection: "column",
        gap: 4,
      };
      const summaryLabelStyle = {
        flex: "none",
        width: 28,
        fontSize: 10.5,
        lineHeight: "16px",
        color: "var(--dsw-alias-label-tertiary)",
        fontWeight: 600,
      };
      const summaryValueStyle = {
        flex: 1,
        minWidth: 0,
        fontSize: 11.5,
        lineHeight: 1.55,
        color: "var(--dsw-alias-label-secondary)",
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
      };
      const summaryPreviewRowStyle = {
        display: "flex",
        alignItems: "center",
        gap: 6,
        marginTop: 6,
        minWidth: 0,
      };
      const summaryPreviewLabelStyle = {
        flex: "none",
        fontSize: 10.5,
        lineHeight: "16px",
        fontWeight: 600,
        color: "var(--dsw-alias-label-tertiary)",
      };
      const summaryPreviewTextStyle = {
        flex: 1,
        minWidth: 0,
        fontSize: 11.5,
        lineHeight: 1.55,
        color: "var(--dsw-alias-label-secondary)",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
      };
      const summaryToggleStyle = {
        flex: "none",
        border: "1px solid var(--dsw-alias-border-l2)",
        borderRadius: 6,
        background: "transparent",
        color: "var(--dsw-alias-label-secondary)",
        font: "inherit",
        fontSize: 10.5,
        lineHeight: "16px",
        padding: "1px 7px",
        cursor: "pointer",
      };
      const badgeStyle = {
        flex: "none",
        fontSize: 10,
        lineHeight: 1,
        padding: "3px 7px",
        borderRadius: 999,
        color: "var(--dsw-alias-state-idle-primary)",
        background: "color-mix(in srgb, var(--dsw-alias-state-idle-primary) 12%, transparent)",
      };
      const menuItemStyle = {
        display: "block",
        width: "100%",
        border: 0,
        borderRadius: 6,
        background: "transparent",
        color: "inherit",
        font: "inherit",
        fontSize: 12.5,
        textAlign: "left",
        padding: "7px 10px",
        cursor: "pointer",
      };
      const headerRowStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, minWidth: 0 };
      const headerButtonStyle = {
        flex: "none",
        border: "1px solid var(--dsw-alias-border-l2)",
        borderRadius: 6,
        background: "transparent",
        color: "inherit",
        font: "inherit",
        fontSize: 12,
        lineHeight: "18px",
        padding: "4px 12px",
        cursor: "pointer",
      };
      const toolbarStyle = {
        display: "flex",
        alignItems: "center",
        gap: 12,
        marginTop: 12,
        padding: "8px 10px",
        border: "1px solid var(--dsw-alias-border-l2)",
        borderRadius: 8,
        background: "color-mix(in srgb, var(--dsw-alias-bg-layer-2, transparent) 55%, transparent)",
        flexWrap: "wrap",
      };
      const toolbarSelectAllStyle = {
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        fontSize: 12.5,
        cursor: purging ? "default" : "pointer",
      };
      const toolbarCountStyle = { fontSize: 12, color: "var(--dsw-alias-label-secondary)" };
      const toolbarSpacerStyle = { flex: "1 1 auto" };
      const batchDeleteStyle = {
        flex: "none",
        border: 0,
        borderRadius: 6,
        font: "inherit",
        fontSize: 12.5,
        fontWeight: 600,
        padding: "6px 12px",
        cursor: selectedIds.length === 0 || purging ? "default" : "pointer",
        background: "#ef4444",
        color: "#fff",
        opacity: selectedIds.length === 0 || purging ? 0.45 : 1,
      };
      const rowCheckboxStyle = { flex: "none", margin: 0, cursor: purging ? "default" : "pointer" };

      const content =
        rows.length === 0
          ? h(
              "div",
              { style: { marginTop: 20, padding: "28px 0", textAlign: "center", color: "var(--dsw-alias-label-secondary)", fontSize: 12.5 } },
              "回收站是空的。归档会话被删除后会出现在这里。",
            )
          : h(
              "div",
              {
                style: {
                  marginTop: 16,
                  border: "1px solid var(--dsw-alias-border-l2)",
                  borderRadius: 10,
                  overflow: "hidden",
                  background: "var(--dsw-alias-bg-layer-1)",
                },
              },
              rows.map((row) =>
                h(
                  "div",
                  {
                    key: row.id,
                    className: "bw-recycle-row",
                    style: selectedIds.includes(row.id)
                      ? { ...rowStyle, background: "color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 7%, transparent)" }
                      : rowStyle,
                    onContextMenu: (event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      if (purging) return;
                      setMenu({ x: event.clientX, y: event.clientY, id: row.id });
                    },
                    "data-recycle-session": row.id,
                    "aria-label": "右键可还原或彻底删除；此条目不能打开",
                  },
                  h(
                    "div",
                    { style: rowHeadStyle },
                    batchMode
                      ? h("input", {
                          type: "checkbox",
                          checked: selectedIds.includes(row.id),
                          disabled: purging,
                          "aria-label": "选择会话 " + row.title,
                          onClick: (event) => event.stopPropagation(),
                          onChange: () => toggleSelected(row.id),
                          style: rowCheckboxStyle,
                        })
                      : null,
                    h("span", { style: titleStyle }, row.title),
                    h("span", { style: metaStyle }, row.workspace),
                    h("span", { style: badgeStyle }, "已归档"),
                  ),
                  isExpanded(row.id)
                    ? h(
                        "div",
                        null,
                        renderSummary(row),
                        h(
                          "div",
                          { style: { display: "flex", justifyContent: "flex-end", marginTop: 4 } },
                          summaryToggle(row.id),
                        ),
                      )
                    : h(
                        "div",
                        { style: summaryPreviewRowStyle },
                        h("span", { style: summaryPreviewLabelStyle }, "摘要"),
                        h("span", { style: summaryPreviewTextStyle }, summaryPreviewOf(row)),
                        summaryToggle(row.id),
                      ),
                ),
              ),
            );

      return h(
        "div",
        { style: { height: "100%", overflow: "auto", padding: "24px 28px", color: "var(--dsw-alias-label-primary)" } },
        h(
          "div",
          { style: headerRowStyle },
          h("h1", { style: { margin: 0, fontSize: 18, fontWeight: 650 } }, "回收站"),
          rows.length === 0
            ? null
            : h(
                "button",
                {
                  type: "button",
                  disabled: purging,
                  onClick: toggleBatchMode,
                  style: purging ? { ...headerButtonStyle, opacity: 0.45, cursor: "default" } : headerButtonStyle,
                  "aria-pressed": batchMode ? "true" : "false",
                },
                batchMode ? "退出批量管理" : "批量管理",
              ),
        ),
        h(
          "p",
          { style: { margin: "6px 0 0", fontSize: 12, color: "var(--dsw-alias-label-secondary)", lineHeight: 1.6 } },
          "这里存放被“删除会话”移出的归档会话，共 " +
            rows.length +
            " 个。条目不能打开；标题下方是历史对话摘要，右键可还原或彻底删除。还原后仍保持归档状态。",
        ),
        batchMode && rows.length > 0
          ? h(
              "div",
              { style: toolbarStyle, role: "toolbar", "aria-label": "批量管理" },
              h(
                "label",
                { style: toolbarSelectAllStyle },
                h("input", {
                  type: "checkbox",
                  checked: allSelected === "all",
                  disabled: purging,
                  "aria-label": "全选",
                  onChange: toggleSelectAll,
                  ref: (node) => {
                    if (node !== null && node !== undefined) node.indeterminate = allSelected === "partial";
                  },
                }),
                "全选",
              ),
              h("span", { style: toolbarCountStyle }, `已选 ${selectedIds.length} 项`),
              h("span", { style: toolbarSpacerStyle }),
              h(
                "button",
                {
                  type: "button",
                  disabled: selectedIds.length === 0 || purging,
                  onClick: () => {
                    if (purging || selectedIds.length === 0) return;
                    const ids = selectedIds.slice();
                    const titles = ids.map((id) => rows.find((row) => row.id === id)?.title ?? "未命名会话");
                    setPurgeError("");
                    setBatchProgress(0);
                    setConfirm({ ids, titles });
                  },
                  style: batchDeleteStyle,
                },
                selectedIds.length === 0 ? "批量彻底删除" : `批量彻底删除 (${selectedIds.length})`,
              ),
            )
          : null,
        purgeNotice === ""
          ? null
          : h(
              "div",
              {
                role: "status",
                style: {
                  marginTop: 12,
                  padding: "8px 10px",
                  border: "1px solid var(--dsw-alias-border-l2)",
                  borderRadius: 8,
                  background: "color-mix(in srgb, var(--dsw-alias-bg-layer-2, transparent) 55%, transparent)",
                  color: "var(--dsw-alias-label-secondary)",
                  fontSize: 11.5,
                  lineHeight: 1.6,
                },
              },
              purgeNotice,
            ),
        content,
        menu === null
          ? null
          : h(
              "div",
              {
                className: "bw-recycle-menu",
                style: {
                  position: "fixed",
                  zIndex: 1200,
                  left: Math.min(menu.x, Math.max(8, window.innerWidth - 160)),
                  top: Math.min(menu.y, Math.max(8, window.innerHeight - 86)),
                  minWidth: 132,
                  padding: 4,
                  border: "1px solid var(--dsw-alias-border-l2)",
                  borderRadius: 8,
                  background: "var(--dsw-alias-bg-overlay)",
                  boxShadow: "0 8px 24px rgba(0,0,0,.16)",
                },
              },
              h(
                "button",
                {
                  type: "button",
                  onClick: (event) => {
                    event.stopPropagation();
                    recycleRemove(menu.id);
                    setMenu(null);
                  },
                  style: menuItemStyle,
                },
                "还原会话",
              ),
              h(
                "button",
                {
                  type: "button",
                  onClick: (event) => {
                    event.stopPropagation();
                    const row = rows.find((item) => item.id === menu.id);
                    setMenu(null);
                    setPurgeError("");
                    setBatchProgress(0);
                    setConfirm({ ids: [menu.id], titles: [row?.title ?? "未命名会话"] });
                  },
                  style: { ...menuItemStyle, color: "var(--dsw-alias-state-error-primary, #ef4444)" },
                },
                "彻底删除",
              ),
            ),
        confirm === null
          ? null
          : h(
              "div",
              {
                role: "dialog",
                "aria-label": confirmIsBatch ? "批量彻底删除会话" : "彻底删除会话",
                style: {
                  position: "fixed",
                  left: "50%",
                  top: "50%",
                  transform: "translate(-50%, -50%)",
                  zIndex: 1300,
                  width: 380,
                  maxWidth: "90vw",
                  padding: 20,
                  border: "1px solid var(--dsw-alias-border-l2)",
                  borderRadius: 12,
                  background: "var(--dsw-alias-bg-overlay, #fff)",
                  color: "var(--dsw-alias-label-primary)",
                  boxShadow: "0 16px 44px rgba(0, 0, 0, 0.20)",
                },
              },
                h(
                  "h2",
                  { style: { margin: 0, fontSize: 16, fontWeight: 650 } },
                  confirmIsBatch ? `彻底删除 ${confirmIds.length} 个会话？` : "彻底删除会话？",
                ),
                confirmIsBatch
                  ? h(
                      "div",
                      { style: { margin: "10px 0 0" } },
                      h(
                        "p",
                        { style: { margin: 0, fontSize: 12.5, lineHeight: 1.7, color: "var(--dsw-alias-label-secondary)" } },
                        `将永久删除以下 ${confirmIds.length} 个会话的日志和本地记录，无法恢复：`,
                      ),
                      h(
                        "ul",
                        {
                          style: {
                            margin: "6px 0 0",
                            paddingLeft: 18,
                            maxHeight: 160,
                            overflow: "auto",
                            fontSize: 12.5,
                            lineHeight: 1.7,
                            color: "var(--dsw-alias-label-secondary)",
                          },
                        },
                        confirmTitles.slice(0, 5).map((title, index) => h("li", { key: `${index}-${title}` }, title)),
                        confirmTitles.length > 5 ? h("li", { key: "rest" }, `……其余 ${confirmTitles.length - 5} 个`) : null,
                      ),
                    )
                  : h(
                      "p",
                      { style: { margin: "10px 0 0", fontSize: 12.5, lineHeight: 1.7, color: "var(--dsw-alias-label-secondary)" } },
                      `将永久删除「${confirmTitles[0]}」的会话日志和本地记录，无法恢复。`,
                    ),
                purgeError === ""
                  ? null
                  : h(
                      "p",
                      { style: { margin: "8px 0 0", fontSize: 12, lineHeight: 1.6, color: "var(--dsw-alias-state-error-primary, #ef4444)" } },
                      purgeError,
                    ),
                h(
                  "div",
                  { style: { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 } },
                  h(
                    "button",
                    {
                      type: "button",
                      disabled: purging,
                      onClick: () => setConfirm(null),
                      style: {
                        border: "1px solid var(--dsw-alias-border-l2)",
                        borderRadius: 7,
                        background: "transparent",
                        color: "inherit",
                        font: "inherit",
                        fontSize: 12.5,
                        padding: "7px 14px",
                        cursor: purging ? "default" : "pointer",
                      },
                    },
                    "取消",
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      disabled: purging,
                      onClick: async () => {
                        if (purging) return;
                        setPurging(true);
                        setPurgeError("");
                        if (!confirmIsBatch) {
                          // 单条：保持原有行为——失败时留在对话框并显示错误。
                          try {
                            const payload = await purgeRecycled(confirmIds[0]);
                            const warnings = Array.isArray(payload?.warnings) ? payload.warnings : [];
                            const note = verifyNote(payload?.verified);
                            setPurgeNotice(
                              (warnings.length > 0
                                ? `已彻底删除，但有部分关联数据未清理：${warnings.join("；")}`
                                : "已彻底删除：会话日志、投影缓存、工作区账户/归档、关联定时任务、Synapse 映射和工作区备份引用已清理。") +
                                (note === "" ? "" : `（${note}）`),
                            );
                            setConfirm(null);
                          } catch (error) {
                            setPurgeError(error instanceof Error ? error.message : "彻底删除失败");
                          } finally {
                            setPurging(false);
                          }
                          return;
                        }
                        // 批量：先快照，逐条执行；失败不中断，结束后统一汇总。
                        const ids = confirmIds.slice();
                        const titles = confirmTitles.slice();
                        const failed = [];
                        const warnings = [];
                        const verify = { checked: 0, residual: [] };
                        let sawVerify = false;
                        let succeeded = 0;
                        try {
                          for (let index = 0; index < ids.length; index += 1) {
                            setBatchProgress(index + 1);
                            try {
                              const payload = await purgeRecycled(ids[index]);
                              succeeded += 1;
                              for (const warning of Array.isArray(payload?.warnings) ? payload.warnings : []) {
                                if (typeof warning === "string" && warning !== "" && !warnings.includes(warning)) warnings.push(warning);
                              }
                              if (payload?.verified !== null && payload?.verified !== undefined) {
                                sawVerify = true;
                                verify.checked += Number(payload.verified.checked) || 0;
                                if (Array.isArray(payload.verified.residual)) verify.residual.push(...payload.verified.residual);
                              }
                              setSelected((previous) => {
                                const next = new Set(previous);
                                next.delete(ids[index]);
                                return next;
                              });
                            } catch (error) {
                              failed.push({
                                title: titles[index] ?? "未命名会话",
                                message: error instanceof Error ? error.message : "彻底删除失败",
                              });
                            }
                          }
                          setPurgeNotice(batchPurgeSummary(succeeded, failed, warnings, sawVerify ? verifyNote(verify) : ""));
                          setConfirm(null);
                        } finally {
                          setPurging(false);
                          setBatchProgress(0);
                        }
                      },
                      style: {
                        border: 0,
                        borderRadius: 7,
                        background: "#ef4444",
                        color: "#fff",
                        font: "inherit",
                        fontSize: 12.5,
                        fontWeight: 600,
                        padding: "7px 14px",
                        cursor: purging ? "default" : "pointer",
                        opacity: purging ? 0.7 : 1,
                      },
                    },
                    purging
                      ? confirmIsBatch
                        ? `删除中 ${batchProgress}/${confirmIds.length}…`
                        : "删除中…"
                      : "确认删除",
                  ),
                ),
              ),
      );
    }


    const CONFIG_STYLE = {
      wrap: { display: "flex", flexDirection: "column", gap: 0, padding: "2px 0 8px" },
      title: { fontSize: 13, fontWeight: 600, margin: "0 0 4px" },
      section: {
        fontSize: 11.5,
        fontWeight: 650,
        color: "var(--dsw-alias-label-secondary)",
        margin: "12px 0 2px",
      },
      note: { fontSize: 11.5, lineHeight: 1.6, color: "var(--dsw-alias-label-secondary)", margin: "0 0 8px" },
      row: {
        display: "flex",
        alignItems: "center",
        gap: 10,
        minHeight: 30,
        padding: "6px 0",
        borderTop: "1px solid var(--dsw-alias-border-l2)",
      },
      label: { flex: "1 1 auto", minWidth: 0, fontSize: 12.5 },
      hint: { fontSize: 11, color: "var(--dsw-alias-label-secondary)", marginInlineStart: 6 },
      input: {
        width: 78,
        padding: "3px 6px",
        borderRadius: 5,
        border: "1px solid var(--dsw-alias-border-l2)",
        background: "var(--dsw-alias-bg-layer-2)",
        color: "inherit",
        font: "inherit",
      },
      actions: { display: "flex", alignItems: "center", gap: 8, paddingTop: 10, flexWrap: "wrap" },
      button: {
        outline: "none",
        padding: "6px 12px",
        borderRadius: 6,
        border: "1px solid rgba(127,127,127,0.35)",
        background: "transparent",
        color: "inherit",
        font: "inherit",
        cursor: "pointer",
      },
      buttonPrimary: {
        borderColor: "rgba(47,107,255,0.9)",
        background: "rgba(47,107,255,0.92)",
        color: "#ffffff",
        fontWeight: 600,
      },
      buttonDisabled: { opacity: 0.45, cursor: "default" },
      statusText: { fontSize: 11, opacity: 0.6 },
    };

    function ConfigPage({ view }) {
      const saved = getSettings();
      const [draft, setDraft] = React.useState(() => ({ ...saved }));
      const [justSaved, setJustSaved] = React.useState(false);

      if (view === "summary") {
        const current = getSettings();
        return h(
          "span",
          null,
          `${current.summaryCollapsed ? "摘要折叠" : "摘要展开"} · 最多保留 ${current.maxEntries} 条`,
        );
      }

      const update = (key, value) => {
        setJustSaved(false);
        setDraft((previous) => ({ ...previous, [key]: value }));
      };

      const dirty = Object.keys(DEFAULT_SETTINGS).some((key) => draft[key] !== saved[key]);

      const save = () => {
        if (!dirty) return;
        const next = saveSettings(draft);
        setDraft({ ...next });
        setJustSaved(true);
      };

      const reset = () => {
        setJustSaved(false);
        setDraft({ ...DEFAULT_SETTINGS });
      };

      const checkbox = (key, label, hint) =>
        h(
          "label",
          { style: CONFIG_STYLE.row },
          h("input", {
            type: "checkbox",
            checked: draft[key] === true,
            onChange: (event) => update(key, event.target.checked),
          }),
          h("span", { style: CONFIG_STYLE.label }, label),
          hint === undefined ? null : h("span", { style: CONFIG_STYLE.hint }, hint),
        );

      const number = (key, label, suffix, hint) =>
        h(
          "label",
          { style: CONFIG_STYLE.row },
          h("span", { style: CONFIG_STYLE.label }, label),
          hint === undefined ? null : h("span", { style: CONFIG_STYLE.hint }, hint),
          h("input", {
            type: "number",
            min: NUMERIC_LIMITS[key].min,
            max: NUMERIC_LIMITS[key].max,
            step: 1,
            value: String(draft[key]),
            onChange: (event) => update(key, Number(event.target.value)),
            style: CONFIG_STYLE.input,
          }),
          h("span", { style: CONFIG_STYLE.hint }, suffix),
        );

      const section = (title) => h("div", { style: CONFIG_STYLE.section }, title);

      return h(
        "div",
        { style: CONFIG_STYLE.wrap },
        h("h3", { style: CONFIG_STYLE.title }, "fans会话回收站清理"),
        h(
          "p",
          { style: CONFIG_STYLE.note },
          "管理归档回收站的历史摘要展开方式、保留条数和启动清理。彻底删除的确认、还原后仍归档、回收站条目不可点击等安全行为固定生效，不提供关闭开关。配置只保存在本机，且只出现在这个插件详情页。",
        ),
        section("摘要"),
        checkbox("summaryCollapsed", "摘要默认折叠为一行", "关闭后默认展开完整摘要"),
        number("summaryPrompts", "过程请求显示条数", "条", "0–5，0 表示不显示过程请求"),
        number("summaryResponses", "助手回复摘要条数", "条", "0–3，0 表示不显示回复摘要"),
        section("回收站维护"),
        number("maxEntries", "回收站最多保留记录", "条", "10–1000；超过后淘汰最早删除的记录"),
        checkbox("autoPrune", "启动时清理失效记录", "会话已取消归档时自动移除"),
        section("固定安全行为"),
        h(
          "div",
          { style: { ...CONFIG_STYLE.note, margin: "4px 0 0" } },
          "只有归档会话可以删除；还原后仍保持归档；回收站条目不可点击打开；彻底删除始终二次确认，并清理全部已知关联数据。",
        ),
        h(
          "div",
          { style: CONFIG_STYLE.actions },
          h(
            "button",
            {
              type: "button",
              onClick: save,
              disabled: !dirty,
              style: dirty ? { ...CONFIG_STYLE.button, ...CONFIG_STYLE.buttonPrimary } : { ...CONFIG_STYLE.button, ...CONFIG_STYLE.buttonDisabled },
            },
            "保存配置",
          ),
          h("button", { type: "button", style: CONFIG_STYLE.button, onClick: reset }, "恢复默认"),
          h(
            "span",
            { style: CONFIG_STYLE.statusText },
            dirty ? "有未保存的修改" : justSaved ? "已保存并生效" : "与已保存的设置一致",
          ),
        ),
        h("p", { style: CONFIG_STYLE.note }, "「恢复默认」只把表单改回默认值，仍需点「保存配置」才会生效。"),
      );
    }


    function RecycleIcon({ size = 16 }) {
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
        h("path", {
          d: "M3 4.5h10M6.2 4.5V3.4c0-.5.4-.9.9-.9h1.8c.5 0 .9.4.9.9v1.1M4.4 4.5l.5 8.1c0 .5.4.9.9.9h4.4c.5 0 .9-.4.9-.9l.5-8.1M6.6 7v4M9.4 7v4",
          stroke: "currentColor",
          strokeWidth: 1.3,
          strokeLinecap: "round",
          strokeLinejoin: "round",
        }),
      );
    }

    function register(ctx) {
      registerCtx = ctx;
      disposed = false;
      startupPruneAt = Date.now() + 30000;
      const disposeStyle = insertStyle();
      const slots = serviceOf(ctx, "slots");
      if (slots !== undefined && slots !== null && typeof slots.inject === "function") {
        ctx.effect(
          () =>
            slots.inject("plugins.bundle.config", () =>
              slots.register(
                { name: "plugins.bundle.config", key: BUNDLE_NAME },
                ConfigPage,
              ),
            ),
          "session-recycle: bundle config page",
        );
        ctx.effect(
          () =>
            slots.inject("sidebar.panellist", () =>
              slots.register(
                { name: "sidebar.panellist", id: "session-recycle", order: 27, label: () => "回收站" },
                RecycleIcon,
              ),
            ),
          "session-recycle: sidebar entry",
        );
        ctx.effect(
          () =>
            slots.inject("main", () =>
              slots.register(
                { name: "main", key: "session-recycle", inject: () => ({ ctx }) },
                RecyclePanel,
              ),
            ),
          "session-recycle: page",
        );
      }

      const contextMenus = serviceOf(ctx, "contextMenus");
      const workspacesService = serviceOf(ctx, "workspaces");
      if (contextMenus !== undefined && contextMenus !== null && workspacesService !== undefined && workspacesService !== null) {
        ctx.effect(
          () =>
            contextMenus.register({
              id: "session-recycle.delete",
              target: "session",
              order: 700,
              observe: () => [workspacesService.list],
              resolve: ({ sessionId }) => {
                const snapshot = workspacesService.list.getSnapshot();
                const variants = sessionIdVariants(sessionId);
                if (!toArray(snapshot?.archivedSessionIds).some((id) => variants.includes(id))) return [];
                if (isRecycled(sessionId)) return [];
                return [
                  {
                    id: "recycle",
                    label: "删除会话",
                    icon: { key: "workspace.delete" },
                    afterContent: true,
                    run: () => recycleAdd(sessionId),
                  },
                ];
              },
            }),
          "session-recycle: archived-session menu",
        );
      }

      observer = new MutationObserver(schedulePaint);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-row-key"] });
      tick = window.setInterval(schedulePaint, 1500);
      window.addEventListener("focus", schedulePaint);
      const off = subscribeRecycle(schedulePaint);
      // 配置保存后立即按新 maxEntries 裁剪：回收站面板此刻通常没有挂载
      // （用户在插件详情页点保存），所以不能只靠面板 effect。
      const offSettings = subscribeSettings(() => {
        if (trimToMaxEntries()) {
          notifyRecycle();
          schedulePaint();
        }
      });
      schedulePaint();

      ctx.effect(
        () => () => {
          disposed = true;
          registerCtx = null;
          if (observer !== null) observer.disconnect();
          if (tick !== null) window.clearInterval(tick);
          window.removeEventListener("focus", schedulePaint);
          off();
          offSettings();
          disposeStyle();
          for (const row of document.querySelectorAll(`[${RECYCLED_ATTR}]`)) dropAttr(row, RECYCLED_ATTR);
          for (const row of document.querySelectorAll(`[${DEAD_OVERFLOW_ATTR}]`)) dropAttr(row, DEAD_OVERFLOW_ATTR);
        },
        "session-recycle: dispose",
      );
    }

    exports.name = name;
    exports.inject = inject;
    exports.apply = register;
    exports.__test = {
      RecyclePanel,
      RecycleIcon,
      ConfigPage,
      loadRecycleState,
      getRecycleState,
      recycleAdd,
      recycleRemove,
      trimToMaxEntries,
      shouldHideRecycled,
      normalizeSelection,
      selectAllState,
      batchPurgeSummary,
      verifyNote,
      chunkIds,
      overflowIsDead,
      applyOverflowGuard,
      isRecycled,
      purgeOverviewScene,
      purgeWorkspaceState,
      mergeSettings,
      getSettings,
      saveSettings,
      resetSettings,
      summaryExpanded,
      toggleMembership,
    };
    return exports;
  },
});
