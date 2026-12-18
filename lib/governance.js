/**
 * Read-only audit, opt-in backup/restore review archive and versioned state migration.
 * @module dsh-project/lib/governance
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
  deactivateContextFs,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
} from './io.js'
import { withProjectWriteLock, writeAtomicFile } from './lock.js'
import { AUTO_RECALL_STATS_REL, SEARCH_INDEX_REL, SEARCH_INDEX_TOKENIZER, SEARCH_INDEX_VERSION, USAGE_FILE, autoRecallStatsFile, briefHistoryFile, emptyAutoRecallStats, emptyBriefHistory, invalidateSearchIndex, searchIndexFile, usageFile } from './search.js'
import { catalogOf, clip, isEntryExpired, isReviewDue, modulesFor, nowIso, readEntries, readOptional, validateModuleGraph } from './store.js'
// ---------------------------------------------------------------------------
// storage schema migration: explicit report/apply with backups
// ---------------------------------------------------------------------------

/** Current on-disk schema marker for versioned project state/cache files. */
export const PROJECT_STATE_SCHEMA_VERSION = 1

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function validSessionBindings(value) {
  if (!isPlainObject(value)) return false
  for (const binding of Object.values(value)) {
    if (!isPlainObject(binding)) return false
    if (typeof binding.module !== 'string' || binding.module.length === 0) return false
    if (typeof binding.updated !== 'string' || binding.updated.length === 0) return false
  }
  return true
}

export function normalizeLegacySessionState(parsed) {
  let rawSessions = null
  if (isPlainObject(parsed) && isPlainObject(parsed.sessions)) rawSessions = parsed.sessions
  else if (isPlainObject(parsed) && parsed.schemaVersion === undefined && !('sessions' in parsed)) rawSessions = parsed
  if (rawSessions === null) return null
  const sessions = {}
  for (const [sessionId, value] of Object.entries(rawSessions)) {
    if (!isPlainObject(value)) continue
    if (typeof value.module !== 'string' || value.module.trim().length === 0) continue
    sessions[sessionId] = {
      module: value.module.trim(),
      updated: typeof value.updated === 'string' && value.updated.length > 0 ? value.updated : nowIso(),
    }
  }
  return { schemaVersion: PROJECT_STATE_SCHEMA_VERSION, sessions }
}

export function normalizeUsageState(parsed) {
  const entries = {}
  const rawEntries = isPlainObject(parsed?.entries) ? parsed.entries : {}
  for (const [id, value] of Object.entries(rawEntries)) {
    if (!isPlainObject(value)) continue
    const accessCount = Number.isInteger(value.accessCount) && value.accessCount >= 0 ? value.accessCount : 0
    entries[id] = {
      accessCount,
      lastUsedAt: typeof value.lastUsedAt === 'string' ? value.lastUsedAt : '',
      lastMode: value.lastMode === 'auto' ? 'auto' : 'recall',
    }
  }
  return {
    schemaVersion: PROJECT_STATE_SCHEMA_VERSION,
    updatedAt: typeof parsed?.updatedAt === 'string' && parsed.updatedAt.length > 0 ? parsed.updatedAt : nowIso(),
    entries,
  }
}

export function normalizeAutoRecallStatsState(parsed) {
  const stats = emptyAutoRecallStats()
  if (isPlainObject(parsed)) {
    for (const field of ['checks', 'withTokens', 'zeroHit', 'injected', 'entriesInjected', 'duplicateSuppressed', 'restoredAfterCompaction']) {
      if (Number.isInteger(parsed[field]) && parsed[field] >= 0) stats[field] = parsed[field]
    }
    stats.updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : ''
    if (isPlainObject(parsed.byEntry)) stats.byEntry = parsed.byEntry
    if (Array.isArray(parsed.recent)) stats.recent = parsed.recent.slice(-20)
  }
  return { ...stats, schemaVersion: PROJECT_STATE_SCHEMA_VERSION }
}

/**
 * Inspect versioned state files and legacy cache shapes. Pure read: returns the
 * exact normalized texts and cache-deletion actions needed by an apply pass.
 */
