# Changelog

## [1.0.17] — 2026-12-25

Fixes the client half not registering on DSH 0.3.0 (the sidebar entry and the
context-menu action disappeared).

- `lib/client.js` registered its module factory under
  `dsh-fans-session-recycle/client`. DSH 0.2.x normalised that with
  `stripClientSuffix()` before storing it; DSH 0.3.0's module loader looks the
  factory up by boot row id (the bare package name) and no longer normalises, so
  the loader reported `loaded without registering "dsh-fans-session-recycle" via
  __ModuleLoader__.load` and the whole client half never ran.
- The registration id is now the bare package name. DSH 0.2.x's
  `stripClientSuffix()` leaves a bare id unchanged, so both hosts register the
  same factory.
- `test/run.mjs` captures the registration id and asserts it equals the package
  name (and has no `/client` suffix), so the legacy form cannot come back.
- Version 1.0.17.

## [1.0.16] — 2026-12-24

Fixes the 1.0.15 dual-version support actually taking effect on DSH 0.3.0-rc.5;
manifest-only, `lib/` is untouched.

- 1.0.15 widened the wrong field: `dsh.engines.dsh` is a custom location that
  DSH's compatibility check never reads. The check reads the **top-level
  `engines.dsh`** first (deciding alone) and falls back to
  `peerDependencies["@deepseek-ai/dsh"]` when absent — and this plugin carried a
  legacy peer entry frozen at `<0.3.0-0`. On 0.2.2-rc.5 the peer range still
  satisfied, masking the issue; on 0.3.0-rc.5 (a newer release than the rc.2 the
  1.0.15 research targeted) it rejected the bundle, so the plugin was skipped
  entirely.
- Top-level `engines.dsh` now exists with the full range (0.1.5-rc.1 through
  0.3.x, `<0.4.0-0`), so it decides alone on both hosts;
  `peerDependencies["@deepseek-ai/dsh"]` is synced to the same range so the
  fallback path also admits 0.3.x, and `dsh.engines.dsh` stays in sync.
- Verified against the identical 0.2.2-rc.5 / 0.3.0-rc.5 checker logic from the
  official sources: 0.2.2-rc.5, 0.3.0-rc.2 and 0.3.0-rc.5 all evaluate
  compatible.
- `test/run.mjs` adds manifest-contract assertions: top-level `engines.dsh`
  must exist and admit 0.3.x, and must equal both the peer entry and
  `dsh.engines.dsh`, so the three ranges cannot drift again.
- Version 1.0.16.

## [1.0.15] — 2026-12-15

Dual-version compatibility with DSH 0.2.2-rc.5 and 0.3.0-rc.2; no behaviour
change on 0.2.x.

- `engines.dsh` now also admits `>=0.3.0-alpha.1 <0.4.0-0`. Without it, the
  0.3.0 profile preflight skipped the whole bundle, so the sidebar entry, the
  context-menu action, the config page and the Host route all disappeared.
- The recycle route declares `auth: "anonymous"`. DSH 0.3.0 made `WebRoute.auth`
  default to `required` (a DSH session credential), which the plain client
  `fetch` does not carry; the route already gates every request with its own
  per-launch random capability token inside `handle()`, so opting out restores
  the exact 0.2.x security model. 0.2.x never reads the field.
- The projection temp-file scan (`.<id>.tmp`) and the residual self-check are
  unaffected by 0.3.0's rename to `.<uuid>.tmp`: the id-scoped lookup naturally
  finds nothing on 0.3.0, so the cleanup skips it instead of ever touching
  another session's leftovers. Documented in code.
- Both READMEs state the dual-version support; `test/route.mjs` asserts the
  route keeps `auth: "anonymous"` so the opt-out cannot regress.
- Version 1.0.15.

## [1.0.14] — 2026-12-02

Test-only and documentation change; `lib/` is byte-identical to 1.0.13, so no
client restart is needed to pick it up.

- Added `test/route.mjs`: drives the real Host route with captured
  request/response objects and asserts the whole contract — non-POST → 405,
  unregistered token → 403, malformed token → 400, oversized body → 413,
  non-JSON body → 400, summaries → 200 with the expected content, more than 100
  ids → 400, purge of an unarchived Session → 409, and a successful purge that
  really removes the session directory and projection, scrubs the Synapse
  reference and reports an empty `verified.residual`.
