/**
 * Model-facing tools and human slash commands registered by the Host plugin:
 * project_remember/recall/handoff/module/export/audit/review/migrate plus
 * /project, /handoff and /module commands. All definitions are closed over the
 * plugin runtime passed by lib/plugin.js.
 * @module dsh-project/lib/tools
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  activateContextFs,
  cp,
  deactivateContextFs,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  withContextSession,
} from './io.js'
import { withProjectWriteLock, writeAtomicFile } from './lock.js'
import { briefCache, buildBrief, countByType, refreshBriefMirror, renderInheritedInjection, renderInjection, writeBriefFile } from './brief.js'
import { REVIEW_RULES, applyProjectMigrations, applyReviewArchive, auditProject, formatReviewCandidates, isPlainObject, normalizeReviewRules, planProjectMigrations, planReview, renderAuditReport, restoreReviewArchive } from './governance.js'
import { collectActivity, handoffJobs, handoffMemory, performHandoff, readHandoffForSession, readTurnCount, renderResume, turnJobs, writeTurnCount } from './handoff.js'
import { autoRecallTokens, briefHistoryEvent, buildScopeContext, emptyAutoRecallStats, emptyBriefHistory, entryMatchesScope, invalidateSearchIndex, latestHumanText, loadRecallEntries, matchesFilters, queryTokens, rankEntriesWithSearchMemory, readAutoRecallStats, readBriefHistory, readUsage, recordBriefHistory, recordUsage, renderAutoRecall, scoreEntry, selectAutoRecall, updateAutoRecallStats } from './search.js'
import { clearAutoExports, createProjectSkillProvider, exportSkills, scheduleAutoExport } from './skills.js'
import { CONTRACT_METADATA_FIELDS, ENTRY_STATUS_VALUES, ENTRY_TYPES, MAX_TAGS, MAX_TITLE_CHARS, PROJECT_DIR, buildDependencyGraph, chooseModuleId, clampFloat, clampInt, clip, diffEntryText, digestOf, findDependencyCycle, hasOwnField, isEntryExpired, makeEntryRecord, markSuperseded, mintId, moduleCache, modulesFor, normalizeCreateInput, normalizedList, nowIso, projectFor, readEntries, readOptional, recordPath, renderEntry, resolveBinding, rootCache, summaryOf, updateEntryFromArgs, validateModuleGraph, worktreeSweepAt, writeCatalog, writeModuleCard, writeSessionBinding } from './store.js'
import { assertWritable, emptyToolResult, isSubagentSession, makeInjectedMessage, resolveBindingWithInheritance, sessionCwd, stateFor, visibleAutoRecallDigest, visibleBriefDigest } from './subagent-binding.js'
import { autoCleanupStaleWorktrees, closeTrackedWorktree, listTrackedWorktrees, openModuleSession, readWorktreesState } from './worktrees.js'
import { registerWebApi } from './web-api.js'

/**
 * Register every project-memory tool and command on the Cordis context.
 * @param {{
 *   ctx: any,
 *   config: any,
 *   ensureProjectWatcher: (project: any) => void,
 *   refreshAfterEntryStoreChange: (project: any, session: any) => Promise<void>,
 * }} runtime
 */