export async function planProjectMigrations(projectDir) {
  const entries = await readEntries(projectDir)
  const changes = []

  const sessionsText = await readOptional(join(projectDir, 'sessions.json'))
  if (sessionsText !== null) {
    let parsed = null
    try {
      parsed = JSON.parse(sessionsText)
    } catch {
      parsed = null
    }
    const current =
      isPlainObject(parsed) &&
      parsed.schemaVersion === PROJECT_STATE_SCHEMA_VERSION &&
      validSessionBindings(parsed.sessions)
    if (!current) {
      const normalized = normalizeLegacySessionState(parsed)
      if (normalized !== null) {
        changes.push({
          file: 'sessions.json',
          kind: 'normalize',
          from: isPlainObject(parsed) && Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : 0,
          to: PROJECT_STATE_SCHEMA_VERSION,
          text: `${JSON.stringify(normalized, null, 2)}\n`,
        })
      } else {
        changes.push({
          file: 'sessions.json',
          kind: 'reset',
          from: isPlainObject(parsed) && Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : 0,
          to: PROJECT_STATE_SCHEMA_VERSION,
          text: `${JSON.stringify({ schemaVersion: PROJECT_STATE_SCHEMA_VERSION, sessions: {} }, null, 2)}\n`,
        })
      }
    }
  }

  const catalogText = await readOptional(join(projectDir, 'catalog.json'))
  let catalogCurrent = false
  if (catalogText !== null) {
    try {
      const parsed = JSON.parse(catalogText)
      catalogCurrent =
        isPlainObject(parsed) &&
        parsed.schemaVersion === PROJECT_STATE_SCHEMA_VERSION &&
        Array.isArray(parsed.entries)
    } catch {
      catalogCurrent = false
    }
    if (!catalogCurrent) {
      changes.push({
        file: 'catalog.json',
        kind: 'rebuild',
        from: (() => {
          try {
            const parsed = JSON.parse(catalogText)
            return isPlainObject(parsed) && Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : 0
          } catch {
            return 0
          }
        })(),
        to: PROJECT_STATE_SCHEMA_VERSION,
        text: `${JSON.stringify(catalogOf(entries), null, 2)}\n`,
      })
    }
  } else if (entries.length > 0) {
    changes.push({
      file: 'catalog.json',
      kind: 'rebuild',
      from: null,
      to: PROJECT_STATE_SCHEMA_VERSION,
      text: `${JSON.stringify(catalogOf(entries), null, 2)}\n`,
    })
  }

  const usageText = await readOptional(usageFile(projectDir))
  if (usageText !== null) {
    let parsed = null
    try {
      parsed = JSON.parse(usageText)
    } catch {
      parsed = null
    }
    const current =
      isPlainObject(parsed) &&
      parsed.schemaVersion === PROJECT_STATE_SCHEMA_VERSION &&
      isPlainObject(parsed.entries)
    if (!current) {
      changes.push({
        file: USAGE_FILE,
        kind: parsed === null ? 'reset' : 'normalize',
        from: isPlainObject(parsed) && Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : 0,
        to: PROJECT_STATE_SCHEMA_VERSION,
        text: `${JSON.stringify(normalizeUsageState(parsed), null, 2)}\n`,
      })
    }
  }

  const statsText = await readOptional(autoRecallStatsFile(projectDir))
  if (statsText !== null) {
    let parsed = null
    try {
      parsed = JSON.parse(statsText)
    } catch {
      parsed = null
    }
    const current = isPlainObject(parsed) && parsed.schemaVersion === PROJECT_STATE_SCHEMA_VERSION
    if (!current) {
      changes.push({
        file: AUTO_RECALL_STATS_REL.split('\\').join('/'),
        kind: parsed === null ? 'reset' : 'normalize',
        from: isPlainObject(parsed) && Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : 0,
        to: PROJECT_STATE_SCHEMA_VERSION,
        text: `${JSON.stringify(normalizeAutoRecallStatsState(parsed), null, 2)}\n`,
      })
    }
  }

  const historyText = await readOptional(briefHistoryFile(projectDir))
  if (historyText !== null) {
    let parsed = null
    try {
      parsed = JSON.parse(historyText)
    } catch {
      parsed = null
    }
    const current =
      isPlainObject(parsed) &&
      parsed.schemaVersion === PROJECT_STATE_SCHEMA_VERSION &&
      Array.isArray(parsed.events)
    if (!current) {
      const normalized = {
        ...emptyBriefHistory(),
        updatedAt: isPlainObject(parsed) && typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
        events: isPlainObject(parsed) && Array.isArray(parsed.events) ? parsed.events.slice(-20) : [],
      }
      changes.push({
        file: join('cache', 'brief-history.json').split('\\').join('/'),
        kind: parsed === null ? 'reset' : 'normalize',
        from: isPlainObject(parsed) && Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : 0,
        to: PROJECT_STATE_SCHEMA_VERSION,
        text: `${JSON.stringify(normalized, null, 2)}\n`,
      })
    }
  }

  const indexText = await readOptional(searchIndexFile(projectDir))
  if (indexText !== null) {
    let parsed = null
    try {
      parsed = JSON.parse(indexText)
    } catch {
      parsed = null
    }
    const current =
      isPlainObject(parsed) &&
      parsed.schemaVersion === SEARCH_INDEX_VERSION &&
      parsed.tokenizer === SEARCH_INDEX_TOKENIZER
    if (!current) {
      changes.push({
        file: SEARCH_INDEX_REL.split('\\').join('/'),
        kind: 'delete',
        from: isPlainObject(parsed) && Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : 0,
        to: SEARCH_INDEX_VERSION,
        text: null,
      })
    }
  }

  return { changes, entries }
}

