/**
 * Host plugin composition root: config, hooks, tools, commands, Web API routes and lifecycle effects.
 * @module dsh-project/lib/plugin
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { watch as watchFileSystem } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  activateContextFs,
  cp,
  currentSandboxPolicy,
  deactivateContextFs,
  mkdir,
  readFile,
  readdir,
  rm,
  runWithSandboxPolicy,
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
import { CONTRACT_METADATA_FIELDS, ENTRY_STATUS_VALUES, ENTRY_TYPES, MAX_TAGS, MAX_TITLE_CHARS, PROJECT_DIR, buildDependencyGraph, chooseModuleId, clampFloat, clampInt, clip, diffEntryText, digestOf, findDependencyCycle, hasOwnField, isEntryExpired, makeEntryRecord, markSuperseded, mintId, moduleCache, modulesFor, normalizeCreateInput, normalizedList, nowIso, projectFor, readEntries, readOptional, renderEntry, resolveBinding, rootCache, summaryOf, updateEntryFromArgs, validateModuleGraph, worktreeSweepAt, writeCatalog, writeModuleCard, writeSessionBinding } from './store.js'
import { assertWritable, emptyToolResult, isSubagentSession, makeInjectedMessage, resolveBindingWithInheritance, sessionCwd, stateFor, visibleAutoRecallDigest, visibleBriefDigest } from './subagent-binding.js'
import { readJsonRequestBody } from './web-api.js'
import { autoCleanupStaleWorktrees, closeTrackedWorktree, listTrackedWorktrees, openModuleSession, readWorktreesState } from './worktrees.js'
import { registerWebApi } from './web-api.js'
import { registerTools } from './tools.js'
export const name = 'dsh-project'
export const inject = ['tools', 'commands', 'workingDirectory', 'agents', 'sessions']
// ---------------------------------------------------------------------------
// plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx, rawConfig) {
  const maxBriefChars = clampInt(rawConfig?.maxBriefChars, 1200, 200, 4000)
  const config = {
    maxBriefChars,
    maxRecallHits: clampInt(rawConfig?.maxRecallHits, 5, 1, 10),
    resumeBriefChars: clampInt(rawConfig?.resumeBriefChars, 300, 120, 800),
    autoHandoff: rawConfig?.autoHandoff !== false,
    handoffEveryTurns: clampInt(rawConfig?.handoffEveryTurns, 10, 1, 100),
    autoExport: rawConfig?.autoExport !== false,
    autoExportDelayMs: clampInt(rawConfig?.autoExportDelayMs, 1500, 200, 10000),
    autoRecall: rawConfig?.autoRecall !== false,
    autoRecallMaxHits: clampInt(rawConfig?.autoRecallMaxHits, 2, 1, 5),
    autoRecallChars: clampInt(rawConfig?.autoRecallChars, 360, 160, 1200),
    autoRecallMinScore: clampInt(rawConfig?.autoRecallMinScore, 4, 1, 50),
    autoRecallLog: rawConfig?.autoRecallLog === true,
    autoRecallStats: rawConfig?.autoRecallStats !== false,
    briefHistory: rawConfig?.briefHistory !== false,
    subagentBriefChars: Math.min(maxBriefChars, clampInt(rawConfig?.subagentBriefChars, 600, 120, 4000)),
    searchIndex: rawConfig?.searchIndex !== false,
    usageTracking: rawConfig?.usageTracking !== false,
    reviewEnabled: rawConfig?.reviewEnabled === true,
    reviewConfidenceThreshold: clampFloat(rawConfig?.reviewConfidenceThreshold, 0.4, 0, 1),
    auditStaleDays: clampInt(rawConfig?.auditStaleDays, 180, 1, 3650),
    auditNoteAgeDays: clampInt(rawConfig?.auditNoteAgeDays, 30, 1, 3650),
    worktreeAutoCleanupDays: clampInt(rawConfig?.worktreeAutoCleanupDays, 0, 0, 3650),
    watchProjectFiles: rawConfig?.watchProjectFiles !== false,
    readOnly: rawConfig?.readOnly === true,
  }

  // Timers are plugin-scoped: unloading the plugin must not fire a late export.
  ctx.effect(() => () => clearAutoExports(), 'dsh-project.auto-export')
  const projectWatchers = new Map()
  ctx.effect(
    () => () => {
      for (const watcher of projectWatchers.values()) {
        try {
          watcher.close()
        } catch {
          // already closed
        }
      }
      projectWatchers.clear()
    },
    'dsh-project.project-watchers',
  )

  function ensureProjectWatcher(project) {
    if (config.watchProjectFiles !== true || !project?.hasProject) return
    if (projectWatchers.has(project.dir)) return
    const watcherPolicy = currentSandboxPolicy()
    try {
      const watcher = watchFileSystem(project.dir, { recursive: true }, (event, filename) => {
        const rel = String(filename ?? '').replace(/\\/g, '/')
        if (rel.length === 0) return
        if (
          rel.startsWith('cache/') ||
          rel === 'usage.json' ||
          rel.startsWith('reviews/') ||
          rel.startsWith('backups/') ||
          rel.startsWith('worktrees.json') ||
          rel === 'catalog.json' ||
          rel === 'brief.md' ||
          rel === '.write.lock' ||
          rel.includes('.write.lock') ||
          rel.endsWith('.tmp')
        ) {
          return
        }
        if (
          !(
            rel.startsWith('entries/') ||
            rel.startsWith('modules/') ||
            rel === 'brief.notes.md' ||
            rel === 'sessions.json' ||
            rel.startsWith('handoff/')
          )
        ) {
          return
        }
        briefCache.delete(project.dir)
        moduleCache.delete(project.dir)
        invalidateSearchIndex(project.dir)
        if (config.autoExport === true && config.readOnly !== true) {
          runWithSandboxPolicy(watcherPolicy, () => scheduleAutoExport(ctx, config, project))
        }
      })
      watcher.on?.('error', () => undefined)
      watcher.unref?.()
      projectWatchers.set(project.dir, watcher)
    } catch {
      // Some runtimes reject recursive watching; TTL/mtime reconciliation still works.
    }
  }

  if (activateContextFs(ctx)) {
    ctx.effect(() => () => deactivateContextFs(ctx), 'dsh-project.fs-facade')
  }
  const skillsService = ctx.get?.('skills') ?? ctx.skills
  if (skillsService && typeof skillsService.registerProvider === 'function') {
    try {
      ctx.effect(
        () => skillsService.registerProvider(() => createProjectSkillProvider()),
        'dsh-project.skills-provider',
      )
    } catch (error) {
      try {
        ctx.logger.warn('dsh-project: explicit skill provider registration skipped: %o', error)
      } catch {
        // registration is best-effort on minimal compositions
      }
    }
  }

  // ---- injection -----------------------------------------------------------
  ctx.on('agent/pre-step', (payload, next) => withContextSession(payload?.agent?.session, async () => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const agent = payload.agent
    const session = agent?.session
    if (session === undefined || session === null) return decision
    const header = session.header ?? {}
    const subagent = isSubagentSession(session)
    // Side conversations and rewind children keep the v0.3 skip behavior.
    if (header.parentSession !== undefined && !subagent) return decision
    // A first step with no entering message opens no step; injecting would fabricate one.
    if (payload.step === 1 && decision.messages.length === 0) return decision

    try {
      const cwd = sessionCwd(ctx, session)
      if (cwd === null) return decision
        const project = await projectFor(cwd)
        ensureProjectWatcher(project)
        if (!project.hasProject) return decision
      const binding = subagent
        ? await resolveBindingWithInheritance(ctx, session, project)
        : await resolveBinding(ctx, session, project)
      const briefConfig = subagent
        ? { ...config, maxBriefChars: Math.min(config.maxBriefChars, config.subagentBriefChars) }
        : config
      const brief = await buildBrief(project, briefConfig, binding)
      if (brief === null) return decision

      const state = stateFor(session)
      let output = decision
      let recordedBriefDelivery = null
      const persistDerived = config.readOnly !== true && !subagent
      if (persistDerived && config.worktreeAutoCleanupDays > 0) {
        const lastSweep = worktreeSweepAt.get(project.dir) ?? 0
        if (Date.now() - lastSweep > 60 * 60 * 1000) {
          worktreeSweepAt.set(project.dir, Date.now())
          void autoCleanupStaleWorktrees(ctx, project, config, session).catch((error) => {
            try {
              ctx.logger.warn('dsh-project: worktree auto cleanup skipped: %o', error)
            } catch {
              // cleanup is best-effort
            }
          })
        }
      }
      if (state.pendingResume === true && !subagent) {
        const pendingHandoff = handoffJobs.get(session.id)
        if (pendingHandoff !== undefined) await pendingHandoff
        const handoff =
          handoffMemory.get(session.id) ??
          (await readHandoffForSession(project.dir, session.id, brief.module))
        const resumeText = renderResume(brief, handoff, config)
        state.pendingResume = false
        state.digest = brief.digest
        state.injected = true
        const resumeMessage = makeInjectedMessage(resumeText, digestOf(resumeText), 'resume')
        const claimedResume = payload.messages ?? []
        const lastClaimedResume = decision.messages.findLastIndex((candidate) => claimedResume.includes(candidate))
        const enteredResume =
          lastClaimedResume >= 0
            ? decision.messages.toSpliced(lastClaimedResume + 1, 0, resumeMessage)
            : decision.messages.concat(resumeMessage)
        output = { ...decision, messages: enteredResume }
        recordedBriefDelivery = { form: 'resume', digest: brief.digest }
      } else {
        const visible = visibleBriefDigest(session)
        const delivery = subagent
          ? renderInheritedInjection(brief, state.injected)
          : {
              text: renderInjection(brief, state.injected),
              digest: brief.digest,
              form: state.injected ? 'brief-update' : 'brief',
            }
        if (visible === delivery.digest) {
          state.digest = delivery.digest
          state.injected = true
        } else if (!(state.digest === delivery.digest && state.injected)) {
          const message = makeInjectedMessage(delivery.text, delivery.digest, delivery.form)
          state.digest = delivery.digest
          state.injected = true

          const claimed = payload.messages ?? []
          const lastClaimed = decision.messages.findLastIndex((candidate) => claimed.includes(candidate))
          const entered =
            lastClaimed >= 0
              ? decision.messages.toSpliced(lastClaimed + 1, 0, message)
              : decision.messages.concat(message)
          output = { ...decision, messages: entered }
          if (!subagent) recordedBriefDelivery = { form: delivery.form, digest: brief.digest }
        }
      }

      if (config.autoRecall) {
        try {
          const now = Date.now()
          const activity = collectActivity(session, { cwd, projectRoot: project.root })
          const promptText = latestHumanText(payload.messages) || activity.lastUser
          const tokens = autoRecallTokens(promptText)
          const scopeContext = buildScopeContext({
            cwd,
            projectRoot: project.root,
            binding,
            files: activity.activeFiles,
          })
          const canDerive = config.readOnly !== true && !subagent
          const loaded = await loadRecallEntries(project.dir, {
            useIndex: config.searchIndex,
            persist: canDerive && config.searchIndex === true,
          })
          const selected = selectAutoRecall(loaded.entries, {
            tokens,
            scopeContext,
            binding,
            maxHits: config.autoRecallMaxHits,
            minScore: config.autoRecallMinScore,
            now,
          })
          let injected = false
          let duplicate = false
          let restored = false
          if (selected.length > 0) {
            const recall = renderAutoRecall(selected, config)
            if (recall !== null) {
              if (visibleAutoRecallDigest(session) === recall.digest) {
                duplicate = true
              } else {
                restored = state.autoRecallSeen.has(recall.digest)
                state.autoRecallSeen.add(recall.digest)
                const recallMessage = makeInjectedMessage(recall.text, recall.digest, 'auto-recall')
                output = { ...output, messages: output.messages.concat(recallMessage) }
                injected = true
              }
            }
          }
          if (config.autoRecallLog) {
            try {
              const summary = selected
                .map((item) => {
                  const source = Object.entries(item.detail.sources)
                    .filter(([, count]) => count > 0)
                    .map(([field]) => field)
                    .join('+')
                  return `${item.entry.id}:${item.score}[${source}]`
                })
                .join(', ')
              ctx.logger.info?.(
                `dsh-project: auto-recall check tokens=${tokens.length} selected=${selected.length} injected=${injected} duplicate=${duplicate} restored=${restored} hits=[${summary}]`,
              )
            } catch {
              // logging must never fail the step
            }
          }
          if (canDerive && injected && config.usageTracking) {
            try {
              await recordUsage(
                project.dir,
                selected.map((item) => item.entry.id),
                'auto',
              )
            } catch (error) {
              try {
                ctx.logger.warn('dsh-project: usage statistics update skipped: %o', error)
              } catch {
                // statistics are best-effort
              }
            }
          }
          if (canDerive && config.autoRecallStats) {
            try {
              const stamp = nowIso()
              await updateAutoRecallStats(project.dir, (stats) => {
                stats.checks += 1
                if (tokens.length === 0) return
                stats.withTokens += 1
                if (duplicate) {
                  stats.duplicateSuppressed += 1
                  return
                }
                if (!injected) {
                  stats.zeroHit += 1
                  return
                }
                stats.injected += 1
                stats.entriesInjected += selected.length
                if (restored) stats.restoredAfterCompaction += 1
                for (const item of selected) {
                  const id = item.entry.id
                  const previous = stats.byEntry[id]
                  const count = Number.isInteger(previous?.injected) && previous.injected >= 0 ? previous.injected : 0
                  stats.byEntry[id] = {
                    injected: count + 1,
                    lastInjectedAt: stamp,
                    lastScore: item.score,
                    lastSources: item.detail.sources,
                    lastTokens: item.detail.matchedTokens,
                  }
                }
                stats.recent.push({
                  at: stamp,
                  ids: selected.map((item) => item.entry.id),
                  scores: selected.map((item) => ({ id: item.entry.id, score: item.score })),
                  restored,
                })
              })
            } catch (error) {
              try {
                ctx.logger.warn('dsh-project: auto-recall statistics update skipped: %o', error)
              } catch {
                // statistics are best-effort and must never block a prompt
              }
            }
          }
        } catch (error) {
          try {
            ctx.logger.warn('dsh-project: automatic recall skipped: %o', error)
          } catch {
            // logging must never fail the step
          }
        }
      }
      if (recordedBriefDelivery !== null && persistDerived && config.briefHistory) {
        try {
          await recordBriefHistory(project.dir, briefHistoryEvent(brief, recordedBriefDelivery))
        } catch (error) {
          try {
            ctx.logger.warn('dsh-project: brief history update skipped: %o', error)
          } catch {
            // observability is best-effort
          }
        }
      }
      return output
    } catch (error) {
      try {
        ctx.logger.warn('dsh-project: brief injection skipped: %o', error)
      } catch {
        // logging must never fail the step
      }
      return decision
    }
  }))
  registerWebApi({ ctx, config, ensureProjectWatcher, executeWebMutation })

  // ---- compaction / turn handoff ------------------------------------------
  const scheduleHandoff = (session, agent, options, label) => {
    const previous = handoffJobs.get(session.id) ?? Promise.resolve()
    const job = previous
      .catch(() => undefined)
      .then(() => performHandoff(ctx, config, session, agent, options))
      .catch((error) => {
        try {
          ctx.logger.warn(`dsh-project: ${label} handoff failed: %o`, error)
        } catch {
          // logging must never fail the event feed
        }
      })
      .finally(() => {
        if (handoffJobs.get(session.id) === job) handoffJobs.delete(session.id)
      })
    handoffJobs.set(session.id, job)
    return job
  }

  ctx.on('session/event', (session, event) => withContextSession(session, () => {
    try {
      if (event.type === 'compaction/end') {
        const state = stateFor(session)
        if (isSubagentSession(session)) {
          // Inherited briefs are read-only and have no session handoff file to restore.
          state.digest = null
          state.injected = false
          state.pendingResume = false
          return
        }
        state.pendingResume = true
        state.turnsSinceHandoff = 0
        if (!config.readOnly) {
          void scheduleHandoff(session, ctx.agents.get(session.id), { reason: 'compaction' }, 'compaction')
        }
        return
      }
      if (
        event.type !== 'turn/end' ||
        config.autoHandoff !== true ||
        config.readOnly ||
        isSubagentSession(session)
      ) {
        return
      }
      const previousTurn = turnJobs.get(session.id) ?? Promise.resolve()
      const turnJob = previousTurn
        .catch(() => undefined)
        .then(async () => {
          const state = stateFor(session)
          const cwd = sessionCwd(ctx, session)
          if (cwd === null) return
            const project = await projectFor(cwd)
            ensureProjectWatcher(project)
            const due = await withProjectWriteLock(project.dir, async () => {
            if (state.turnsSinceHandoff === null) {
              state.turnsSinceHandoff = await readTurnCount(project.dir, session.id)
            }
            state.turnsSinceHandoff += 1
            if (state.turnsSinceHandoff < config.handoffEveryTurns) {
              await writeTurnCount(project.dir, session.id, state.turnsSinceHandoff)
              return false
            }
            state.turnsSinceHandoff = 0
            await writeTurnCount(project.dir, session.id, 0)
            return true
          })
          if (due) {
            await scheduleHandoff(session, ctx.agents.get(session.id), { reason: 'turns' }, 'periodic')
          }
        })
        .catch((error) => {
          try {
            ctx.logger.warn('dsh-project: periodic handoff failed: %o', error)
          } catch {
            // logging must never fail the event feed
          }
        })
        .finally(() => {
          if (turnJobs.get(session.id) === turnJob) turnJobs.delete(session.id)
        })
      turnJobs.set(session.id, turnJob)
      return turnJob
    } catch (error) {
      try {
        ctx.logger.warn('dsh-project: handoff hook failed: %o', error)
      } catch {
        // logging must never fail the event feed
      }
    }
  }))

  function entryView(entry) {
    return {
      id: entry.id,
      type: entry.type,
      title: entry.title,
      status: entry.status,
      module: entry.module ?? '',
      updated: entry.updated,
    }
  }

  function webEntryInput(args) {
    return isPlainObject(args?.entry) ? args.entry : {}
  }

  function requiredEntryId(args) {
    const id = typeof args?.id === 'string' ? args.id.trim() : ''
    if (id.length === 0) throw new Error('entry id is required')
    return id
  }

  function findEntryOrThrow(entries, id) {
    const entry = entries.find((candidate) => candidate.id === id)
    if (entry === undefined) throw new Error(`unknown entry "${id}"`)
    return entry
  }

  function buildSupersedingEntry({ oldEntry, binding, raw, nextId, now }) {
    const type = ENTRY_TYPES.includes(raw.type) ? raw.type : oldEntry.type
    const merged = {
      ...raw,
      type,
      title: hasOwnField(raw, 'title') ? raw.title : oldEntry.title,
      body: hasOwnField(raw, 'body') ? raw.body : oldEntry.body,
      tags: hasOwnField(raw, 'tags') ? raw.tags : oldEntry.tags,
      scope: hasOwnField(raw, 'scope') ? raw.scope : oldEntry.scope,
      status: ENTRY_STATUS_VALUES.includes(raw.status) ? raw.status : 'active',
      supersedes: [oldEntry.id],
      module: hasOwnField(raw, 'module') ? raw.module : (oldEntry.module ?? 'none'),
      confidence: hasOwnField(raw, 'confidence') ? raw.confidence : oldEntry.confidence,
    }
    if (!hasOwnField(raw, 'reviewAfter')) merged.reviewAfter = null
    if (!hasOwnField(raw, 'expiresAt')) merged.expiresAt = null
    if (type === 'contract') {
      for (const field of CONTRACT_METADATA_FIELDS) {
        if (!hasOwnField(raw, field) && oldEntry.type === 'contract') merged[field] = oldEntry[field]
      }
    }
    if (typeof merged.title !== 'string' || merged.title.trim().length === 0) {
      throw new Error('entry title must not be empty')
    }
    const input = normalizeCreateInput(merged)
    const moduleId = chooseModuleId(binding, merged.module)
    return makeEntryRecord({ id: nextId, type: input.type, moduleId, args: merged, input, now })
  }

  async function previewEntryMutation(project, binding, entries, args) {
    const raw = webEntryInput(args)
    const requestedId = typeof args?.id === 'string' ? args.id.trim() : ''
    let before = ''
    let after = ''
    let mode = 'create'
    if (requestedId.length > 0) {
      const existing = findEntryOrThrow(entries, requestedId)
      before = await readFile(optionalEntryFile(existing), 'utf8').catch(() => renderEntry(existing))
      mode = args.mode === 'supersede' ? 'supersede' : 'update'
      if (mode === 'supersede') {
        if (existing.status === 'superseded') throw new Error('entry is already superseded')
        const now = nowIso()
        const replacement = buildSupersedingEntry({
          oldEntry: existing,
          binding,
          raw,
          nextId: mintId(ENTRY_TYPES.includes(raw.type) ? raw.type : existing.type),
          now,
        })
        after = renderEntry(replacement)
      } else {
        if (existing.status === 'superseded') throw new Error('superseded entries are immutable; supersede a new entry or restore history')
        after = renderEntry(updateEntryFromArgs(existing, raw, binding.modules))
      }
    } else {
      if (typeof raw.title !== 'string' || raw.title.trim().length === 0) {
        throw new Error('entry title must not be empty')
      }
      const input = normalizeCreateInput(raw)
      const moduleId = chooseModuleId(binding, raw.module)
      const record = makeEntryRecord({ id: mintId(input.type), type: input.type, moduleId, args: raw, input, now: nowIso() })
      after = renderEntry(record)
    }
    const diff = diffEntryText(before, after)
    return {
      ok: true,
      action: 'preview',
      applied: false,
      mode,
      id: requestedId || null,
      diff: diff.rows,
      summary: diff.summary,
      message: 'Preview only; no files were modified.',
    }
  }

  function optionalEntryFile(entry) {
    return entry?.file ?? null
  }

  /**
   * Browser write surface. Every mutating action funnels through the same
   * `assertWritable` guard, per-project write queue/lease and atomic replace as
   * model tools; previews/export dryRun remain read-only.
   */
  async function executeWebMutation(session, action, args = {}) {
    return withContextSession(session, () => executeWebMutationInternal(session, action, args))
  }

  async function executeWebMutationInternal(session, action, args = {}) {
    const cwd = sessionCwd(ctx, session)
    if (cwd === null) throw new Error('cannot resolve the session working directory')
      const discovered = await projectFor(cwd)
      ensureProjectWatcher(discovered)
      const project = { ...discovered, hasProject: true }
    if (action === 'export') {
      assertWritable(config, 'web API export', session)
      if (!discovered.hasProject) throw new Error('no .dsh/project memory yet; add an entry first')
      const modules = await modulesFor(project.dir)
      const entries = await readEntries(project.dir)
      const target = typeof args.target === 'string' && ['all', 'modules', 'contracts', 'project'].includes(args.target)
        ? args.target
        : 'all'
      const written = await exportSkills(project, modules, entries, { target })
      return {
        ok: true,
        action: 'export',
        applied: true,
        written,
        message: `Exported ${written.length} skill(s).`,
      }
    }
    const supported = ['create', 'update', 'reject', 'restore', 'mark-stale', 'supersede', 'preview']
    if (!supported.includes(action)) throw new Error(`unknown web action "${action}"`)
    if (action === 'preview') {
      const binding = await resolveBinding(ctx, session, project)
      const entries = await readEntries(project.dir)
      return previewEntryMutation(project, binding, entries, args)
    }
    assertWritable(config, `web API ${action}`, session)
    const raw = webEntryInput(args)
    const result = await withProjectWriteLock(project.dir, async () => {
      const binding = await resolveBinding(ctx, session, project)
      const entries = await readEntries(project.dir)
      if (action === 'create') {
        if (typeof raw.title !== 'string' || raw.title.trim().length === 0) {
          throw new Error('entry title must not be empty')
        }
        const input = normalizeCreateInput(raw)
        const moduleId = chooseModuleId(binding, raw.module)
        const id = mintId(input.type)
        const now = nowIso()
        const record = makeEntryRecord({ id, type: input.type, moduleId, args: raw, input, now })
        const file = join(project.dir, 'entries', record.type, `${id}.md`)
        await writeAtomicFile(file, renderEntry(record))
        if (record.supersedes.length > 0) await markSuperseded(project.dir, record.supersedes, id)
        const diff = diffEntryText('', renderEntry(record))
        return {
          ok: true,
          action,
          applied: true,
          id,
          entry: entryView(record),
          diff: diff.rows,
          summary: diff.summary,
          message: `Added ${record.type} ${id}.`,
        }
      }
      const id = requiredEntryId(args)
      const existing = findEntryOrThrow(entries, id)
      if (action === 'supersede') {
        if (existing.status === 'superseded') throw new Error(`entry "${id}" is already superseded`)
        const now = nowIso()
        const type = ENTRY_TYPES.includes(raw.type) ? raw.type : existing.type
        const nextId = mintId(type)
        const replacement = buildSupersedingEntry({ oldEntry: existing, binding, raw, nextId, now })
        const oldText = await readFile(existing.file, 'utf8')
        const newFile = join(project.dir, 'entries', replacement.type, `${nextId}.md`)
        await writeAtomicFile(newFile, renderEntry(replacement))
        await markSuperseded(project.dir, [id], nextId)
        const diff = diffEntryText(oldText, renderEntry(replacement))
        return {
          ok: true,
          action,
          applied: true,
          id: nextId,
          supersededId: id,
          entry: entryView(replacement),
          diff: diff.rows,
          summary: diff.summary,
          message: `Added ${replacement.type} ${nextId} superseding ${id}.`,
        }
      }
      if (action === 'update' && existing.status === 'superseded') {
        throw new Error('superseded entries are immutable; supersede a new entry or restore history')
      }
      const oldText = await readFile(existing.file, 'utf8')
      let updated
      if (action === 'update') {
        updated = updateEntryFromArgs(existing, raw, binding.modules)
      } else if (action === 'reject') {
        if (existing.status === 'rejected') {
          return {
            ok: true,
            action,
            applied: false,
            id,
            entry: entryView(existing),
            diff: [],
            summary: { added: 0, removed: 0, changed: 0 },
            message: `Entry ${id} is already rejected.`,
          }
        }
        if (existing.status === 'superseded') throw new Error('superseded history cannot be rejected')
        updated = { ...existing, status: 'rejected', updated: nowIso() }
      } else if (action === 'restore') {
        if (existing.status !== 'rejected' && existing.status !== 'proposed') {
          throw new Error('only rejected or proposed entries can be restored')
        }
        updated = { ...existing, status: 'active', updated: nowIso() }
      } else if (action === 'mark-stale') {
        if (existing.status !== 'active') throw new Error('only active entries can be marked stale')
        const stamp = nowIso()
        updated = { ...existing, reviewAfter: stamp, updated: stamp }
      }
      const newText = renderEntry(updated)
      await writeAtomicFile(existing.file, newText)
      const diff = diffEntryText(oldText, newText)
      return {
        ok: true,
        action,
        applied: true,
        id,
        entry: entryView(updated),
        diff: diff.rows,
        summary: diff.summary,
        message: `Updated ${id} (${action}).`,
      }
    })
    await refreshAfterEntryStoreChange(project, session)
    return result
  }

  async function refreshAfterEntryStoreChange(project, session) {
    briefCache.delete(project.dir)
    invalidateSearchIndex(project.dir)
    const entries = await readEntries(project.dir)
    await writeCatalog(project.dir, entries)
    const target = { ...project, hasProject: true }
    const binding = await resolveBinding(ctx, session, target)
    const brief = await buildBrief(target, config, binding)
    if (brief !== null) await writeBriefFile(target, brief)
    scheduleAutoExport(ctx, config, target)
  }

  registerTools({ ctx, config, ensureProjectWatcher, refreshAfterEntryStoreChange })

}
