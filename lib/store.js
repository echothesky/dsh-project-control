/**
 * Persistent Markdown/JSON project store: entry and module parsing/rendering, lifecycle metadata, session bindings, module graph validation and project discovery.
 * @module dsh-project/lib/store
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
import { sessionCwd } from './subagent-binding.js'
/** Source kind stamped on every injected message; also the resume-detection key. */
export const SOURCE_KIND = 'dsh-project'
/** Project-scoped state directory, relative to the project root. */
export const PROJECT_DIR = '.dsh/project'
export const ENTRY_TYPES = ['decision', 'constraint', 'glossary', 'question', 'contract', 'note']
export const ID_PREFIX = {
  decision: 'dec',
  constraint: 'con',
  glossary: 'glo',
  question: 'que',
  contract: 'ctr',
  note: 'not',
}
export const MAX_TITLE_CHARS = 80
export const MAX_BODY_CHARS = 4000
export const MAX_TAGS = 8
export const BRIEF_TTL_MS = 3000
export const ROOT_TTL_MS = 5000

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

export const nowIso = () => new Date().toISOString()

/** Short stable digest for a rendered block. */
export const digestOf = (text) => createHash('sha1').update(text).digest('hex').slice(0, 16)

/** Collapse whitespace and clip to `max` characters. */
export function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(1, max - 1))}…`
}

/** Prevent repository-controlled text from closing the plugin-owned reminder frame. */
export const escapeFrame = (text) => String(text).replace(/<\/system-reminder>/gi, '<\\/system-reminder>')

export function normalizedList(value, maxItems) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = clip(item, 60)
    if (text.length > 0 && !out.includes(text)) out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

export function normalizedIdList(value) {
  return normalizedList(value, 16).filter((id) => /^[a-z]{3}-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/.test(id))
}

/** Collapse one optional single-line text field; empty input becomes `null`. */
export function normalizedOptionalText(value, maxChars) {
  if (value === undefined || value === null) return null
  const text = clip(value, maxChars)
  return text.length > 0 && text !== 'null' ? text : null
}

/** Normalize an optional ISO timestamp so stored frontmatter compares cleanly. */
export function normalizedOptionalTimestamp(value, field) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  if (text.length === 0 || text === 'null') return null
  const stamp = Date.parse(text)
  if (!Number.isFinite(stamp)) throw new Error(`${field} must be an ISO date/time (got "${clip(text, 40)}")`)
  return new Date(stamp).toISOString()
}

/** Confidence is an optional 0..1 score; `null` means "not assessed". */
export function normalizedOptionalConfidence(value) {
  if (value === undefined || value === null || value === '') return null
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new Error('confidence must be a number between 0 and 1')
  }
  return Math.round(number * 1000) / 1000
}

/** Read an optional numeric scalar from parsed frontmatter without coercing null to zero. */
export function parsedOptionalNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : null
}

/** True when a stored timestamp is present and no later than `now`. */
export function isTimestampDue(value, now = Date.now()) {
  if (typeof value !== 'string' || value.trim().length === 0) return false
  const stamp = Date.parse(value)
  return Number.isFinite(stamp) && stamp <= now
}

/** Expired entries stay on disk for audit but drop out of ordinary recall paths. */
export function isEntryExpired(entry, now = Date.now()) {
  return isTimestampDue(entry.expiresAt, now)
}

export function isReviewDue(entry, now = Date.now()) {
  return isTimestampDue(entry.reviewAfter, now)
}

export function isRecallableEntry(entry, now = Date.now()) {
  return entry.status === 'active' && !isEntryExpired(entry, now)
}

export const CONTRACT_METADATA_FIELDS = ['key', 'version', 'breaking', 'migration']
export const ENTRY_STATUS_VALUES = ['active', 'rejected', 'proposed', 'breaking']

export function hasOwnField(value, field) {
  return Object.prototype.hasOwnProperty.call(value ?? {}, field)
}

export function contractFieldsFromArgs(args, type) {
  if (
    type !== 'contract' &&
    CONTRACT_METADATA_FIELDS.some(
      (field) => typeof args[field] === 'string' && args[field].trim().length > 0,
    )
  ) {
    throw new Error('key, version, breaking and migration are only valid for type "contract"')
  }
  if (type !== 'contract') return { key: null, version: null, breaking: null, migration: null }
  return {
    key: normalizedOptionalText(args.key, 80),
    version: normalizedOptionalText(args.version, 40),
    breaking: normalizedOptionalText(args.breaking, 300),
    migration: normalizedOptionalText(args.migration, 600),
  }
}

/** Validate and normalize input for a new entry, including lifecycle and contract metadata. */
export function normalizeCreateInput(args) {
  const type = ENTRY_TYPES.includes(args.type) ? args.type : 'note'
  return {
    type,
    contractFields: contractFieldsFromArgs(args, type),
    reviewAfter: normalizedOptionalTimestamp(args.reviewAfter, 'reviewAfter'),
    expiresAt: normalizedOptionalTimestamp(args.expiresAt, 'expiresAt'),
    confidence: normalizedOptionalConfidence(args.confidence),
  }
}

export function makeEntryRecord({ id, type, moduleId, args, input, now }) {
  return {
    id,
    type,
    title: clip(args.title, MAX_TITLE_CHARS),
    status: ENTRY_STATUS_VALUES.includes(args.status) ? args.status : 'active',
    tags: normalizedList(args.tags, MAX_TAGS),
    created: now,
    updated: now,
    supersedes: normalizedIdList(args.supersedes),
    superseded_by: null,
    scope: normalizedList(args.scope, 8),
    module: moduleId,
    ...input.contractFields,
    reviewAfter: input.reviewAfter,
    expiresAt: input.expiresAt,
    confidence: input.confidence,
    body: String(args.body ?? '').slice(0, MAX_BODY_CHARS),
  }
}

/**
 * Apply a partial edit to an existing canonical entry. Identity, creation time
 * and supersede links are immutable here; status transitions and restore are
 * validated explicitly. Contract metadata stays contract-only.
 */
export function updateEntryFromArgs(existing, args, modules) {
  const now = nowIso()
  const title = hasOwnField(args, 'title') ? clip(args.title, MAX_TITLE_CHARS) : existing.title
  if (title.trim().length === 0) throw new Error('entry title must not be empty')
  let status = existing.status
  if (hasOwnField(args, 'status')) {
    if (!ENTRY_STATUS_VALUES.includes(args.status)) {
      throw new Error(`invalid entry status "${args.status}"; use restore for superseded history`)
    }
    if (existing.status === 'superseded' && args.status !== 'active') {
      throw new Error('superseded entries can only be restored to active or replaced by a new superseding entry')
    }
    status = args.status
  }
  let moduleId = existing.module
  if (hasOwnField(args, 'module')) {
    const requested = String(args.module ?? '').trim()
    if (requested.length === 0 || requested === 'none') {
      moduleId = null
    } else {
      const found = modules.find((module) => module.id === requested)
      if (found === undefined) {
        throw new Error(`unknown module "${requested}"; known modules: ${modules.map((module) => module.id).join(', ') || '(none)'}`)
      }
      moduleId = found.id
    }
  }
  const contractFields = { ...existing }
  for (const field of CONTRACT_METADATA_FIELDS) {
    if (!hasOwnField(args, field)) continue
    if (existing.type !== 'contract') {
      const value = args[field]
      if (typeof value === 'string' && value.trim().length > 0) {
        throw new Error('key, version, breaking and migration are only valid for type "contract"')
      }
      contractFields[field] = null
      continue
    }
    const limits = { key: 80, version: 40, breaking: 300, migration: 600 }
    contractFields[field] = normalizedOptionalText(args[field], limits[field])
  }
  return {
    ...existing,
    title,
    body: hasOwnField(args, 'body') ? String(args.body ?? '').slice(0, MAX_BODY_CHARS) : existing.body,
    tags: hasOwnField(args, 'tags') ? normalizedList(args.tags, MAX_TAGS) : existing.tags,
    status,
    scope: hasOwnField(args, 'scope') ? normalizedList(args.scope, 8) : existing.scope,
    module: moduleId,
    key: existing.type === 'contract' ? contractFields.key : null,
    version: existing.type === 'contract' ? contractFields.version : null,
    breaking: existing.type === 'contract' ? contractFields.breaking : null,
    migration: existing.type === 'contract' ? contractFields.migration : null,
    reviewAfter: hasOwnField(args, 'reviewAfter')
      ? normalizedOptionalTimestamp(args.reviewAfter, 'reviewAfter')
      : existing.reviewAfter,
    expiresAt: hasOwnField(args, 'expiresAt')
      ? normalizedOptionalTimestamp(args.expiresAt, 'expiresAt')
      : existing.expiresAt,
    confidence: hasOwnField(args, 'confidence')
      ? normalizedOptionalConfidence(args.confidence)
      : existing.confidence,
    updated: now,
  }
}

/**
 * Minimal line-based diff for previews and edit responses. Returns an ordered
 * list of `context` / `add` / `del` rows with old/new line numbers.
 */
export function diffEntryText(before, after) {
  const split = (text) => {
    const normalized = String(text ?? '').replace(/\r\n/g, '\n')
    if (normalized.length === 0) return []
    return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n')
  }
  const left = split(before)
  const right = split(after)
  const rows = left.length
  const cols = right.length
  const width = cols + 1
  const lcs = new Int32Array((rows + 1) * width)
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      lcs[i * width + j] =
        left[i] === right[j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1])
    }
  }
  const diff = []
  let i = 0
  let j = 0
  let added = 0
  let removed = 0
  while (i < rows && j < cols) {
    if (left[i] === right[j]) {
      diff.push({ type: 'context', text: left[i], oldLine: i + 1, newLine: j + 1 })
      i += 1
      j += 1
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      diff.push({ type: 'del', text: left[i], oldLine: i + 1, newLine: null })
      removed += 1
      i += 1
    } else {
      diff.push({ type: 'add', text: right[j], oldLine: null, newLine: j + 1 })
      added += 1
      j += 1
    }
  }
  while (i < rows) {
    diff.push({ type: 'del', text: left[i], oldLine: i + 1, newLine: null })
    removed += 1
    i += 1
  }
  while (j < cols) {
    diff.push({ type: 'add', text: right[j], oldLine: null, newLine: j + 1 })
    added += 1
    j += 1
  }
  return { rows: diff, summary: { added, removed, changed: added + removed } }
}

/** Mint a collision-free entry id: `<prefix>-<yyyymmdd>-<hhmmss>-<hex4>`. */
export function mintId(type) {
  const date = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  return `${ID_PREFIX[type] ?? 'not'}-${day}-${time}-${randomBytes(2).toString('hex')}`
}

// ---------------------------------------------------------------------------
// frontmatter: a deliberately small parser for files this plugin writes
// ---------------------------------------------------------------------------

export function unquote(raw) {
  const text = raw.trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return text.slice(1, -1)
  }
  return text
}

export function parseScalar(raw) {
  const text = raw.trim()
  if (text === '') return ''
  if (text === 'null') return null
  if (text === 'true') return true
  if (text === 'false') return false
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner === '') return []
    return inner
      .split(',')
      .map((part) => unquote(part))
      .filter((part) => part.length > 0)
  }
  return unquote(text)
}

/** Parse one entry file. Returns `null` for anything that is not a plugin entry. */
export function parseEntry(text, filePath, projectDir) {
  const source = String(text)
  if (!source.startsWith('---')) return null
  const end = source.indexOf('\n---', 3)
  if (end === -1) return null
  const head = source.slice(3, end).split('\n')
  const body = source.slice(end + 4).replace(/^\n+/, '')
  const meta = {}
  for (const line of head) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    const key = line.slice(0, index).trim()
    if (key.length === 0) continue
    meta[key] = parseScalar(line.slice(index + 1))
  }
  if (typeof meta.id !== 'string' || meta.id.length === 0) return null
  return {
    id: meta.id,
    type: typeof meta.type === 'string' && ENTRY_TYPES.includes(meta.type) ? meta.type : 'note',
    title: typeof meta.title === 'string' && meta.title.length > 0 ? meta.title : meta.id,
    status: typeof meta.status === 'string' ? meta.status : 'active',
    tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
    created: typeof meta.created === 'string' ? meta.created : '',
    updated: typeof meta.updated === 'string' ? meta.updated : '',
    supersedes: Array.isArray(meta.supersedes) ? meta.supersedes.map(String) : [],
    superseded_by: typeof meta.superseded_by === 'string' ? meta.superseded_by : null,
    scope: Array.isArray(meta.scope) ? meta.scope.map(String) : [],
    module: typeof meta.module === 'string' && meta.module.length > 0 ? meta.module : null,
    key: typeof meta.key === 'string' && meta.key.length > 0 ? meta.key : null,
    version: typeof meta.version === 'string' && meta.version.length > 0 ? meta.version : null,
    breaking: typeof meta.breaking === 'string' && meta.breaking.length > 0 ? meta.breaking : null,
    migration: typeof meta.migration === 'string' && meta.migration.length > 0 ? meta.migration : null,
    reviewAfter: typeof meta.reviewAfter === 'string' && meta.reviewAfter.length > 0 ? meta.reviewAfter : null,
    expiresAt: typeof meta.expiresAt === 'string' && meta.expiresAt.length > 0 ? meta.expiresAt : null,
    confidence: parsedOptionalNumber(meta.confidence),
    body,
    path: relative(projectDir, filePath).split('\\').join('/'),
    file: filePath,
  }
}

/** Render one entry file from a plain record. */
export function renderEntry(record) {
  const lines = [
    '---',
    `id: ${record.id}`,
    `type: ${record.type}`,
    `title: ${clip(record.title, MAX_TITLE_CHARS)}`,
    `status: ${record.status}`,
    `tags: [${record.tags.join(', ')}]`,
    `created: ${record.created}`,
    `updated: ${record.updated}`,
    `supersedes: [${record.supersedes.join(', ')}]`,
    `superseded_by: ${record.superseded_by ?? 'null'}`,
    `scope: [${record.scope.join(', ')}]`,
    `module: ${record.module ?? 'null'}`,
    `key: ${record.key ?? 'null'}`,
    `version: ${record.version ?? 'null'}`,
    `breaking: ${record.breaking ?? 'null'}`,
    `migration: ${record.migration ?? 'null'}`,
    `reviewAfter: ${record.reviewAfter ?? 'null'}`,
    `expiresAt: ${record.expiresAt ?? 'null'}`,
    `confidence: ${record.confidence ?? 'null'}`,
    '---',
    '',
    record.body.trim(),
    '',
  ]
  return lines.join('\n')
}

/** First meaningful body line, used as the catalog summary and brief detail. */
export function summaryOf(entry) {
  for (const rawLine of String(entry.body ?? '').split('\n')) {
    const line = rawLine.trim()
    // Headings are structural; the summary is the first prose line under them.
    if (line.length === 0 || line.startsWith('#') || line.startsWith('---')) continue
    // Strip only structural markers (quote/list prefix, code ticks) so identifiers,
    // underscores, and angle-bracket placeholders survive in the summary.
    const text = line.replace(/^[>*+-]\s*/, '').replace(/`/g, '').trim()
    if (text.length > 0) return clip(text, 80)
  }
  return clip(entry.title, 80)
}

