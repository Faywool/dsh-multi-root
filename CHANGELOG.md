# Changelog

All notable changes to this plugin are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- A root that shares its skills now reports how many: a `skills` column in the
  prompt table (only present while some root shares), `skills N` on the panel
  badge, and `skills:on(N)` in `/multi-root list`. The count stats `SKILL.md`
  without reading it, is cached for 30 s, and disappears as soon as the switch
  goes off so turning it back on cannot serve a stale number.
- `workspace_grep` tool: search file *contents* across every attached root in one
  call, with `glob`, `regex`, `ignoreCase`, `context`, `alias` and `maxResults`.
  Output groups matches by root and always ends with a trailer (files visited,
  files scanned, binary/oversize skips, elapsed) plus the reason a search was
  truncated, so "no match" cannot be confused with "gave up early".
- Per-workspace `searchEnabled` switch (panel checkbox next to the workspace
  picker, `/multi-root search [on|off]`, `POST /dsh-multi-root/state` with
  `action: "search"`). Off means the tool answers one sentence and reads nothing.
- A glob without a path separator (`*.cs`) matches the file name at any depth;
  a glob with one (`src/**`) matches the relative path.
- Build and test commands per root: `src/build.js` scans two levels down for the
  shallowest `.sln`, a `package.json` with a `build` script (package manager from
  the lockfile), or a single `.csproj`, and publishes the result in the prompt
  section and the panel. `/multi-root build|test <ref> "<command>"` and
  `workspace_roots action: "build"` override it; an empty value goes back to
  detection.
- `workspace_git` tool: `status`, `diff` and `log` across every attached root in
  one call, including ahead/behind and the last commit. Read only.
- The root table's git column now shows `↑ahead` / `↓behind` next to the branch.
- `mode: "readonly"` is enforced at execution time through `ctx.tools.guard` for
  write-like tools. Paths that cannot be resolved to an absolute path are let
  through on purpose (fail open).

### Fixed

- Contributions registered through `ctx.effect()` were unregistered the moment
  they were made: the effect body ran immediately and *called* the disposer
  instead of returning it to the fiber. The prompt section holding the root
  table, the settings form, the session-directory listener and the five-second
  refresh all disappeared before `apply()` returned, without an error. `guard()`
  and the snapshot timer now hand over the disposer (`ctx.effect(() => dispose)`).
- Refresh passes are coalesced. The tool, the panel poll and the timer could ask
  at the same time; on a slow root a second full scan (store read, `git status`
  per root, `AGENTS.md` re-read, build detection) stacked on the first and
  whichever finished last won. Concurrent callers now await one in-flight pass,
  and `git status` is not spawned at all while the git column is off.
- The store takes a cross-process lock (`<store>.json.lock`) and performs every
  read-modify-write of one workspace's roots inside it (`updateRoots`). Two DSH
  windows attaching at once used to read the same list, each write a full
  replacement, and the later write erased the earlier one. The panel,
  `workspace_roots` and `/multi-root` all go through it. The lock gives up after
  two seconds (degrading to the old unlocked behaviour) and takes over a lock
  older than ten seconds, so a dead process cannot freeze the panel.
- The legacy-document upgrade is persisted under that lock too, so a read-time
  rewrite cannot roll back an attachment another window just saved. Reads fall
  back to the last good copy when the file cannot be opened (Windows sharing
  violations); writes still fail loudly rather than overwrite a good store with
  an empty one.
- `workspace_grep`'s `maxResults` is a hard cap again. Reaching it only broke the
  inner directory loop, so the search kept walking further directories and
  reading files until the twelve-second budget ran out, returning more matches
  than asked for.
- `devReload` watched the copy the host materialises in a temporary directory —
  an *output* of `rebuilt()`, not its input — so editing `src/client.js` could
  never trigger it. It now watches the shipped source bundle.
- `workspace_roots` and `/multi-root` compared `plan.replaced` (an array) with
  `0`, so the "already attached / limit reached" refusal was unreachable; the
  same path printed ``Attached `undefined` `` when the stored path needed
  trailing-separator normalisation.
- The `readonly` guard only recognised Windows and UNC absolute paths, so on
  macOS and Linux every absolute path was treated as relative and let through.
  It also recorded its success message in the failure log.
- The panel's `browse` / `file` handlers used `then(onFulfilled, onRejected)`,
  which cannot catch a throw from the async fulfilment callback: the request hung
  without a response and the rejection surfaced as unhandled.
- The store now keys workspaces through `canonicalKey`, the same spelling the
  routes and tools use. Documents written with the older backslash keys are
  re-keyed on first read and written back, so an existing root list cannot look
  empty after the upgrade.

### Changed

- The default `promptMaxChars` is 30000, not 4000. The budget covers the root
  table *and* every root's `AGENTS.md` notes, and the notes are all-or-nothing:
  at 4000 a handful of repositories with real `AGENTS.md` files made all of them
  disappear at once, with the table still rendering normally.

## [0.1.0] - 2026-11-12

First release. The plugin re-implements the multi-root workspace feature without
touching `ctx.fs` or `ctx.sandbox`, so a broken install cannot take DSH down.

### Added

- Attach up to 64 extra repositories to one workspace (default 16), stored per
  workspace path in `$DSH_HOME/storages/dsh_multi_root.json` with a stable
  record id, alias, aliasId, access mode, per-root skills switch and `addedAt`.
- A per-session prompt section listing every attached root with its absolute
  path, access mode, git branch and dirty marker, plus each root's own
  `AGENTS.md` notes within the same byte budget.
- `workspace_roots` tool: `list`, `attach`, `detach`, `import`, `rename`,
  `mode`, `skills`, `move`, `reveal`, `namespace`, addressed by id → alias →
  absolute path.
- `workspace_find` tool: cross-root file search, since the host file-reference
  index only covers the session working directory.
- `/multi-root` command with `list`, `attach`, `detach`, `find`, `dirs`,
  `alias`, `mode`, `skills`, `move`, `open`.
- Skills provider that exposes `<aliasId>-<skill>` from each attached root's
  `.claude/skills`, `.agents/skills` and `.dsh/skills` directories.
- HTTP routes `GET/POST /dsh-multi-root/state`, `GET /dsh-multi-root/browse`
  and `GET /dsh-multi-root/file` with same-origin checks and read-only path
  confinement.
- Client half: a sidebar footer entry that opens a modal, and a settings
  section, both rendering the same root table with inline rename and skill
  namespace editing.
- Fail-soft contract: an empty `inject`, no `disabled` upstream rows, every
  contribution registered through scoped `ctx.inject` or a guarded optional
  lookup, and no writes to host-owned storage.
