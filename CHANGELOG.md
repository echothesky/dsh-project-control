# Changelog

All notable changes to this project are documented here.

## [Unreleased]

## [0.5.1] - 2026-12-29

### Fixed

- Restore loading on DeepSeek Harness `0.4.0-rc.1`. The `0.5.0` manifest
  declared `engines.dsh: "^0.3.0-rc.3"`, whose 0.3 line excludes the 0.4
  release, so DSH rejected the whole bundle with `incompatible-version` before
  any Host row or Client tab could mount. `engines.dsh` and the DSH peer
  dependency ranges now accept `^0.3.0-rc.3 || ^0.4.0-rc.1`, and
  `dsh.compatibility.dshReleases` records `0.4.0-rc.1` as verified.
- Add `test/compatibility.test.mjs` to lock the manifest's supported DSH
  versions, peer ranges and verified release map. The upgrade guide audit found
  no runtime Host or Client API migration needed for this plugin on
  `0.4.0-rc.1`; live reload and capability checks are recorded in the handoff.

## [0.5.0] - 2026-12-21

### Added

- Local BM25F search index for `project_recall`: Unicode Han unigram/bigram
  tokenization, ASCII words, field weights for title/tags/module/body,
  whole-token phrase gating and mtime/size incremental reconciliation. The
  index is a derived, delete-and-rebuild cache at
  `.dsh/project/cache/search-index-v1.json`; missing/corrupt caches rebuild
  from canonical Markdown and `searchIndex: false` falls back to the original
  scan scorer. No new dependencies, embeddings or network calls.
- `scope` extends beyond module ids/path prefixes to path globs (`*`, `?`,
  `**`) and `tag:<module-tag>` aliases for automatic recall, manual recall and
  panel filtering context.
- Automatic-recall observability: optional info logging (`autoRecallLog`) with
  hit ids and score-source fields, plus derived statistics in
  `cache/auto-recall-stats.json` (checks, with-token checks, zero-hit,
  injected reminders/entries, deduplicated checks, restorations after
  compaction, per-entry score/source/token history). `/project` and the Web
  panel surface these counters. New tunables: `autoRecallMinScore` (default 4)
  and `autoRecallStats` (default true), with an expanded stopword list.
- Sidecar access statistics (`usage.json`) for `accessCount` / `lastUsedAt`
  updated by manual and automatic recall without rewriting canonical entries;
  `usageTracking` can disable it and read-only/subagent sessions never write.
- Lifecycle metadata on entries: optional `reviewAfter`, `expiresAt` and
  `confidence`. Expired entries are hidden from briefs, ordinary recall and
  automatic recall unless an explicit `status` is supplied; they remain on disk
  for history and audit. Existing files need no migration.
- Read-only `project_audit` tool and `/project doctor` (`/project audit`):
  report expired/review-due/stale active entries, unarchived old notes, empty
  bodies, duplicate ids/titles/bodies, near-duplicate bodies, broken
  `supersedes` / `superseded_by` links, orphan/unknown modules and dependency
  errors without modifying files.
- Opt-in `project_review` tool and `/project prune` / `/project restore`:
  preview archiving by `expired`, `low-confidence` (below
  `reviewConfidenceThreshold`, default 0.4) or `stale-note` rules; apply moves
  files into `.dsh/project/reviews/<backupId>/` with a complete backup and
  manifest; restore puts them back after conflict checks. Apply/restore require
  `reviewEnabled: true` (default false), a writable root session and keep
  read-only/subagent reports available.
- Structured contract metadata: optional `key`, `version`, `breaking` summary
  and `migration` steps stored in frontmatter while preserving the free-form
  body; validated as contract-only. `project-contracts` and module skills now
  render these fields, and contract skills are emitted in stable
  dependency-topological module order.
- Module dependency validation on `project_module update`: unknown dependencies,
  self-dependencies and cycles are rejected before any write with the complete
  directed path (for example `beta → gamma → beta`). `project_module list` and
  `/module list` report dependency errors found in hand-edited cards.
- Web panel: SVG module dependency graph with breaking-contract providers,
  affected breaking chains and explicit cycle/dangling error alerts; automatic
  recall statistics panel; entry rows show scope, confidence, review/expiry
  status, usage counts and structured contract details.
- Configuration additions in `cordis.patch.yml`: `searchIndex`,
  `usageTracking`, `autoRecallMinScore`, `autoRecallLog`, `autoRecallStats`,
  `reviewEnabled`, `reviewConfidenceThreshold`, `auditStaleDays`,
  `auditNoteAgeDays`.

