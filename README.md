# dsh-project-control

[![check](https://github.com/echothesky/dsh-project-control/actions/workflows/check.yml/badge.svg)](https://github.com/echothesky/dsh-project-control/actions/workflows/check.yml)
[![npm](https://img.shields.io/npm/v/dsh-project-control.svg)](https://www.npmjs.com/package/dsh-project-control)
[![license](https://img.shields.io/github/license/echothesky/dsh-project-control.svg)](https://github.com/echothesky/dsh-project-control/blob/main/LICENSE)

**English** | [简体中文](https://github.com/echothesky/dsh-project-control/blob/main/README.zh-CN.md)

**Durable project memory and modular-development workflow for [DeepSeek Harness](https://www.deepseek.com/harness/).**

`dsh-project-control` is a Harness plugin that keeps the state a long project
session cannot afford to lose — decisions and their rationale, constraints,
contracts, module ownership, the next step — as plain Markdown/JSON under
`.dsh/`, **outside** the model context. Before each request it injects only a
compact brief; when a compaction ends it writes a handoff and injects a resume
brief. No embeddings, no vector database, no network calls.

### Pain points it solves

- **Compaction loses the "why".** The automatic summary keeps the gist but drops
  the decisions, constraints and open questions that drive the work, so the
  agent re-derives them or contradicts them. This store survives compaction.
- **New sessions start cold.** A fresh session — or a teammate, or a subagent —
  re-reads the repository and asks the same questions. A one-request brief plus
  keyword recall restores context in a few hundred tokens.
- **Modules fight over one window.** One session tries to hold the whole project.
  Module cards and cwd-based binding scope each session to its module, and
  dependency contracts surface only where they matter.
- **Project knowledge is invisible or all-or-nothing.** Putting everything into
  `AGENTS.md` costs tokens on every request; a full RAG stack is overkill for a
  few hundred curated entries. Here a small always-on brief is paired with
  on-demand detail: tools, keyword recall, and generated skills.

![dsh-project-control overview](https://github.com/echothesky/dsh-project-control/raw/main/docs/assets/overview.svg)

## Features

- **Layered brief injection**: project layer (goal, global constraints, module
  map) plus module layer (goal, next step, module decisions), budgeted in
  characters so CJK text is not under-counted. Injected as a sourced
  `user/message` before each step; the system prompt is never rewritten, so the
  KV-cache prefix survives.
- **Durable store**: decisions, constraints, glossary terms, open questions and
  contracts, one Markdown file per entry. Written by the model through one tool,
  fetched by a local BM25F index with Chinese bigrams and ASCII words — no
  embeddings, no vector database, no network dependency.
- **Fast, rebuildable retrieval**: the indexed fields are title, tags, module and
  body with field weights and mtime/size incremental updates. The cache at
  `.dsh/project/cache/search-index-v1.json` is derived; delete it or turn
  `searchIndex: false` and recall transparently rebuilds/falls back to the
  original Markdown scan. Whole-token gating keeps phrase semantics precise.
- **Automatic recall**: before a step, active memories matching the current
  prompt or the entry's `scope` (module id, path prefix, path glob or
  `tag:<module-tag>`) are surfaced in a small, separately budgeted reminder.
  This is on by default and can be tuned or disabled with `autoRecall`,
  `autoRecallMaxHits`, `autoRecallChars`, `autoRecallMinScore` and
  `autoRecallLog`. Optional statistics record checks, hits, zero-hit checks,
  deduplication, per-entry score sources and restoration after compaction.
- **Subagent and team inheritance**: subagent/AgentTeams member sessions inherit
  the parent's module binding (including persisted bindings when the parent is
  offline), receive a smaller read-only brief, and can recall/scope-search
  memory. All memory mutations are rejected in those sessions; findings go back
  through the normal parent/team report.
- **Editable Web board with guarded writes**: add, edit, supersede, reject,
  restore rejected/proposed entries, mark stale, preview line diffs before
  saving, and manually re-export skills from the panel. `POST
  /dsh-project/api/mutate` requires the authenticated owner peer, strict JSON
  Content-Type, a bounded body and the same `assertWritable` guard, per-project
  queue/atomic replace and canonical validation used by tools; read-only and
  subagent sessions receive 403 while previews remain available.
- **Button feedback and accessible states**: every panel button, filter chip and
  entry row has hover, pressed, keyboard focus-visible, disabled and busy
  states (with reduced-motion support). Async actions show a spinner and
  action-specific label on the clicked control, lock duplicate submissions and
  report success or failure in a viewport-fixed dismissible toast. Opening an
  editor scrolls to it and focuses the title; preview and save reveal the diff.
- **Compaction handoff**: on `compaction/end` a session-scoped resume snapshot is
  written and a short resume brief is injected on the next request. Module-bound
  sessions also mirror the snapshot to their module so a teammate can pick it up.
  The summary may forget; the files do not.
- **Modules**: module cards, session binding by working directory, module-scoped
  recall, and one command to open an isolated module session.
- **Contracts**: `proposed` / `active` / `breaking` contract entries; a breaking
  contract from a dependency surfaces in the brief and in the handoff. Contracts
  may add structured `key`, `version`, `breaking` summary and `migration` steps
  while keeping their free-form body; `project-contracts` is emitted in stable
  dependency-topological module order. Module `deps` are validated against
  existing modules and reject self-dependencies and cycles with the full path.
- **Lifecycle and governance**: entries accept optional `reviewAfter`,
  `expiresAt` and `confidence`. Expired entries leave briefs, ordinary recall
  and automatic recall while staying on disk for explicit-status history and
  audit. `project_audit` / `/project doctor` reports stale/expired active
  entries, duplicates, broken supersede links, empty bodies, orphan/unknown
  modules and invalid dependency graphs without writing anything. Optional
  `project_review` / `/project prune` archives by explicit rules with a full
  backup + manifest and can restore it; apply/restore are disabled by default.
- **On-demand skills**: export the store as `.dsh/skills/*/SKILL.md`; only
  name/description stay resident, bodies load through the `skill` tool. Exports
  refresh automatically after writes. An explicit project-root skill provider
  walks up to `.dsh/project`, so nested sessions still discover skills without
  a `.git` marker.
- **Web board**: a "Project memory" conversation tab with editable entries,
  filters, expanded bodies, lifecycle/usage metadata, the current session/module
  handoff, automatic-recall statistics, privacy-safe recent brief-change
  summaries and an SVG module dependency graph with breaking dependency chains
  highlighted and cycles/dangling deps shown as errors.
- **Engine/platform hardening**: project file reads/listings/atomic writes/deletes
  route through `ctx.fs` with the resolved sandbox policy when composed (Node
  `fs/promises` is the minimal/test fallback); git worktree commands use literal
  argv through `ctx.subprocess` + `ctx.sandbox.confine` when available. Every
  project mutation also takes a cross-process `.write.lock` file lease with
  timeout, stale-lease reclaim and holder diagnostics. The Host entry is split
  into typed/JSDoc internal modules under `lib/` while `index.js` stays the
  single npm entry.
- **Worktree lifecycle, direct edits and migrations**: opened worktrees are
  tracked in `worktrees.json`; list/close them with an explicit dirty-worktree
  safeguard (branch history is only non-force deleted) and optionally opt into
  stale cleanup. A recursive project watcher invalidates caches and triggers
  auto export on direct edits. `project_migrate` reports legacy/outdated
  `schemaVersion` files read-only and backs up before normalizing them.

## Install

```sh
# npm
dsh plugin --profile web add dsh-project-control

# Git
dsh plugin --profile web add git+https://github.com/echothesky/dsh-project-control.git

# local checkout
dsh plugin --profile web add /absolute/path/to/dsh-project
```

Or open **Settings → Plugins → Add plugin** in the Harness UI and search for
`dsh-project-control`.

> **One restart after the first client load.** The harness caches package
> manifests for the Host lifetime, so the "Project memory" tab joins the boot
> graph only after a restart. Later host-side edits reload without a restart;
> client bundle edits need only a page refresh.

## Quick start

```text
# ask the agent to remember something durable
"Remember: this project always uses pnpm, never npm"
  → project_remember(type: "constraint", ...)

# later, in any session
"Why did we choose this approach?"
  → project_recall(query: "approach")
```

Human commands:

```text
/project                       store status and the current module binding
/project export all            regenerate .dsh/skills
/project doctor                read-only audit (also /project audit)
/project prune                 preview archiving candidates (no writes)
/project prune --apply         archive with backup (requires reviewEnabled: true)
/project restore <backupId>    roll back an archived batch
/handoff <next step>           write a resume snapshot
/module list                   list modules and the binding
/module use docs               bind this session to a module
/module open docs --worktree   new session in an isolated Git worktree
/module worktrees              list tracked worktrees, dirty/live/stale flags
/module close <module|session> close a clean, non-live tracked worktree
```

## How it works

**Brief injection.** Before a step the plugin renders the brief and appends it as
a sourced `user/message` (`source.kind = "dsh-project"`) through `agent/pre-step`.
Each injection carries a digest; a resumed session that already shows the same
digest is not injected again. Failures degrade to no injection.

**Automatic recall.** With `autoRecall: true`, each step also scores active
entries against keywords from the latest user prompt and the `scope` paths of
the bound module, recent file activity and current working directory. Scope
also supports glob patterns and `tag:<module-tag>`. Only hits at or above
`autoRecallMinScore` (default 4) are appended as a separate sourced `auto-recall`
message; rejected/superseded/expired entries and unrelated modules are ignored.
Repeated steps with the same visible recall do not inject it again. When
`autoRecallStats` is on (default), derived counters live in
`cache/auto-recall-stats.json` and are shown by `/project` and the Web panel;
`autoRecallLog: true` adds an info line with hit ids and score sources.
`usage.json` is a sidecar for `accessCount` / `lastUsedAt`, so canonical entry
files are never rewritten by recall.

**Subagent inheritance.** A session whose header has `origin: "subagent"` (or
positive delegation depth) resolves the parent's module binding, falling back to
the parent's persisted explicit binding when the parent is no longer live. It
gets a read-only `inherited` brief capped by `subagentBriefChars`, plus automatic
recall in that inherited scope. `project_remember`, handoff, module mutation/open
and skill export writes are rejected for these sessions; reads, recall and
`project_export` dry runs remain available. Side conversations and rewind
children keep the previous no-injection behavior.

**Modules and binding.** A session binds to a module by, in order: an explicit
override (`/module use <id>`, stored in `sessions.json`), the longest module
`path` containing the session cwd, then project level (the "integration
session"). Unbound sessions see the project layer, the module map and every
breaking contract, but not module-owned decisions or constraints; bind a module
or pass `module: "*"` to search across modules.

**Lifecycle and review.** Ordinary `project_recall` (and automatic recall) hides
entries whose `expiresAt` is due unless the caller passes an explicit `status`.
`reviewAfter` marks a due review without expiring the entry. `project_audit`
only reports. Archiving moves selected files into
`reviews/<backupId>/entries/...` with a `manifest.json`; restoring verifies
conflicts and writes the original files back. `reviewEnabled` defaults to
`false`, so apply/restore fail closed; report/preview works in read-only and
subagent sessions.

**Compaction handoff.** `compaction/end` writes
`handoff/sessions/<session>.md` (goal, module, next step, contracts, open
questions, recent decisions, active files, last instruction) and marks the
session for a resume brief. Module-bound sessions also mirror the text to
`handoff/modules/<module>.md`. A periodic handoff refreshes the snapshot every
`handoffEveryTurns` turns; its counter is persisted per session across restarts.
The legacy `handoff/latest.md` is read only for the same session and is never
written or claimed by unrelated sessions.

**Skills.** `project_export` writes deterministic `SKILL.md` files under
`<projectRoot>/.dsh/skills/`. The skill filesystem provider watches its roots, so
a new export joins the model catalog on the next request.

**Worktrees.** `worktree: true` opens the module session in a fresh Git worktree
(branch `dsh-<module>-<stamp>`); project memory is shared through a `.dsh`
directory junction, with a snapshot-copy fallback. Cleanup is manual:
`git worktree remove --force <path>` and `git branch -D <branch>`.

## Storage

Everything lives under `<projectRoot>/.dsh/` as plain Markdown/JSON — easy to
review, diff, version and hand-edit:

```text
.dsh/project/
├── brief.notes.md          # optional human-pinned goals and hard rules
├── entries/<type>/<id>.md  # decision | constraint | glossary | question | contract | note
├── modules/<id>.md         # module card: path/owner/status/deps/goal/contract/next step
├── sessions.json           # explicit session -> module bindings
├── worktrees.json          # tracked isolated worktrees + sessions + branches
├── .write.lock             # transient cross-process write lease (removed on release)
├── handoff/
│   ├── sessions/<id>.md    # per-session handoff (canonical)
│   ├── sessions/<id>.turns.json  # persisted periodic-handoff counter
│   └── modules/<id>.md     # latest handoff mirrored for a module
├── cache/
│   ├── search-index-v1.json     # derived BM25F index (delete/rebuild anytime)
│   ├── auto-recall-stats.json   # derived auto-recall observability counters
│   └── brief-history.json       # privacy-safe brief change summaries (no bodies/notes)
├── usage.json               # accessCount / lastUsedAt sidecar (derived)
├── reviews/<backupId>/      # optional archive backups + manifest for restore
├── catalog.json            # derived index, rebuildable
└── brief.md                # human-readable mirror of the current brief

.dsh/skills/                # generated, on demand
├── module-<id>/SKILL.md
├── project-contracts/SKILL.md
└── project-memory/SKILL.md
```

`projectRoot` is the nearest ancestor containing `.git` (or an existing
`.dsh/project`); without either, the session working directory is used.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `maxBriefChars` | `1200` | Brief budget in characters (not tokens) |
| `maxRecallHits` | `5` | Default `project_recall` limit (1–10) |
| `resumeBriefChars` | `300` | Resume brief budget after compaction |
| `autoHandoff` | `true` | Refresh the handoff every `handoffEveryTurns` turns |
| `handoffEveryTurns` | `10` | Turn interval for the periodic handoff |
| `autoExport` | `true` | Re-export skills after writes |
| `autoExportDelayMs` | `1500` | Debounce window (200–10000 ms) |
| `autoRecall` | `true` | Inject scoped automatic memory reminders |
| `autoRecallMaxHits` | `2` | Maximum entries per automatic reminder (1–5) |
| `autoRecallChars` | `360` | Character budget for the automatic reminder body |
| `autoRecallMinScore` | `4` | Minimum automatic-recall score (1–50; title hit 6, tag 4, body 2 per matching token, scope boost 8) |
| `autoRecallLog` | `false` | Emit an info log line with hit ids and score-source fields |
| `autoRecallStats` | `true` | Persist derived automatic-recall statistics in `cache/` |
| `briefHistory` | `true` | Persist privacy-safe brief change summaries (counts/titles only, no bodies or pinned notes) |
| `subagentBriefChars` | `600` | Brief budget for read-only inherited subagent/team sessions (capped by `maxBriefChars`) |
| `searchIndex` | `true` | Use the local BM25F cache; `false` forces the Markdown scan fallback |
| `usageTracking` | `true` | Maintain the `usage.json` access-count sidecar for writable sessions |
| `reviewEnabled` | `false` | Allow `project_review` apply/restore and `/project prune --apply` |
| `reviewConfidenceThreshold` | `0.4` | Low-confidence rule archives active entries below this value (0–1) |
| `auditStaleDays` | `180` | Age threshold for `stale-active` audit findings |
| `auditNoteAgeDays` | `30` | Age threshold for `unarchived-note` findings and the `stale-note` review rule |
| `worktreeAutoCleanupDays` | `0` | Automatically close clean, non-live tracked worktrees older than this many days (0 disables) |
| `watchProjectFiles` | `true` | Recursively watch project state for direct edits and invalidate caches/trigger auto export |
| `readOnly` | `false` | Read/inject/recall only: block every tool, command and automatic memory write |

## Documentation

- [User guide](https://github.com/echothesky/dsh-project-control/blob/main/docs/USAGE.md) · [使用指南](https://github.com/echothesky/dsh-project-control/blob/main/docs/USAGE.zh-CN.md)
- [Design notes — v0.2 historical draft](https://github.com/echothesky/dsh-project-control/blob/main/docs/dsh-project-design.md) (current behavior is documented in the README and user guide)
- Verification records: [P0](https://github.com/echothesky/dsh-project-control/blob/main/docs/P0-verification.md),
  [P1](https://github.com/echothesky/dsh-project-control/blob/main/docs/P1-verification.md),
  [P2](https://github.com/echothesky/dsh-project-control/blob/main/docs/P2-verification.md),
  [P0.5](https://github.com/echothesky/dsh-project-control/blob/main/docs/P0.5-verification.md),
  [P3](https://github.com/echothesky/dsh-project-control/blob/main/docs/P3-verification.md),
  [P4 worktree](https://github.com/echothesky/dsh-project-control/blob/main/docs/P4-worktree-verification.md)
- [Release notes 0.5.1](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.5.1.md),
  [0.5.0](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.5.0.md),
  [0.4.0](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.4.0.md),
  [0.3.0](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.3.0.md),
  [0.2.0](https://github.com/echothesky/dsh-project-control/blob/main/docs/RELEASE-0.2.0.md),
  [Changelog](https://github.com/echothesky/dsh-project-control/blob/main/CHANGELOG.md)

## Development

Requires Node `^22.19.0 || >=24.0.0`. The regression suite uses Node's built-in
test runner and stubs only the two Host peer modules, so a fresh checkout needs
no install step.

```sh
npm test
node --check index.js
node --check client.js
for f in lib/*.js; do node --check "$f"; done
npm pack --dry-run
```

Internal modules live under `lib/` (`store`, `search`, `brief`, `handoff`,
`governance`, `skills`, `worktrees`, `subagent-binding`, `tools`, `web-api`,
`io`, `lock`, `plugin`); `index.js` is the stable single npm entry that
re-exports `name`, `inject` and `apply`, with public typings in `index.d.ts`.

Install a local checkout with the Harness plugin manager (`install_bundle` on the
absolute directory), then toggle the bundle off/on to reload Host code. The same
checks run in GitHub Actions on Node 22 and Node 24.

## Known limitations

- Contract bodies remain free text; breaking-change propagation follows the
  module `deps` declaration, not an import graph. Structured fields are optional
  metadata and legacy entries need no migration.
- The BM25F cache is in-process and derived; external direct edits are picked up
  by mtime/size reconciliation (or the recursive watcher) on the next recall.
  Multi-process writers are serialized by a `.write.lock` lease in addition to
  the in-process Promise queue; a stalled lease times out after 30 s by default
  and leases older than 120 s are reclaimed (pid/token/host recorded in JSON).
- Archiving is opt-in (`reviewEnabled: false` by default) and never automatic;
  audit reports are advisory and do not delete memories.
- Worktree close/list/prune is explicit (optional age-based cleanup is off by
  default) and refuses dirty/live checkouts unless `force: true`; branches are
  only deleted with non-force `git branch -d` (unmerged history is kept). The
  experimental `worktrees` service is optional; otherwise git runs through
  `ctx.subprocess` (or the execFile fallback in minimal compositions).
- With `ctx.fs` composed, project reads, listings, stats, atomic writes and file
  deletes go through it with the resolved sandbox policy. Node `fs` remains the
  fallback for minimal/test hosts and for operations the fs service does not
  expose (empty-directory creation, symlinks, recursive worktree-memory copies,
  and lock-file `open(wx)` exclusivity).
- Direct edits under `.dsh/project/` are observed by the recursive watcher when
  supported by the OS/Node runtime; otherwise TTL expiry plus mtime/size
  reconciliation still pick them up on the next brief/recall, without immediate
  auto-export.
- Without a `.git` marker the explicit `dsh-project-control-skills` provider
  walks up to `.dsh/project` so exported skills remain discoverable from nested
  sessions; its results are intentionally non-cacheable.

## License

MIT — see [LICENSE](https://github.com/echothesky/dsh-project-control/blob/main/LICENSE).