// ---------------------------------------------------------------------------
// filesystem helpers
// ---------------------------------------------------------------------------

export async function pathKind(path) {
  try {
    const info = await stat(path)
    if (info.isDirectory()) return 'dir'
    if (info.isFile()) return 'file'
    return 'other'
  } catch {
    return null
  }
}

export async function readOptional(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

export async function readEntries(projectDir) {
  const entries = []
  for (const type of ENTRY_TYPES) {
    const dir = join(projectDir, 'entries', type)
    let names
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const entryName of names) {
      if (!entryName.endsWith('.md')) continue
      const file = join(dir, entryName)
      const text = await readOptional(file)
      if (text === null) continue
      const entry = parseEntry(text, file, projectDir)
      if (entry !== null) entries.push(entry)
    }
  }
  entries.sort((a, b) => String(b.updated || b.created).localeCompare(String(a.updated || a.created)))
  return entries
}

export function catalogOf(entries) {
  return {
    schemaVersion: 1,
    generatedAt: nowIso(),
    entries: entries.map((entry) => ({
      id: entry.id,
      type: entry.type,
      title: entry.title,
      status: entry.status,
      tags: entry.tags,
      created: entry.created,
      updated: entry.updated,
      path: entry.path,
      module: entry.module ?? null,
      key: entry.key ?? null,
      version: entry.version ?? null,
      breaking: entry.breaking ?? null,
      migration: entry.migration ?? null,
      reviewAfter: entry.reviewAfter ?? null,
      expiresAt: entry.expiresAt ?? null,
      confidence: entry.confidence ?? null,
      summary: summaryOf(entry),
    })),
  }
}

