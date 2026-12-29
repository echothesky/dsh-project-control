# dsh-project-control — User Guide

Version 0.5.1 · DeepSeek Harness 0.3.0-rc.3+ (desktop and web)
See also: [README](../README.md) · [中文指南](USAGE.zh-CN.md) · [Design notes](dsh-project-design.md) · [Changelog](../CHANGELOG.md)

---

## Contents

1. [What it is and what it fixes](#1-what-it-is-and-what-it-fixes)
2. [Install, upgrade, remove](#2-install-upgrade-remove)
3. [Five-minute quick start](#3-five-minute-quick-start)
4. [Core concepts](#4-core-concepts)
5. [Tool reference](#5-tool-reference)
6. [Command reference](#6-command-reference)
7. [Web panel](#7-web-panel)
8. [Hand-editing and file formats](#8-hand-editing-and-file-formats)
9. [Configuration and tuning](#9-configuration-and-tuning)
10. [Workflows in practice](#10-workflows-in-practice)
11. [Troubleshooting](#11-troubleshooting)
12. [Best practices](#12-best-practices)
13. [Data, backup, migration](#13-data-backup-migration)
14. [Appendix: layout, API, compatibility](#14-appendix-layout-api-compatibility)

---

## 1. What it is and what it fixes

`dsh-project-control` is a DeepSeek Harness plugin. It keeps the state a long
project session loses first — **decisions and their rationale, constraints,
contracts, module ownership, the next step** — as plain Markdown/JSON under
`<projectRoot>/.dsh/`, outside the model context. Before each request it injects
a compact brief back in.

| Pain | What the plugin does |
|---|---|
| Compaction keeps a generic summary and drops the "why" | State lives in files; compaction cannot touch it. A handoff is written at `compaction/end` and a resume brief is injected next request |
| New sessions start cold and ask the same questions | A project/module brief is injected automatically; detail is fetched with `project_recall` |
| Modules compete for one context window | Module cards plus cwd binding scope each session to its module |
| Project knowledge is invisible or dumped into AGENTS.md | Small always-on brief + on-demand tools, keyword recall and generated skills |
| Interface changes are discovered at integration time | `breaking` contracts surface in the brief of every dependent module |

**Non-goals**: no embeddings or vector database, no network calls, no system
prompt rewriting, no custom session event types, no replacement for the static
rules in `AGENTS.md`.

---

## 2. Install, upgrade, remove

### 2.1 Requirements

- DeepSeek Harness (desktop or `dsh web`) with the plugin manager;
- Node.js 22.19+ or 24+ (as required by Harness);
- A plain project directory is enough. Git and a `git` executable are only
  needed for worktree isolation.

### 2.2 Install

**npm (recommended)**

```bash
dsh plugin --profile web add dsh-project-control
```

**Git**

```bash
dsh plugin --profile web add git+https://github.com/echothesky/dsh-project-control.git
```

**Local checkout** (development)

```bash
dsh plugin --profile web add /absolute/path/to/dsh-project
```

Or in the Harness UI: **Settings → Plugins → Add plugin**, search
`dsh-project-control`.

### 2.3 First launch

Restart the app once after installation. Harness caches package manifests for
the Host lifetime, so the "Project memory" client tab joins the boot graph only
after a restart.

Verify:

1. **Settings → Plugins** lists **Project Memory / 项目记忆** as enabled;
2. Any conversation shows a **Project memory** view tab (after Chat, Trajectory,
   Context, Fleet);
3. Say "remember that this project uses pnpm" and confirm the agent calls
   `project_remember`.

### 2.4 Upgrade

```bash
# npm
dsh plugin --profile web update dsh-project-control@latest

# Git
dsh plugin --profile web add git+https://github.com/echothesky/dsh-project-control.git
```

- Host-only code changes: hot reload (or toggle the bundle off/on);
- `dsh.client` declaration changes: restart once;
- Client bundle content changes: refresh the page.

Reload a local checkout without restarting:

```text
Settings → Plugins → dsh-project-control → disable → enable
```

### 2.5 Remove

```bash
dsh plugin --profile web remove dsh-project-control
```

Removal **does not delete** `<projectRoot>/.dsh/project/`; the data stays in
files and is available again after reinstall.

---

## 3. Five-minute quick start

### Step 1 — Write three memories

Say something like:

```text
Remember: this project always uses pnpm, never npm.
  → project_remember(type="constraint", title="Use pnpm", body="...")

Record this decision: no vector search; a few hundred entries are fine with keywords.
  → project_remember(type="decision", title="No vector search", body="rationale / alternatives / impact")
```

Entries appear under `<projectRoot>/.dsh/project/entries/`, one file each.

### Step 2 — Watch the brief

The next request receives an injected brief (visible in the log as a
`user/message` carrying `data-dsh-project="brief"`):

```text
项目简报（自动生成；细节用 project_recall 查询）
目标：…
硬约束：
- Use pnpm
最近决策：
- dec-… No vector search
索引：2 条（决策 1 / 约束 1 / …）· 用法：project_recall(query, type?, module?, limit?)
```

Later changes arrive as `brief-update`; after compaction as `resume`.

### Step 3 — Recall

```text
Why did we avoid vector search?
  → project_recall(query="vector search")
```

The tool returns id, title, summary and path; the model reads the body only when
it needs detail.

### Step 4 — Status

```text
/project
```

Shows entry counts, current module binding, brief size and the five most recent
entries.

### Step 5 — Handoff

```text
/handoff Next: wire project_recall into the board
```

Or let the model call `project_handoff`. The snapshot goes to
`.dsh/project/handoff/sessions/<session>.md`; a module-bound session also mirrors
it to `.dsh/project/handoff/modules/<module>.md` for the next session in that
module.

---

## 4. Core concepts

### 4.1 Brief

- **Layered**: project layer (goal, global constraints, module map) plus module
  layer (module goal, next step, module decisions/constraints/questions).
- **Budget in characters** (default 1200), not tokens — CJK is not underestimated.
- **Injection**: appended as a sourced `user/message` in `agent/pre-step`; the
  system prompt is never rewritten, so the prefix KV cache survives.
- **Idempotent**: each injection carries a digest; a resumed session that already
  shows the same digest is not injected again.
- **Compaction-safe**: the brief can be compacted away; that is expected. Truth
  stays in files and is restored by the resume brief.
- **Automatic recall**: when `autoRecall` is enabled, prompt keywords and
  `scope` matches against the bound module / recent file activity can append a
  separate `auto-recall` reminder with at most `autoRecallMaxHits` active entries.

### 4.2 Entries

One Markdown file per entry: frontmatter plus body.

| Type | Use | Typical status |
|---|---|---|
| `decision` | Conclusion with rationale, alternatives, impact | `active` / `rejected` / `superseded` |
| `constraint` | Hard technical, process or compliance rule | `active` |
| `glossary` | Terms, abbreviations, domain concepts | `active` |
| `question` | Open question or pending confirmation | `active` |
| `contract` | A module's outward interface and changes | `proposed` / `active` / `breaking` |
| `note` | Process log, verification result, temporary context | `active` |

Frontmatter: `id`, `type`, `title`, `status`, `tags`, `created`, `updated`,
`supersedes`, `superseded_by`, `scope`, `module`, plus optional `reviewAfter`,
`expiresAt`, `confidence` and contract-only `key`, `version`, `breaking`,
`migration`. Legacy files without the new fields work unchanged.

### 4.3 Modules

A module card lives at `.dsh/project/modules/<id>.md`:

- `path`: the project-relative directory the module owns, used for cwd binding;
- `owner`, `status`, `deps`, `goal`, `contract` (text), `nextStep`.

`project_module update` validates `deps`: every dependency must already exist,
self-dependencies are rejected, and cycles fail with the full directed path
(for example `module dependency cycle: beta → gamma → beta`) before any file is
written.

**Session binding order**:

1. explicit binding (`/module use <id>` or `project_module action=bind`, stored in
   `sessions.json`);
2. the longest module `path` containing the session cwd;
3. project level (unbound = integration session).

The module layer of the brief contains that module's goal, next step, decisions,
constraints and open questions, plus breaking contracts from its dependencies.
An unbound session sees project-level entries and the module map only. Bind a
module, or pass `module: "*"` to `project_recall`, to search module-owned memory.

**Subagents and teams.** Subagent/AgentTeams member sessions inherit the parent
module binding (or the parent's persisted explicit binding when it is offline).
They get a read-only `inherited` brief capped by `subagentBriefChars`, plus
automatic recall in the inherited scope. Memory writes, handoffs, module
mutation/open and non-dry-run export are rejected in those sessions; reads,
recall and export dry runs still work. Side conversations and rewind children
keep the previous no-injection behavior.

### 4.4 Contracts

A contract is a `type: contract` entry with one of three statuses:

- `proposed`: under discussion;
- `active`: current;
- `breaking`: incompatible change.

Contracts can additionally carry structured metadata while keeping their free
Markdown body:

| Field | Meaning |
|---|---|
| `key` | Stable interface key, e.g. `billing-api` |
| `version` | Optional version label, e.g. `2.0.0` |
| `breaking` | Breaking-change summary |
| `migration` | Migration steps |

`project-contracts` groups contracts by module in dependency-topological order
(dependencies before consumers, project-level first) and sorts within a group
by key/id, so timestamp-only card updates do not reshuffle the generated skill.

A `breaking` contract surfaces in the brief of its own module and of every module
that lists it in `deps`:

```text
依赖契约变更：
- docs Entry defaults to the bound module (breaking)
```

Unbound integration sessions see every breaking contract (as `契约告警`).

### 4.5 Handoff

Each session writes `handoff/sessions/<session>.md`: goal, module, next step,
contracts, open questions, recent decisions, active files (project-relative,
latest five) and the last user instruction. A module-bound session mirrors its
latest snapshot to `handoff/modules/<module>.md`; a new session in that module can
pick it up, while an unrelated unbound session cannot. The periodic counter is
stored in `handoff/sessions/<session>.turns.json`, so restarts do not reset it.

**Triggers**:

- `compaction/end` (automatic, recommended);
- every `handoffEveryTurns` turns (default 10);
- manual `/handoff` or `project_handoff`.

The next request after a compaction receives a `resume` brief (default ≤300
characters): goal, module, next step, active files, recent decisions, contract
changes.

### 4.6 Skills

`project_export` writes under `<projectRoot>/.dsh/skills/`:

```
module-<id>/SKILL.md        one per module: goal, contract, next step, decisions, constraints, questions
project-contracts/SKILL.md  structured contracts in stable module dependency order
project-memory/SKILL.md     how to use the tools, commands and layout
```

Only name and description stay resident in the skill catalog; bodies load when the
model calls the `skill` tool. Writes trigger a debounced re-export (1.5 s).
The plugin also registers an explicit `dsh-project-control-skills` provider that
walks up from the viewing cwd to the nearest `.git` or `.dsh/project` and scans
that root's `.dsh/skills`; nested sessions without a `.git` marker therefore
still discover exported skills. Its results are intentionally non-cacheable.

### 4.7 Data is files

| Path | Purpose |
|---|---|
| `.dsh/project/brief.notes.md` | Human-pinned goals and hard rules (≤300 chars recommended) |
| `.dsh/project/entries/<type>/<id>.md` | Entries |
| `.dsh/project/modules/<id>.md` | Module cards |
| `.dsh/project/sessions.json` | Explicit session → module bindings |
| `.dsh/project/worktrees.json` | Tracked isolated worktrees: session, module, branch, path, base commit |
| `.dsh/project/.write.lock` | Transient cross-process write lease (removed on release) |
| `.dsh/project/handoff/sessions/<session>.md` | Per-session handoff (canonical) |
| `.dsh/project/handoff/sessions/<session>.turns.json` | Persisted periodic-handoff counter |
| `.dsh/project/handoff/modules/<module>.md` | Latest handoff mirrored for a module |
| `.dsh/project/catalog.json` | Derived index, rebuildable |
| `.dsh/project/brief.md` | Human-readable mirror of the current brief |
| `.dsh/project/cache/search-index-v1.json` | Derived BM25F index; delete to rebuild |
| `.dsh/project/cache/auto-recall-stats.json` | Derived auto-recall observability counters |
| `.dsh/project/cache/brief-history.json` | Privacy-safe brief change summaries (counts/ids/titles only) |
| `.dsh/project/usage.json` | Access-count / last-used sidecar (never rewrites entries) |
| `.dsh/project/reviews/<backupId>/` | Optional archive backups and restore manifest |
| `.dsh/backups/project-control-migrate-*/` | Pre-migration backups + manifest created by `project_migrate` apply |
| `.dsh/skills/` | Generated skills |

`projectRoot` is the nearest ancestor containing `.git` or an existing
`.dsh/project`; without either, the session working directory is used.

---

## 5. Tool reference

You normally do not call these by hand — say "remember …" or "look up …" and the
model chooses the tool.

### 5.1 `project_remember`

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `type` | enum | ✅ | `decision`/`constraint`/`glossary`/`question`/`contract`/`note` |
| `title` | string | ✅ | One-line conclusion, ≤80 chars |
| `body` | string | ✅ | Markdown body, ≤4000 chars |
| `tags` | string[] | | Up to 8 retrieval tags |
| `status` | enum | | `active` (default) / `rejected` / `proposed` / `breaking` |
| `supersedes` | string[] | | Entry ids replaced by this one; they become `superseded` |
| `scope` | string[] | | Path prefixes, path globs (`*`, `?`, `**`), module ids or `tag:<module-tag>`. Matching active files / the bound module boosts recall ranking and enables automatic recall |
| `module` | string | | Owning module id; defaults to the bound module, `"none"` for project level |
| `reviewAfter` | ISO string | | When this entry should be reviewed; due items are reported by `project_audit` without expiring them |
| `expiresAt` | ISO string | | After this instant the entry leaves briefs, ordinary recall and automatic recall; explicit `status` can still retrieve it |
| `confidence` | number | | Optional 0–1 confidence score; low-confidence active entries are review/prune candidates |
| `key`, `version`, `breaking`, `migration` | strings | | Contract-only structured interface metadata; rejected for other entry types |

Returns `{ id, path, type, entries, briefChars, module }`. Example:

```json
{
  "type": "decision",
  "title": "Budget the brief in characters, not tokens",
  "body": "## Decision\n…\n## Rationale\n…\n## Alternatives\n…\n## Impact\n…",
  "tags": ["context", "budget"],
  "module": "host-core"
}
```

### 5.2 `project_recall`

| Parameter | Meaning |
|---|---|
| `query` | Keywords ranked by local BM25F (Chinese unigram/bigram indexing, ASCII words, field weights); whole-token gating preserves phrase precision |
| `type` | Restrict to one entry type |
| `tags` | Match any of these tags |
| `status` | Filter by status: `active` (default) / `rejected` / `superseded` / `any`. With no explicit `status`, expired active entries are hidden; explicit `status` includes them |
| `limit` | 1–10, default 5 |
| `includeBody` | Include up to 800 characters of body |
| `module` | Module id / `"*"` across modules / `"none"` project level; defaults to the bound module |

Returns `{ hits: [{id,type,title,status,tags,summary,path,module,updated}], total, hint }`.

> Recall returns summaries and paths, not full bodies; the model reads the file
> when it needs detail.

The local index is a derived cache. It reconciles entries by mtime+size,
rebuilds automatically when missing/corrupt, and falls back to the original
Markdown scan when `searchIndex: false` or the index cannot be used. Writable
sessions update the `usage.json` sidecar (`accessCount`, `lastUsedAt`); read-only
and subagent sessions perform no cache/usage/stats writes. Expired entries stay
on disk for history and audit but are excluded from ordinary recall and
automatic recall.

### 5.3 `project_handoff`

| Parameter | Meaning |
|---|---|
| `nextStep` | The single next action (≤200 chars) |
| `note` | Used as the next step when `nextStep` is absent |
| `injectResume` | Force a resume brief on the next request |

Returns `{ path, generated, reason, nextStep, activeFiles, openQuestions }`.

### 5.4 `project_module`

| `action` | Extra parameters | Meaning |
|---|---|---|
| `list` | — | Modules, entry counts and contracts |
| `get` | `id` | One module card |
| `update` | `id` + any field | Create or update a card |
| `bind` | `id` or `"none"` | Explicitly bind/unbind this session |
| `open` | `id`, `worktree?` | Open a new module session (optionally isolated) |
| `worktrees` | — | List tracked worktrees with exists/dirty/live/stale/age flags |
| `close` | `id` (module id) or `sessionId`, `force?` | Close one tracked worktree; refuses dirty/live unless forced |

`update` fields: `title`, `path`, `owner`, `status`
(planned/active/paused/done), `deps`, `goal`, `contract`, `nextStep`, `tags`.
`deps` must name existing modules; self-dependencies and cycles are rejected
with the complete directed path. `list` includes any dependency errors found in
hand-edited cards.

`worktrees` tracks the session id, module, branch, checkout path and creation
time in `.dsh/project/worktrees.json`. `close` first inspects `git status`
(ignoring the plugin-owned `.dsh` memory attachment) and refuses uncommitted
changes or a still-live member session unless `force: true`; it runs
`git worktree remove` (force only when requested) and then non-force
`git branch -d`, so unmerged branch history is kept. If the path already
vanished it prunes stale administrative metadata. A tracked module with
multiple worktrees requires passing `sessionId`.

### 5.5 `project_export`

| Parameter | Meaning |
|---|---|
| `target` | `all` (default) / `modules` / `contracts` / `project` |
| `module` | Limit module skills to one module |
| `dryRun` | Return the file list without writing |

Returns `{ written: [{name,path}], hint }`.

### 5.6 `project_audit`

Read-only health report; never writes or deletes. Optional `maxIssues` (1–500,
default 100) limits only the rendered text. Returns `{ok, checkedAt, entries,
modules, summary:{total,errors,warnings,infos}, issues:[{code,severity,message,
entryId,module,path}]}`.

Reported codes include:

- lifecycle: `expired-active`, `review-due`, `stale-active`, `unarchived-note`,
  `invalid-date`, `invalid-confidence`, `empty-body`;
- duplicates: `duplicate-id`, `duplicate-title`, `duplicate-body`,
  `near-duplicate` (character-trigram Jaccard ≥ 0.82);
- links/modules: `broken-supersedes`, `broken-superseded-by`,
  `superseded-without-link`, `unknown-module`, `orphan-module`;
- dependencies: `unknown-dependency`, `self-dependency`, `dependency-cycle`.

### 5.7 `project_review`

| Parameter | Meaning |
|---|---|
| `action` | `report` (default, read-only preview) / `apply` / `restore` |
| `rules` | For report/apply: `expired`, `low-confidence`, `stale-note`; default `expired` + `low-confidence` |
| `backupId` | Required for `restore`, taken from the `apply` result |

Preview always works and lists candidate ids with their rule. `apply` and
`restore` require `reviewEnabled: true`, a writable session and are blocked in
read-only/subagent sessions. `apply` copies selected files to
`.dsh/project/reviews/<backupId>/entries/...`, writes `manifest.json`, then
removes them from canonical `entries/`. `restore` refuses conflicting existing
files, writes originals back, and leaves the backup/manifest for audit.

### 5.8 `project_migrate`

| Parameter | Meaning |
|---|---|
| `action` | `report` (default, read-only) / `apply` |

Inspects `sessions.json`, `catalog.json`, `usage.json`,
`cache/auto-recall-stats.json`, `cache/brief-history.json` and the derived search
index for legacy/missing/outdated `schemaVersion` shapes. `report` returns the
exact file list and changes without writing. `apply` requires a writable session,
copies every changed file under `.dsh/backups/project-control-migrate-*/` with a
manifest, then rewrites current `schemaVersion: 1` files atomically (or deletes a
legacy derived search index so it rebuilds). It is idempotent; current state
reports nothing to migrate.

---

## 6. Command reference

| Command | Effect |
|---|---|
| `/project` | Status: counts, module binding, brief size, recent entries |
| `/project export [all\|modules\|contracts\|project]` | Re-export skills |
| `/project doctor` or `/project audit` | Read-only audit report; safe in read-only/subagent sessions |
| `/project prune [rules]` | Preview archive candidates without writing |
| `/project prune --apply [rules]` | Archive with backup; requires `reviewEnabled: true` |
| `/project restore <backupId>` | Restore an archived batch; requires `reviewEnabled: true` |
| `/handoff [next step]` | Write a handoff snapshot |
| `/module` or `/module list` | List modules and the current binding |
| `/module use <id>` | Bind this session to a module |
| `/module use none` | Clear the explicit binding (cwd rule applies again) |
| `/module open <id>` | Open a session bound to the module |
| `/module open <id> --worktree` | Open it in an isolated Git worktree |
| `/module worktrees` | List tracked worktrees, live/dirty/stale state and age |
| `/module close <module\|sessionId> [--force]` | Close a tracked worktree; dirty/live checks apply |

Commands act on the current session and never create model messages.

---

## 7. Web panel

Location: conversation view tabs → **Project memory** (order 40, after
Context/Fleet).

Contents:

- **Stats**: entries, modules, brief size, current binding (module + source);
- **Latest handoff card**: generated time, reason, next step, active files;
- **Dependency graph**: SVG nodes/edges from module `deps`; breaking providers
  are red, modules on a breaking dependency chain are highlighted, and the
  affected path/contracts are listed. Cycles, self-deps and dangling deps are
  listed in a red error box;
- **Automatic recall**: enabled/disabled, max hits/chars/min score/log flag and
  stats tiles (checks, with tokens, injected reminders, entries, zero-hit,
  deduped, restored after compaction) plus recently injected entry ids with
  score and source-field names and resolved entry title (no raw prompt/body);
- **Recent brief changes**: timestamp, form (`brief`/`brief-update`/`resume`),
  chars, active count and added/removed decision/question/contract titles from
  the privacy-safe history; bodies and pinned `brief.notes.md` text are never
  stored;
- **Editable form**: Add entry, Edit, Supersede, Reject, Restore, Mark stale,
  Preview diff, Save/Cancel and Re-export skills. The form edits type/status/
  module, title/body Markdown, tags/scope lists, confidence, review/expiry
  timestamps and contract structured fields. Supersede creates a new record
  pointing at the old id and marks the old one superseded;
- **Interaction feedback**: buttons, filter chips and entry rows expose hover,
  pressed, keyboard focus-visible, disabled and busy states; chips use
  `aria-pressed` with a check mark and rows use `aria-expanded`/`aria-busy`.
  Async buttons show a spinner and action-specific label, reject duplicate
  clicks and announce completion in a dismissible viewport-fixed toast
  (`role=status` for success, `role=alert` for errors, staying until closed).
  Opening the editor scrolls to it and focuses the title; preview/save reveal
  the diff panel. Motion is reduced under `prefers-reduced-motion`;
- **Search**: id/title/summary/tags/module/key/scope;
- **Type filter**: all, decision, constraint, glossary, question, contract, note;
- **Module filter**: all modules / one module;
- **Rows**: type, status and module badges, id, update time, tags, `scope`,
  confidence, review/expiry timestamps (due/expired highlighted), access count
  and last-used time, summary; click to expand structured contract metadata and
  the full body;
- **Refresh** button.

The read routes are read-only; writes go through `POST
/dsh-project/api/mutate` with `{sessionId, action, id?, entry?, target?, ...}` and
actions `preview`, `create`, `update`, `reject`, `restore`, `mark-stale`,
`supersede`, `export`. Previews return line diff rows and never write. DSH's
WebServer already protects every route with authenticated HttpOnly Cookie +
Host/Origin/Sec-Fetch-Site checks (`auth: 'required'`); the mutation handler
additionally requires an `owner` peer principal, exact JSON content type, a
bounded 64 KiB body and the same-origin `x-dsh-project-api: mutate` header. It
reuses `assertWritable` (read-only/subagent writes → 403), the per-project
queue + cross-process lock and atomic writes. The browser never supplies a
project root or file path. Data comes from the Host API under
`/dsh-project/api/*`.

If the tab does not appear after the first install: restart the app once. After
later bundle changes: refresh the page.

---

## 8. Hand-editing and file formats

Everything is editable by hand. With `watchProjectFiles: true` (default) a
recursive watcher invalidates brief/module/search caches when canonical entries,
modules, `brief.notes.md`, `sessions.json` or handoff files change and schedules
auto-export when `autoExport` is enabled. If recursive watching is unsupported
the TTL/mtime-size reconciliation still picks edits up on the next lookup; run
`/project export` or `project_export` for immediate manual re-export.

### 8.1 brief.notes.md

```markdown
Goal: give the team a searchable project memory.
Hard rules: local files only; no vector search; no custom session events.
Current stage: v0.2.0 released.
```

Keep it short (≤300 characters); it enters the brief verbatim.

### 8.2 Entry template

```markdown
---
id: dec-20261022-101500-a1b2
type: decision
title: Budget the brief in characters, not tokens
status: active
tags: [context, budget]
created: 2026-10-22T10:15:00.000Z
updated: 2026-10-22T10:15:00.000Z
supersedes: []
superseded_by: null
scope: []
module: host-core
key: null
version: null
breaking: null
migration: null
reviewAfter: null
expiresAt: null
confidence: null
---

## Decision
…

## Rationale
…

## Alternatives
…

## Impact
…
```

**Superseding**: put the old id in `supersedes`; the old entry becomes
`status: superseded` with `superseded_by: <new id>`.

### 8.3 Module card template

```markdown
---
id: host-core
title: Host core
path: packages/dsh-project
owner: lead
status: active
deps: [docs]
tags: [host]
updated: 2026-10-22T10:00:00.000Z
---

## 模块目标
…

## 对外提供
…

## 当前下一步
…
```

`path` drives cwd binding. Without `path`, the card can only be bound explicitly.

### 8.4 Contract entry

```markdown
---
id: ctr-20261022-110000-c3d4
type: contract
title: Module card format and sections
status: active
tags: [contract, modules]
module: docs
key: docs-card-format
version: 1.0.0
breaking: null
migration: null
reviewAfter: null
expiresAt: null
confidence: 0.9
---

## Interface
- Card path: `.dsh/project/modules/<id>.md`
- Sections: goal, outward interface, next step

## Constraints
Field names and order stay stable; new fields must be backward compatible.
```

For incompatible changes set `status: breaking`, fill the structured `breaking`
summary and `migration` steps (they appear in `project-contracts`), and keep the
free-form body for interface semantics. Existing entries without these fields
need no migration.

### 8.5 sessions.json

Written by commands/tools; not meant for hand-editing:

```json
{
  "schemaVersion": 1,
  "sessions": {
    "session-xxxx": { "module": "host-core", "updated": "2026-10-22T10:00:00.000Z" }
  }
}
```

### 8.6 handoff/

Handoffs are generated per session under `handoff/sessions/<session>.md`.
Module-bound sessions also mirror the latest text to
`handoff/modules/<module>.md`. Both are readable and useful as references, but
hand edits are overwritten by the session's next handoff. `handoff/latest.md` is
legacy: it is read only when its `session` matches the current session.

### 8.7 What to commit

- `.dsh/project/`: **commit** — shared memory, reviewable, traceable;
- `.dsh/skills/`: derived; commit or ignore, committing makes reviews easier;
- `catalog.json`, `cache/`, `usage.json`: derived and rebuildable; committing is
  optional, ignoring them avoids churn;
- `reviews/<backupId>/`: archive backups + manifests; keep locally for rollback
  (or commit intentionally if you want archived history versioned);
- Never store secrets — the store usually ends up in Git.

---

## 9. Configuration and tuning

Configuration lives on the `dsh-project` bundle row:

```yaml
- id: dsh-project
  name: dsh-project-control
  config:
    maxBriefChars: 1200
    maxRecallHits: 5
    resumeBriefChars: 300
    autoHandoff: true
    handoffEveryTurns: 10
    autoExport: true
    autoExportDelayMs: 1500
    autoRecall: true
    autoRecallMaxHits: 2
    autoRecallChars: 360
    autoRecallMinScore: 4
    autoRecallLog: false
    autoRecallStats: true
    briefHistory: true
    subagentBriefChars: 600
    searchIndex: true
    usageTracking: true
    reviewEnabled: false
    reviewConfidenceThreshold: 0.4
    auditStaleDays: 180
    auditNoteAgeDays: 30
    worktreeAutoCleanupDays: 0
    watchProjectFiles: true
    readOnly: false
```

| Field | Default | Tuning |
|---|---|---|
| `maxBriefChars` | 1200 | 600–800 for small/short projects; 1600 for large multi-module ones (paid every request) |
| `maxRecallHits` | 5 | Keep 5 for broad queries; use `includeBody` or better keywords for weak recall |
| `resumeBriefChars` | 300 | 400 if compactions are frequent; stay ≤500 |
| `autoHandoff` | true | Disable for very long projects with rare compactions and use manual `/handoff` |
| `handoffEveryTurns` | 10 | Lower to 5 for long tasks |
| `autoExport` | true | Disable if writes should not touch disk; export manually |
| `autoExportDelayMs` | 1500 | Raise to 3000 for batch writes |
| `autoRecall` | true | Disable to rely on explicit `project_recall` only |
| `autoRecallMaxHits` | 2 | Lower to 1 for very small-context sessions; raise to 3–5 for broad recall |
| `autoRecallChars` | 360 | Character budget for the reminder body; keep below `maxBriefChars` |
| `autoRecallMinScore` | 4 | Raise to 6–8 to suppress body-only hits; lower to 2–3 only if recall is too sparse. Scope matches add 8 |
| `autoRecallLog` | false | Enable for an info log line per check with tokens count, ids and score-source fields |
| `autoRecallStats` | true | Derived counters in `cache/auto-recall-stats.json`; set false to disable writes |
| `briefHistory` | true | Privacy-safe brief summaries in `cache/brief-history.json`; set false to disable |
| `subagentBriefChars` | 600 | Smaller brief budget for inherited read-only subagent/team sessions (capped by `maxBriefChars`) |
| `searchIndex` | true | Local BM25F index; set false to force the Markdown scan fallback or for troubleshooting |
| `usageTracking` | true | Maintain sidecar `usage.json` for `accessCount` / `lastUsedAt`; never rewrites entry content |
| `reviewEnabled` | false | Must be true to apply/restore `project_review` or `/project prune --apply`; previews always work |
| `reviewConfidenceThreshold` | 0.4 | Active entries below this confidence are candidates for the `low-confidence` rule |
| `auditStaleDays` | 180 | Age threshold (days) for `stale-active` audit findings |
| `auditNoteAgeDays` | 30 | Age threshold for active notes (`unarchived-note`) and the `stale-note` review rule |
| `worktreeAutoCleanupDays` | 0 | When >0, throttled hourly sweep closes non-live clean tracked worktrees older than this; dirty ones stay |
| `watchProjectFiles` | true | Recursive direct-edit watcher for cache invalidation/auto export |
| `readOnly` | false | Set true for read/inject/recall only; blocks all tool, command and automatic memory writes (`project_export` dryRun still works) |

---

## 10. Workflows in practice

### 10.1 Long tasks: when to record

Record:

- **Conclusions**: which option, why, what was rejected (`decision`);
- **Hard rules**: stack, layout, compliance (`constraint`);
- **Interfaces**: what a module provides and how it changes (`contract`);
- **Open questions**: things a human must decide (`question`);
- **Terms**: ambiguous abbreviations (`glossary`).

Avoid: transient command output, facts obvious from code, rapidly changing
progress numbers.

Say:

```text
Record that decision, including the rationale and the rejected alternative.
```

### 10.2 After compaction

1. Run `/compact` (or wait for automatic compaction);
2. The next request receives a `resume` brief; the current session's
   `handoff/sessions/<session>.md` has
   `reason: compaction`;
3. If the resume brief is not enough, ask the model to read
   `.dsh/project/handoff/sessions/<session>.md` or call `project_recall`.

### 10.3 Manual handoff and new sessions

```text
/handoff Next: implement pagination for project_recall
```

For a new session in the same module, start with:

```text
Read .dsh/project/handoff/modules/<module>.md and continue from its next step.
```

Or call `project_handoff(injectResume=true)` to inject a resume brief
automatically.

### 10.4 Modular development

1. **Split**: ask the model for 3–12 modules by directory/responsibility and
   create cards with `project_module action=update` (`path` required);
2. **Bind**: open a session in the module directory (cwd binding) or run
   `/module use <id>`;
3. **Parallelize**: one session per module; use
   `/module open <id> --worktree` for high-conflict modules; with Agent Teams tell
   each teammate its module brief and align task `write_scopes` with module paths;
4. **Change contracts**: write a `type=contract, status=breaking` entry; dependent
   modules see it on their next request;
5. **Integrate**: `/module use none` to become the project-level session, review
   all breaking contracts, run tests and merge.

### 10.5 Teach the agent your habits

Put behavior rules in `brief.notes.md`, for example:

```text
After every confirmed technical decision, call project_remember(type="decision")
with rationale and alternatives. Before changing an interface, write a contract
entry and check dependency contracts for cross-module changes.
```

Because this text rides in every brief, the model keeps following it.

### 10.6 Division of labor with AGENTS.md

| Content | Where |
|---|---|
| Style, layout, commit rules (static) | `AGENTS.md` |
| Decisions, rationale, contracts, next step (dynamic) | `.dsh/project/` |

Do not put dynamic state in `AGENTS.md`: it is paid in full every request and does
not track the work.

### 10.7 With dsh-context

If `dsh-context` is installed, use its Context panel to see how many tokens the
brief costs and how the composition changes around compaction — useful when
tuning `maxBriefChars`.

---

## 11. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| No brief injected at all | No `.dsh/project`; no entries; side conversation/rewind child (skipped by design); plugin disabled | Write one memory; check Settings → Plugins; observe in a root, module or subagent session |
| No brief on the very first request | A first step with no user message opens no step | Send a message first; the next step injects |
| A memory is missing from the brief | `status` is not `active`; belongs to another module; truncated by budget | Check status/module; raise `maxBriefChars` temporarily |
| Brief too long/short | Budget or truncation order | Tune `maxBriefChars`; keep goals/rules in `brief.notes.md` |
| Wrong module binding | cwd not under the module `path`; stale explicit binding | `/module list`; `/module use <id>` or `use none` |
| No breaking-contract notice | Session unbound; `deps` missing on the dependent card; wrong `module` on the contract; status not `breaking` | Check card `deps` and contract frontmatter |
| Skills do not appear | Not exported; wrong target; watcher not refreshed; no `.git` root and cwd is a subdirectory | Run `project_export`; refresh the page; start sessions at the project root |
| Panel tab missing | First install without restart; bundle changed without refresh; load error in Settings → Plugins | Restart once; refresh; check the error and retry |
| Writes fail | `readOnly: true`; permissions; missing path | Check config and permissions |
| `/module open --worktree` fails | Not a Git repo; no `git`; bad module path | Verify repo and `path`; use plain `open` otherwise |
| Handoff not written | No compaction and turn threshold not reached; `autoHandoff: false` | Run `/handoff`; check config |
| No resume brief | Compaction still running; plugin just reloaded (in-memory state lost); first step had no message | Wait a step; call `project_handoff(injectResume=true)` |
| Duplicate entries | Model retried a write | Merge with `supersedes`; clean up by hand |

---

## 12. Best practices

1. **One fact per entry.**
2. **Title is the conclusion** — "Budget the brief in characters", not "discussion about budget".
3. **Four-part decisions**: decision / rationale / alternatives / impact.
4. **Contracts describe migration** — a `breaking` entry must say how to adapt.
5. **3–5 stable tags**, not sentences.
6. **Supersede instead of rewriting history.**
7. **Keep always-on text minimal**: only goals, hard rules and constraints belong in `brief.notes.md`.
8. **Stay under ~12 modules**: below ~1000 lines per module, coordination costs outweigh the benefit.
9. **Export regularly** — automatic by default; run `project_export` after bulk edits.
10. **No secrets in the store** — it usually goes into Git.

---

## 13. Data, backup, migration

- **Backup**: copy `<projectRoot>/.dsh/project/` (or commit it).
- **Migrate**: move the `.dsh/` directory; no database.
- **Multiple projects**: each keeps its own `.dsh/project/`.
- **Uninstall**: data is kept.
- **Rebuild indexes**: delete `catalog.json`, `.dsh/project/cache/`,
  `.dsh/project/usage.json` and `.dsh/skills/`; recall rebuilds the BM25F index
  and sidebar statistics on demand, then export again. Canonical entry Markdown
  files are never modified by these derived caches.
- **Archive rollback**: archived batches live under `.dsh/project/reviews/` with
  a manifest; restore with `project_review` or `/project restore <backupId>`
  while `reviewEnabled: true`. Never delete `reviews/` before confirming you no
  longer need rollback.
- **Schema migration**: run `project_migrate({action:"report"})` first; `apply`
  backs up every legacy/outdated state/cache file under
  `.dsh/backups/project-control-migrate-*/` then writes `schemaVersion: 1`.
  `catalog.json`, `usage.json`, recall statistics, brief history and the search
  index are derived; canonical Markdown entries need no field backfill.
- **Cross-process locking**: a `.write.lock` JSON lease records pid/host/token;
  the holder refreshes its mtime. Defaults wait up to 30 s and treat a lease
  older than 120 s as stale (renamed aside and removed). With `ctx.fs` active,
  project content reads/listings/atomic writes/deletes use the resolved
  `sandboxPolicy`; Node `fs` is the fallback and still implements lock
  `open(wx)`, mkdir/symlink/copy primitives absent from the fs interface.

---

## 14. Appendix: layout, API, compatibility

### 14.1 Layout

```
<projectRoot>/.dsh/
├── project/
│   ├── brief.notes.md
│   ├── entries/{decision,constraint,glossary,question,contract,note}/
│   ├── modules/
│   ├── sessions.json
│   ├── worktrees.json
│   ├── .write.lock (transient)
│   ├── handoff/sessions/<session>.md
│   ├── handoff/sessions/<session>.turns.json
│   ├── handoff/modules/<module>.md
│   ├── cache/search-index-v1.json
│   ├── cache/auto-recall-stats.json
│   ├── cache/brief-history.json
│   ├── usage.json
│   ├── reviews/<backupId>/manifest.json + entries/...
│   ├── catalog.json
│   └── brief.md
└── skills/
    ├── module-<id>/SKILL.md
    ├── project-contracts/SKILL.md
    └── project-memory/SKILL.md
```

### 14.2 HTTP API (used by the panel)

| Route | Parameters | Returns |
|---|---|---|
| `GET /dsh-project/api/state` | `sessionId` | Project dir, counts, entries (with lifecycle/contract/usage fields), modules (with deps/tags), binding, brief, handoff, `graph` (nodes/edges/breakingChains/errors) and `autoRecall` stats/config |
| `GET /dsh-project/api/entry` | `sessionId`, `path=entries/<type>/<id>.md` | Entry body |
| `POST /dsh-project/api/mutate` | JSON body `{sessionId, action, ...}`; headers `content-type: application/json`, `x-dsh-project-api: mutate`; owner auth cookie | `{ok:true, action, applied, id?, entry?, diff?, summary?, written?, ...}` or JSON error |

Registered only when the composition mounts `webServer`; paths are whitelisted and
confined to the project. `mutate` requires owner peer, at most 64 KiB body and
forwards only validated fields to the shared mutation service.

### 14.3 Compatibility

- Harness `^0.3.0-rc.3 || ^0.4.0-rc.1` (declared in `engines.dsh`; verified on
  `0.3.0-rc.3`, `0.3.0-rc.4` and `0.4.0-rc.1`);
- Node `^22.19.0 || >=24`;
- Depends on Host-provided `@deepseek-ai/dsh-llm` and `@deepseek-ai/dsh-tools`
  (peerDependencies).

### 14.4 Related docs

- [README](../README.md) / [中文 README](../README.zh-CN.md)
- [Design notes](dsh-project-design.md)
- Verification records: P0 / P1 / P2 / P0.5 / P3 / P4 (same directory)
- [Release notes](RELEASE-0.2.0.md) · [Changelog](../CHANGELOG.md)