### Added — P2 collaboration and platform hardening

- Editable Web panel and guarded write route `POST /dsh-project/api/mutate`:
  create, update, supersede, reject, restore rejected/proposed, mark stale,
  preview line diff and manual skill re-export. Every mutation reuses
  `assertWritable`, the project write queue/lease and atomic replacement;
  previews and export dry-run logic remain read-only. HTTP handling requires
  owner peer (`auth: 'required'`), exact JSON content type, 64 KiB bounded body
  and same-origin `x-dsh-project-api: mutate` header.
- Privacy-safe brief history sidecar (`cache/brief-history.json`): timestamp,
  form, digest, character budget, counts and clipped decision/question/contract
  titles only; never stores bodies or `brief.notes.md`. The panel shows recent
  added/removed title summaries and resolved titles/scores for recent automatic
  recall hits without raw prompts.
- Cross-process project write lock `.write.lock`: JSON pid/host/token lease with
  heartbeat mtime refresh, 30 s wait timeout, 120 s stale lease reclaim and
  holder diagnostics; in-process Promise queue remains the first layer.
- `ctx.fs` facade: project reads/listings/stat/atomic writes/file deletes use
  the Host filesystem service plus resolved `sandboxPolicy` when available;
  Node `fs/promises` remains fallback for minimal/test hosts and interface gaps.
- Git worktree commands use literal argv via `ctx.subprocess` (and
  `ctx.sandbox.confine` for restricted policies) when available; `execFile` is
  only the minimal/test fallback.
- Worktree lifecycle tracking in `worktrees.json`: new `project_module`
  actions `worktrees` and `close`, `/module worktrees` and `/module close`;
  dirty/live checkout protection, non-force branch deletion (keeps unmerged
  history), missing-path prune and optional throttled age cleanup via
  `worktreeAutoCleanupDays` (default 0 disabled).
- Explicit `dsh-project-control-skills` provider walks up to `.dsh/project`
  (not only `.git`), so nested sessions discover exported skills without a
  repo marker; non-cacheable for immediate refresh after export/direct edits.
- Recursive project state watcher (`watchProjectFiles`, default true): direct
  edits under entries/modules/notes/bindings/handoff invalidate caches and
  schedule auto-export when `autoExport` is on; TTL/mtime reconciliation stays
  the fallback when recursive watching is unsupported.
- `project_migrate` report/apply for versioned state/cache files with pre-write
  backups under `.dsh/backups/project-control-migrate-*/` and manifest;
  current `schemaVersion` normalizers for sessions, catalog, usage, recall
  stats, brief history and derived search index. `sessions.json`,
  `worktrees.json` tracking and backup files documented.
- Host implementation split under `lib/` into `store`, `search`, `brief`,
  `handoff`, `governance`, `skills`, `worktrees`, `subagent-binding`, `tools`,
  `web-api`, `io`, `lock` and `plugin` modules with JSDoc; `index.js` remains
  the single npm entry re-exporting `name`/`inject`/`apply`, with public
  typings in `index.d.ts` and `lib/*.js` included in the package.
- Config additions: `briefHistory`, `watchProjectFiles`,
  `worktreeAutoCleanupDays`; package compatibility declares verified
  Harness `0.3.0-rc.4` alongside `0.3.0-rc.3`.

### Added — P3 Web interaction feedback

- Injected interaction stylesheet (single idempotent `<style>` element) gives
  every panel button, filter chip, entry row and toast close control visible
  hover, pressed/active, `focus-visible` and disabled states, plus
  `prefers-reduced-motion` handling. Uses existing DSH theme variables and
  adds no dependencies or API changes.
- Async controls now report feedback on the clicked control itself: spinner
  and action-specific label for edit/supersede loading, reject, restore, mark
  stale, refresh, re-export, preview and save, with `aria-busy="true"`.
  A shared ref lock blocks duplicate submissions, conflicting writes are
  disabled, and refresh/export busy labels stay in sync with loading state.
- Viewport-fixed dismissible toasts replace top-of-page-only notices: localized
  success messages (shown for 5 seconds, auto-dismissed and manually closable)
  and persistent `role="alert"` errors. Refresh now reports completion and
  cannot be re-entered while loading; quick actions without a response diff use
  their own localized completion messages.