- Both READMEs list the new command in their verification block.

## [1.0.13] — 2026-12-02

Defensive hardening of the boundary with DSH services; no behaviour change while
the services return the documented shapes.

- `archivedSessionIds`, workspace `items` and `sessionIds` are now normalised with
  the existing `toArray` helper before use. Previously `new Set(snapshot
  .archivedSessionIds)` (and a `for...of` over `sessionIds`) assumed a real array,
  so a non-iterable shape would have thrown inside `paint()` every 1.5 s and
  stopped all row hiding until the page was reloaded.
- The context-menu `resolve` path uses the same normalisation, so a malformed
  snapshot cannot break the workspace context menu.
- Added a DOM-contract case asserting `applyOverflowGuard` does not throw on a
  snapshot whose `items` / `archivedSessionIds` are not arrays.

## [1.0.12] — 2026-12-02

- Fixed a latent bug that broke the whole panel: the summary request sent every
  recycle record in one call, but the Host accepts at most 100 ids per request
  (and caps the body at 16 KB). With the default `maxEntries` of 200, a bin
  holding more than 100 records had its request rejected outright, so **not a
  single summary** rendered. The request is now split into batches of 100 and the
  results merged (`chunkIds`), with a new `partial` state when only some batches
  fail.
- Hardened the dead-overflow guard: the expanded state no longer depends solely on
  DSH's `aria-expanded`. A group whose every Session is already mounted can only
  be expanded (otherwise DSH would not render the control at all), so the
  collapse control is kept — that prevents trapping a user in the expanded state
  if DSH ever stops emitting the attribute.
- Tests: chunk-size assertions (250 ids → 3 batches, no chunk over the limit,
  invalid size falls back safely) plus two new DOM scenarios covering a missing
  `aria-expanded` while expanded and while collapsed.

## [1.0.11] — 2026-12-02

Hardening pass after the 1.0.10 revert; no user-visible behaviour change.

- `purgeSession` now resolves the id spelling the registry actually holds
  (`session-<uuid>` vs bare uuid) and passes **that** to `detachSession` /
  `unarchiveSession`. Before, the two were matched exactly, so a mismatch would
  have thrown NOT_ARCHIVED or, worse, silently no-oped the detach and left the
  Session listed in its workspace after its files were gone. The owning-workspace
  lookup now accepts either spelling too.
- Added an end-to-end purge regression test (`test/host.mjs`): files removed,
  workspace detached, archive membership cleared, self-check clean, a missing
  schedule service surfaced as a warning, non-archived ids refused, and the
  bare-uuid registry spelling handled. `purgeSession` is exported for that test.
- Success summaries now say 「工作区备份引用」 instead of 「备份引用」, since the
  migration snapshots under `backup/` are deliberately reported but not rewritten.
- The self-check report no longer appears twice: the Host stopped pushing a
  「自检发现 N 处残留」 warning (the structured `verified` field already carries
  it), and the UI now lists up to three residual paths so the message is
  actionable instead of just a count.
- Fixed a stale code comment that still claimed the projection temp files are
  moved to the Recycle Bin.

## [1.0.10] — 2026-12-02

- **Permanent delete is permanent again.** Files are removed with `fs.rm`
  (Shift+Delete semantics) instead of being moved to the Windows Recycle Bin.
  Rationale: the archive → delete-session → permanent-delete chain is already the
  safety net, and a file restored from the OS trash can never be re-attached —
  DSH's session list only trusts `workspace.json`, so restoring produced an
  orphan nobody could reach. The `SendToRecycleBin` helper, its PowerShell
  invocation and the `spawnSync` import are gone.
- Kept the two real fixes from 1.0.9: `sessionNames()` now yields the bare UUID
  spelling too (a Session stored as `sessions/<bucket>/<uuid>/` used to be
  silently skipped), and the projection temp files `.<id>.tmp` are deleted with
  the Session.
- Kept the post-delete self-check (`residualReport`): after each purge the UI
  still reports 「自检：扫描 N 处，无残留」 or lists the remaining paths.