export function registerTools(runtime) {
  const { ctx, config, ensureProjectWatcher, refreshAfterEntryStoreChange } = runtime
  const registerTool = (definition) => {
    const original = definition.execute
    return ctx.tools.register({
      ...definition,
      execute(args, exec) {
        return withContextSession(exec?.agent?.session, () => original.call(definition, args, exec))
      },
    })
  }
  const registerCommand = (definition) => {
    const original = definition.handler
    return ctx.commands.register({
      ...definition,
      handler(invocation) {
        return withContextSession(invocation?.agent?.session, () => original.call(definition, invocation))
      },
    })
  }
    // ---- project_remember ----------------------------------------------------
    registerTool(
      defineTool({
        name: 'project_remember',
        description:
          'Persist one durable project memory entry under .dsh/project: a decision, constraint, glossary term, open question, or note. ' +
          'Use it whenever a durable fact would otherwise be lost to a new session or to context compaction. ' +
          'Write one fact per call with a one-line title and a structured body (decision / rationale / alternatives / impact).',
        parameters: {
          type: {
            type: 'string',
            required: true,
            enum: [...ENTRY_TYPES],
            description: 'Entry kind: decision | constraint | glossary | question | contract | note.',
          },
          title: {
            type: 'string',
            required: true,
            description: 'One-line conclusion, at most 80 characters.',
          },
          body: {
            type: 'string',
            required: true,
            description: 'Structured body in Markdown, at most 4000 characters.',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Up to 8 retrieval tags.',
          },
          status: {
            type: 'string',
            enum: ['active', 'rejected', 'proposed', 'breaking'],
            description:
              'Defaults to active. Contracts may be proposed or breaking; breaking surfaces a change notice in dependent modules. Rejected keeps the exploration on record.',
          },
          supersedes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Entry ids this entry replaces; they are marked superseded.',
          },
          scope: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional module or path prefixes this entry applies to.',
          },
          module: {
            type: 'string',
            description:
              'Module id this entry belongs to; defaults to the session-bound module. Use "none" for a project-level entry.',
          },
          reviewAfter: {
            type: 'string',
            description: 'Optional ISO date/time when this entry should be reviewed; overdue entries are reported by project_audit.',
          },
          expiresAt: {
            type: 'string',
            description: 'Optional ISO date/time after which this entry is expired and excluded from ordinary recall and automatic recall.',
          },
          confidence: {
            type: 'number',
            description: 'Optional confidence score between 0 and 1; low-confidence active entries are candidates for project_review.',
          },
          key: {
            type: 'string',
            description: 'Contract-only stable interface key (for example "billing-api"); kept in frontmatter for structured contract skills.',
          },
          version: {
            type: 'string',
            description: 'Contract-only version label (for example "1.2.0").',
          },
          breaking: {
            type: 'string',
            description: 'Contract-only breaking-change summary; surfaced by the structured contracts skill.',
          },
          migration: {
            type: 'string',
            description: 'Contract-only migration steps; surfaced by the structured contracts skill.',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              path: { type: 'string', required: true },
              type: { type: 'string', required: true },
              entries: { type: 'integer', required: true },
              briefChars: { type: 'integer', required: true },
              module: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [
            {
              type: 'text',
              text:
                `Remembered ${value.type} ${value.id} at ${value.path} (${value.entries} entries; brief ${value.briefChars} chars).` +
                ` Module: ${value.module.length > 0 ? value.module : '(project-level)'}.`,
            },
          ],
        },
        async execute(args, exec) {
          const agent = exec.agent
          const session = agent?.session
          if (session === undefined || session === null) throw new Error('project_remember requires an owning agent session')
          assertWritable(config, 'project_remember', session)
          const cwd = sessionCwd(ctx, session)
          if (cwd === null) throw new Error('project_remember cannot resolve the session working directory')
          const input = normalizeCreateInput(args)
          const type = input.type
            const project = await projectFor(cwd)
            ensureProjectWatcher(project)
            return withProjectWriteLock(project.dir, async () => {
            const binding = await resolveBinding(ctx, session, { ...project, hasProject: true })
            const moduleId = chooseModuleId(binding, args.module)
            await mkdir(join(project.dir, 'entries', type), { recursive: true })
  
            const id = mintId(type)
            const now = nowIso()
            const record = makeEntryRecord({ id, type, moduleId, args, input, now })
            const file = join(project.dir, 'entries', type, `${id}.md`)
            await writeAtomicFile(file, renderEntry(record))
  
            if (record.supersedes.length > 0) await markSuperseded(project.dir, record.supersedes, id)
  
            const entries = await readEntries(project.dir)
            await writeCatalog(project.dir, entries)
            briefCache.delete(project.dir)
            invalidateSearchIndex(project.dir)
            rootCache.delete(resolve(cwd))
  
            const updatedProject = { ...project, hasProject: true }
            const updatedBinding = await resolveBinding(ctx, session, updatedProject)
            const brief = await buildBrief(updatedProject, config, updatedBinding)
            if (brief !== null) await writeBriefFile(updatedProject, brief)
            scheduleAutoExport(ctx, config, updatedProject)
  
            return {
              id,
              path: recordPath(project.dir, file),
              type,
              entries: entries.length,
              briefChars: brief?.briefChars ?? 0,
              module: moduleId ?? '',
            }
          })
        },
      }),
    )
  
    // ---- project_recall ------------------------------------------------------
    registerTool(
      defineTool({
        name: 'project_recall',
        description:
          'Search durable project memory (decisions, constraints, glossary, open questions) stored under .dsh/project. ' +
          'Returns locations and short summaries, not full bodies: read the named file when the detail matters. ' +
          'Prefer this over re-deriving a past decision from conversation history.',
        parameters: {
          query: { type: 'string', description: 'Keywords; Chinese substrings work without tokenization.' },
          type: { type: 'string', enum: [...ENTRY_TYPES], description: 'Restrict to one entry kind.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Restrict to entries carrying any of these tags.' },
          status: {
            type: 'string',
            enum: ['active', 'rejected', 'superseded', 'any'],
            description: 'Filter by status. Defaults to active; use "any" to include every status.',
          },
          limit: { type: 'number', description: 'Maximum hits, 1-10; defaults to 5.' },
          includeBody: { type: 'boolean', description: 'Include up to 800 characters of body per hit.' },
          module: {
            type: 'string',
            description:
              'Module filter: a module id, "*" for all modules, or "none" for project-level entries. Defaults to the session-bound module.',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              hits: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string', required: true },
                    type: { type: 'string', required: true },
                    title: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    tags: { type: 'array', required: true, items: { type: 'string' } },
                    summary: { type: 'string', required: true },
                    path: { type: 'string', required: true },
                    updated: { type: 'string', required: true },
                    module: { type: 'string' },
                    body: { type: 'string' },
                  },
                },
              },
              total: { type: 'integer', required: true },
              hint: { type: 'string', required: true },
            },
          },
          render: (args, value) => {
            if (value.hits.length === 0) return [{ type: 'text', text: value.hint }]
            const lines = value.hits.map(
              (hit) => `- [${hit.module.length > 0 ? hit.module : 'project'}/${hit.type}/${hit.status}] ${hit.id} ${hit.title} — ${hit.summary} (${hit.path})`,
            )
            const header = args.query ? `Project memory hits for "${args.query}":` : 'Recent project memory entries:'
            return [{ type: 'text', text: `${header}\n${lines.join('\n')}\n${value.hint}` }]
          },
        },
        async execute(args, exec) {
          const agent = exec.agent
          const session = agent?.session
          if (session === undefined || session === null) return emptyToolResult('project_recall')
          const cwd = sessionCwd(ctx, session)
          if (cwd === null) return emptyToolResult('project_recall')
            const project = await projectFor(cwd)
            ensureProjectWatcher(project)
            if (!project.hasProject) {
            return {
              hits: [],
              total: 0,
              hint: 'No .dsh/project memory in this project yet. Use project_remember to create the first entry.',
            }
          }
          const binding = await resolveBinding(ctx, session, project)
          const requestedModule = typeof args.module === 'string' ? args.module.trim() : undefined
          let moduleFilter
          if (requestedModule === undefined) {
            moduleFilter = binding.module === null ? null : binding.module.id
          } else if (requestedModule === '*' || requestedModule === '') {
            moduleFilter = undefined
          } else if (requestedModule === 'none') {
            moduleFilter = null
          } else {
            const found = binding.modules.find((module) => module.id === requestedModule)
            if (found === undefined) {
              const known = binding.modules.map((module) => module.id).join(', ')
              return {
                hits: [],
                total: 0,
                hint: `Unknown module "${requestedModule}"${known.length > 0 ? `; known modules: ${known}` : '; no modules defined yet'}.`,
              }
            }
            moduleFilter = found.id
          }
          const now = Date.now()
          const persistDerived = config.readOnly !== true && !isSubagentSession(session)
          const loaded = await loadRecallEntries(project.dir, {
            useIndex: config.searchIndex,
            persist: persistDerived,
          })
          const entries = loaded.entries
          const statusFilter = args.status ?? 'active'
          const explicitStatus = args.status !== undefined
          const filtered = entries.filter(
            (entry) =>
              matchesFilters(entry, { ...args, status: statusFilter }) &&
              (moduleFilter === undefined || (entry.module ?? null) === moduleFilter) &&
              (explicitStatus || !isEntryExpired(entry, now)),
          )
          const query = typeof args.query === 'string' ? args.query.trim() : ''
          const limit = clampInt(args.limit, config.maxRecallHits, 1, 10)
          const activity = collectActivity(session, { cwd, projectRoot: project.root })
          const scopeContext = buildScopeContext({
            cwd,
            projectRoot: project.root,
            binding,
            files: activity.activeFiles,
          })
  
          let ranked = filtered
          if (query.length > 0) {
            if (loaded.memory !== null) {
              ranked = rankEntriesWithSearchMemory(loaded.memory, query, filtered, scopeContext, now)
            } else {
              const tokens = queryTokens(query)
              ranked = filtered
                .map((entry) => ({
                  entry,
                  score: scoreEntry(entry, tokens, entryMatchesScope(entry, scopeContext)),
                }))
                .filter((candidate) => candidate.score > 0)
                .sort((left, right) => right.score - left.score || String(right.entry.updated).localeCompare(String(left.entry.updated)))
                .map((candidate) => candidate.entry)
            }
          }
  
          const hits = ranked.slice(0, limit).map((entry) => ({
            id: entry.id,
            type: entry.type,
            title: entry.title,
            status: entry.status,
            tags: entry.tags,
            summary: summaryOf(entry),
            path: entry.path,
            module: entry.module ?? '',
            updated: entry.updated,
            ...(args.includeBody === true ? { body: clip(entry.body, 800) } : {}),
          }))
          const scopeNote =
            moduleFilter === undefined
              ? ''
              : requestedModule === undefined &&
                  moduleFilter === null &&
                  binding.module === null &&
                  binding.modules.length > 0
                ? 'Project-level scope only; pass module: "*" to search module-owned entries. '
                : `Module: ${moduleFilter === null ? 'project-level' : moduleFilter}. `
          const statusNote =
            args.status === undefined && statusFilter !== 'any'
              ? ' Defaults to active entries only; pass status: "any" to include rejected or superseded history.'
              : ''
          const hint =
            scopeNote +
            (hits.length === 0
              ? query.length > 0
                ? `No match for "${clip(query, 40)}" among ${filtered.length} entries. Try fewer keywords, or read ${PROJECT_DIR}/catalog.json for the full index.`
                : `No entries matched the filters (${filtered.length} scanned).`
              : ranked.length > hits.length
                ? `${ranked.length} matches; showing the top ${hits.length}.`
                : `${hits.length} match(es).`) +
            statusNote
          if (persistDerived && config.usageTracking && hits.length > 0) {
            try {
              await recordUsage(
                project.dir,
                hits.map((hit) => hit.id),
                'recall',
              )
            } catch (error) {
              try {
                ctx.logger.warn('dsh-project: usage statistics update skipped: %o', error)
              } catch {
                // statistics are best-effort and must never fail recall
              }
            }
          }
          return { hits, total: ranked.length, hint }
        },
      }),
    )
  
    // ---- project_handoff -----------------------------------------------------
    registerTool(
      defineTool({
        name: 'project_handoff',
        description:
          'Write a durable, session-scoped handoff snapshot under .dsh/project/handoff/sessions: goal, next step, open questions, recent decisions, active files, and the last instruction. ' +
          'Use it before a long pause, a manual summary, or a context switch, so another session can resume without replaying history. ' +
          'The next request receives a short resume brief only when injectResume is true (automatic injection follows a real compaction).',
        parameters: {
          nextStep: { type: 'string', description: 'The single next action, at most 200 characters.' },
          note: { type: 'string', description: 'Free-form context used as the next step when nextStep is absent.' },
          injectResume: { type: 'boolean', description: 'Force a resume brief on the next request.' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              generated: { type: 'string', required: true },
              reason: { type: 'string', required: true },
              nextStep: { type: 'string', required: true },
              activeFiles: { type: 'array', required: true, items: { type: 'string' } },
              openQuestions: { type: 'integer', required: true },
            },
          },
          render: (_args, value) => [
            {
              type: 'text',
              text:
                `Handoff written to ${value.path} (${value.reason}). ` +
                `Next step: ${value.nextStep.length > 0 ? value.nextStep : '(unset)'}. ` +
                `Active files: ${value.activeFiles.length > 0 ? value.activeFiles.join(', ') : '(none)'}.`,
            },
          ],
        },
        async execute(args, exec) {
          const agent = exec.agent
          const session = agent?.session
          if (session === undefined || session === null) throw new Error('project_handoff requires an owning agent session')
          assertWritable(config, 'project_handoff', session)
          const pendingHandoff = handoffJobs.get(session.id)
          if (pendingHandoff !== undefined) await pendingHandoff
          const result = await performHandoff(ctx, config, session, agent, {
            reason: 'manual',
            nextStep: args.nextStep ?? args.note,
          })
          if (args.injectResume === true) stateFor(session).pendingResume = true
          return {
            path: result.path,
            generated: result.generated,
            reason: result.reason,
            nextStep: result.nextStep,
            activeFiles: result.activeFiles,
            openQuestions: result.openQuestions,
          }
        },
      }),
    )
  
    // ---- project_module ------------------------------------------------------
    registerTool(
      defineTool({
        name: 'project_module',
        description:
          'Manage the project decomposition used to keep each session scoped: list modules, read one module card, or upsert a card ' +
          '(goal, owned path, owner, status, dependencies, next step). A session binds to the module whose path contains its working ' +
          'directory (longest match); an explicit binding overrides that. Module cards live in .dsh/project/modules/<id>.md.',
        parameters: {
          action: {
            type: 'string',
            required: true,
            enum: ['list', 'get', 'update', 'bind', 'open', 'worktrees', 'close'],
            description:
              'list all modules, get one card, upsert one card, bind this session to a module, open a new session in a module, list tracked worktrees, or close a tracked worktree.',
          },
          id: { type: 'string', description: 'Module id (required for get/update/bind/open), lowercase kebab-case.' },
          worktree: {
            type: 'boolean',
            description: 'For action "open": create an isolated Git worktree checkout for the new session.',
          },
          title: { type: 'string', description: 'Display title.' },
          path: { type: 'string', description: 'Project-relative directory this module owns; used for cwd binding.' },
          owner: { type: 'string', description: 'Owner label (person or agent).' },
          status: {
            type: 'string',
            enum: ['planned', 'active', 'paused', 'done'],
            description: 'Module status; defaults to active.',
          },
          deps: { type: 'array', items: { type: 'string' }, description: 'Module ids this module depends on.' },
          goal: { type: 'string', description: 'Module goal, kept in the brief for sessions bound to this module.' },
          contract: { type: 'string', description: 'What this module provides to other modules.' },
          nextStep: { type: 'string', description: 'Current next step, used by the brief and the resume snapshot.' },
          tags: { type: 'array', items: { type: 'string' } },
          sessionId: { type: 'string', description: 'For action "close": session id of the tracked worktree to remove.' },
          force: { type: 'boolean', description: 'For action "close": force removal even if the session is live or the worktree is dirty (commit history is never force-deleted).' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              modules: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string', required: true },
                    title: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    path: { type: 'string', required: true },
                    owner: { type: 'string', required: true },
                    nextStep: { type: 'string', required: true },
                    entries: { type: 'integer', required: true },
                  },
                },
              },
              module: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  title: { type: 'string', required: true },
                  status: { type: 'string', required: true },
                  path: { type: 'string', required: true },
                  owner: { type: 'string', required: true },
                  goal: { type: 'string', required: true },
                  contract: { type: 'string', required: true },
                  nextStep: { type: 'string', required: true },
                  deps: { type: 'array', required: true, items: { type: 'string' } },
                  tags: { type: 'array', required: true, items: { type: 'string' } },
                  entries: { type: 'integer', required: true },
                },
              },
              binding: {
                type: 'object',
                required: true,
                additionalProperties: false,
                properties: {
                  moduleId: { type: 'string', required: true },
                  source: { type: 'string', required: true },
                },
              },
              contracts: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string', required: true },
                    module: { type: 'string', required: true },
                    title: { type: 'string', required: true },
                    status: { type: 'string', required: true },
                    updated: { type: 'string', required: true },
                    key: { type: 'string' },
                    version: { type: 'string' },
                    breaking: { type: 'string' },
                    migration: { type: 'string' },
                  },
                },
              },
              worktrees: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string', required: true },
                    sessionId: { type: 'string', required: true },
                    moduleId: { type: 'string', required: true },
                    path: { type: 'string', required: true },
                    branch: { type: 'string', required: true },
                    repositoryRoot: { type: 'string', required: true },
                    createdAt: { type: 'string', required: true },
                    ageDays: { type: 'number', required: true },
                    exists: { type: 'boolean', required: true },
                    dirty: { type: 'boolean', required: true },
                    live: { type: 'boolean', required: true },
                    stale: { type: 'boolean', required: true },
                  },
                },
              },
              hint: { type: 'string', required: true },
            },
          },
          render: (_args, value) => {
            const lines = value.modules.map(
              (module) => `- ${module.id}${module.status === 'active' ? '' : `(${module.status})`} ${module.title} · ${module.entries} entries${module.path.length > 0 ? ` · ${module.path}` : ''}`,
            )
            const head =
              value.module !== undefined && value.module !== null
                ? `Module ${value.module.id}: ${value.module.title} [${value.module.status}]`
                : `Modules (${value.modules.length}):`
            const body = value.module !== undefined && value.module !== null
              ? [
                  `path: ${value.module.path || '(unset)'} · owner: ${value.module.owner || '(unset)'} · deps: ${value.module.deps.join(', ') || '(none)'}`,
                  `goal: ${value.module.goal || '(unset)'}`,
                  `next: ${value.module.nextStep || '(unset)'}`,
                ]
              : lines
            const contractLines =
              Array.isArray(value.contracts) && value.contracts.length > 0
                ? [
                    'Contracts:',
                    ...value.contracts.map(
                      (contract) => `- ${contract.id} ${contract.module || 'project'} [${contract.status}] ${contract.title}`,
                    ),
                  ]
                : []
            const worktreeLines =
              Array.isArray(value.worktrees) && value.worktrees.length > 0
                ? [
                    'Worktrees:',
                    ...value.worktrees.map(
                      (item) =>
                        `- ${item.id} · module ${item.moduleId} · session ${item.sessionId} · ${item.path} (exists=${item.exists}, dirty=${item.dirty}, live=${item.live}, stale=${item.stale}) · branch ${item.branch}`,
                    ),
                  ]
                : []
            return [
              {
                type: 'text',
                text: [
                  head,
                  ...body,
                  ...contractLines,
                  ...worktreeLines,
                  `Binding: ${value.binding.moduleId || 'project-level'} (${value.binding.source}). ${value.hint}`,
                ].join('\n'),
              },
            ]
          },
        },
        async execute(args, exec) {
          const agent = exec.agent
          const session = agent?.session
          if (session === undefined || session === null) throw new Error('project_module requires an owning agent session')
          const cwd = sessionCwd(ctx, session)
          if (cwd === null) throw new Error('project_module cannot resolve the session working directory')
            const project = await projectFor(cwd)
            ensureProjectWatcher(project)
            const target = { ...project, hasProject: true }
          const binding = await resolveBinding(ctx, session, target)
          const entries = await readEntries(project.dir)
          const countFor = (moduleId) => entries.filter((entry) => entry.module === moduleId).length
          const depIds = binding.module !== null && Array.isArray(binding.module.deps) ? binding.module.deps : []
          const scopedContracts = entries
            .filter((entry) => entry.type === 'contract')
            .filter(
              (entry) =>
                binding.module === null || entry.module === binding.module.id || depIds.includes(entry.module ?? ''),
            )
            .map((entry) => ({
              id: entry.id,
              module: entry.module ?? '',
              title: entry.title,
              status: entry.status,
              updated: entry.updated,
              ...(entry.key !== null && entry.key !== undefined ? { key: entry.key } : {}),
              ...(entry.version !== null && entry.version !== undefined ? { version: entry.version } : {}),
              ...(entry.breaking !== null && entry.breaking !== undefined ? { breaking: entry.breaking } : {}),
              ...(entry.migration !== null && entry.migration !== undefined ? { migration: entry.migration } : {}),
            }))
          const describe = (module) => ({
            id: module.id,
            title: module.title,
            status: module.status,
            path: module.path,
            owner: module.owner,
            goal: module.goal,
            contract: module.contract,
            nextStep: module.nextStep,
            deps: module.deps,
            tags: module.tags,
            entries: countFor(module.id),
          })
          const currentBinding = {
            moduleId: binding.module === null ? '' : binding.module.id,
            source: binding.source,
          }
          const action =
            args.action === 'get' ||
            args.action === 'update' ||
            args.action === 'bind' ||
            args.action === 'open' ||
            args.action === 'worktrees' ||
            args.action === 'close'
              ? args.action
              : 'list'
  
          if (action === 'list') {
            const graph = validateModuleGraph(binding.modules)
            return {
              modules: binding.modules.map((module) => ({
                id: module.id,
                title: module.title,
                status: module.status,
                path: module.path,
                owner: module.owner,
                nextStep: module.nextStep,
                entries: countFor(module.id),
              })),
              binding: currentBinding,
              contracts: scopedContracts,
              hint:
                binding.modules.length === 0
                  ? 'No modules yet. Create one with action "update" and an id plus path.'
                  : `A session binds by the longest module path containing its cwd; an explicit binding wins.` +
                    (graph.ok ? '' : ` Dependency errors: ${graph.errors.join('; ')}`),
            }
          }
  
          if (action === 'worktrees') {
            const worktrees = await listTrackedWorktrees(ctx, project.dir, config)
            return {
              modules: [],
              binding: currentBinding,
              contracts: [],
              worktrees: worktrees.map((item) => ({ ...item, dirty: item.dirty === true })),
              hint:
                worktrees.length === 0
                  ? 'No tracked worktrees. Open one with action "open" and worktree: true.'
                  : `${worktrees.length} tracked worktree(s). Close stale clean ones with action "close" and a module id or sessionId.`,
            }
          }
  
          if (action === 'close') {
            assertWritable(config, 'project_module close', session)
            const state = await readWorktreesState(project.dir)
            const requestedSession = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
            const requestedModule = typeof args.id === 'string' ? args.id.trim() : ''
            let matches
            if (requestedSession.length > 0) {
              matches = state.worktrees.filter((record) => record.sessionId === requestedSession)
              if (matches.length === 0) throw new Error(`no tracked worktree for session "${requestedSession}"`)
            } else if (requestedModule.length > 0) {
              matches = state.worktrees.filter((record) => record.moduleId === requestedModule)
              if (matches.length === 0) throw new Error(`no tracked worktree for module "${requestedModule}"`)
              if (matches.length > 1) {
                throw new Error(
                  `multiple tracked worktrees for module "${requestedModule}"; pass sessionId (${matches.map((item) => item.sessionId).join(', ')})`,
                )
              }
            } else {
              throw new Error('action "close" requires an id (module id) or sessionId')
            }
            const closed = await closeTrackedWorktree(ctx, project, config, matches[0], {
              force: args.force === true,
              signal: exec.signal,
            })
            return {
              modules: [],
              binding: currentBinding,
              contracts: [],
              worktrees: [],
              hint:
                `Closed worktree ${closed.path} (module ${closed.moduleId}, session ${closed.sessionId}). ` +
                `Branch ${closed.branch} ${closed.branchDeleted ? 'deleted' : 'kept'}.`,
            }
          }
  
          const id = typeof args.id === 'string' ? args.id.trim() : ''
          if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) throw new Error('module id must be lowercase kebab-case (2-32 chars)')
          const existing = binding.modules.find((module) => module.id === id)
  
          if (action === 'bind') {
            const moduleId = id === 'none' ? null : id
            if (moduleId !== null && existing === undefined) {
              throw new Error(`unknown module "${id}"; known: ${binding.modules.map((module) => module.id).join(', ') || '(none)'}`)
            }
            assertWritable(config, 'project_module bind', session)
            const rebound = await withProjectWriteLock(project.dir, async () => {
              await writeSessionBinding(project.dir, session.id, moduleId)
              const resolved = await resolveBinding(ctx, session, target)
              await refreshBriefMirror(target, config, resolved)
              return resolved
            })
            return {
              modules: [],
              binding: {
                moduleId: rebound.module === null ? '' : rebound.module.id,
                source: rebound.source,
              },
              hint:
                moduleId === null
                  ? 'Binding cleared; the cwd rule applies again.'
                  : `Bound this session to ${moduleId}; its goal and next step enter the brief on the next request.`,
            }
          }
  
          if (action === 'open') {
            if (existing === undefined) {
              throw new Error(`unknown module "${id}"; known: ${binding.modules.map((module) => module.id).join(', ') || '(none)'}`)
            }
            assertWritable(config, 'project_module open', session)
            const opened = await openModuleSession(ctx, { ...project, hasProject: true }, existing, {
              worktree: args.worktree === true,
              agent: exec.agent,
              signal: exec.signal,
            })
            rootCache.delete(resolve(cwd))
            const worktree = opened.worktree
            return {
              modules: [],
              binding: currentBinding,
              contracts: [],
              hint:
                `Opened ${opened.sessionId} at ${opened.cwd}; open it from the sidebar.` +
                (worktree !== null
                  ? ` Isolated worktree ${worktree.branch} at ${worktree.path} (memory ${worktree.memory}).`
                  : ` It binds to ${id} by its cwd.`),
            }
          }
  
          if (action === 'get') {
            if (existing === undefined) throw new Error(`unknown module "${id}"; known: ${binding.modules.map((module) => module.id).join(', ') || '(none)'}`)
            return {
              modules: [],
              module: describe(existing),
              binding: currentBinding,
              contracts: scopedContracts.filter((contract) => contract.module === id),
              hint: `Entries: ${countFor(id)}.`,
            }
          }
  
          assertWritable(config, 'project_module update', session)
          if (typeof args.path === 'string' && args.path.trim().length > 0) {
            const modulePath = resolve(project.root, args.path.trim())
            const relativePath = relative(project.root, modulePath)
            if (relativePath.startsWith('..') || isAbsolute(relativePath)) throw new Error('module path must stay inside the project')
          }
          const nextDeps = normalizedList(args.deps ?? existing?.deps ?? [], 16)
          if (nextDeps.includes(id)) {
            throw new Error(`module dependency cycle: ${id} → ${id} (a module cannot depend on itself)`)
          }
          const knownIds = binding.modules.map((module) => module.id)
          const unknownDeps = nextDeps.filter((dep) => !knownIds.includes(dep))
          if (unknownDeps.length > 0) {
            throw new Error(
              `unknown module dependencies for "${id}": ${unknownDeps.join(', ')}; known modules: ${knownIds.join(', ') || '(none)'}`,
            )
          }
          const proposedModules = [
            ...binding.modules.filter((module) => module.id !== id).map((module) => ({ id: module.id, deps: module.deps })),
            { id, deps: nextDeps },
          ]
          const cycle = findDependencyCycle(proposedModules, id)
          if (cycle !== null) throw new Error(`module dependency cycle: ${cycle.join(' → ')}`)
          const record = {
            id,
            title: clip(args.title ?? existing?.title ?? id, MAX_TITLE_CHARS),
            path: typeof args.path === 'string' ? args.path.trim() : (existing?.path ?? ''),
            owner: typeof args.owner === 'string' ? clip(args.owner, 40) : (existing?.owner ?? ''),
            status: args.status ?? existing?.status ?? 'active',
            deps: nextDeps,
            tags: normalizedList(args.tags ?? existing?.tags ?? [], MAX_TAGS),
            goal: typeof args.goal === 'string' ? clip(args.goal, 400) : (existing?.goal ?? ''),
            contract: typeof args.contract === 'string' ? clip(args.contract, 600) : (existing?.contract ?? ''),
            nextStep: typeof args.nextStep === 'string' ? clip(args.nextStep, 200) : (existing?.nextStep ?? ''),
            updated: nowIso(),
          }
          const refreshed = await withProjectWriteLock(project.dir, async () => {
            await writeModuleCard(project.dir, record)
            briefCache.delete(project.dir)
            const resolved = await resolveBinding(ctx, session, { ...project, hasProject: true })
            await refreshBriefMirror({ ...project, hasProject: true }, config, resolved)
            return resolved
          })
          rootCache.delete(resolve(cwd))
          scheduleAutoExport(ctx, config, { ...project, hasProject: true })
          const written = refreshed.modules.find((module) => module.id === id) ?? record
          return {
            modules: [],
            module: {
              ...describe(written),
              goal: record.goal,
              contract: record.contract,
              nextStep: record.nextStep,
            },
            binding: {
              moduleId: refreshed.module === null ? '' : refreshed.module.id,
              source: refreshed.source,
            },
            hint: `Saved .dsh/project/modules/${id}.md. Bound sessions see this module's goal and next step in their brief.`,
          }
        },
      }),
    )
  
    // ---- project_export ------------------------------------------------------
    registerTool(
      defineTool({
        name: 'project_export',
        description:
          'Export project memory as on-demand skills under <projectRoot>/.dsh/skills: one skill per module, a contracts overview, and a project-memory usage guide. ' +
          'Skills keep only name/description resident and load their body through the skill tool, so project detail costs almost no context until it is needed.',
        parameters: {
          target: {
            type: 'string',
            enum: ['all', 'modules', 'contracts', 'project'],
            description: 'What to export; defaults to all.',
          },
          module: { type: 'string', description: 'Limit module skills to one module id.' },
          dryRun: { type: 'boolean', description: 'Return the file list without writing anything.' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              written: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', required: true },
                    path: { type: 'string', required: true },
                  },
                },
              },
              hint: { type: 'string', required: true },
            },
          },
          render: (args, value) =>
            value.written.length === 0
              ? [{ type: 'text', text: value.hint }]
              : [
                  {
                    type: 'text',
                    text: `${args.dryRun === true ? 'Dry run — would export' : 'Exported'} ${value.written.length} skill(s):\n${value.written
                      .map((item) => `- ${item.name} → ${item.path}`)
                      .join('\n')}\n${value.hint}`,
                  },
                ],
        },
        async execute(args, exec) {
          const session = exec.agent?.session
          if (session === undefined || session === null) throw new Error('project_export requires an owning agent session')
          if (args.dryRun !== true) assertWritable(config, 'project_export', session)
          const cwd = sessionCwd(ctx, session)
          if (cwd === null) throw new Error('project_export cannot resolve the session working directory')
            const project = await projectFor(cwd)
            ensureProjectWatcher(project)
            if (!project.hasProject) throw new Error('no .dsh/project memory yet; create entries or a module first')
          const modules = await modulesFor(project.dir)
          const entries = await readEntries(project.dir)
          const written = await exportSkills(project, modules, entries, args)
          return {
            written,
            hint:
              args.dryRun === true
                ? 'Dry run only: no files were written.'
                : 'The skill filesystem provider watches its roots, so new skills join the catalog on the next request; reload the page only if a UI skill list lags.',
          }
        },
      }),
    )
  
    // ---- project_audit -------------------------------------------------------
    registerTool(
      defineTool({
        name: 'project_audit',
        description:
          'Report project memory health without modifying anything: expired active entries, review-due or stale entries, ' +
          'duplicate/near-duplicate titles and bodies, broken supersedes/superseded_by links, empty bodies, orphan/unknown modules, ' +
          'and module dependency cycles or dangling dependencies. Default report only; never deletes or rewrites entries.',
        parameters: {
          maxIssues: { type: 'number', description: 'Maximum issues shown in the rendered report (1-500; defaults to 100).' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              checkedAt: { type: 'string', required: true },
              entries: { type: 'integer', required: true },
              modules: { type: 'integer', required: true },
              summary: {
                type: 'object',
                required: true,
                additionalProperties: false,
                properties: {
                  total: { type: 'integer', required: true },
                  errors: { type: 'integer', required: true },
                  warnings: { type: 'integer', required: true },
                  infos: { type: 'integer', required: true },
                },
              },
              issues: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    code: { type: 'string', required: true },
                    severity: { type: 'string', required: true },
                    message: { type: 'string', required: true },
                    entryId: { type: 'string', required: true },
                    module: { type: 'string', required: true },
                    path: { type: 'string', required: true },
                  },
                },
              },
            },
          },
          render: (args, value) => [
            { type: 'text', text: renderAuditReport(value, clampInt(args.maxIssues, 100, 1, 500)) },
          ],
        },
        async execute(args, exec) {
          const session = exec.agent?.session
          if (session === undefined || session === null) throw new Error('project_audit requires an owning agent session')
          const cwd = sessionCwd(ctx, session)
          if (cwd === null) throw new Error('project_audit cannot resolve the session working directory')
            const project = await projectFor(cwd)
            ensureProjectWatcher(project)
            return auditProject(project, config)
        },
      }),
    )
  
    // ---- project_review ------------------------------------------------------
    registerTool(
      defineTool({
        name: 'project_review',
        description:
          'Preview or explicitly archive expired/low-confidence/stale-note entries. Report is read-only and always available. ' +
          'Apply and restore require reviewEnabled: true in config, remain writable-session-only, and keep a manifest plus full backup ' +
          'under .dsh/project/reviews/<backupId>/ so project_review({ action: "restore", backupId }) can roll back.',
        parameters: {
          action: {
            type: 'string',
            enum: ['report', 'apply', 'restore'],
            description: 'report (default) previews candidates; apply archives them with backup; restore rolls a backup back into entries/.',
          },
          rules: {
            type: 'array',
            items: { type: 'string', enum: [...REVIEW_RULES] },
            description: 'Rules for report/apply: expired, low-confidence, stale-note. Defaults to expired + low-confidence.',
          },
          backupId: { type: 'string', description: 'Backup id returned by apply; required for action "restore".' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              action: { type: 'string', required: true },
              applied: { type: 'boolean', required: true },
              reviewEnabled: { type: 'boolean', required: true },
              candidates: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string', required: true },
                    type: { type: 'string', required: true },
                    title: { type: 'string', required: true },
                    module: { type: 'string', required: true },
                    path: { type: 'string', required: true },
                    rule: { type: 'string', required: true },
                  },
                },
              },
              backupId: { type: 'string', required: true },
              backupPath: { type: 'string', required: true },
              manifestPath: { type: 'string', required: true },
              restored: { type: 'array', required: true, items: { type: 'string' } },
              message: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [
            {
              type: 'text',
              text:
                `${value.message}` +
                (value.candidates.length > 0
                  ? `\n${value.candidates.map((item) => `- [${item.rule}] ${item.id} ${item.type} ${item.title}`).join('\n')}`
                  : '') +
                (value.manifestPath.length > 0 ? `\nManifest: ${value.manifestPath}` : '') +
                (value.restored.length > 0 ? `\nRestored: ${value.restored.join(', ')}` : ''),
            },
          ],
        },
        async execute(args, exec) {
          const session = exec.agent?.session
          if (session === undefined || session === null) throw new Error('project_review requires an owning agent session')
          const cwd = sessionCwd(ctx, session)
          if (cwd === null) throw new Error('project_review cannot resolve the session working directory')
            const project = await projectFor(cwd)
            ensureProjectWatcher(project)
            const action = args.action === 'apply' || args.action === 'restore' ? args.action : 'report'
          if (action === 'restore') {
            assertWritable(config, 'project_review restore', session)
            if (!config.reviewEnabled) {
              throw new Error('project_review restore is disabled by default; set reviewEnabled: true in the dsh-project config first')
            }
            const result = await restoreReviewArchive(project, args.backupId)
            if (result.restored.length > 0) await refreshAfterEntryStoreChange(project, session)
            return {
              action,
              applied: result.written > 0,
              reviewEnabled: true,
              candidates: [],
              backupId: result.backupId,
              backupPath: `reviews/${result.backupId}`,
              manifestPath: result.manifestPath,
              restored: result.restored,
              message: result.message,
            }
          }
          const rules = normalizeReviewRules(args.rules)
          if (action === 'apply') {
            assertWritable(config, 'project_review apply', session)
            if (!config.reviewEnabled) {
              throw new Error('project_review apply is disabled by default; set reviewEnabled: true in the dsh-project config first')
            }
            const result = await applyReviewArchive(project, config, rules, Date.now())
            if (result.archived.length > 0) await refreshAfterEntryStoreChange(project, session)
            return {
              action,
              applied: result.archived.length > 0,
              reviewEnabled: true,
              candidates: result.archived,
              backupId: result.backupId,
              backupPath: result.backupPath,
              manifestPath: result.manifestPath,
              restored: [],
              message: result.message,
            }
          }
          const candidates = await planReview(project.dir, config, rules, Date.now())
          const preview = formatReviewCandidates(candidates)
          return {
            action: 'report',
            applied: false,
            reviewEnabled: config.reviewEnabled,
            candidates: candidates.map(({ entry, rule }) => ({
              id: entry.id,
              type: entry.type,
              title: entry.title,
              module: entry.module ?? '',
              path: entry.path,
              rule,
            })),
            backupId: '',
            backupPath: '',
            manifestPath: '',
            restored: [],
            message:
              `${preview}\nPreview only; no files were modified.` +
              (config.reviewEnabled
                ? ' Apply with project_review({ action: "apply" }).'
                : ' Archiving is disabled by default (set reviewEnabled: true to enable apply/restore).'),
          }
        },
      }),
    )
  
    // ---- project_migrate -----------------------------------------------------
    registerTool(
      defineTool({
        name: 'project_migrate',
        description:
          'Report or migrate versioned project state/cache formats. Report is read-only and lists outdated sessions.json, catalog.json, ' +
          'usage.json, auto-recall statistics or derived search index files. Apply requires a writable session, backs up every changed ' +
          'file under .dsh/backups/project-control-migrate-*/ with a manifest, then rewrites current schemaVersion files atomically.',
        parameters: {
          action: {
            type: 'string',
            enum: ['report', 'apply'],
            description: 'report (default) inspects only; apply backs up and migrates legacy/outdated state.',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              action: { type: 'string', required: true },
              applied: { type: 'boolean', required: true },
              needsMigration: { type: 'boolean', required: true },
              changes: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    file: { type: 'string', required: true },
                    kind: { type: 'string', required: true },
                    from: { type: 'string', required: true },
                    to: { type: 'string', required: true },
                  },
                },
              },
              backupPath: { type: 'string', required: true },
              message: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [
            {
              type: 'text',
              text:
                `${value.message}` +
                (value.changes.length > 0
                  ? `\n${value.changes.map((item) => `- ${item.file}: ${item.kind} (${item.from} → ${item.to})`).join('\n')}`
                  : '') +
                (value.backupPath.length > 0 ? `\nBackup: ${value.backupPath}` : ''),
            },
          ],
        },
        async execute(args, exec) {
          const session = exec.agent?.session
          if (session === undefined || session === null) throw new Error('project_migrate requires an owning agent session')
          const cwd = sessionCwd(ctx, session)
          if (cwd === null) throw new Error('project_migrate cannot resolve the session working directory')
            const project = await projectFor(cwd)
            ensureProjectWatcher(project)
            const action = args.action === 'apply' ? 'apply' : 'report'
          if (!project.hasProject) {
            return {
              action,
              applied: false,
              needsMigration: false,
              changes: [],
              backupPath: '',
              message: 'No .dsh/project state exists; nothing to migrate.',
            }
          }
          if (action === 'report') {
            const plan = await planProjectMigrations(project.dir)
            return {
              action,
              applied: false,
              needsMigration: plan.changes.length > 0,
              changes: plan.changes.map((change) => ({
                file: change.file,
                kind: change.kind,
                from: change.from === null ? 'missing' : String(change.from),
                to: String(change.to),
              })),
              backupPath: '',
              message:
                plan.changes.length === 0
                  ? 'Project state is already at schemaVersion 1; no migration is needed.'
                  : `${plan.changes.length} file(s) need migration. Run project_migrate({ action: "apply" }) to back up and rewrite them.`,
            }
          }
          assertWritable(config, 'project_migrate apply', session)
          const result = await applyProjectMigrations(project)
          if (result.applied) {
            briefCache.delete(project.dir)
            invalidateSearchIndex(project.dir)
          }
          return {
            action,
            applied: result.applied,
            needsMigration: result.applied,
            changes: result.changes.map((change) => ({
              file: change.file,
              kind: change.kind,
              from: change.from === null ? 'missing' : String(change.from),
              to: String(change.to),
            })),
            backupPath: result.backupPath,
            message: result.applied
              ? `Migrated ${result.changes.length} file(s) to schemaVersion 1 with backups.`
              : 'Project state is already current; no files were changed.',
          }
        },
      }),
    )
  
    // ---- /project command ----------------------------------------------------
    registerCommand({
      name: 'project',
      description: 'Show the dsh-project memory status for the current project',
      input: { hint: '[export [all|modules|contracts|project] | doctor | prune [--apply] [expired|low-confidence|stale-note…] | restore <backupId>]' },
      handler: async (invocation) => {
        const agent = invocation?.agent
        const session = agent?.session
        if (session === undefined || session === null) return { kind: 'error', text: 'No active session.' }
        const cwd = sessionCwd(ctx, session)
        if (cwd === null) return { kind: 'error', text: 'Cannot resolve the session working directory.' }
          const project = await projectFor(cwd)
          ensureProjectWatcher(project)
          if (!project.hasProject) {
          return {
            kind: 'success',
            text: [
              `No project memory yet.`,
              `Expected directory: ${join(project.root, PROJECT_DIR)}`,
              `Create entries with project_remember; the agent sees a brief automatically on the next request.`,
            ].join('\n'),
          }
        }
        const entries = await readEntries(project.dir)
        const binding = await resolveBinding(ctx, session, project)
        const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
        if (raw === 'doctor' || raw === 'audit' || raw.startsWith('doctor ') || raw.startsWith('audit ')) {
          const report = await auditProject(project, config)
          return { kind: 'success', text: renderAuditReport(report, 120) }
        }
        if (raw === 'prune' || raw.startsWith('prune ')) {
          const parts = raw.split(/\s+/)
          const apply = parts.includes('--apply')
          const ruleArgs = parts.slice(1).filter((part) => !part.startsWith('--'))
          let rules
          try {
            rules = normalizeReviewRules(ruleArgs.length > 0 ? ruleArgs : undefined)
          } catch (error) {
            return { kind: 'error', text: `Prune failed: ${error instanceof Error ? error.message : String(error)}` }
          }
          if (!apply) {
            const candidates = await planReview(project.dir, config, rules, Date.now())
            return {
              kind: 'success',
              text:
                `${formatReviewCandidates(candidates)}\n` +
                `Rules: ${rules.join(', ')}. Preview only; no files were modified.` +
                (config.reviewEnabled ? ' Run /project prune --apply to archive with backup.' : ' Archiving is disabled (reviewEnabled: false).'),
            }
          }
          try {
            assertWritable(config, 'project prune', session)
            if (!config.reviewEnabled) {
              return { kind: 'error', text: 'Review archive is disabled by default; set reviewEnabled: true in the dsh-project config first.' }
            }
            const result = await applyReviewArchive(project, config, rules, Date.now())
            if (result.archived.length > 0) await refreshAfterEntryStoreChange(project, session)
            return {
              kind: 'success',
              text:
                `${result.message}\n` +
                result.archived.map((item) => `- [${item.rule}] ${item.id} ${item.title}`).join('\n') +
                (result.manifestPath.length > 0 ? `\nManifest: ${result.manifestPath}` : ''),
            }
          } catch (error) {
            return { kind: 'error', text: `Prune failed: ${error instanceof Error ? error.message : String(error)}` }
          }
        }
        if (raw === 'restore' || raw.startsWith('restore ')) {
          const backupId = raw.split(/\s+/)[1] ?? ''
          try {
            assertWritable(config, 'project restore', session)
            if (!config.reviewEnabled) {
              return { kind: 'error', text: 'Review restore is disabled by default; set reviewEnabled: true in the dsh-project config first.' }
            }
            const result = await restoreReviewArchive(project, backupId)
            if (result.restored.length > 0) await refreshAfterEntryStoreChange(project, session)
            return {
              kind: 'success',
              text: `${result.message}\nRestored: ${result.restored.join(', ')}\nManifest: ${result.manifestPath}`,
            }
          } catch (error) {
            return { kind: 'error', text: `Restore failed: ${error instanceof Error ? error.message : String(error)}` }
          }
        }
        if (raw === 'export' || raw.startsWith('export ')) {
          const targetArg = raw.split(/\s+/)[1] ?? 'all'
          try {
            assertWritable(config, 'project export', session)
            const written = await exportSkills(project, binding.modules, entries, { target: targetArg })
            return {
              kind: 'success',
              text:
                written.length === 0
                  ? 'Nothing to export.'
                  : written.map((item) => `${item.name} → ${item.path}`).join('\n'),
            }
          } catch (error) {
            return { kind: 'error', text: `Export failed: ${error instanceof Error ? error.message : String(error)}` }
          }
        }
        const brief = await buildBrief(project, config, binding)
        const counts = countByType(entries)
        const lines = [
          `Project memory: ${project.dir}`,
          `Entries: ${counts.total} (active ${counts.activeTotal} / inactive ${counts.inactiveTotal}; ` +
            `active decision ${counts.decision} / constraint ${counts.constraint} / glossary ${counts.glossary} / ` +
            `question ${counts.question} / contract ${counts.contract} / note ${counts.note})`,
          binding.module === null
            ? `Module: none (project-level session; modules: ${binding.modules.map((module) => module.id).join(', ') || 'none'})`
            : `Module: ${binding.module.id}${binding.module.title !== binding.module.id ? ` (${binding.module.title})` : ''} · bound by ${binding.source}`,
          brief === null ? 'Brief: none yet' : `Brief: ${brief.briefChars}/${config.maxBriefChars} chars, digest ${brief.digest}`,
        ]
        if (config.autoRecall) {
          const stats = await readAutoRecallStats(project.dir)
          lines.push(
            `Auto recall: checks ${stats.checks} · with tokens ${stats.withTokens} · injected ${stats.injected} reminder(s) / ${stats.entriesInjected} entries · ` +
              `zero-hit ${stats.zeroHit} · dedup ${stats.duplicateSuppressed} · restored ${stats.restoredAfterCompaction}`,
          )
        }
        const recent = entries.filter((entry) => entry.status === 'active').slice(0, 5)
        if (recent.length > 0) {
          lines.push('Recent:')
          for (const entry of recent) {
            lines.push(`- ${entry.module === null ? '[project]' : `[${entry.module}]`} ${entry.id} ${entry.title}`)
          }
        }
        return { kind: 'success', text: lines.join('\n') }
      },
    })
  
    // ---- /handoff command ----------------------------------------------------
    registerCommand({
      name: 'handoff',
      description: 'Write a session-scoped handoff snapshot so this session (or a new session in the same module) can resume the work',
      input: { hint: '[next step]' },
      handler: async (invocation) => {
        const agent = invocation?.agent
        const session = agent?.session
        if (session === undefined || session === null) return { kind: 'error', text: 'No active session.' }
        try {
          const note = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
          const pendingHandoff = handoffJobs.get(session.id)
          if (pendingHandoff !== undefined) await pendingHandoff
          const result = await performHandoff(ctx, config, session, agent, {
            reason: 'manual',
            nextStep: note.length > 0 ? note : undefined,
          })
          const lines = [
            `Handoff written: ${result.path}`,
            `Next step: ${result.nextStep.length > 0 ? result.nextStep : '(unset)'}`,
            `Active files: ${result.activeFiles.length > 0 ? result.activeFiles.join(', ') : '(none)'}`,
            `Open questions: ${result.openQuestions}`,
          ]
          return { kind: 'success', text: lines.join('\n') }
        } catch (error) {
          return { kind: 'error', text: `Handoff failed: ${error instanceof Error ? error.message : String(error)}` }
        }
      },
    })
  
    // ---- /module command -----------------------------------------------------
    registerCommand({
      name: 'module',
      description: 'List project modules or bind this session to one',
      input: { hint: '[list | use <id> | use none | open <id> [--worktree] | worktrees | close <module|sessionId> [--force]]' },
      handler: async (invocation) => {
        const session = invocation?.agent?.session
        if (session === undefined || session === null) return { kind: 'error', text: 'No active session.' }
        const cwd = sessionCwd(ctx, session)
        if (cwd === null) return { kind: 'error', text: 'Cannot resolve the session working directory.' }
          const project = await projectFor(cwd)
          ensureProjectWatcher(project)
          if (!project.hasProject) {
          return {
            kind: 'error',
            text: `No .dsh/project yet (expected ${join(project.root, PROJECT_DIR)}). Create a module with project_module first.`,
          }
        }
        const binding = await resolveBinding(ctx, session, project)
        const entries = await readEntries(project.dir)
        const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
        const [verb, arg] = raw.split(/\s+/)
  
        if (verb === 'worktrees') {
          const tracked = await listTrackedWorktrees(ctx, project.dir, config)
          if (tracked.length === 0) return { kind: 'success', text: 'No tracked worktrees.' }
          return {
            kind: 'success',
            text: [
              `Tracked worktrees: ${tracked.length}`,
              ...tracked.map(
                (item) =>
                  `- ${item.id} · module ${item.moduleId} · session ${item.sessionId} · ${item.path} (exists=${item.exists}, dirty=${item.dirty}, live=${item.live}, stale=${item.stale}, age=${item.ageDays}d) · ${item.branch}`,
              ),
            ].join('\n'),
          }
        }
  
        if (verb === 'close') {
          const parts = raw.split(/\s+/)
          const target = parts[1] ?? ''
          const force = parts.includes('--force')
          if (target.length === 0) return { kind: 'error', text: 'Usage: /module close <moduleId|sessionId> [--force]' }
          try {
            assertWritable(config, '/module close', session)
            const state = await readWorktreesState(project.dir)
            const matches = state.worktrees.filter((record) => record.moduleId === target || record.sessionId === target)
            if (matches.length === 0) return { kind: 'error', text: `No tracked worktree matches "${target}".` }
            if (matches.length > 1) {
              return {
                kind: 'error',
                text: `Multiple worktrees match "${target}"; use a session id: ${matches.map((item) => item.sessionId).join(', ')}`,
              }
            }
            const closed = await closeTrackedWorktree(ctx, project, config, matches[0], {
              force,
              signal: invocation?.signal,
            })
            return {
              kind: 'success',
              text:
                `Closed worktree ${closed.path} (module ${closed.moduleId}, session ${closed.sessionId}). ` +
                `Branch ${closed.branch} ${closed.branchDeleted ? 'deleted' : 'kept'}${closed.forced ? ' (forced)' : ''}.`,
            }
          } catch (error) {
            return { kind: 'error', text: `Close failed: ${error instanceof Error ? error.message : String(error)}` }
          }
        }
  
        if (verb === 'use') {
          if (arg === undefined || arg.length === 0) {
            return { kind: 'error', text: 'Usage: /module use <id> | /module use none' }
          }
          try {
            assertWritable(config, '/module use', session)
          } catch (error) {
            return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
          }
          try {
            if (arg === 'none') {
              await withProjectWriteLock(project.dir, async () => {
                await writeSessionBinding(project.dir, session.id, null)
                const resolved = await resolveBinding(ctx, session, project)
                await refreshBriefMirror(project, config, resolved)
              })
              return { kind: 'success', text: 'Session binding cleared; the cwd rule applies again.' }
            }
            const found = binding.modules.find((module) => module.id === arg)
            if (found === undefined) {
              return {
                kind: 'error',
                text: `Unknown module "${arg}". Known: ${binding.modules.map((module) => module.id).join(', ') || '(none)'}`,
              }
            }
            await withProjectWriteLock(project.dir, async () => {
              await writeSessionBinding(project.dir, session.id, found.id)
              const resolved = await resolveBinding(ctx, session, project)
              await refreshBriefMirror(project, config, resolved)
            })
            return { kind: 'success', text: `Bound this session to ${found.id} (${found.title}).` }
          } catch (error) {
            return { kind: 'error', text: `Binding failed: ${error instanceof Error ? error.message : String(error)}` }
          }
        }
  
        if (verb === 'open') {
          const parts = raw.split(/\s+/)
          const moduleId = parts[1] ?? ''
          const withWorktree = parts.includes('--worktree')
          if (moduleId.length === 0) return { kind: 'error', text: 'Usage: /module open <id> [--worktree]' }
          const found = binding.modules.find((module) => module.id === moduleId)
          if (found === undefined) {
            return {
              kind: 'error',
              text: `Unknown module "${moduleId}". Known: ${binding.modules.map((module) => module.id).join(', ') || '(none)'}`,
            }
          }
          try {
            assertWritable(config, '/module open', session)
            const opened = await openModuleSession(ctx, project, found, {
              worktree: withWorktree,
              agent: invocation?.agent,
              signal: invocation?.signal,
            })
            const worktree = opened.worktree
            return {
              kind: 'success',
              text:
                `Opened ${opened.sessionId} at ${opened.cwd}.` +
                (worktree !== null
                  ? ` Worktree ${worktree.branch} at ${worktree.path} (memory ${worktree.memory}).`
                  : ` Open it from the sidebar; it binds to ${found.id} by cwd.`),
            }
          } catch (error) {
            return { kind: 'error', text: `Open failed: ${error instanceof Error ? error.message : String(error)}` }
          }
        }
  
        const lines = [
          `Modules: ${binding.modules.length}`,
          `Bound: ${binding.module === null ? 'none (project-level)' : `${binding.module.id} · ${binding.source}`}`,
        ]
        for (const module of binding.modules) {
          const count = entries.filter((entry) => entry.module === module.id).length
          lines.push(
            `- ${module.id} [${module.status}] ${module.title} · ${count} entries${module.path.length > 0 ? ` · ${module.path}` : ''}${
              module.nextStep.length > 0 ? ` · next: ${clip(module.nextStep, 60)}` : ''
            }${module.deps.length > 0 ? ` · deps: ${module.deps.join(', ')}` : ''}`,
          )
        }
        const trackedWorktrees = await readWorktreesState(project.dir)
        if (trackedWorktrees.worktrees.length > 0) {
          lines.push(`Tracked worktrees: ${trackedWorktrees.worktrees.length} (use /module worktrees)`)
        }
        const graph = validateModuleGraph(binding.modules)
        if (!graph.ok) {
          lines.push('Dependency errors:')
          for (const error of graph.errors) lines.push(`- ${error}`)
        }
        return { kind: 'success', text: lines.join('\n') }
      },
    })
}