- Filter chips expose `aria-pressed` with a stronger selected fill and check
  mark; rows expose `aria-expanded`/`aria-busy`, show an inline spinner while
  loading and clear their bodies after mutations. Opening/editing/superseding
  scrolls the editor into view and focuses its title field; preview/save scroll
  to and focus the diff panel.
- New `test/client-feedback.test.mjs` loads the real client bundle in a minimal
  VM + React-hooks harness with fake fetch/timers to verify injected CSS
  contracts, chip/row ARIA and loading states, targeted busy labels, duplicate
  click prevention, toast success/error lifetimes, refresh/re-export and
  editor create/preview/save feedback. Total regression suite: 55 tests.

### Fixed

- Audit resolves all supersede links against the full entry map before checking
  them, so valid forward references are not reported as broken.
- `project_module update`/`open` now invalidate the discovered-project cache
  when they create `.dsh/project`, so immediate `/module` commands see it.

### Tests / Docs

- New regression files `test/search-index.test.mjs`,
  `test/lifecycle.test.mjs`, `test/contracts-graph.test.mjs` (P1, 39 tests)
  cover BM25F ranking/fields, 800-entry latency, cache delete/corruption
  rebuild, incremental edits, fallback, glob/tag scopes, usage sidecar, expiry
  filtering, observability counters, audit immutability, backup/restore,
  dependency validation, structured contract skills and graph payloads.
- README, Chinese README and both usage guides document the new tools, commands,
  configuration, storage layout and API payloads.
- P2 regression files `test/lock.test.mjs`, `test/migrations.test.mjs`,
  `test/web-edit.test.mjs`, `test/worktrees.test.mjs`, `test/watch.test.mjs`,
  `test/skill-discovery.test.mjs`, `test/context-services.test.mjs` (51 tests
  total) cover multi-process lock/counter races and stale leases, schema
  migrations with backups, mutate transport/auth/guards/diff/brief privacy,
  worktree dirty/live/force close, watcher invalidation/auto export, explicit
  skill provider without `.git`, ctx.fs routing/sandbox policy and
  ctx.subprocess literal argv/confinement.
- P3 `test/client-feedback.test.mjs` (4 tests, 55 total) covers the Web panel
  button/chip/row/toast feedback states and guards; README, Chinese README and
  both usage guides describe the interaction feedback.

## [0.4.0] - 2026-12-18

### Changed

- Automatic recall is enabled by default (`autoRecall: true`) and can be
  disabled or budgeted with `autoRecallMaxHits` / `autoRecallChars`.
- Subagent sessions are no longer skipped: they now receive a read-only
  inherited brief and inherited-scope recall. Side conversations and rewind
  children keep the previous no-injection behavior.

### Fixed

- Project memory mutations are serialized per project through a shared write
  queue. Concurrent session bindings and entry writes can no longer lose each
  other's updates.
- Canonical files are written to a temporary sibling and atomically renamed;
  failed atomic writes clean up their temporary file and propagate the error.

### Added

- `scope` is now active: entry scopes match path prefixes or module ids against
  the bound module, current working directory and recent read/write activity,
  boosting `project_recall` ranking.
- Automatic recall (`autoRecall`, on by default) scores active entries against
  natural-language prompt keywords and scope context, injecting up to
  `autoRecallMaxHits` concise entries in a separate budgeted
  `auto-recall` reminder. Rejected/superseded entries and unrelated modules are
  excluded, and identical visible recalls are not injected again.
- Subagent/AgentTeams member sessions inherit the parent's module binding, get
  a read-only inherited brief capped by `subagentBriefChars`, and receive
  automatic recall in that inherited scope. Their tool/command/handoff writes
  are rejected, while reads, recall and export dry runs remain available.

## [0.3.0] - 2026-12-17

### Added

- Automated Node regression suite covering recall relevance and status policy,
  module isolation, session/module handoff scoping, persisted periodic-handoff
  counters, count/export consistency and read-only enforcement.
- `engines.dsh` declares the verified Harness range `^0.3.0-rc.3`.

### Changed

- `project_recall` now defaults to `active` entries. Pass `status: "rejected"`,
  `status: "superseded"` or `status: "any"` to inspect history.
- Handoffs are written per session under `handoff/sessions/<session>.md`;
  module-bound sessions also mirror the latest text to
  `handoff/modules/<module>.md`. The periodic-handoff turn counter is persisted
  across plugin restarts.
- In a modular project, unbound sessions see project-level entries and the
  module map, not module-owned decisions or constraints. Use module binding or
  `module: "*"` for cross-module recall.

### Fixed