- The confirmation dialog and both success summaries say 「无法恢复」 again;
  `test/host.mjs` now also asserts that `fs.rm` is used and `SendToRecycleBin`
  can never come back.
- Version 1.0.10.

## [1.0.9] — 2026-12-02

- **Permanent delete no longer unlinks files.** Session-owned files (log
  directory, projection cache, projection temp) are moved to the **Windows
  Recycle Bin** through `Microsoft.VisualBasic.FileIO.FileSystem` with
  `SendToRecycleBin`, so a mistake can be restored. If the Recycle Bin is not
  available (non-Windows, PowerShell failure) the purge **aborts and deletes
  nothing** instead of falling back to `fs.rm`.
- Fixed a real omission: `sessionNames("session-<uuid>")` deduplicated to a
  single name, so a Session stored as `sessions/<bucket>/<uuid>/` (bare UUID)
  was never found. It now always yields the bare and prefixed spellings, which
  fixes both `findSessionPaths` and `findProjectionPath`.
- Added `findProjectionTemps`: DSH's atomic-write leftovers `.<id>.tmp` can still
  contain a full projection, so they are moved to the Recycle Bin too.
- Added a post-delete self-check (`residualReport`): after each purge the Host
  rescans session directories, projection cache + temps, the Synapse file and the
  workspace backups, and returns `verified: { checked, residual }`. Remaining
  traces become a warning with their exact paths; `backup/session-migrate-*`
  snapshots are reported as references and deliberately left alone.
- The UI now appends the self-check to both the single and the batch summary
  (`自检：扫描 N 处，无残留`), and the confirmation dialog states that files go to
  the Recycle Bin instead of “cannot be recovered”.
- Added `test/host.mjs` covering both id spellings, the temp file and the
  self-check; README (zh/en) documents the Recycle Bin behaviour and the limits.

## [1.0.8] — 2026-12-02

- Added batch permanent delete to the Recycle Bin. **批量管理** turns the list
  into a selection list (a checkbox per row plus a toolbar with tri-state 全选
  and **批量彻底删除 (N)**); the confirmation dialog lists the titles that will
  be deleted (first five, then 「其余 N 个」).
- Deletion reuses the existing single-session host route, executed sequentially
  on the client, so the token handshake, archive check and `EBUSY` handling stay
  exactly as before. A failure no longer aborts the run: the summary reads
  「已删除 X 个；Y 个失败：标题 — 原因」 and failed rows stay selected for a retry.
- The selection is re-derived from the live list on every render
  (`normalizeSelection`), so Sessions restored or purged elsewhere drop out
  instead of targeting a stale id; duplicate ids collapse.
- While a run is in flight the checkboxes, right-click menu and buttons are
  disabled; when the list becomes empty the mode exits and the selection clears.
- The single-session right-click flow is untouched (same dialog wording, same
  failure behaviour: the dialog stays open and shows the error).
- New pure helpers `normalizeSelection`, `selectAllState`, `batchPurgeSummary`
  with unit tests, plus an assertion that the batch controls stay hidden outside
  the mode.

## [1.0.7] — 2026-11-23