export async function backupMigrationFiles(project, changes) {
  const stamp = nowIso().replace(/[-:TZ.]/g, '').slice(0, 14)
  const backupDir = join(
    project.root,
    '.dsh',
    'backups',
    `project-control-migrate-${stamp}-${randomBytes(2).toString('hex')}`,
  )
  const manifest = {
    schemaVersion: PROJECT_STATE_SCHEMA_VERSION,
    createdAt: nowIso(),
    files: [],
  }
  for (const change of changes) {
    const source = await readOptional(join(project.dir, change.file))
    const entry = { file: change.file, kind: change.kind, from: change.from, to: change.to, existed: source !== null }
    if (source !== null) await writeAtomicFile(join(backupDir, 'project', change.file), source)
    manifest.files.push(entry)
  }
  await writeAtomicFile(join(backupDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return backupDir
}

export async function applyProjectMigrations(project) {
  return withProjectWriteLock(project.dir, async () => {
    const plan = await planProjectMigrations(project.dir)
    if (plan.changes.length === 0) {
      return { applied: false, changes: [], backupPath: '', plan: [] }
    }
    const backupDir = await backupMigrationFiles(project, plan.changes)
    for (const change of plan.changes) {
      const target = join(project.dir, change.file)
      if (change.kind === 'delete') {
        await rm(target, { force: true })
        invalidateSearchIndex(project.dir)
      } else {
        await writeAtomicFile(target, change.text)
      }
    }
    return {
      applied: true,
      changes: plan.changes.map(({ file, kind, from, to }) => ({ file, kind, from, to })),
      backupPath: relative(project.root, backupDir).split('\\').join('/'),
      plan: [],
    }
  })
}

// ---------------------------------------------------------------------------
// memory lifecycle: audit (read-only reports) and explicit review/restore
// ---------------------------------------------------------------------------

export const AUDIT_SEVERITY_RANK = { error: 0, warn: 1, info: 2 }

export function normalizeAuditText(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

export function bodyTrigramSet(body) {
  const compact = normalizeAuditText(body).replace(/[^\p{L}\p{N}]+/gu, '')
  const shingles = new Set()
  if (compact.length === 0) return shingles
  if (compact.length < 3) {
    shingles.add(compact)
    return shingles
  }
  for (let index = 0; index + 2 < compact.length; index += 1) shingles.add(compact.slice(index, index + 3))
  return shingles
}

/** Candidate-pair generation through shared character trigrams, then exact Jaccard. */
export function findNearDuplicatePairs(entries, threshold = 0.82) {
  const prepared = entries
    .map((entry) => ({ entry, normalized: normalizeAuditText(entry.body).replace(/[^\p{L}\p{N}]+/gu, ''), shingles: bodyTrigramSet(entry.body) }))
    .filter((item) => item.normalized.length >= 20 && item.shingles.size >= 4)
  const postings = new Map()
  for (let index = 0; index < prepared.length; index += 1) {
    for (const shingle of prepared[index].shingles) {
      const list = postings.get(shingle)
      if (list === undefined) postings.set(shingle, [index])
      else list.push(index)
    }
  }
  const maxPosting = Math.max(8, Math.ceil(prepared.length * 0.2))
  const overlap = new Map()
  for (const list of postings.values()) {
    if (list.length < 2 || list.length > maxPosting) continue
    for (let left = 0; left < list.length; left += 1) {
      for (let right = left + 1; right < list.length; right += 1) {
        const key = `${list[left]}:${list[right]}`
        overlap.set(key, (overlap.get(key) ?? 0) + 1)
      }
    }
  }
  const pairs = []
  for (const [key, common] of overlap) {
    const [leftIndex, rightIndex] = key.split(':').map(Number)
    const left = prepared[leftIndex]
    const right = prepared[rightIndex]
    if (left.normalized === right.normalized) continue
    const union = left.shingles.size + right.shingles.size - common
    const similarity = union > 0 ? common / union : 0
    if (similarity >= threshold) pairs.push({ left: left.entry, right: right.entry, similarity })
  }
  return pairs.sort(
    (a, b) =>
      a.left.id.localeCompare(b.left.id) ||
      a.right.id.localeCompare(b.right.id) ||
      b.similarity - a.similarity,
  )
}

/**
 * Read-only project memory health report. It never writes files, so it can be
 * repeated safely in readOnly mode and on subagent/team sessions.
 */
export async function auditProject(project, config, options = {}) {
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const entries = await readEntries(project.dir)
  const modules = await modulesFor(project.dir)
  const moduleIds = new Set(modules.map((module) => module.id))
  const byId = new Map()
  const issues = []
  const add = (code, severity, message, fields = {}) => {
    issues.push({
      code,
      severity,
      message,
      entryId: typeof fields.entryId === 'string' ? fields.entryId : '',
      module: typeof fields.module === 'string' ? fields.module : '',
      path: typeof fields.path === 'string' ? fields.path : '',
    })
  }

  for (const entry of entries) {
    if (byId.has(entry.id)) {
      add('duplicate-id', 'error', `duplicate entry id ${entry.id}: ${byId.get(entry.id).path} and ${entry.path}`, {
        entryId: entry.id,
        module: entry.module ?? '',
        path: entry.path,
      })
    } else {
      byId.set(entry.id, entry)
    }
  }
  for (const entry of entries) {
    const fields = { entryId: entry.id, module: entry.module ?? '', path: entry.path }
    if (entry.module !== null && !moduleIds.has(entry.module)) {
      add('unknown-module', 'warn', `entry ${entry.id} belongs to unknown module "${entry.module}"`, fields)
    }
    if (String(entry.body ?? '').trim().length === 0) {
      add('empty-body', 'warn', `entry ${entry.id} has an empty body`, fields)
    }
    if (entry.confidence !== null && (typeof entry.confidence !== 'number' || entry.confidence < 0 || entry.confidence > 1)) {
      add('invalid-confidence', 'error', `entry ${entry.id} has invalid confidence "${entry.confidence}"`, fields)
    }
    const expiresInvalid = entry.expiresAt !== null && !Number.isFinite(Date.parse(entry.expiresAt))
    const reviewInvalid = entry.reviewAfter !== null && !Number.isFinite(Date.parse(entry.reviewAfter))
    if (expiresInvalid) add('invalid-date', 'error', `entry ${entry.id} has invalid expiresAt "${entry.expiresAt}"`, fields)
    if (reviewInvalid) add('invalid-date', 'error', `entry ${entry.id} has invalid reviewAfter "${entry.reviewAfter}"`, fields)
    const expired = !expiresInvalid && isEntryExpired(entry, now)
    const reviewDue = !reviewInvalid && isReviewDue(entry, now)
    if (entry.status === 'active' && expired) {
      add('expired-active', 'warn', `entry ${entry.id} is expired (expiresAt ${entry.expiresAt}) but still active`, fields)
    }
    if (entry.status === 'active' && reviewDue) {
      add('review-due', 'info', `entry ${entry.id} is due for review (reviewAfter ${entry.reviewAfter})`, fields)
    }
    const stamp = Date.parse(entry.updated || entry.created || '')
    if (entry.status === 'active' && Number.isFinite(stamp) && !expired && !reviewDue) {
      const ageDays = (now - stamp) / 86400000
      if (entry.type === 'note' && ageDays > config.auditNoteAgeDays) {
        add('unarchived-note', 'info', `note ${entry.id} has been active for ${Math.floor(ageDays)} days (threshold ${config.auditNoteAgeDays})`, fields)
      } else if (entry.type !== 'note' && ageDays > config.auditStaleDays) {
        add('stale-active', 'info', `active ${entry.type} ${entry.id} was last updated ${Math.floor(ageDays)} days ago (threshold ${config.auditStaleDays})`, fields)
      }
    }
    for (const targetId of entry.supersedes ?? []) {
      if (targetId === entry.id || !byId.has(targetId)) {
        add('broken-supersedes', 'warn', `entry ${entry.id} supersedes missing or invalid entry "${targetId}"`, fields)
      }
    }
    if (entry.superseded_by !== null && entry.superseded_by !== undefined) {
      const target = byId.get(entry.superseded_by)
      if (target === undefined || entry.superseded_by === entry.id || !(target.supersedes ?? []).includes(entry.id)) {
        add('broken-superseded-by', 'warn', `entry ${entry.id} points to invalid superseded_by "${entry.superseded_by}"`, fields)
      }
    } else if (entry.status === 'superseded') {
      add('superseded-without-link', 'warn', `entry ${entry.id} is superseded but has no superseded_by link`, fields)
    }
  }

  const validation = validateModuleGraph(modules)
  for (const issue of validation.issues) {
    add(issue.code, 'error', issue.message, { module: issue.module ?? '' })
  }
  const entryCounts = new Map()
  for (const entry of entries) {
    if (entry.module === null) continue
    entryCounts.set(entry.module, (entryCounts.get(entry.module) ?? 0) + 1)
  }
  for (const module of modules) {
    if ((entryCounts.get(module.id) ?? 0) > 0) continue
    const dependedOn = modules.some((other) => other.id !== module.id && (other.deps ?? []).includes(module.id))
    if (!dependedOn) {
      add('orphan-module', 'info', `module "${module.id}" has no entries and is not a dependency of another module`, {
        module: module.id,
        path: `modules/${module.id}.md`,
      })
    }
  }

  const live = entries.filter((entry) => entry.status !== 'rejected' && entry.status !== 'superseded')
  const titles = new Map()
  const bodies = new Map()
  for (const entry of live) {
    const titleKey = normalizeAuditText(entry.title)
    if (titleKey.length > 0) {
      const list = titles.get(titleKey) ?? []
      list.push(entry)
      titles.set(titleKey, list)
    }
    const bodyKey = normalizeAuditText(entry.body)
    if (bodyKey.length > 0) {
      const list = bodies.get(bodyKey) ?? []
      list.push(entry)
      bodies.set(bodyKey, list)
    }
  }
  for (const group of titles.values()) {
    if (group.length < 2) continue
    const ids = group.map((entry) => entry.id).sort()
    add('duplicate-title', 'warn', `duplicate title "${clip(group[0].title, 50)}" in ${ids.join(', ')}`, {
      entryId: ids[0],
      module: group[0].module ?? '',
      path: group[0].path,
    })
  }
  for (const group of bodies.values()) {
    if (group.length < 2) continue
    const ids = group.map((entry) => entry.id).sort()
    add('duplicate-body', 'warn', `duplicate body text in ${ids.join(', ')}`, {
      entryId: ids[0],
      module: group[0].module ?? '',
      path: group[0].path,
    })
  }
  for (const pair of findNearDuplicatePairs(live)) {
    add(
      'near-duplicate',
      'warn',
      `near-duplicate bodies (${Math.round(pair.similarity * 100)}% trigram similarity): ${pair.left.id} ↔ ${pair.right.id}`,
      { entryId: pair.left.id, module: pair.left.module ?? '', path: pair.left.path },
    )
  }

  issues.sort(
    (left, right) =>
      AUDIT_SEVERITY_RANK[left.severity] - AUDIT_SEVERITY_RANK[right.severity] ||
      left.code.localeCompare(right.code) ||
      left.entryId.localeCompare(right.entryId) ||
      left.module.localeCompare(right.module) ||
      left.message.localeCompare(right.message),
  )
  return {
    ok: issues.length === 0,
    checkedAt: new Date(now).toISOString(),
    entries: entries.length,
    modules: modules.length,
    summary: {
      total: issues.length,
      errors: issues.filter((issue) => issue.severity === 'error').length,
      warnings: issues.filter((issue) => issue.severity === 'warn').length,
      infos: issues.filter((issue) => issue.severity === 'info').length,
    },
    issues,
  }
}

export function renderAuditReport(report, maxIssues = 100) {
  const lines = [
    `Project audit: ${report.ok ? 'clean' : `${report.summary.total} issue(s)`} ` +
      `(errors ${report.summary.errors}, warnings ${report.summary.warnings}, infos ${report.summary.infos}; ` +
      `${report.entries} entries, ${report.modules} modules)`,
  ]
  for (const issue of report.issues.slice(0, maxIssues)) {
    lines.push(`- [${issue.severity}] ${issue.code}: ${issue.message}`)
  }
  if (report.issues.length > maxIssues) lines.push(`… ${report.issues.length - maxIssues} more issue(s) omitted`)
  lines.push('Audit is report-only: no files were modified.')
  return lines.join('\n')
}

export const REVIEW_RULES = ['expired', 'low-confidence', 'stale-note']

export function normalizeReviewRules(value) {
  if (value === undefined || value === null) return ['expired', 'low-confidence']
  const raw = Array.isArray(value) ? value : [value]
  if (raw.length === 0) return ['expired', 'low-confidence']
  const rules = []
  for (const item of raw) {
    const rule = String(item).trim().toLowerCase()
    if (!REVIEW_RULES.includes(rule)) {
      throw new Error(`unknown review rule "${item}"; known rules: ${REVIEW_RULES.join(', ')}`)
    }
    if (!rules.includes(rule)) rules.push(rule)
  }
  return rules
}

export function reviewReasonFor(entry, rules, config, now) {
  if (entry.status !== 'active') return null
  if (rules.includes('expired') && isEntryExpired(entry, now)) return 'expired'
  if (
    rules.includes('low-confidence') &&
    entry.confidence !== null &&
    typeof entry.confidence === 'number' &&
    entry.confidence < config.reviewConfidenceThreshold
  ) {
    return 'low-confidence'
  }
  if (rules.includes('stale-note') && entry.type === 'note') {
    const stamp = Date.parse(entry.updated || entry.created || '')
    if (Number.isFinite(stamp) && (now - stamp) / 86400000 > config.auditNoteAgeDays) return 'stale-note'
  }
  return null
}

export async function planReview(projectDir, config, rules, now) {
  const entries = await readEntries(projectDir)
  const candidates = []
  for (const entry of entries) {
    const rule = reviewReasonFor(entry, rules, config, now)
    if (rule !== null) candidates.push({ entry, rule })
  }
  candidates.sort((a, b) => a.entry.id.localeCompare(b.entry.id))
  return candidates
}

export function formatReviewCandidates(candidates) {
  if (candidates.length === 0) return 'No active entries matched the review rules.'
  return candidates.map(({ entry, rule }) => `- [${rule}] ${entry.id} ${entry.type} ${entry.title}`).join('\n')
}

export async function applyReviewArchive(project, config, rules, now) {
  return withProjectWriteLock(project.dir, async () => {
    const candidates = await planReview(project.dir, config, rules, now)
    if (candidates.length === 0) {
      return {
        backupId: '',
        backupPath: '',
        manifestPath: '',
        archived: [],
        message: 'No active entries matched the review rules; nothing was archived.',
      }
    }
    const stamp = new Date(now).toISOString()
    const backupId = `review-${stamp.replace(/[-:TZ.]/g, '').slice(0, 14)}-${randomBytes(2).toString('hex')}`
    const reviewDir = join(project.dir, 'reviews', backupId)
    const manifest = {
      schemaVersion: 1,
      backupId,
      createdAt: stamp,
      rules,
      entries: [],
    }
    for (const { entry, rule } of candidates) {
      if (!/^entries\/[a-z]+\/[A-Za-z0-9_-]+\.md$/.test(entry.path)) {
        throw new Error(`refusing to archive entry outside entries/: ${entry.path}`)
      }
      const text = await readFile(entry.file, 'utf8')
      await writeAtomicFile(join(reviewDir, entry.path), text)
      manifest.entries.push({
        id: entry.id,
        type: entry.type,
        title: entry.title,
        module: entry.module ?? null,
        originalPath: entry.path,
        backupPath: entry.path,
        rule,
        archivedAt: stamp,
      })
    }
    await writeAtomicFile(join(reviewDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    for (const { entry } of candidates) {
      await rm(entry.file, { force: true })
    }
    return {
      backupId,
      backupPath: `reviews/${backupId}`,
      manifestPath: `reviews/${backupId}/manifest.json`,
      archived: manifest.entries.map(({ id, type, title, module, originalPath, rule }) => ({
        id,
        type,
        title,
        module: module ?? '',
        path: originalPath,
        rule,
      })),
      message: `Archived ${manifest.entries.length} entries into ${backupId}. Restore with project_review({ action: "restore", backupId: "${backupId}" }).`,
    }
  })
}

export async function restoreReviewArchive(project, backupId) {
  const id = String(backupId ?? '').trim()
  if (!/^review-[a-z0-9-]+$/.test(id)) throw new Error('invalid review backupId')
  return withProjectWriteLock(project.dir, async () => {
    const reviewDir = join(project.dir, 'reviews', id)
    const manifestFile = join(reviewDir, 'manifest.json')
    const manifestText = await readOptional(manifestFile)
    if (manifestText === null) throw new Error(`unknown review backup "${id}"`)
    let manifest
    try {
      manifest = JSON.parse(manifestText)
    } catch {
      throw new Error(`review backup "${id}" has an unreadable manifest`)
    }
    if (!Array.isArray(manifest?.entries)) throw new Error(`review backup "${id}" has no archived entries`)
    const items = []
    const conflicts = []
    for (const item of manifest.entries) {
      const originalPath = String(item.originalPath ?? '')
      const backupPath = String(item.backupPath ?? '')
      if (
        !/^entries\/[a-z]+\/[A-Za-z0-9_-]+\.md$/.test(originalPath) ||
        !/^entries\/[a-z]+\/[A-Za-z0-9_-]+\.md$/.test(backupPath)
      ) {
        throw new Error(`review backup "${id}" contains an invalid entry path`)
      }
      const backupText = await readOptional(join(reviewDir, backupPath))
      if (backupText === null) throw new Error(`review backup "${id}" is missing file ${backupPath}`)
      const targetFile = join(project.dir, originalPath)
      const existing = await readOptional(targetFile)
      if (existing !== null && existing !== backupText) conflicts.push(originalPath)
      items.push({ id: item.id, targetFile, backupText, alreadyPresent: existing === backupText })
    }
    if (conflicts.length > 0) {
      throw new Error(`cannot restore ${id}; existing entry files differ: ${conflicts.join(', ')}`)
    }
    let written = 0
    for (const item of items) {
      if (item.alreadyPresent) continue
      await writeAtomicFile(item.targetFile, item.backupText)
      written += 1
    }
    manifest.restoredAt = nowIso()
    manifest.restoreCount = (Number.isInteger(manifest.restoreCount) ? manifest.restoreCount : 0) + 1
    await writeAtomicFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
    return {
      backupId: id,
      restored: items.map((item) => item.id),
      alreadyPresent: items.filter((item) => item.alreadyPresent).map((item) => item.id),
      written,
      manifestPath: `reviews/${id}/manifest.json`,
      message:
        written === 0
          ? `All ${items.length} entries from ${id} were already present; nothing needed rewriting.`
          : `Restored ${written} entries from ${id} into the canonical entries store.`,
    }
  })
}