- `project_recall` no longer returns unrelated entries when no query token
  matches: active status and freshness now only rank actual keyword matches.
- Unbound module recall now hints at `module: "*"` when module-owned entries are
  excluded, and short ASCII fragments in multi-word queries (for example `JS`)
  no longer match unrelated files such as `bundle.mjs`.
- Resume injection and the Web board no longer read an unrelated session's
  globally shared legacy `handoff/latest.md`.
- Compaction resume waits for the fresh handoff write, avoiding a race with the
  previous snapshot.
- Brief, `/project` and exported skill summaries now count every entry type and
  report total / active / inactive tallies consistently.
- Updating a module or changing its explicit binding refreshes the
  human-readable `brief.md` mirror.
- `project_export` with `dryRun: true` reports that it would export files and
  that nothing was written.
- `readOnly: true` now blocks every write path: tools, slash commands, automatic
  handoffs, periodic counters and auto-export. Injection and recall still work,
  and `project_export` dry runs remain available for inspection.
- The regression script uses Node's default per-file test isolation, which is
  supported by both Node 22 and Node 24.

### Documentation

- Bilingual README: English (`README.md`) and 简体中文 (`README.zh-CN.md`), with a
  language switcher at the top of both files.
- Detailed bilingual user guide: `docs/USAGE.md` (English) and
  `docs/USAGE.zh-CN.md` (简体中文) — installation, concepts, tool/command
  reference, panel, file formats, tuning, workflows, troubleshooting and best
  practices.

## [0.2.0] - 2026-10-21

First consolidated release.

### Packaging

- Published as **`dsh-project-control`**: the unscoped `dsh-project` name is
  owned by an unrelated `0.0.1` package on npm, so this package uses a distinct
  unscoped name. The bundle row name and the client bundle id match the package
  name.

### Added

- **Layer brief injection** (`agent/pre-step`): project layer (goal, global
  constraints, module map) plus module layer (goal, next step, module decisions,
  module constraints, module questions) within one character budget; injected as
  a sourced `user/message` with per-digest idempotency.
- **Compaction handoff**: on `compaction/end` the plugin writes
  `handoff/latest.md` (goal, module, next step, contracts, open questions,
  decisions, active files, last instruction) and injects a resume brief
  (`resumeBriefChars`, default 300) on the next request.
- **Tools**: `project_remember`, `project_recall`, `project_handoff`,
  `project_module` (`list`/`get`/`update`/`bind`/`open`), `project_export`.
- **Commands**: `/project` (with `export`), `/handoff`, `/module`.
- **Modules**: module cards under `.dsh/project/modules/`, entry `module`
  field, session binding by explicit override → longest cwd prefix → project
  level, `sessions.json`, layered brief, module-scoped recall.
- **Contracts**: `type: contract` entries with `proposed` / `active` /
  `breaking` status; breaking contracts of dependencies surface in the brief and
  in the handoff.
- **Skill export**: generated `.dsh/skills/{module-<id>, project-contracts,
  project-memory}/SKILL.md`; bodies load on demand through the `skill` tool.
- **Automatic export**: debounced re-export after `project_remember` /
  `project_module update` (`autoExport`, `autoExportDelayMs`).
- **Worktree isolation**: `project_module open` with `worktree: true` (or
  `/module open <id> --worktree`); prefers the composed `ctx.worktrees` service
  and falls back to `git worktree add`; shares `.dsh` through a directory
  junction (snapshot copy when the junction is unavailable).
- **Web board**: a "Project memory" conversation tab reading
  `/dsh-project/api/{state,entry}` — entries, filters, expanded bodies, handoff.
- **Icons, locale metadata, and configuration**: bilingual plugin metadata and a
  documented config surface.

### Fixed

- Contract entries with `breaking` status were filtered out of the brief
  (initial implementation read only `active` entries).
- Project brief summary picked up Markdown headings instead of the first prose
  line.
- `brief.notes.md` edits were delayed by the entry cache; the notes file is now
  read on every request.
- "Last instruction" in a handoff could capture runtime context; it now accepts
  only `source.kind === "user"` messages.
- Active files in a handoff could point outside the project; they are now
  project-relative and confined to the project root.

### Known limitations

See [README](README.md#known-limitations) and `docs/`.

## [0.1.0] - 2026-10-20

Internal development line (not separately released): brief injection,
`project_remember` / `project_recall`, `/project`, compaction handoff,
`/handoff`, and the Web board, developed and verified incrementally.