- Fixed a dead 「展开其余 N 个会话」 control. DSH derives that button from the
  group's Session count (`hiddenCount = sessions.length - rows.length`) and knows
  nothing about the rows this plugin hides with `display: none`, so a workspace
  whose Sessions were all in the Recycle Bin still showed the button; clicking it
  only flipped the label to 收起 while nothing appeared. `paint()` now marks each
  group's overflow control and hides it when no visible row is left to reveal
  (`visibleTotal <= mountedVisible`), keeps it whenever expanding would actually
  show one, and always keeps the collapse control once the group is expanded
  (read from DSH's own `aria-expanded`).
- Added `overflowIsDead()` plus four DOM-contract cases (all recycled, only the
  unmounted remainder recycled, a revealable row, expanded group).

## [1.0.6] — 2026-11-23

- Fixed a Session disappearing from both the workspace and the Recycle Bin: a
  row was hidden purely because a recycle record existed, so unarchiving a
  Session outside the plugin left it invisible once `autoPrune` was off (the
  record then survives, while the Recycle Bin only lists archived Sessions).
  Hiding now requires the Session to still be archived; the record itself is
  untouched and is pruned only when autoPrune is on. Before the workspace
  snapshot reports `phase: ready` the old record-only rule is kept, so a restart
  cannot flash recycled rows.
- Corrected stale plugin names in both READMEs: the neighbour is now
  `dsh-fans-session-monitor` (the former `dsh-plugin-busy-workspace`), and the
  response-excerpt item documents the configurable 0–3 instead of a fixed 3.

## [1.0.5] — 2026-11-23

- Fixed the plugin detail page showing **插件声明的详细介绍文件无效**: after the
  README rename (`README.zh.md` → `README.md` plus a new `README.en.md`), the
  Chinese locale still declared `meta.detail: README.zh.md`, so the Host could
  not resolve the document and the page fell back to the error card. It now
  points at `README.md`, and the English locale points at `README.en.md`.

## [1.0.4] — 2026-11-23

- Fixed the dead upper bound of `summaryPrompts`: the Host returns at most six
  prompts and the first one already renders as the 任务 line, so setting 6
  behaved exactly like 5. The maximum is now 5 (default 5) and the config hint
  reads 0–5; an already-stored 6 is clamped to 5 with no visible change.
- Fixed the `autoPrune` hint over-promising: the checkbox said records are
  removed when a session is unarchived **or missing**, but the implementation
  deliberately keeps records whose session is absent (the guard that prevents
  wiping everything before the session list finishes loading). The hint now
  reads 会话已取消归档时自动移除.
- Verified the remaining options end to end: `summaryCollapsed`,
  `summaryResponses` (0–3) and `maxEntries` (10–1000) all take effect
  immediately; the panel re-renders from the shared settings store without a
  refetch or restart.
- `maxEntries` now trims at the moment the setting is saved instead of only
  when the recycle panel is next mounted: the plugin subscribes to the settings
  store on load, so lowering the limit shrinks the stored records while the
  user is still on the plugin detail page (raising it never deletes anything).

## [1.0.2] — 2026-11-10

- Renamed the package to `dsh-fans-session-recycle`; the client bundle
  registration id and the config-page key follow the new name. The
  `localStorage` keys and the host route keep their original names, so existing
  settings and recycle records carry over.
- Installed from a packed tarball (`file:`) instead of a link to the source
  directory.
- Fixed the recycle-bin **展开摘要 / 收起摘要** button doing nothing when the
  default-collapsed setting is active. The toggle deleted the row from the
  expanded set instead of adding it, so the panel never re-rendered in the
  expanded state. The toggle now flips membership unconditionally, which works
  in both default modes; a regression test covers both.
- No configuration or storage-key changes; existing settings and recycle
  records are untouched.

---

## [1.0.1] — 2026-11-09

- Aligned the config page buttons with the fans family: 保存配置 now uses the blue solid primary style, 恢复默认 uses the transparent grey-outline style.
- 保存配置 is disabled (greyed out) until the draft differs from the saved settings, with tri-state status text (有未保存的修改 / 已保存并生效 / 与已保存的设置一致).
- 恢复默认 now only resets the form; changes take effect only after 保存配置.
---

## [1.0.0] — 2026-11-07

- Split the cleanup/recycle half out of `dsh-plugin-busy-workspace`.
- Archived Sessions get **Delete session** below **Unarchive**, with the shipped
  trash icon.
- Sidebar **Recycle Bin**: non-clickable entries, collapsible history
  summaries, restore, and permanent delete.
- Permanent delete uses a centered floating confirmation card without a
  backdrop.
- The Host route is protected by a client-registered capability token; no index
  injection is required (important for Electron's `file://` renderer).
- Permanent delete clears the session log, projection cache, Workspace
  accounting/archive, schedules targeting the Session, Synapse mappings,
  workspace backup references, the sorting plugin's sticky state, and Session
  Overview's scene entry.
- Migrates the old `dsh-plugin-busy-workspace:recycle:v1` record to
  `dsh-plugin-session-recycle:state:v1`.
- Added detail-page options: collapsed-by-default summaries, process/response
  counts, recycle-bin entry cap, and startup pruning. Permanent-delete cleanup
  remains fixed to the full known scope.