export async function writeCatalog(projectDir, entries) {
  try {
    await writeAtomicFile(join(projectDir, 'catalog.json'), `${JSON.stringify(catalogOf(entries), null, 2)}\n`)
  } catch {
    // catalog is derived state; a failed write must not fail the tool call
  }
}

// ---------------------------------------------------------------------------
// modules: project decomposition (module cards + session binding)
// ---------------------------------------------------------------------------

export const moduleCache = new Map()

/** Read one `## heading` section out of a module card body. */
export function sectionOf(body, heading) {
  const pattern = new RegExp(`^##\\s*${heading}\\s*$`, 'm')
  const match = pattern.exec(body)
  if (match === null) return ''
  const rest = body.slice(match.index + match[0].length)
  const next = /\n##\s+/.exec(rest)
  return (next === null ? rest : rest.slice(0, next.index)).trim()
}

export function parseModuleFile(text, filePath, projectDir) {
  const source = String(text)
  if (!source.startsWith('---')) return null
  const end = source.indexOf('\n---', 3)
  if (end === -1) return null
  const head = source.slice(3, end).split('\n')
  const body = source.slice(end + 4).replace(/^\n+/, '')
  const meta = {}
  for (const line of head) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    const key = line.slice(0, index).trim()
    if (key.length === 0) continue
    meta[key] = parseScalar(line.slice(index + 1))
  }
  if (typeof meta.id !== 'string' || meta.id.length === 0) return null
  return {
    id: meta.id,
    title: typeof meta.title === 'string' && meta.title.length > 0 ? meta.title : meta.id,
    path: typeof meta.path === 'string' ? meta.path : '',
    owner: typeof meta.owner === 'string' ? meta.owner : '',
    status: typeof meta.status === 'string' ? meta.status : 'active',
    deps: Array.isArray(meta.deps) ? meta.deps.map(String) : [],
    tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
    updated: typeof meta.updated === 'string' ? meta.updated : '',
    goal: sectionOf(body, '模块目标') || sectionOf(body, '目标'),
    contract: sectionOf(body, '对外提供') || sectionOf(body, '契约'),
    nextStep: sectionOf(body, '当前下一步') || sectionOf(body, '下一步'),
    body,
    file: filePath,
    relPath: relative(projectDir, filePath).split('\\').join('/'),
  }
}

