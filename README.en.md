**English** | [简体中文](./README.md)

# fans Session Recycle Bin

Adds a complete **Delete session → recycle bin → restore / permanently delete**
flow for archived Sessions in the DSH sidebar.

> **DSH version compatibility**: works on both DSH **0.2.2-rc.5 and 0.3.0-rc.2**
> (0.2.1+ and 0.3.0-alpha onwards). Since 0.3.0, local routes default to
> requiring DSH session credentials; this plugin's route explicitly opts out and
> keeps its own random-token gate, so behaviour is identical on both versions.
> 0.3.0 renamed the projection atomic-write temp files so they no longer carry a
> session id; the temp-file cleanup during a permanent delete then finds nothing
> on 0.3.0 and never deletes another session's leftovers.

## Delete session

- Only archived Sessions show **Delete session** in the context menu.
- The action is registered through `ctx.contextMenus` at order 700, below
  **Unarchive**, with the shipped trash icon `workspace.delete`.
- Deleting changes no data: the original row is hidden and the id is stored in
  `dsh-plugin-session-recycle:state:v1`, surviving a DSH restart.

## Recycle Bin

A first-class sidebar entry lists the moved archived Sessions.

- Entries cannot be opened by click or double-click.
- The summary is folded to one line by default; **Expand summary** shows the
  full first task, process prompts, the most recent prompt, the latest N
  assistant response excerpts (default 3, configurable 0–3), and the
  turn/last-activity footer.
- Summaries come from the Host session projection cache through a
  token-protected local route.
- Hiding only applies to Sessions that are **still archived**: unarchiving one
  in DSH brings its row straight back to the original workspace, even when
  autoPrune is off and the record survives — it can never end up invisible in
  both the workspace and the Recycle Bin.
- When **every** Session of a workspace sits in the Recycle Bin, DSH still draws
  「展开其余 N 个会话」 from `session count − watermark`. The plugin hides that
  dead control (clicking it changed nothing but the label); it is kept whenever a
  revealable row exists, and the collapse control always stays once expanded.

### Batch permanent delete

Deleting many Sessions no longer needs one right-click each:

1. Press **批量管理** (top right) — a checkbox appears on every row and a toolbar
   appears above the list (**退出批量管理** leaves the mode at any time);
2. Tick the Sessions, or use the toolbar's **全选** (tri-state: all / partial /
   none);
3. Press **批量彻底删除 (N)** — the confirmation dialog lists the titles that will
   be deleted (first five plus 「其余 N 个」 when there are more);
4. After confirming, the rows are purged one by one and **a failure never stops
   the rest**: the run ends with 「已删除 X 个；Y 个失败：title — reason」 and the
   failed rows stay ticked so they can be retried.

The selection is re-derived from the live list every render, so a Session
restored or deleted elsewhere drops out instead of pointing at a stale id.
While a run is in flight the checkboxes, the context menu and the buttons are
disabled, and the mode exits by itself once the list becomes empty.

## Restore

**Restore session** removes the recycle record and returns the row to its
original workspace. The Session remains archived.

## Permanently delete

**Permanently delete** opens a centered floating confirmation card with no dark
backdrop. `Cancel` changes nothing; the red `Confirm delete` **permanently
deletes** the Session files and cleans the related records.

> **There is no undo.** Files are removed from disk directly (the equivalent of
> Shift+Delete); they are not sent to the Windows Recycle Bin. Stop earlier if
> you may regret it: a Session can still be archived in its workspace, or
> restored from this plugin's Recycle Bin. Once 「彻底删除」 runs there is no way
> back.
>
> Why no extra OS-level layer: DSH's session list only trusts the entries
> registered in `workspace.json`, so files restored from the OS Recycle Bin are
> never re-mounted — they just become orphans nobody can reach.

Deletion scope:

1. the `session-<id>/` log directory — every workspace bucket is scanned, and
   both the `session-` prefixed and bare-UUID spellings are handled;
2. the projection-cache JSON (`session-<id>.json` / `<id>.json`);
3. projection atomic-write temp files (`.<id>.tmp`);
4. Workspace accounting (`detachSession`) and the archive set;
5. schedules targeting this Session;
6. `~/.dsh/synapse/workspaces.json` thread/hidden/exact references;
7. `~/.dsh/storages/workspace.json.bak-*` references;
8. this plugin's recycle record;
9. the sorting plugin's sticky state (`dsh-plugin-busy-workspace:state:v2`);
10. Session Overview's `dsh-session-overview.scene.v1` entry.

**Self-check after every delete**: the Host re-scans the Session directories,
the projection cache and its temps, the Synapse file and the workspace backups,
and the UI reports 「自检：扫描 N 处，无残留」 or lists the exact remaining paths.
`backup/session-migrate-*/` snapshots are reported as references and are not
rewritten.

Not cleaned: shared content-addressed attachments, DSH logs/telemetry, external
memories, and OS/third-party backups other than `workspace.json.bak-*`.

## State migration

On first load the old
`dsh-plugin-busy-workspace:recycle:v1`
record is migrated to
`dsh-plugin-session-recycle:state:v1`, then the old key is removed.

## Configuration and installation

Registered only at `plugins.bundle.config` (key = package name), never in DSH
Settings:

- **Summary**: collapsed by default, process prompts (0–5), response excerpts
  (0–3);
- **Recycle Bin**: maximum entries (10–1000), prune invalid records on startup;
- **Fixed safety behaviour**: archived Sessions only, restore keeps archived,
  entries are non-clickable, and permanent delete always confirms and cleans all
  known related data.

Fields: `summaryCollapsed`, `summaryPrompts`, `summaryResponses`, `maxEntries`,
`autoPrune`.

Every option takes effect as soon as **Save configuration** is pressed — no page
refresh and no restart: the summary options apply to the next panel render,
`maxEntries` trims the stored records at save time, and `autoPrune` joins the
next paint pass (≤1.5 s).

Install the directory with a `link:` dependency and enable
`dsh-fans-session-recycle` in the bundle. It is independent of
`dsh-fans-session-monitor` (sorting, highlighting, selection, Session Overview)
and either can be enabled alone.

## Verification

```bash
node --check lib/client.js
node --check lib/index.js
node test/run.mjs
node test/host.mjs
node test/route.mjs
```

## Security

The Host route `/session-recycle/recycle-bin` accepts only `POST`. Summary and
purge calls require `x-session-recycle-token` (or a body `token`). The client
generates a random capability, registers it with the `register` action, and
re-registers after a Host reload. Registration only stores the token; it reads
no Session and deletes nothing.
