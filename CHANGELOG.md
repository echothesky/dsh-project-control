# Changelog

All notable changes to this project are documented here.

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