export function renderModuleFile(record) {
  return [
    '---',
    `id: ${record.id}`,
    `title: ${clip(record.title ?? record.id, MAX_TITLE_CHARS)}`,
    `path: ${record.path ?? ''}`,
    `owner: ${record.owner ?? ''}`,
    `status: ${record.status ?? 'active'}`,
    `deps: [${(record.deps ?? []).join(', ')}]`,
    `tags: [${(record.tags ?? []).join(', ')}]`,
    `updated: ${record.updated ?? nowIso()}`,
    '---',
    '',
    '## 模块目标',
    record.goal !== undefined && record.goal.length > 0 ? record.goal : '（待补充）',
    '',
    '## 对外提供',
    record.contract !== undefined && record.contract.length > 0 ? record.contract : '（待补充）',
    '',
    '## 当前下一步',
    record.nextStep !== undefined && record.nextStep.length > 0 ? record.nextStep : '（待补充）',
    '',
  ].join('\n')
}

export async function readModules(projectDir) {
  let names
  try {
    names = await readdir(join(projectDir, 'modules'))
  } catch {
    return []
  }
  const modules = []
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const file = join(projectDir, 'modules', name)
    const text = await readOptional(file)
    if (text === null) continue
    const module = parseModuleFile(text, file, projectDir)
    if (module !== null) modules.push(module)
  }
  modules.sort((left, right) => left.id.localeCompare(right.id))
  return modules
}

