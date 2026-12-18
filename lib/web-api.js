/**
 * Authenticated Host Web API: read-only state/entry routes and the bounded
 * same-origin JSON mutation route. Browser writes reach the same mutation
 * service/guards as model tools; no project path is accepted from the client.
 * @module dsh-project/lib/web-api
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
import { CONTRACT_METADATA_FIELDS, ENTRY_STATUS_VALUES, ENTRY_TYPES, MAX_TAGS, MAX_TITLE_CHARS, PROJECT_DIR, buildDependencyGraph, chooseModuleId, clip, diffEntryText, digestOf, findDependencyCycle, hasOwnField, isEntryExpired, makeEntryRecord, mintId, moduleCache, modulesFor, normalizeCreateInput, normalizedList, nowIso, projectFor, readEntries, readOptional, renderEntry, resolveBinding, rootCache, summaryOf, updateEntryFromArgs, validateModuleGraph, worktreeSweepAt, writeCatalog, writeModuleCard, writeSessionBinding } from './store.js'
import { assertWritable, emptyToolResult, isSubagentSession, makeInjectedMessage, resolveBindingWithInheritance, sessionCwd, stateFor, visibleAutoRecallDigest, visibleBriefDigest } from './subagent-binding.js'
import { autoCleanupStaleWorktrees, closeTrackedWorktree, listTrackedWorktrees, openModuleSession, readWorktreesState } from './worktrees.js'

export async function readJsonRequestBody(req, maxBytes = 64 * 1024) {
  const fail = (message, statusCode) => {
    const error = new Error(message)
    error.statusCode = statusCode
    return error
  }
  let raw = req?.body
  if (raw === undefined) {
    if (typeof req?.[Symbol.asyncIterator] !== 'function') throw fail('request body is not readable', 400)
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > maxBytes) throw fail(`request body exceeds ${maxBytes} bytes`, 413)
      chunks.push(buffer)
    }
    raw = Buffer.concat(chunks).toString('utf8')
  }
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8')
  if (typeof raw === 'string') {
    if (raw.trim().length === 0) return {}
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw fail(`request body exceeds ${maxBytes} bytes`, 413)
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw fail('request body must be valid JSON', 400)
    }
    if (!isPlainObject(parsed)) throw fail('request body must be a JSON object', 400)
    return parsed
  }
  if (isPlainObject(raw)) return raw
  throw fail('request body must be a JSON object', 400)
}

/**
 * Register /dsh-project/api/* routes on the Host web server service.
 * @param {{
 *   ctx: any,
 *   config: any,
 *   ensureProjectWatcher: (project: any) => void,
 *   executeWebMutation: (session: any, action: string, args?: any) => Promise<any>,
 * }} runtime
 */