export async function modulesFor(projectDir) {
  const cached = moduleCache.get(projectDir)
  if (cached !== undefined && Date.now() - cached.at < BRIEF_TTL_MS) return cached.value
  const value = await readModules(projectDir)
  moduleCache.set(projectDir, { at: Date.now(), value })
  return value
}

export function canonicalCycle(path) {
  const ids = path.length > 1 && path[0] === path[path.length - 1] ? path.slice(0, -1) : path.slice()
  if (ids.length === 0) return path
  let best = 0
  for (let index = 1; index < ids.length; index += 1) {
    if (ids[index] < ids[best]) best = index
  }
  const rotated = [...ids.slice(best), ...ids.slice(0, best)]
  return [...rotated, rotated[0]]
}

/**
 * Validate module dependencies without modifying anything. Dependencies point from
 * a consumer module to the modules it relies on; a cycle is reported as the full
 * directed path (`a → b → a`). Shared by module updates, audit and the Web graph.
 */
export function validateModuleGraph(modules) {
  const byId = new Map(modules.map((module) => [module.id, module]))
  const issues = []
  const dangling = []
  const selfDependencies = []
  const cycles = []
  const seenCycleKeys = new Set()

  for (const module of [...modules].sort((a, b) => a.id.localeCompare(b.id))) {
    const deps = []
    for (const raw of module.deps ?? []) {
      if (!deps.includes(raw)) deps.push(raw)
    }
    for (const dep of deps) {
      if (dep === module.id) {
        selfDependencies.push({ module: module.id, dep })
        issues.push({
          code: 'self-dependency',
          module: module.id,
          dep,
          message: `self-dependency: ${module.id} → ${module.id}`,
        })
        continue
      }
      if (!byId.has(dep)) {
        dangling.push({ module: module.id, dep })
        issues.push({
          code: 'unknown-dependency',
          module: module.id,
          dep,
          message: `unknown dependency: ${module.id} → ${dep}`,
        })
      }
    }
  }

  const color = new Map()
  const stack = []
  const visit = (id) => {
    color.set(id, 1)
    stack.push(id)
    const deps = [...new Set(byId.get(id)?.deps ?? [])].filter((dep) => dep !== id && byId.has(dep)).sort()
    for (const dep of deps) {
      const state = color.get(dep) ?? 0
      if (state === 0) {
        visit(dep)
      } else if (state === 1) {
        const start = stack.lastIndexOf(dep)
        if (start >= 0) {
          const cycle = canonicalCycle([...stack.slice(start), dep])
          const key = cycle.join('>')
          if (!seenCycleKeys.has(key)) {
            seenCycleKeys.add(key)
            cycles.push(cycle)
            issues.push({ code: 'dependency-cycle', message: `dependency-cycle: ${cycle.join(' → ')}` })
          }
        }
      }
    }
    stack.pop()
    color.set(id, 2)
  }
  for (const id of [...byId.keys()].sort()) {
    if ((color.get(id) ?? 0) === 0) visit(id)
  }

  issues.sort((left, right) => left.message.localeCompare(right.message))
  return {
    ok: issues.length === 0,
    errors: issues.map((issue) => issue.message),
    issues,
    cycles,
    dangling,
    selfDependencies,
  }
}

/** Return the first directed cycle that starts and ends at `startId`, if any. */
export function findDependencyCycle(modules, startId) {
  const byId = new Map(modules.map((module) => [module.id, module]))
  if (!byId.has(startId)) return null
  const path = [startId]
  const visiting = new Set([startId])
  const walk = (current) => {
    const deps = [...new Set(byId.get(current)?.deps ?? [])].sort()
    for (const dep of deps) {
      if (dep === startId) return [...path, startId]
      if (!byId.has(dep) || visiting.has(dep)) continue
      visiting.add(dep)
      path.push(dep)
      const found = walk(dep)
      if (found !== null) return found
      path.pop()
      visiting.delete(dep)
    }
    return null
  }
  return walk(startId)
}

/** Stable dependency-first order for generated skills; cyclic leftovers are sorted. */
export function moduleDependencyOrder(modules) {
  const byId = new Map(modules.map((module) => [module.id, module]))
  const indegree = new Map(modules.map((module) => [module.id, 0]))
  const dependents = new Map(modules.map((module) => [module.id, []]))
  for (const module of [...modules].sort((a, b) => a.id.localeCompare(b.id))) {
    for (const dep of new Set(module.deps ?? [])) {
      if (!byId.has(dep) || dep === module.id) continue
      indegree.set(module.id, (indegree.get(module.id) ?? 0) + 1)
      dependents.get(dep).push(module.id)
    }
  }
  let ready = [...indegree.entries()].filter(([, count]) => count === 0).map(([id]) => id).sort()
  const order = []
  while (ready.length > 0) {
    const id = ready.shift()
    order.push(byId.get(id))
    for (const dependent of [...dependents.get(id)].sort()) {
      const next = (indegree.get(dependent) ?? 0) - 1
      indegree.set(dependent, next)
      if (next === 0) {
        ready.push(dependent)
        ready.sort()
      }
    }
  }
  if (order.length < modules.length) {
    const included = new Set(order.map((module) => module.id))
    order.push(...[...modules].filter((module) => !included.has(module.id)).sort((a, b) => a.id.localeCompare(b.id)))
  }
  return order
}