export function registerWebApi(runtime) {
  const { ctx, config, ensureProjectWatcher, executeWebMutation } = runtime
    // ---- Web board JSON API --------------------------------------------------
    // Read-only HTTP surface for the client half. It reuses the same project
    // resolution as the tools; a session id is required so the API never guesses
    // which project a browser request means.
    ctx.inject(['webServer'], () => {
      const web = ctx.get('webServer')
      if (web === undefined) return
      const sendJson = (res, status, value) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(value))
      }
      const resolveRequest = async (req) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const session = sessionId.length > 0 ? ctx.sessions.get(sessionId) : undefined
        if (session === undefined) return null
        return withContextSession(session, async () => {
          const cwd = sessionCwd(ctx, session)
          if (cwd === null) return null
          const project = await projectFor(cwd)
          ensureProjectWatcher(project)
          return { url, session, project }
        })
      }
      ctx.effect(() =>
        web.register({
          kind: 'exact',
          path: '/dsh-project/api/state',
          async handler(req, res) {
            try {
              const resolved = await resolveRequest(req)
              if (resolved === null) {
                sendJson(res, 404, { ok: false, error: 'unknown session' })
                return
              }
              const { project, session } = resolved
              if (!project.hasProject) {
                sendJson(res, 200, {
                  ok: true,
                  projectRoot: project.root,
                  projectDir: project.dir,
                  counts: { total: 0 },
                  entries: [],
                  modules: [],
                  binding: { moduleId: null, source: 'none' },
                  brief: null,
                  handoff: null,
                  graph: { ok: true, errors: [], cycles: [], dangling: [], nodes: [], edges: [], breakingChains: [] },
                  autoRecall: {
                    enabled: config.autoRecall,
                    maxHits: config.autoRecallMaxHits,
                    chars: config.autoRecallChars,
                    minScore: config.autoRecallMinScore,
                    log: config.autoRecallLog,
                    stats: config.autoRecallStats ? emptyAutoRecallStats() : null,
                  },
                  briefHistory: emptyBriefHistory(),
                })
                return
              }
              const entries = await readEntries(project.dir)
              const binding = await resolveBinding(ctx, session, project)
              const brief = await buildBrief(project, config, binding)
              const handoff = await readHandoffForSession(project.dir, session.id, binding.module?.id ?? null)
              const usage = await readUsage(project.dir)
              const autoRecallStats = config.autoRecallStats ? await readAutoRecallStats(project.dir) : null
              const briefHistory = config.briefHistory ? await readBriefHistory(project.dir) : null
              const graph = buildDependencyGraph(binding.modules, entries)
              sendJson(res, 200, {
                ok: true,
                projectRoot: project.root,
                projectDir: project.dir,
                counts: countByType(entries),
                entries: entries.map((entry) => ({
                  id: entry.id,
                  type: entry.type,
                  title: entry.title,
                  status: entry.status,
                  tags: entry.tags,
                  summary: summaryOf(entry),
                  path: entry.path,
                  module: entry.module ?? null,
                  scope: entry.scope ?? [],
                  updated: entry.updated,
                  reviewAfter: entry.reviewAfter ?? null,
                  expiresAt: entry.expiresAt ?? null,
                  confidence: entry.confidence ?? null,
                  key: entry.key ?? null,
                  version: entry.version ?? null,
                  breaking: entry.breaking ?? null,
                  migration: entry.migration ?? null,
                  accessCount: Number.isInteger(usage.entries[entry.id]?.accessCount) ? usage.entries[entry.id].accessCount : 0,
                  lastUsedAt: typeof usage.entries[entry.id]?.lastUsedAt === 'string' ? usage.entries[entry.id].lastUsedAt : null,
                })),
                modules: binding.modules.map((module) => ({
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
                })),
                binding: {
                  moduleId: binding.module === null ? null : binding.module.id,
                  source: binding.source,
                },
                brief: brief === null ? null : { text: brief.text, chars: brief.briefChars, digest: brief.digest },
                handoff:
                  handoff === null
                    ? null
                    : {
                        generated: handoff.generated,
                        reason: handoff.reason,
                        nextStep: handoff.nextStep,
                        activeFiles: handoff.activeFiles,
                      },
                graph,
                autoRecall: {
                  enabled: config.autoRecall,
                  maxHits: config.autoRecallMaxHits,
                  chars: config.autoRecallChars,
                  minScore: config.autoRecallMinScore,
                  log: config.autoRecallLog,
                  stats: autoRecallStats,
                },
                briefHistory,
                config: {
                  maxBriefChars: config.maxBriefChars,
                  maxRecallHits: config.maxRecallHits,
                  searchIndex: config.searchIndex,
                  autoRecall: config.autoRecall,
                  autoRecallMaxHits: config.autoRecallMaxHits,
                  autoRecallChars: config.autoRecallChars,
                  autoRecallMinScore: config.autoRecallMinScore,
                  autoRecallLog: config.autoRecallLog,
                  autoRecallStats: config.autoRecallStats,
                  briefHistory: config.briefHistory,
                  reviewEnabled: config.reviewEnabled,
                },
              })
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        }),
      )
      ctx.effect(() =>
        web.register({
          kind: 'exact',
          path: '/dsh-project/api/entry',
          async handler(req, res) {
            try {
              const resolved = await resolveRequest(req)
              if (resolved === null) {
                sendJson(res, 404, { ok: false, error: 'unknown session' })
                return
              }
              const { project } = resolved
              if (!project.hasProject) {
                sendJson(res, 404, { ok: false, error: 'no project memory' })
                return
              }
              const requested = resolved.url.searchParams.get('path') ?? ''
              if (!/^entries\/[a-z]+\/[A-Za-z0-9_-]+\.md$/.test(requested)) {
                sendJson(res, 400, { ok: false, error: 'invalid entry path' })
                return
              }
              const target = join(project.dir, requested)
              const relativePath = relative(project.dir, target)
              if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
                sendJson(res, 400, { ok: false, error: 'path escapes the project' })
                return
              }
              const body = await readOptional(target)
              if (body === null) {
                sendJson(res, 404, { ok: false, error: 'entry not found' })
                return
              }
              sendJson(res, 200, { ok: true, path: requested, body })
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        }),
      )
      ctx.effect(() =>
        web.register({
          kind: 'exact',
          path: '/dsh-project/api/mutate',
          auth: 'required',
          async handler(req, res, peer) {
            try {
              if (peer?.principal?.kind !== 'owner') {
                sendJson(res, 403, { ok: false, error: 'owner access required' })
                return
              }
              const method = String(req.method ?? 'GET').toUpperCase()
              if (method !== 'POST') {
                res.setHeader('allow', 'POST')
                sendJson(res, 405, { ok: false, error: 'method not allowed' })
                return
              }
              const header = (name) => {
                if (typeof req.headers?.get === 'function') return req.headers.get(name)
                return req.headers?.[name.toLowerCase()]
              }
              const contentType = String(header('content-type') ?? '').toLowerCase()
              if (!contentType.startsWith('application/json')) {
                sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
                return
              }
              if (header('x-dsh-project-api') !== 'mutate') {
                sendJson(res, 403, { ok: false, error: 'missing same-origin mutation header' })
                return
              }
              const declaredLength = Number(header('content-length'))
              if (Number.isFinite(declaredLength) && declaredLength > 64 * 1024) {
                sendJson(res, 413, { ok: false, error: 'request body exceeds 65536 bytes' })
                return
              }
              const body = await readJsonRequestBody(req)
              const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
              const session = sessionId.length > 0 ? ctx.sessions.get(sessionId) : undefined
              if (session === undefined) {
                sendJson(res, 404, { ok: false, error: 'unknown session' })
                return
              }
              const action = typeof body.action === 'string' ? body.action : ''
              const result = await executeWebMutation(session, action, body)
              sendJson(res, 200, result)
            } catch (error) {
              const message = String(error?.message ?? error)
              const status = Number.isInteger(error?.statusCode)
                ? error.statusCode
                : /read-only|disabled|inherit|forbidden/i.test(message)
                  ? 403
                  : 400
              sendJson(res, status, { ok: false, error: message })
            }
          },
        }),
      )
    })
}