export function shortestDependencyPath(byId, startId, targetId) {
  if (startId === targetId) return [startId]
  const queue = [[startId]]
  const seen = new Set([startId])
  while (queue.length > 0) {
    const path = queue.shift()
    const current = path[path.length - 1]
    for (const dep of [...new Set(byId.get(current)?.deps ?? [])].sort()) {
      if (!byId.has(dep) || seen.has(dep)) continue
      const next = [...path, dep]
      if (dep === targetId) return next
      seen.add(dep)
      queue.push(next)
    }
  }
  return null
}

/**
 * Dependency graph for the Web board. Breaking providers are highlighted red;
 * every module with a dependency path to one is highlighted as affected, and each
 * shortest path is listed as a breaking chain. Existing manual cycles/dangling deps
 * are reported as explicit errors instead of hanging layout or traversal.
 */
export function buildDependencyGraph(modules, entries) {
  const validation = validateModuleGraph(modules)
  const byId = new Map(modules.map((module) => [module.id, module]))
  const sorted = [...modules].sort((a, b) => a.id.localeCompare(b.id))
  const providers = new Map()
  for (const entry of entries) {
    if (entry.type !== 'contract' || entry.status !== 'breaking' || entry.module === null) continue
    if (!byId.has(entry.module)) continue
    const list = providers.get(entry.module) ?? []
    list.push({ id: entry.id, title: entry.title, key: entry.key ?? null, version: entry.version ?? null })
    providers.set(entry.module, list)
  }
  const highlightedNodes = new Set(providers.keys())
  const highlightedEdges = new Set()
  const chains = []
  for (const provider of [...providers.keys()].sort()) {
    for (const module of sorted) {
      if (module.id === provider) continue
      const path = shortestDependencyPath(byId, module.id, provider)
      if (path === null) continue
      for (const id of path) highlightedNodes.add(id)
      for (let index = 0; index + 1 < path.length; index += 1) {
        highlightedEdges.add(`${path[index]}->${path[index + 1]}`)
      }
      chains.push({
        from: module.id,
        to: provider,
        path,
        contracts: providers.get(provider).map((contract) => ({ ...contract })),
      })
    }
  }
  const edges = []
  for (const module of sorted) {
    for (const dep of [...new Set(module.deps ?? [])].sort()) {
      if (!byId.has(dep) || dep === module.id) continue
      edges.push({ from: module.id, to: dep, breaking: highlightedEdges.has(`${module.id}->${dep}`) })
    }
  }
  return {
    ok: validation.ok,
    errors: validation.errors,
    cycles: validation.cycles,
    dangling: validation.dangling,
    nodes: sorted.map((module) => ({
      id: module.id,
      title: module.title,
      status: module.status,
      path: module.path,
      owner: module.owner,
      deps: [...new Set(module.deps ?? [])],
      tags: module.tags ?? [],
      breakingContracts: (providers.get(module.id) ?? []).map((contract) => ({ ...contract })),
      onBreakingChain: highlightedNodes.has(module.id),
    })),
    edges,
    breakingChains: chains.sort((left, right) => left.from.localeCompare(right.from) || left.to.localeCompare(right.to)),
  }
}

export async function writeModuleCard(projectDir, record) {
  const file = join(projectDir, 'modules', `${record.id}.md`)
  await writeAtomicFile(file, renderModuleFile({ ...record, updated: nowIso() }))
  moduleCache.delete(projectDir)
  return file
}

/** Explicit per-session overrides, stored beside the project state. */
export async function readSessionBindings(projectDir) {
  const text = await readOptional(join(projectDir, 'sessions.json'))
  if (text === null) return {}
  try {
    const parsed = JSON.parse(text)
    const sessions = parsed !== null && typeof parsed === 'object' ? parsed.sessions : undefined
    return sessions !== null && typeof sessions === 'object' ? sessions : {}
  } catch {
    return {}
  }
}

export async function writeSessionBinding(projectDir, sessionId, moduleId) {
  const sessions = await readSessionBindings(projectDir)
  if (moduleId === null) delete sessions[sessionId]
  else sessions[sessionId] = { module: moduleId, updated: nowIso() }
  await writeAtomicFile(
    join(projectDir, 'sessions.json'),
    `${JSON.stringify({ schemaVersion: 1, sessions }, null, 2)}\n`,
  )
}

/** Absolute directory depth when `cwd` lives under the module path, else -1. */
export function moduleMatchDepth(module, cwd, projectRoot) {
  if (typeof module.path !== 'string' || module.path.trim().length === 0) return -1
  try {
    const moduleDir = resolve(projectRoot, module.path.trim())
    const relativePath = relative(moduleDir, cwd)
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) return -1
    return moduleDir.length
  } catch {
    return -1
  }
}

/**
 * Bind one session to a module: explicit override, then the longest module path
 * that contains the session cwd, then the project-level (unbound) fallback.
 */
export async function resolveBinding(ctx, session, project) {
  const modules = await modulesFor(project.dir)
  if (modules.length === 0) return { module: null, source: 'none', modules }
  const bindings = await readSessionBindings(project.dir)
  const explicit = bindings[session.id]
  if (explicit !== undefined && explicit !== null && typeof explicit.module === 'string') {
    const found = modules.find((module) => module.id === explicit.module)
    if (found !== undefined) return { module: found, source: 'explicit', modules }
  }
  const cwd = sessionCwd(ctx, session)
  if (cwd !== null) {
    let best = null
    let bestDepth = -1
    for (const module of modules) {
      const depth = moduleMatchDepth(module, cwd, project.root)
      if (depth > bestDepth) {
        best = module
        bestDepth = depth
      }
    }
    if (best !== null) return { module: best, source: 'cwd', modules }
  }
  return { module: null, source: 'project', modules }
}
export function moduleMapLine(modules) {
  const parts = modules.map((module) => `${module.id}${module.status === 'active' ? '' : `(${module.status})`}`)
  return `模块地图：${parts.join(' / ')}`
}
/** Resolve a requested module id against the bound default; `none` clears it. */
export function chooseModuleId(binding, requested) {
  if (requested === undefined || requested === null) return binding.module === null ? null : binding.module.id
  const text = String(requested).trim()
  if (text === '' || text === 'none') return null
  const found = binding.modules.find((module) => module.id === text)
  if (found === undefined) {
    const known = binding.modules.map((module) => module.id).join(', ')
    throw new Error(`unknown module "${text}"${known.length > 0 ? `; known modules: ${known}` : '; no modules defined yet'}`)
  }
  return found.id
}

// ---------------------------------------------------------------------------
// project discovery (cached; `.git` marker or an existing .dsh/project directory)
// ---------------------------------------------------------------------------

export const rootCache = new Map()
export const worktreeSweepAt = new Map()

export async function discoverProject(cwd) {
  let dir = resolve(cwd)
  for (let depth = 0; depth < 64; depth += 1) {
    const gitKind = await pathKind(join(dir, '.git'))
    const projectKind = await pathKind(join(dir, PROJECT_DIR))
    if (gitKind !== null || projectKind !== null) {
      return { root: dir, dir: join(dir, PROJECT_DIR), hasProject: projectKind === 'dir' || projectKind !== null }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const fallback = resolve(cwd)
  const kind = await pathKind(join(fallback, PROJECT_DIR))
  return { root: fallback, dir: join(fallback, PROJECT_DIR), hasProject: kind !== null }
}

export async function projectFor(cwd) {
  const key = resolve(cwd)
  const hit = rootCache.get(key)
  const now = Date.now()
  if (hit !== undefined && now - hit.at < ROOT_TTL_MS) return hit.value
  const value = await discoverProject(key)
  rootCache.set(key, { at: now, value })
  return value
}

export function recordPath(projectDir, file) {
  return relative(projectDir, file).split('\\').join('/')
}

export function clampInt(value, fallback, min, max) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, number))
}

export function clampFloat(value, fallback, min, max) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, number))
}

/** Mark superseded ids after a replacement entry is durable; partial failures throw with ids. */
export async function markSuperseded(projectDir, ids, newId) {
  const entries = await readEntries(projectDir)
  const now = nowIso()
  const failures = []
  for (const entry of entries) {
    if (!ids.includes(entry.id)) continue
    try {
      const updated = { ...entry, status: 'superseded', updated: now, superseded_by: newId }
      await writeAtomicFile(entry.file, renderEntry(updated))
    } catch (error) {
      failures.push(`${entry.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (failures.length > 0) {
    throw new Error(`Entry ${newId} was saved, but marking superseded entries failed: ${failures.join('; ')}`)
  }
}
