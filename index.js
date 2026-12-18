/**
 * dsh-project — durable project memory for DeepSeek Harness.
 *
 * Canonical project state lives in `<projectRoot>/.dsh/project/` as one Markdown file per
 * entry plus a derived `catalog.json`. The model never reads the whole store: a compact
 * brief (<= maxBriefChars) is injected as a sourced user message before a step, and
 * details are fetched on demand through `project_recall`.
 *
 * Design invariants:
 * - Never append custom session event types; injected context is an ordinary sourced
 *   `user/message` built through `createUserMessage`, so replay/compaction stay sound.
 * - Append-only injection: the rendered system prompt is never rewritten.
 * - Injection is idempotent per digest; a resumed session adopts what the log already shows.
 * - Failure never blocks a turn: every hook path degrades to "no injection".
 *
 * @module dsh-project
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { cp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'dsh-project'
export const inject = ['tools', 'commands', 'workingDirectory', 'agents', 'sessions']

/** Source kind stamped on every injected message; also the resume-detection key. */
const SOURCE_KIND = 'dsh-project'
/** Project-scoped state directory, relative to the project root. */
const PROJECT_DIR = '.dsh/project'
const ENTRY_TYPES = ['decision', 'constraint', 'glossary', 'question', 'contract', 'note']
const ID_PREFIX = {
  decision: 'dec',
  constraint: 'con',
  glossary: 'glo',
  question: 'que',
  contract: 'ctr',
  note: 'not',
}
const MAX_TITLE_CHARS = 80
const MAX_BODY_CHARS = 4000
const MAX_TAGS = 8
const BRIEF_TTL_MS = 3000
const ROOT_TTL_MS = 5000

/** Per-project mutation queue; shared across plugin instances in one Host process. */
const projectWriteQueues = new Map()

function projectWriteKey(projectDir) {
  const absolute = resolve(projectDir)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/**
 * Serialize a read-modify-write sequence for one project. Readers see complete
 * files because canonical writes use atomic replace; writers queue per project.
 */
function withProjectWriteLock(projectDir, operation) {
  const key = projectWriteKey(projectDir)
  const previous = projectWriteQueues.get(key) ?? Promise.resolve()
  const result = previous.catch(() => undefined).then(operation)
  const tail = result.catch(() => undefined)
  projectWriteQueues.set(key, tail)
  void tail.finally(() => {
    if (projectWriteQueues.get(key) === tail) projectWriteQueues.delete(key)
  })
  return result
}

/** Write a complete file beside the target, then replace it atomically. */
async function writeAtomicFile(file, text) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(temp, text, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  return file
}

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

const nowIso = () => new Date().toISOString()

/** Short stable digest for a rendered block. */
const digestOf = (text) => createHash('sha1').update(text).digest('hex').slice(0, 16)

/** Collapse whitespace and clip to `max` characters. */
function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(1, max - 1))}…`
}

/** Prevent repository-controlled text from closing the plugin-owned reminder frame. */
const escapeFrame = (text) => String(text).replace(/<\/system-reminder>/gi, '<\\/system-reminder>')

function normalizedList(value, maxItems) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = clip(item, 60)
    if (text.length > 0 && !out.includes(text)) out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

function normalizedIdList(value) {
  return normalizedList(value, 16).filter((id) => /^[a-z]{3}-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/.test(id))
}

/** Collapse one optional single-line text field; empty input becomes `null`. */
function normalizedOptionalText(value, maxChars) {
  if (value === undefined || value === null) return null
  const text = clip(value, maxChars)
  return text.length > 0 && text !== 'null' ? text : null
}

/** Normalize an optional ISO timestamp so stored frontmatter compares cleanly. */
function normalizedOptionalTimestamp(value, field) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  if (text.length === 0 || text === 'null') return null
  const stamp = Date.parse(text)
  if (!Number.isFinite(stamp)) throw new Error(`${field} must be an ISO date/time (got "${clip(text, 40)}")`)
  return new Date(stamp).toISOString()
}

/** Confidence is an optional 0..1 score; `null` means "not assessed". */
function normalizedOptionalConfidence(value) {
  if (value === undefined || value === null || value === '') return null
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new Error('confidence must be a number between 0 and 1')
  }
  return Math.round(number * 1000) / 1000
}

/** Read an optional numeric scalar from parsed frontmatter without coercing null to zero. */
function parsedOptionalNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : null
}

/** True when a stored timestamp is present and no later than `now`. */
function isTimestampDue(value, now = Date.now()) {
  if (typeof value !== 'string' || value.trim().length === 0) return false
  const stamp = Date.parse(value)
  return Number.isFinite(stamp) && stamp <= now
}

/** Expired entries stay on disk for audit but drop out of ordinary recall paths. */
function isEntryExpired(entry, now = Date.now()) {
  return isTimestampDue(entry.expiresAt, now)
}

function isReviewDue(entry, now = Date.now()) {
  return isTimestampDue(entry.reviewAfter, now)
}

function isRecallableEntry(entry, now = Date.now()) {
  return entry.status === 'active' && !isEntryExpired(entry, now)
}

/** Mint a collision-free entry id: `<prefix>-<yyyymmdd>-<hhmmss>-<hex4>`. */
function mintId(type) {
  const date = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  return `${ID_PREFIX[type] ?? 'not'}-${day}-${time}-${randomBytes(2).toString('hex')}`
}

// ---------------------------------------------------------------------------
// frontmatter: a deliberately small parser for files this plugin writes
// ---------------------------------------------------------------------------

function unquote(raw) {
  const text = raw.trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return text.slice(1, -1)
  }
  return text
}

function parseScalar(raw) {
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
function parseEntry(text, filePath, projectDir) {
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
function renderEntry(record) {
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
function summaryOf(entry) {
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

async function pathKind(path) {
  try {
    const info = await stat(path)
    if (info.isDirectory()) return 'dir'
    if (info.isFile()) return 'file'
    return 'other'
  } catch {
    return null
  }
}

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function readEntries(projectDir) {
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

function catalogOf(entries) {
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

async function writeCatalog(projectDir, entries) {
  try {
    await writeAtomicFile(join(projectDir, 'catalog.json'), `${JSON.stringify(catalogOf(entries), null, 2)}\n`)
  } catch {
    // catalog is derived state; a failed write must not fail the tool call
  }
}

// ---------------------------------------------------------------------------
// modules: project decomposition (module cards + session binding)
// ---------------------------------------------------------------------------

const moduleCache = new Map()

/** Read one `## heading` section out of a module card body. */
function sectionOf(body, heading) {
  const pattern = new RegExp(`^##\\s*${heading}\\s*$`, 'm')
  const match = pattern.exec(body)
  if (match === null) return ''
  const rest = body.slice(match.index + match[0].length)
  const next = /\n##\s+/.exec(rest)
  return (next === null ? rest : rest.slice(0, next.index)).trim()
}

function parseModuleFile(text, filePath, projectDir) {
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

function renderModuleFile(record) {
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

async function readModules(projectDir) {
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

async function modulesFor(projectDir) {
  const cached = moduleCache.get(projectDir)
  if (cached !== undefined && Date.now() - cached.at < BRIEF_TTL_MS) return cached.value
  const value = await readModules(projectDir)
  moduleCache.set(projectDir, { at: Date.now(), value })
  return value
}

function canonicalCycle(path) {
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
function validateModuleGraph(modules) {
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
function findDependencyCycle(modules, startId) {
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
function moduleDependencyOrder(modules) {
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

function shortestDependencyPath(byId, startId, targetId) {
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
function buildDependencyGraph(modules, entries) {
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

async function writeModuleCard(projectDir, record) {
  const file = join(projectDir, 'modules', `${record.id}.md`)
  await writeAtomicFile(file, renderModuleFile({ ...record, updated: nowIso() }))
  moduleCache.delete(projectDir)
  return file
}

/** Explicit per-session overrides, stored beside the project state. */
async function readSessionBindings(projectDir) {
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

async function writeSessionBinding(projectDir, sessionId, moduleId) {
  const sessions = await readSessionBindings(projectDir)
  if (moduleId === null) delete sessions[sessionId]
  else sessions[sessionId] = { module: moduleId, updated: nowIso() }
  await writeAtomicFile(
    join(projectDir, 'sessions.json'),
    `${JSON.stringify({ schemaVersion: 1, sessions }, null, 2)}\n`,
  )
}

/** Absolute directory depth when `cwd` lives under the module path, else -1. */
function moduleMatchDepth(module, cwd, projectRoot) {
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
async function resolveBinding(ctx, session, project) {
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

/**
 * Subagent/team members inherit their parent's module binding. An explicit
 * binding on the child wins; when the parent is not live, its persisted
 * explicit binding is still honored. Nested subagents walk the lineage.
 */
async function resolveBindingWithInheritance(ctx, session, project) {
  const modules = await modulesFor(project.dir)
  if (modules.length === 0) return { module: null, source: 'none', modules }
  const bindings = await readSessionBindings(project.dir)
  const own = bindings[session.id]?.module
  if (typeof own === 'string') {
    const found = modules.find((module) => module.id === own)
    if (found !== undefined) return { module: found, source: 'explicit', modules }
  }

  const parentId = session.header?.parentSession
  if (typeof parentId === 'string' && parentId.length > 0) {
    const parent = ctx.sessions.get(parentId)
    if (parent !== undefined) {
      const inherited = await resolveBindingWithInheritance(ctx, parent, project)
      if (inherited.module !== null) return { module: inherited.module, source: 'inherited', modules }
    } else {
      const persistedParent = bindings[parentId]?.module
      if (typeof persistedParent === 'string') {
        const found = modules.find((module) => module.id === persistedParent)
        if (found !== undefined) return { module: found, source: 'inherited', modules }
      }
    }
  }
  return resolveBinding(ctx, session, project)
}

function moduleMapLine(modules) {
  const parts = modules.map((module) => `${module.id}${module.status === 'active' ? '' : `(${module.status})`}`)
  return `模块地图：${parts.join(' / ')}`
}

/**
 * Share the project state with a worktree checkout. A directory junction keeps one
 * canonical `.dsh/project`; filesystems that reject junctions fall back to a
 * snapshot copy so the new session still starts with memory.
 */
async function linkWorktreeMemory(project, worktreePath) {
  const target = join(worktreePath, '.dsh')
  if ((await pathKind(target)) !== null) return 'kept'
  await mkdir(join(worktreePath, '.dsh'), { recursive: true })
  try {
    await symlink(join(project.root, '.dsh'), target, 'junction')
    return 'linked'
  } catch {
    await cp(project.dir, join(target, 'project'), { recursive: true })
    return 'copied'
  }
}

const execFileAsync = promisify(execFile)

/** Walk up from `startDir` to the nearest directory containing `.git`. */
async function findGitRoot(startDir) {
  let dir = resolve(startDir)
  for (let depth = 0; depth < 64; depth += 1) {
    if ((await pathKind(join(dir, '.git'))) !== null) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return null
}

/** Branch + checkout paths are siblings of the repository, outside its working tree. */
function worktreeTarget(repoRoot, moduleId) {
  const stamp = Date.now().toString(36)
  const safe = moduleId.replace(/[^a-z0-9-]/g, '-').slice(0, 24)
  return {
    branch: `dsh-${safe}-${stamp}`,
    path: join(dirname(repoRoot), '.dsh-worktrees', `${basename(repoRoot)}-${safe}-${stamp}`),
  }
}

async function createGitWorktree(repoRoot, moduleId, signal) {
  const target = worktreeTarget(repoRoot, moduleId)
  await mkdir(dirname(target.path), { recursive: true })
  await execFileAsync('git', ['-C', repoRoot, 'worktree', 'add', '-b', target.branch, target.path], {
    windowsHide: true,
    signal,
    maxBuffer: 8 * 1024 * 1024,
  })
  const { stdout } = await execFileAsync('git', ['-C', target.path, 'rev-parse', 'HEAD'], {
    windowsHide: true,
    signal,
    maxBuffer: 1024 * 1024,
  })
  return { ...target, baseCommit: stdout.trim(), repositoryRoot: repoRoot }
}

async function removeGitWorktree(repoRoot, path, branch) {
  try {
    await execFileAsync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', path], { windowsHide: true })
  } catch {
    // best effort: a failed cleanup leaves the checkout for the user to inspect
  }
  try {
    await execFileAsync('git', ['-C', repoRoot, 'branch', '-D', branch], { windowsHide: true })
  } catch {
    // best effort
  }
}

/** Create a new session for a module; with `worktree` it gets an isolated checkout. */
async function openModuleSession(ctx, project, module, options = {}) {
  const modulePath = typeof module.path === 'string' ? module.path.trim() : ''
  if (modulePath.length === 0) throw new Error(`module "${module.id}" has no path; set one before opening a session`)
  const moduleDir = resolve(project.root, modulePath)
  if ((await pathKind(moduleDir)) !== 'dir') throw new Error(`module path does not exist: ${moduleDir}`)
  const agents = ctx.get('agents')
  if (agents === undefined) throw new Error('agent service is unavailable in this composition')

  const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
  const agentOptions =
    selection !== null &&
    selection !== undefined &&
    typeof selection.provider === 'string' &&
    typeof selection.model === 'string'
      ? { provider: selection.provider, model: selection.model }
      : undefined
  const createAgent = (cwd) =>
    agents.create({
      sessionId: `session-${randomUUID()}`,
      meta: { cwd },
      ...(agentOptions !== undefined ? { agentOptions } : {}),
    })

  if (options.worktree !== true) {
    const handle = await createAgent(moduleDir)
    return { sessionId: handle.agent.id, cwd: moduleDir, worktree: null }
  }

  const repoRoot = await findGitRoot(moduleDir)
  if (repoRoot === null) throw new Error(`worktree isolation requires a Git repository containing ${moduleDir}`)
  // The desktop profile does not mount the `worktrees` service, so the git CLI is the
  // fallback; when the service is composed it owns policy, cleanup, and cwd publication.
  const worktrees = ctx.get('worktrees')
  const handle = await createAgent(moduleDir)
  let created
  let viaService = false
  try {
    if (worktrees !== undefined) {
      viaService = true
      const safe = module.id.replace(/[^a-z0-9-]/g, '-').slice(0, 24)
      const result = await worktrees.create(
        handle.agent,
        { name: `dsh-${safe}-${Date.now().toString(36)}` },
        options.signal,
      )
      created = {
        path: result.path,
        branch: result.branch,
        baseCommit: result.baseCommit,
        repositoryRoot: result.repositoryRoot,
      }
    } else {
      created = await createGitWorktree(repoRoot, module.id, options.signal)
    }
    const memory = await linkWorktreeMemory(project, created.path)
    const inWorktree = resolve(created.path, modulePath)
    const finalCwd = (await pathKind(inWorktree)) === 'dir' ? inWorktree : created.path
    if (finalCwd !== created.path) {
      try {
        await ctx.workingDirectory.set(handle.agent, finalCwd, options.signal)
      } catch {
        // the explicit binding below still points the session at its module
      }
    }
    await withProjectWriteLock(project.dir, () => writeSessionBinding(project.dir, handle.agent.id, module.id))
    return {
      sessionId: handle.agent.id,
      cwd: finalCwd,
      worktree: { ...created, memory, via: viaService ? 'service' : 'git' },
    }
  } catch (error) {
    try {
      await handle.dispose()
    } catch {
      // disposing is best-effort; the error below is the actionable one
    }
    if (!viaService && created !== undefined) await removeGitWorktree(repoRoot, created.path, created.branch)
    throw new Error(`worktree isolation failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Resolve a requested module id against the bound default; `none` clears it. */
function chooseModuleId(binding, requested) {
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
// skills export: on-demand knowledge under <projectRoot>/.dsh/skills
// ---------------------------------------------------------------------------

const SKILL_DIR = join('.dsh', 'skills')

/** JSON string literals are valid YAML scalars, so quotes/colons stay safe. */
function yamlString(value) {
  return JSON.stringify(String(value))
}

function skillFrontmatter(skillName, description, whenToUse) {
  return [
    '---',
    `name: ${skillName}`,
    `description: ${yamlString(description)}`,
    ...(whenToUse !== undefined ? [`whenToUse: ${yamlString(whenToUse)}`] : []),
    '---',
    '',
  ].join('\n')
}

function moduleSkill(module, entries) {
  const moduleEntries = entries.filter((entry) => entry.module === module.id)
  const contracts = moduleEntries.filter((entry) => entry.type === 'contract')
  const constraints = moduleEntries.filter((entry) => entry.type === 'constraint' && entry.status === 'active').slice(0, 6)
  const decisions = moduleEntries.filter((entry) => entry.type === 'decision' && entry.status === 'active').slice(0, 6)
  const questions = moduleEntries.filter((entry) => entry.type === 'question' && entry.status === 'active').slice(0, 4)
  const lines = [
    skillFrontmatter(
      `module-${module.id}`,
      `${module.id}（${module.title}）：${clip(module.goal.length > 0 ? module.goal : module.title, 90)}`,
      `当任务涉及模块 ${module.id}${module.path.length > 0 ? `（${module.path}）` : ''}，或需要该模块的契约、约束与近期决策时`,
    ),
    `# 模块：${module.id}（${module.title}）`,
    '',
    `- 路径：${module.path || '（未设置）'}`,
    `- 负责人：${module.owner || '（未设置）'}`,
    `- 状态：${module.status}`,
    `- 依赖：${module.deps.length > 0 ? module.deps.join(', ') : '（无）'}`,
    ...(module.nextStep.length > 0 ? ['', '## 当前下一步', module.nextStep] : []),
    ...(module.goal.length > 0 ? ['', '## 模块目标', module.goal] : []),
    ...(module.contract.length > 0 ? ['', '## 对外提供', module.contract] : []),
    ...(contracts.length > 0
      ? [
          '',
          '## 契约',
          ...contracts
            .slice()
            .sort((a, b) => String(a.key ?? a.id).localeCompare(String(b.key ?? b.id)) || a.id.localeCompare(b.id))
            .map((entry) => {
              const label = `${entry.key ? `${entry.key}${entry.version ? `@${entry.version}` : ''} · ` : ''}${entry.id} ${entry.title}（${entry.path}）`
              const lines = [`- [${entry.status}] ${label}`]
              if (entry.breaking) lines.push(`  - 破坏性摘要：${entry.breaking}`)
              if (entry.migration) lines.push(`  - 迁移步骤：${entry.migration}`)
              return lines
            })
            .flat(),
        ]
      : []),
    ...(constraints.length > 0 ? ['', '## 约束', ...constraints.map((entry) => `- ${entry.id} ${entry.title}`)] : []),
    ...(decisions.length > 0 ? ['', '## 近期决策', ...decisions.map((entry) => `- ${entry.id} ${entry.title}`)] : []),
    ...(questions.length > 0 ? ['', '## 未决问题', ...questions.map((entry) => `- ${entry.id} ${entry.title}`)] : []),
    '',
    '## 详细检索',
    `调用 project_recall(query, module: "${module.id}") 取条目摘要；完整正文在 .dsh/project/entries/ 下。`,
    `模块卡：.dsh/project/modules/${module.id}.md — 需要改目标/下一步时用 project_module update。`,
    '',
  ]
  return { name: `module-${module.id}`, text: lines.join('\n') }
}

function contractsSkill(entries, modules) {
  const contracts = entries
    .filter((entry) => entry.type === 'contract')
    .slice()
    .sort((a, b) => String(a.key ?? `~${a.id}`).localeCompare(String(b.key ?? `~${b.id}`)) || a.id.localeCompare(b.id))
  const knownIds = new Set(modules.map((module) => module.id))
  const unassigned = contracts.filter((entry) => entry.module === null || entry.module === undefined || !knownIds.has(entry.module))
  const orderedModules = moduleDependencyOrder(modules)
  const detail = (entry) => {
    const lines = [
      `- [${entry.status}] ${entry.key ?? entry.id}${entry.version ? ` v${entry.version}` : ''} — ${entry.title} (${entry.id})`,
      `  - 键：${entry.key ?? '（未设置）'} · 版本：${entry.version ?? '（未设置）'}`,
    ]
    if (entry.breaking) lines.push(`  - 破坏性摘要：${entry.breaking}`)
    if (entry.migration) lines.push(`  - 迁移步骤：${entry.migration}`)
    lines.push(`  - 条目：${entry.id} · ${entry.path}`)
    return lines
  }
  const sections = []
  if (unassigned.length > 0) {
    sections.push('## 项目级 / 未归属模块', '', ...unassigned.flatMap(detail), '')
  }
  for (const module of orderedModules) {
    const owned = contracts.filter((entry) => entry.module === module.id)
    if (owned.length === 0) continue
    sections.push(
      `## 模块 ${module.id}（${module.title}）`,
      module.deps.length > 0 ? `- 依赖：${module.deps.join(', ')}` : '- 依赖：（无）',
      '',
      ...owned.flatMap(detail),
      '',
    )
  }
  const lines = [
    skillFrontmatter(
      'project-contracts',
      '项目契约总览：各模块对外接口、状态与破坏性变更',
      '集成、跨模块改动或需要确认接口是否兼容时',
    ),
    '# 项目契约总览',
    '',
    '> 按模块依赖拓扑顺序稳定输出（被依赖模块在前）；同名条目按 key、id 排序，摘要与迁移步骤来自结构化契约字段。',
    '',
    ...(contracts.length === 0
      ? ['（暂无契约条目）']
      : sections),
    '',
    '破坏性变更（breaking）需要在依赖模块的会话里确认破坏性摘要与迁移步骤。',
    '',
  ]
  return { name: 'project-contracts', text: lines.join('\n') }
}

function projectSkill(project, modules, entries) {
  const counts = countByType(entries)
  const lines = [
    skillFrontmatter(
      'project-memory',
      '项目记忆库使用说明：模块、契约、决策、交接与检索方式',
      '开始新会话、需要了解项目状态或恢复上下文时',
    ),
    '# 项目记忆',
    `- 项目目录：${project.dir}`,
    `- 条目：共 ${counts.total}（活跃 ${counts.activeTotal} / 非活跃 ${counts.inactiveTotal}）· ` +
      `活跃分类：决策 ${counts.decision} / 约束 ${counts.constraint} / 术语 ${counts.glossary} / ` +
      `问题 ${counts.question} / 契约 ${counts.contract} / 笔记 ${counts.note}`,
    `- 模块：${modules.length > 0 ? modules.map((module) => `${module.id}(${module.status})`).join(', ') : '（无）'}`,
    '',
    '## 怎么用',
    '- 检索：`project_recall(query, type?, module?, limit?)`，默认只看当前绑定模块；`module: "*"` 跨模块。本地 BM25F 索引是可删除重建的派生缓存，索引缺失/损坏/关闭时自动回退 Markdown 扫描；`scope` 支持路径前缀、glob、模块 id 与 `tag:<模块标签>`。',
    '- 记录：`project_remember(type, title, body, ...)`，type 可为 decision / constraint / glossary / question / contract / note；可选 `reviewAfter` / `expiresAt` / `confidence`。过期条目默认不进入简报、普通召回与自动召回，显式 `status` 才可检索。',
    '- 契约：`type: "contract"` 可带结构化字段 `key` / `version` / `breaking` / `migration`，自由正文保留；`project-contracts` 技能按依赖拓扑稳定输出。',
    '- 模块：`project_module` 的 list / get / update / bind / open；`deps` 必须指向已有模块且拒绝自依赖/环；`/module use <id>` 切换绑定。',
    '- 治理：`project_audit` 或 `/project doctor` 只报告过期、重复、断链、孤立/未知模块与依赖环；`project_review` / `/project prune` 预览始终可用，归档/恢复默认关闭，需配置 `reviewEnabled: true`，备份可在 `reviews/<backupId>/` 回滚。',
    '- 交接：`project_handoff` 或 `/handoff`；压缩结束后会自动写 handoff 并注入 resume 简报。',
    '',
    '## 目录',
    '- `.dsh/project/brief.notes.md`：人工置顶的目标 / 铁律',
    '- `.dsh/project/entries/<type>/`：条目',
    '- `.dsh/project/modules/`：模块卡',
    '- `.dsh/project/handoff/sessions/<session>.md`：当前会话的交接快照',
    '- `.dsh/project/cache/search-index-v1.json`、`cache/auto-recall-stats.json`、`usage.json`：可删除重建的索引、自动召回统计与访问统计旁路文件',
    '- `.dsh/project/reviews/<backupId>/`：`project_review` 归档备份与 manifest',
    '',
  ]
  return { name: 'project-memory', text: lines.join('\n') }
}

async function exportSkills(project, modules, entries, options = {}) {
  const target = options.target ?? 'all'
  const skills = []
  if (target === 'modules' || target === 'all') {
    for (const module of modules) {
      if (options.module !== undefined && module.id !== options.module) continue
      skills.push(moduleSkill(module, entries))
    }
  }
  if (target === 'contracts' || target === 'all') skills.push(contractsSkill(entries, modules))
  if (target === 'project' || target === 'all') skills.push(projectSkill(project, modules, entries))
  const written = skills.map((skill) => {
    const dir = join(project.root, SKILL_DIR, skill.name)
    const file = join(dir, 'SKILL.md')
    const path = relative(project.root, file).split('\\').join('/')
    return { name: skill.name, path, file, text: skill.text }
  })
  if (options.dryRun !== true) {
    await withProjectWriteLock(project.dir, async () => {
      for (const item of written) await writeAtomicFile(item.file, item.text)
    })
  }
  return written.map(({ name, path }) => ({ name, path }))
}

// ---------------------------------------------------------------------------
// auto export: debounced refresh of the generated skills after a write
// ---------------------------------------------------------------------------

const exportTimers = new Map()

async function runAutoExport(ctx, project, config) {
  if (config.readOnly) return
  if (!project.hasProject) return
  const modules = await modulesFor(project.dir)
  const entries = await readEntries(project.dir)
  if (modules.length === 0 && entries.length === 0) return
  const written = await exportSkills(project, modules, entries, { target: 'all' })
  try {
    ctx.logger.info?.(`dsh-project: auto-exported ${written.length} skill(s)`)
  } catch {
    // logging must never fail a write
  }
}

/** Coalesce bursts of writes into one export per project root. */
function scheduleAutoExport(ctx, config, project) {
  if (config.autoExport !== true) return
  const key = project.root
  const previous = exportTimers.get(key)
  if (previous !== undefined) clearTimeout(previous)
  const timer = setTimeout(() => {
    exportTimers.delete(key)
    void runAutoExport(ctx, project, config).catch((error) => {
      try {
        ctx.logger.warn('dsh-project: auto-export failed: %o', error)
      } catch {
        // logging must never fail a write
      }
    })
  }, config.autoExportDelayMs)
  if (typeof timer.unref === 'function') timer.unref()
  exportTimers.set(key, timer)
}

function clearAutoExports() {
  for (const timer of exportTimers.values()) clearTimeout(timer)
  exportTimers.clear()
}

// ---------------------------------------------------------------------------
// project discovery (cached; `.git` marker or an existing .dsh/project directory)
// ---------------------------------------------------------------------------

const rootCache = new Map()

async function discoverProject(cwd) {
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

async function projectFor(cwd) {
  const key = resolve(cwd)
  const hit = rootCache.get(key)
  const now = Date.now()
  if (hit !== undefined && now - hit.at < ROOT_TTL_MS) return hit.value
  const value = await discoverProject(key)
  rootCache.set(key, { at: now, value })
  return value
}

// ---------------------------------------------------------------------------
// brief assembly
// ---------------------------------------------------------------------------

const briefCache = new Map()

function countByType(entries) {
  const counts = {
    total: entries.length,
    activeTotal: 0,
    inactiveTotal: 0,
    decision: 0,
    constraint: 0,
    glossary: 0,
    question: 0,
    contract: 0,
    note: 0,
  }
  for (const entry of entries) {
    if (entry.status !== 'active') {
      counts.inactiveTotal += 1
      continue
    }
    counts.activeTotal += 1
    if (Object.hasOwn(counts, entry.type)) counts[entry.type] += 1
  }
  return counts
}

/** Keep blocks by priority until the character budget is exhausted. */
function assembleBrief(blocks, maxChars) {
  const kept = []
  let total = 0
  for (const block of blocks) {
    if (block === null || block.text.length === 0) continue
    const cost = (kept.length === 0 ? 0 : 1) + block.text.length
    if (block.priority >= 9 || total + cost <= maxChars) {
      kept.push(block)
      total += cost
    }
  }
  return kept.map((block) => block.text).join('\n')
}

async function buildBrief(project, config, binding = null) {
  if (!project.hasProject) return null
  // Only the entry scan is cached; `brief.notes.md` is a human-pinned file that must be
  // picked up on the very next request, so it is read fresh every time.
  const cached = briefCache.get(project.dir)
  let entries
  if (cached !== undefined && Date.now() - cached.at < BRIEF_TTL_MS) {
    entries = cached.entries
  } else {
    entries = await readEntries(project.dir)
    briefCache.set(project.dir, { at: Date.now(), entries })
  }
  const modules = binding !== null && binding.modules !== undefined ? binding.modules : await modulesFor(project.dir)
  const bound = binding !== null ? binding.module : null
  if (entries.length === 0 && modules.length === 0) return null
  const notes = await readOptional(join(project.dir, 'brief.notes.md'))
  const active = entries.filter((entry) => entry.status === 'active' && !isEntryExpired(entry))
  const counts = countByType(entries)
  const moduleId = bound !== null ? bound.id : null
  const scoped = (list) => (moduleId === null ? [] : list.filter((entry) => entry.module === moduleId))
  const global = (list) => list.filter((entry) => entry.module === null || entry.module === undefined)
  const moduleEntries = moduleId === null ? [] : active.filter((entry) => entry.module === moduleId)
  // Contracts are status-bearing (proposed/breaking), so they are read from every entry
  // rather than from the active-only slice.
  const moduleAllEntries = moduleId === null ? [] : entries.filter((entry) => entry.module === moduleId)

  const blocks = []
  const goal = notes === null ? '' : clip(notes, 200)
  if (goal.length > 0) {
    const labeled = /^(目标|铁律|目标\/铁律)[：:]/.test(goal)
    blocks.push({ priority: 0, text: labeled ? goal : `目标/铁律：${goal}` })
  }

  if (bound !== null) {
    const head = [`模块：${bound.id}${bound.title !== bound.id ? `（${clip(bound.title, 40)}）` : ''}`]
    if (bound.goal.length > 0) head.push(`模块目标：${clip(bound.goal, 120)}`)
    if (bound.nextStep.length > 0) head.push(`下一步：${clip(bound.nextStep, 100)}`)
    blocks.push({ priority: 1, text: head.join('\n') })

    const moduleConstraints = scoped(active).filter((entry) => entry.type === 'constraint').slice(0, 3)
    if (moduleConstraints.length > 0) {
      blocks.push({
        priority: 2,
        text: ['模块约束：', ...moduleConstraints.map((entry) => `- ${clip(entry.title, 80)}`)].join('\n'),
      })
    }
    const moduleDecisions = moduleEntries.filter((entry) => entry.type === 'decision').slice(0, 3)
    if (moduleDecisions.length > 0) {
      blocks.push({
        priority: 3,
        text: ['模块决策：', ...moduleDecisions.map((entry) => `- ${entry.id} ${clip(entry.title, 60)}`)].join('\n'),
      })
    }
    const moduleQuestions = moduleEntries.filter((entry) => entry.type === 'question').slice(0, 2)
    if (moduleQuestions.length > 0) {
      blocks.push({
        priority: 4,
        text: ['模块未决：', ...moduleQuestions.map((entry) => `- ${clip(entry.title, 70)}`)].join('\n'),
      })
    }

    const moduleContracts = moduleAllEntries.filter((entry) => entry.type === 'contract').slice(0, 3)
    if (moduleContracts.length > 0) {
      blocks.push({
        priority: 2,
        text: [
          '模块契约：',
          ...moduleContracts.map((entry) => `- ${entry.id} [${entry.status}] ${clip(entry.title, 60)}`),
        ].join('\n'),
      })
    }

    // A dependency's breaking contract is the integration risk the bound module
    // must know about before it changes anything.
    const depIds = Array.isArray(bound.deps) ? bound.deps : []
    const dependencyBreaking = entries.filter(
      (entry) =>
        entry.type === 'contract' &&
        entry.status === 'breaking' &&
        entry.module !== moduleId &&
        depIds.includes(entry.module ?? ''),
    )
    if (dependencyBreaking.length > 0) {
      blocks.push({
        priority: 2,
        text: [
          '依赖契约变更：',
          ...dependencyBreaking.slice(0, 3).map((entry) => `- ${entry.module} ${clip(entry.title, 60)}`),
        ].join('\n'),
      })
    }
  }

  // Unbound sessions in a modular project are integration sessions: they see
  // project-level entries and the module map, not every module's memory.
  // With no modules every entry is project-level, so global(active) === active.
  const globalActive = global(active)
  const constraints = globalActive.filter((entry) => entry.type === 'constraint').slice(0, 5)
  if (constraints.length > 0) {
    blocks.push({
      priority: 5,
      text: ['硬约束：', ...constraints.map((entry) => `- ${clip(entry.title, 80)}`)].join('\n'),
    })
  }

  const decisions = globalActive.filter((entry) => entry.type === 'decision').slice(0, 3)
  if (decisions.length > 0) {
    blocks.push({
      priority: 6,
      text: ['最近决策：', ...decisions.map((entry) => `- ${entry.id} ${clip(entry.title, 60)}`)].join('\n'),
    })
  }

  const questions = globalActive.filter((entry) => entry.type === 'question').slice(0, 3)
  if (questions.length > 0) {
    blocks.push({
      priority: 7,
      text: ['未决问题：', ...questions.map((entry) => `- ${clip(entry.title, 70)}`)].join('\n'),
    })
  }

  if (moduleId === null) {
    const breaking = entries
      .filter((entry) => entry.type === 'contract' && entry.status === 'breaking')
      .slice(0, 5)
    if (breaking.length > 0) {
      blocks.push({
        priority: 5,
        text: [
          '契约告警：',
          ...breaking.map((entry) => `- ${entry.module ?? 'project'} ${clip(entry.title, 60)}`),
        ].join('\n'),
      })
    }
  }

  if (modules.length > 0 && bound === null) blocks.push({ priority: 8, text: moduleMapLine(modules) })

  blocks.push({
    priority: 9,
    text:
      `索引：共 ${counts.total} 条（活跃 ${counts.activeTotal} / 非活跃 ${counts.inactiveTotal}）· ` +
      `活跃分类：决策 ${counts.decision} / 约束 ${counts.constraint} / 术语 ${counts.glossary} / ` +
      `问题 ${counts.question} / 契约 ${counts.contract} / 笔记 ${counts.note} · ` +
      '用法：project_recall(query, type?, module?, limit?)',
  })

  const text = assembleBrief(blocks, config.maxBriefChars)
  const scopedDecisions = moduleId === null ? decisions : moduleEntries.filter((entry) => entry.type === 'decision').slice(0, 3)
  const scopedQuestions = moduleId === null ? questions : moduleEntries.filter((entry) => entry.type === 'question').slice(0, 3)
  const depIds = bound !== null && Array.isArray(bound.deps) ? bound.deps : []
  const scopedContracts = entries.filter(
    (entry) =>
      entry.type === 'contract' &&
      (moduleId === null || entry.module === moduleId || depIds.includes(entry.module ?? '')),
  )
  return {
    text,
    digest: digestOf(text),
    counts,
    briefChars: text.length,
    notes: goal,
    module: moduleId,
    moduleTitle: bound !== null ? bound.title : null,
    moduleNextStep: bound !== null ? bound.nextStep : '',
    moduleStatus: bound !== null ? bound.status : null,
    modules: modules.map((module) => ({ id: module.id, title: module.title, status: module.status })),
    decisions: scopedDecisions.map((entry) => ({ id: entry.id, title: entry.title })),
    questions: scopedQuestions.map((entry) => ({ id: entry.id, title: entry.title })),
    contracts: scopedContracts.map((entry) => ({
      id: entry.id,
      module: entry.module,
      title: entry.title,
      status: entry.status,
    })),
  }
}

async function writeBriefFile(project, brief) {
  try {
    await writeAtomicFile(join(project.dir, 'brief.md'), `${brief.text}\n`)
  } catch {
    // brief.md is a human-readable mirror; failure is non-fatal
  }
}

async function refreshBriefMirror(project, config, binding) {
  const brief = await buildBrief(project, config, binding)
  if (brief !== null) await writeBriefFile(project, brief)
  return brief
}

function renderInjection(brief, alreadyInjected) {
  const form = alreadyInjected ? 'brief-update' : 'brief'
  const head = alreadyInjected ? '项目简报已更新（以下内容覆盖此前的项目简报）' : '项目简报（自动生成；细节用 project_recall 查询）'
  return [
    `<system-reminder data-dsh-project="${form}" data-digest="${brief.digest}">`,
    escapeFrame(head),
    '',
    escapeFrame(brief.text),
    '</system-reminder>',
  ].join('\n')
}

function renderInheritedInjection(brief, alreadyInjected) {
  const form = alreadyInjected ? 'inherited-update' : 'inherited'
  const head = alreadyInjected
    ? '子会话只读项目简报已更新（通过父会话继承模块绑定；不要写入项目记忆，新事实请回报父会话）'
    : '子会话只读项目简报（通过父会话继承模块绑定；不要写入项目记忆，新事实请回报父会话）'
  // Digest the content, not the update label, so an unchanged brief is not
  // re-injected as an "update" on every step.
  const digest = digestOf(`inherited\0${brief.text}`)
  const text = [
    `<system-reminder data-dsh-project="${form}" data-digest="${digest}">`,
    escapeFrame(head),
    '',
    escapeFrame(brief.text),
    '</system-reminder>',
  ].join('\n')
  return { text, digest, form }
}

// ---------------------------------------------------------------------------
// handoff: compaction continuity
// ---------------------------------------------------------------------------

const FILE_TOOLS = new Set(['read', 'write', 'edit'])
const handoffMemory = new Map()
const handoffJobs = new Map()
const turnJobs = new Map()
const HANDOFF_RECENT_MS = 24 * 60 * 60 * 1000

function filePathFromArguments(raw) {
  try {
    const args = JSON.parse(raw)
    if (args !== null && typeof args === 'object') {
      for (const key of ['file_path', 'path']) {
        if (typeof args[key] === 'string' && args[key].trim().length > 0) return args[key].trim()
      }
    }
  } catch {
    // tool arguments are model-authored JSON; malformed input simply yields no path
  }
  return null
}

/** Derive the recent activity a compacted session cannot afford to lose. */
function displayProjectPath(filePath, cwd, projectRoot) {
  if (filePath === null) return null
  try {
    const absolute = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd ?? '.', filePath)
    if (typeof projectRoot === 'string' && projectRoot.length > 0) {
      const relativePath = relative(projectRoot, absolute)
      if (relativePath.startsWith('..') || isAbsolute(relativePath)) return null
      return relativePath.split('\\').join('/')
    }
    return filePath
  } catch {
    return null
  }
}

function collectActivity(session, options = {}) {
  let lastUser = ''
  const activeFiles = []
  try {
    const messages = session.deriveMessages()
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      // Only direct human prompts count as "the last instruction"; runtime context and
      // plugin-injected reminders carry their own sources.
      if (message?.role === 'user' && lastUser === '' && message.source?.kind === 'user') {
        const text = (message.content ?? [])
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join(' ')
          .trim()
        if (text.length > 0) lastUser = clip(text, 200)
        continue
      }
      if (message?.role !== 'assistant' || activeFiles.length >= 5) continue
      for (const block of message.content ?? []) {
        if (block?.type !== 'tool-call' || !FILE_TOOLS.has(block.name)) continue
        const display = displayProjectPath(filePathFromArguments(block.arguments), options.cwd, options.projectRoot)
        if (display !== null && !activeFiles.includes(display)) activeFiles.push(display)
        if (activeFiles.length >= 5) break
      }
    }
  } catch {
    // activity is best-effort; a derivation failure yields an empty snapshot
  }
  return { lastUser, activeFiles }
}

/** Read the live goal objective when the optional goal service is composed. */
function readGoalObjective(ctx, agent) {
  try {
    const goals = ctx.get('goals')
    const view = goals?.get?.(agent)
    if (view === undefined || view === null) return ''
    for (const key of ['objective', 'title', 'text']) {
      if (typeof view[key] === 'string' && view[key].trim().length > 0) return clip(view[key], 200)
    }
  } catch {
    // the goal service is optional in some compositions
  }
  return ''
}

function parseHandoff(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const out = { generated: '', reason: '', session: '', module: null, nextStep: '', activeFiles: [] }
  const generated = /^generated:\s*(.+)$/m.exec(text)
  if (generated !== null) out.generated = generated[1].trim()
  const reason = /^reason:\s*(.+)$/m.exec(text)
  if (reason !== null) out.reason = reason[1].trim()
  const session = /^session:\s*(.+)$/m.exec(text)
  if (session !== null) out.session = session[1].trim()
  const module = /^module:\s*(.+)$/m.exec(text)
  if (module !== null) {
    const value = module[1].trim()
    out.module = value.length > 0 && value !== 'null' ? value : null
  }
  const next = /## 下一步\n([\s\S]*?)(?=\n## |$)/.exec(text)
  if (next !== null) out.nextStep = clip(next[1], 200)
  const files = /## 活跃文件\n([\s\S]*?)(?=\n## |$)/.exec(text)
  if (files !== null) {
    out.activeFiles = files[1]
      .split('\n')
      .map((line) => line.replace(/^[-*]\s*/, '').trim())
      .filter((line) => line.length > 0 && line !== '（无）')
  }
  return out
}

/**
 * Handoffs are per session. Module-bound sessions additionally mirror their
 * latest snapshot into a module-scoped file so a new session in the same module
 * can pick it up. The old globally shared `handoff/latest.md` is read only as a
 * same-session legacy fallback; unrelated sessions can never claim it.
 */
function handoffKey(id) {
  const text = String(id ?? '')
  if (/^[A-Za-z0-9._-]{1,120}$/.test(text) && text !== '.' && text !== '..') return text
  return `h-${createHash('sha256').update(text).digest('hex').slice(0, 32)}`
}

function sessionHandoffFile(projectDir, sessionId) {
  return join(projectDir, 'handoff', 'sessions', `${handoffKey(sessionId)}.md`)
}

function moduleHandoffFile(projectDir, moduleId) {
  return join(projectDir, 'handoff', 'modules', `${handoffKey(moduleId)}.md`)
}

function turnStateFile(projectDir, sessionId) {
  return join(projectDir, 'handoff', 'sessions', `${handoffKey(sessionId)}.turns.json`)
}

async function readTurnCount(projectDir, sessionId) {
  const text = await readOptional(turnStateFile(projectDir, sessionId))
  if (text === null) return 0
  try {
    const parsed = JSON.parse(text)
    return Number.isInteger(parsed?.turnsSinceHandoff) && parsed.turnsSinceHandoff >= 0
      ? parsed.turnsSinceHandoff
      : 0
  } catch {
    return 0
  }
}

async function writeTurnCount(projectDir, sessionId, count) {
  try {
    await writeAtomicFile(
      turnStateFile(projectDir, sessionId),
      `${JSON.stringify({ schemaVersion: 1, session: sessionId, turnsSinceHandoff: count }, null, 2)}\n`,
    )
  } catch {
    // Cadence persistence is best-effort; an in-memory count still works.
  }
}

async function readHandoffFile(file, projectDir) {
  const handoff = parseHandoff(await readOptional(file))
  if (handoff === null) return null
  handoff.path = relative(projectDir, file).split('\\').join('/')
  handoff.displayPath = `${PROJECT_DIR}/${handoff.path}`
  return handoff
}

async function readHandoffForSession(projectDir, sessionId, moduleId = null) {
  const own = await readHandoffFile(sessionHandoffFile(projectDir, sessionId), projectDir)
  if (own !== null && own.session === sessionId) return own

  // v0.2 and earlier wrote one global latest.md. Honor it only for the exact
  // session that produced it; otherwise it would leak unrelated task state.
  const legacy = await readHandoffFile(join(projectDir, 'handoff', 'latest.md'), projectDir)
  if (legacy !== null && legacy.session === sessionId) return legacy

  if (moduleId !== null && moduleId !== undefined) {
    const module = await readHandoffFile(moduleHandoffFile(projectDir, moduleId), projectDir)
    if (module !== null && module.module === moduleId) return module
  }
  return null
}

function previousNextStep(handoff) {
  if (handoff === null || typeof handoff.nextStep !== 'string' || handoff.nextStep.length === 0) return ''
  if (handoff.nextStep === '（未设置）') return ''
  const stamp = Date.parse(handoff.generated ?? '')
  if (!Number.isFinite(stamp)) return ''
  return Date.now() - stamp < HANDOFF_RECENT_MS ? handoff.nextStep : ''
}

async function buildHandoff(ctx, project, brief, session, agent, options) {
  const activity = collectActivity(session, { cwd: options.cwd, projectRoot: project.root })
  const previous = await readHandoffForSession(project.dir, session.id, brief?.module ?? null)
  const notes = brief?.notes ?? ''
  const decisions = brief?.decisions ?? []
  const questions = brief?.questions ?? []
  const goal = readGoalObjective(ctx, agent) || notes
  const moduleId = brief?.module ?? null
  const moduleTitle = brief?.moduleTitle ?? null
  const explicitNext = options.nextStep ?? previousNextStep(previous)
  const nextStep = clip(explicitNext.length > 0 ? explicitNext : (brief?.moduleNextStep ?? ''), 200)
  const reason = options.reason ?? 'manual'
  const lines = [
    '---',
    `generated: ${nowIso()}`,
    `session: ${session.id}`,
    `reason: ${reason}`,
    `module: ${moduleId ?? 'null'}`,
    '---',
    '',
    '## 目标',
    goal.length > 0 ? goal : '（未设置：编辑 brief.notes.md）',
    '',
    ...(moduleId !== null
      ? [
          '## 模块',
          `${moduleId}${moduleTitle !== null && moduleTitle !== moduleId ? `（${moduleTitle}）` : ''}${
            brief?.moduleStatus !== null && brief?.moduleStatus !== undefined ? ` · ${brief.moduleStatus}` : ''
          }`,
          '',
        ]
      : []),
    ...(Array.isArray(brief?.contracts) && brief.contracts.length > 0
      ? [
          '## 契约',
          ...brief.contracts
            .slice(0, 6)
            .map((item) => `- ${item.module ?? 'project'} [${item.status}] ${clip(item.title, 60)}`),
          '',
        ]
      : []),
    '## 下一步',
    nextStep.length > 0 ? nextStep : '（未设置）',
    '',
    '## 未决问题',
    ...(questions.length > 0 ? questions.map((item) => `- ${clip(item.title, 80)}`) : ['- （无）']),
    '',
    '## 最近决策',
    ...(decisions.length > 0 ? decisions.map((item) => `- ${item.id} ${clip(item.title, 60)}`) : ['- （无）']),
    '',
    '## 活跃文件',
    ...(activity.activeFiles.length > 0 ? activity.activeFiles.map((file) => `- ${file}`) : ['- （无）']),
    '',
    '## 最近指令',
    activity.lastUser.length > 0 ? clip(activity.lastUser, 200) : '（无）',
    '',
  ]
  return {
    text: lines.join('\n'),
    meta: {
      generated: nowIso(),
      reason,
      module: moduleId,
      nextStep: nextStep.length > 0 ? nextStep : '',
      activeFiles: activity.activeFiles,
      openQuestions: questions.length,
    },
  }
}

async function writeHandoff(projectDir, sessionId, moduleId, text) {
  const file = await writeAtomicFile(sessionHandoffFile(projectDir, sessionId), text)
  if (moduleId !== null && moduleId !== undefined) {
    try {
      await writeAtomicFile(moduleHandoffFile(projectDir, moduleId), text)
    } catch {
      // The session snapshot is canonical; a module mirror failure must not lose it.
    }
  }
  return file
}

async function performHandoff(ctx, config, session, agent, options = {}) {
  assertWritable(config, 'handoff writes', session)
  const cwd = sessionCwd(ctx, session)
  if (cwd === null) throw new Error('cannot resolve the session working directory')
  const project = await projectFor(cwd)
  return withProjectWriteLock(project.dir, async () => {
    await mkdir(join(project.dir, 'entries'), { recursive: true })
    const target = { ...project, hasProject: true }
    const binding = await resolveBinding(ctx, session, target)
    const brief = await buildBrief(target, config, binding)
    const result = await buildHandoff(ctx, target, brief, session, agent, { ...options, cwd, projectRoot: project.root })
    const moduleId = brief?.module ?? null
    const file = await writeHandoff(project.dir, session.id, moduleId, result.text)
    const relPath = relative(project.dir, file).split('\\').join('/')
    handoffMemory.set(session.id, {
      ...result.meta,
      session: session.id,
      path: relPath,
      displayPath: `${PROJECT_DIR}/${relPath}`,
    })
    stateFor(session).turnsSinceHandoff = 0
    await writeTurnCount(project.dir, session.id, 0)
    return {
      ...result.meta,
      path: relPath,
    }
  })
}

function renderResume(brief, handoff, config) {
  const blocks = []
  if (brief.notes.length > 0) {
    const goal = clip(brief.notes, 70).replace(/^目标[：:]\s*/, '')
    blocks.push({ priority: 0, text: `目标：${goal}` })
  }
  if (brief.module !== null && brief.module !== undefined) {
    const title = brief.moduleTitle !== null && brief.moduleTitle !== brief.module ? `（${clip(brief.moduleTitle, 30)}）` : ''
    blocks.push({ priority: 1, text: `模块：${brief.module}${title}` })
  }
  const nextStepText =
    handoff !== null && handoff.nextStep.length > 0 && handoff.nextStep !== '（未设置）'
      ? handoff.nextStep
      : (brief.moduleNextStep ?? '')
  if (nextStepText.length > 0) {
    blocks.push({ priority: 2, text: `下一步：${clip(nextStepText, 80)}` })
  }
  if (handoff !== null && handoff.activeFiles.length > 0) {
    blocks.push({ priority: 3, text: `活跃文件：${clip(handoff.activeFiles.join(', '), 80)}` })
  }
  const decisions = brief.decisions.slice(0, 2).map((item) => clip(item.title, 36))
  if (decisions.length > 0) blocks.push({ priority: 4, text: `最近决策：${decisions.join(' / ')}` })
  const breaking = (brief.contracts ?? []).filter((item) => item.status === 'breaking').slice(0, 2)
  if (breaking.length > 0) {
    blocks.push({ priority: 4, text: `契约变更：${breaking.map((item) => clip(item.title, 30)).join(' / ')}` })
  }
  const handoffPath = handoff !== null && typeof handoff.displayPath === 'string' ? handoff.displayPath : ''
  blocks.push({
    priority: 9,
    text: `细节：project_recall("关键词")${handoffPath.length > 0 ? ` 或 read ${handoffPath}` : ''}`,
  })
  const body = assembleBrief(blocks, config.resumeBriefChars)
  const digest = digestOf(body)
  return `<system-reminder data-dsh-project="resume" data-digest="${digest}">\n（上下文已压缩）继续工作所需的项目状态：\n${escapeFrame(body)}\n</system-reminder>`
}

// ---------------------------------------------------------------------------
// recall
// ---------------------------------------------------------------------------

function queryTokens(query) {
  const tokens = [query]
  for (const part of query.split(/[\s,，。;；、:：()（）[\]【】]+/)) {
    if (part.length === 0 || tokens.includes(part)) continue
    if (
      part.length < 3 &&
      /^[A-Za-z0-9_]+$/.test(part)
    ) {
      // Short ASCII fragments such as "JS" are too collision-prone inside
      // filenames (.mjs) and identifiers when combined with stronger terms.
      // They are still searched when they are the entire query.
      continue
    }
    tokens.push(part)
  }
  return tokens.filter((token) => token.length > 0)
}

const AUTO_RECALL_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'you', 'your', 'can',
  'will', 'not', 'are', 'was', 'were', 'but', 'into', 'about', 'after', 'before',
  'please', 'help', 'need', 'needs', 'want', 'wants', 'what', 'when', 'where',
  'which', 'there', 'their', 'then', 'than', 'also', 'just', 'some', 'more', 'most',
  'very', 'much', 'only', 'over', 'under', 'again', 'still', 'already', 'using',
  'used', 'make', 'made', 'like', 'look', 'file', 'files', 'code', 'check', 'review',
])
const AUTO_RECALL_STOP_BIGRAMS = new Set([
  '这个', '那个', '这些', '那些', '一些', '我们', '你们', '他们', '可以', '一下',
  '帮我', '现在', '已经', '没有', '一个', '是否', '什么', '怎么', '还有', '以及',
  '或者', '因为', '所以', '但是', '就是', '只是', '比较', '非常', '之前', '之后',
  '里面', '后续', '最后', '全部', '一起', '开始', '继续', '需要', '应该', '如果',
  '然后', '进行', '关于', '对于', '这里', '那里', '时候', '问题', '项目', '工作',
  '使用', '查看', '检查', '处理', '完成', '修改', '生成', '不要', '不能', '可能',
  '请你', '请帮', '帮忙', '看看', '有关', '相关', '内容', '东西', '部分', '方式',
  '方法', '情况', '确认', '分析', '告诉', '给我', '知道', '看到', '觉得', '希望',
  '直接', '具体', '大概', '目前', '当前', '今天', '明天', '昨天', '为什么', '怎样',
  '能否', '是否', '继续', '接着', '下面', '上面', '前面', '后面', '这里', '那里',
])

/** Lightweight keyword extraction for automatic recall from natural-language prompts. */
function autoRecallTokens(text) {
  const lower = String(text ?? '').toLowerCase()
  const tokens = new Set()
  for (const match of lower.matchAll(/[a-z0-9_]{3,}/g)) {
    if (!AUTO_RECALL_STOP_WORDS.has(match[0])) tokens.add(match[0])
  }
  for (const run of lower.match(/[\p{Script=Han}]+/gu) ?? []) {
    for (let index = 0; index + 1 < run.length; index += 1) {
      const bigram = run.slice(index, index + 2)
      if (!AUTO_RECALL_STOP_BIGRAMS.has(bigram)) tokens.add(bigram)
    }
  }
  return [...tokens]
}

function latestHumanText(messages) {
  for (const message of [...(messages ?? [])].reverse()) {
    if (message?.role !== 'user' || message.source?.kind !== 'user') continue
    const text = (message.content ?? [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join(' ')
      .trim()
    if (text.length > 0) return text
  }
  return ''
}

function normalizeScopePath(value) {
  let text = String(value ?? '').trim().replace(/\\/g, '/').toLowerCase()
  while (text.startsWith('./')) text = text.slice(2)
  return text.replace(/\/+$/, '')
}

function pathHasPrefix(path, prefix) {
  return prefix.length > 0 && (path === prefix || path.startsWith(`${prefix}/`))
}

const scopeGlobCache = new Map()

function scopeGlobRegExp(pattern) {
  const cached = scopeGlobCache.get(pattern)
  if (cached !== undefined) return cached
  let source = '^'
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        source += '.*'
        index += 1
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else if (/[\\^$+.()|{}[\]]/.test(char)) {
      source += `\\${char}`
    } else {
      source += char
    }
  }
  const regex = new RegExp(`${source}$`)
  if (scopeGlobCache.size >= 512) scopeGlobCache.clear()
  scopeGlobCache.set(pattern, regex)
  return regex
}

/** True for `*` / `?` / `**` scope globs; plain values remain prefix matches. */
function scopeHasGlob(value) {
  return /[*?]/.test(value)
}

function scopeMatchesPath(scope, path) {
  if (scopeHasGlob(scope)) return scopeGlobRegExp(scope).test(path)
  return pathHasPrefix(path, scope)
}

function scopeMatchesModule(scope, moduleId) {
  const normalized = String(moduleId ?? '').toLowerCase()
  return scopeHasGlob(scope) ? scopeGlobRegExp(scope).test(normalized) : scope === normalized
}

/** Build the path/module context that gives an entry's `scope` field meaning. */
function buildScopeContext({ cwd, projectRoot, binding, files = [] }) {
  const paths = new Set()
  const tags = new Set((binding?.module?.tags ?? []).map((tag) => String(tag).toLowerCase()))
  const cwdRelative = normalizeScopePath(relative(projectRoot, resolve(cwd)))
  if (cwdRelative.length > 0 && !cwdRelative.startsWith('..') && !isAbsolute(cwdRelative)) {
    paths.add(cwdRelative)
  }
  for (const file of files) {
    const normalized = normalizeScopePath(file)
    if (normalized.length > 0 && !normalized.startsWith('..')) paths.add(normalized)
  }
  if (binding?.module?.path) {
    const modulePath = normalizeScopePath(binding.module.path)
    if (modulePath.length > 0) paths.add(modulePath)
  }
  const modules = (binding?.modules ?? []).map((module) => ({
    id: module.id,
    path: normalizeScopePath(module.path),
    tags: (module.tags ?? []).map((tag) => String(tag).toLowerCase()),
  }))
  for (const module of modules) {
    if (module.path.length === 0) continue
    if ([...paths].some((path) => pathHasPrefix(path, module.path))) {
      for (const tag of module.tags) tags.add(tag)
    }
  }
  return {
    paths: [...paths],
    tags: [...tags],
    moduleId: binding?.module?.id ?? null,
    modules,
  }
}

function entryMatchesScope(entry, context) {
  if (!Array.isArray(entry.scope) || entry.scope.length === 0) return false
  for (const raw of entry.scope) {
    const scope = normalizeScopePath(raw)
    if (scope.length === 0) continue
    if (scope.startsWith('tag:')) {
      const wanted = scope.slice(4)
      if (wanted.length > 0 && context.tags.some((tag) => scopeMatchesModule(wanted, tag))) return true
      continue
    }
    if (context.moduleId !== null && scopeMatchesModule(scope, context.moduleId)) return true
    if (context.paths.some((path) => scopeMatchesPath(scope, path))) return true
    for (const module of context.modules) {
      if (!scopeMatchesModule(scope, module.id)) continue
      if (context.moduleId === module.id) return true
      if (module.path.length > 0 && context.paths.some((path) => pathHasPrefix(path, module.path))) {
        return true
      }
    }
  }
  return false
}

function autoRecallScore(entry, tokens, options = {}) {
  const title = entry.title.toLowerCase()
  const body = String(entry.body ?? '').toLowerCase()
  const tags = entry.tags.map((tag) => tag.toLowerCase())
  let tokenScore = 0
  let strongHits = 0
  let bodyHits = 0
  const matchedTokens = []
  const sources = { title: 0, tags: 0, body: 0, scope: 0, module: 0 }
  for (const token of tokens) {
    if (title.includes(token)) {
      tokenScore += 6
      strongHits += 1
      sources.title += 1
      matchedTokens.push({ token, field: 'title', points: 6 })
    } else if (tags.some((tag) => tag.includes(token))) {
      tokenScore += 4
      strongHits += 1
      sources.tags += 1
      matchedTokens.push({ token, field: 'tags', points: 4 })
    } else if (body.includes(token)) {
      tokenScore += 2
      bodyHits += 1
      sources.body += 1
      matchedTokens.push({ token, field: 'body', points: 2 })
    }
  }
  const scopeMatched = options.scopeMatched === true
  if (!scopeMatched && strongHits === 0 && bodyHits < 2) {
    return { score: 0, tokenScore, scopeBoost: 0, moduleBoost: 0, matchedTokens: [], sources }
  }
  const scopeBoost = scopeMatched ? 8 : 0
  const moduleBoost = entry.module !== null && entry.module === options.moduleId ? 1 : 0
  if (scopeBoost > 0) sources.scope = 1
  if (moduleBoost > 0) sources.module = 1
  return {
    score: tokenScore + scopeBoost + moduleBoost,
    tokenScore,
    scopeBoost,
    moduleBoost,
    matchedTokens,
    sources,
  }
}

function selectAutoRecall(entries, { tokens, scopeContext, binding, maxHits, minScore = 4, now = Date.now() }) {
  const selected = []
  for (const entry of entries) {
    if (!isRecallableEntry(entry, now)) continue
    const scopeMatched = entryMatchesScope(entry, scopeContext)
    if (entry.module !== null && entry.module !== binding.module?.id && !scopeMatched) continue
    const detail = autoRecallScore(entry, tokens, { scopeMatched, moduleId: binding.module?.id ?? null })
    if (detail.score > 0 && detail.score >= minScore) selected.push({ entry, score: detail.score, detail })
  }
  selected.sort(
    (left, right) =>
      right.score - left.score ||
      String(right.entry.updated).localeCompare(String(left.entry.updated)),
  )
  return selected.slice(0, maxHits)
}

function renderAutoRecall(selected, config) {
  if (selected.length === 0) return null
  const header = '自动召回的项目记忆（按当前对话与文件范围匹配；请核对后使用，细节用 project_recall 查询）'
  const blocks = selected.map(({ entry }, index) => ({
    priority: index,
    text: `- [${entry.type}] ${clip(entry.title, 60)} — ${clip(summaryOf(entry), 90)} (${entry.id})`,
  }))
  const body = assembleBrief(blocks, Math.max(100, config.autoRecallChars - header.length - 12))
  if (body.length === 0) return null
  const text = [
    '<system-reminder data-dsh-project="auto-recall" data-digest="__DIGEST__">',
    escapeFrame(header),
    '',
    escapeFrame(body),
    '</system-reminder>',
  ].join('\n')
  const digest = digestOf(text.replace('__DIGEST__', 'digest-placeholder'))
  return { text: text.replace('__DIGEST__', digest), digest }
}

function scoreEntry(entry, tokens, scopeMatched = false) {
  const title = entry.title.toLowerCase()
  const body = String(entry.body ?? '').toLowerCase()
  const tags = entry.tags.map((tag) => tag.toLowerCase())
  const moduleField = String(entry.module ?? '').toLowerCase()
  let score = 0
  for (const token of tokens) {
    const needle = token.toLowerCase()
    if (title.includes(needle)) score += 5
    else if (tags.some((tag) => tag.includes(needle))) score += 3
    else if (moduleField.includes(needle)) score += 2
    else if (body.includes(needle)) score += 1
  }
  // A query must match at least one token. Status and freshness are only
  // tie-breakers between matching entries; they must never make an unrelated
  // entry look like a hit.
  if (score === 0) return 0
  if (scopeMatched) score += 4
  if (entry.status === 'active') score += 2
  score += recencyBonus(entry)
  return score
}

function recencyBonus(entry, now = Date.now()) {
  const stamp = Date.parse(entry.updated || entry.created || '')
  if (!Number.isFinite(stamp)) return 0
  const age = now - stamp
  if (age < 30 * 86400000) return 2
  if (age < 90 * 86400000) return 1
  return 0
}

// ---------------------------------------------------------------------------
// local BM25F search index (derived, rebuildable; Markdown stays canonical)
// ---------------------------------------------------------------------------

const SEARCH_INDEX_VERSION = 1
const SEARCH_INDEX_TOKENIZER = 'dsh-project-bm25f-unicode-grams-v1'
const SEARCH_INDEX_REL = join('cache', 'search-index-v1.json')
const USAGE_FILE = 'usage.json'
const BM25_K1 = 1.2
const BM25_FIELDS = [
  { key: 'title', weight: 3.4, b: 0.75 },
  { key: 'tags', weight: 2.6, b: 0.75 },
  { key: 'module', weight: 1.8, b: 0.4 },
  { key: 'body', weight: 1.0, b: 0.75 },
]
const searchIndexCache = new Map()

function indexAsciiTokens(lower) {
  return lower.match(/[a-z0-9_]{2,}/g) ?? []
}

/** Document analysis: lowercase ASCII words plus Han unigrams and bigrams. */
function documentIndexTokens(text) {
  const lower = String(text ?? '').toLowerCase()
  const tokens = indexAsciiTokens(lower)
  for (const run of lower.match(/[\p{Script=Han}]+/gu) ?? []) {
    for (const char of run) tokens.push(char)
    for (let index = 0; index + 1 < run.length; index += 1) tokens.push(run.slice(index, index + 2))
  }
  return tokens
}

/** Query analysis: Han bigrams (or a single Han character) and meaningful ASCII words. */
function indexQueryTokens(text) {
  const lower = String(text ?? '').toLowerCase()
  const ascii = indexAsciiTokens(lower)
  const hanTokens = []
  for (const run of lower.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (run.length === 1) hanTokens.push(run)
    else {
      for (let index = 0; index + 1 < run.length; index += 1) hanTokens.push(run.slice(index, index + 2))
    }
  }
  const tokens = []
  const seen = new Set()
  const add = (token) => {
    if (token.length === 0 || seen.has(token)) return
    seen.add(token)
    tokens.push(token)
  }
  for (const token of ascii) {
    // Match the long-standing recall rule: short ASCII fragments do not count
    // when they accompany stronger terms ("… JS" must not match ".mjs").
    if (token.length < 3 && (ascii.length > 1 || hanTokens.length > 0)) continue
    add(token)
  }
  for (const token of hanTokens) add(token)
  return tokens
}

function emptySearchMemory() {
  return {
    files: new Map(),
    docs: new Map(),
    postings: new Map(),
    totalLen: [0, 0, 0, 0],
    persisted: null,
    dirty: false,
  }
}

function createSearchDoc(entry, fileInfo) {
  const fields = [
    documentIndexTokens(entry.title),
    documentIndexTokens((entry.tags ?? []).join(' ')),
    documentIndexTokens(entry.module ?? ''),
    documentIndexTokens(entry.body ?? ''),
  ]
  const tokenFreq = new Map()
  for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
    for (const token of fields[fieldIndex]) {
      let counts = tokenFreq.get(token)
      if (counts === undefined) {
        counts = [0, 0, 0, 0]
        tokenFreq.set(token, counts)
      }
      counts[fieldIndex] += 1
    }
  }
  return {
    entry,
    fingerprint: { mtimeMs: fileInfo.mtimeMs, size: fileInfo.size },
    lengths: fields.map((field) => field.length),
    tokenFreq,
  }
}

function addSearchDoc(mem, rel, entry, fileInfo) {
  const doc = createSearchDoc(entry, fileInfo)
  mem.docs.set(rel, doc)
  mem.files.set(rel, { mtimeMs: fileInfo.mtimeMs, size: fileInfo.size })
  for (const token of doc.tokenFreq.keys()) {
    let postings = mem.postings.get(token)
    if (postings === undefined) {
      postings = new Set()
      mem.postings.set(token, postings)
    }
    postings.add(rel)
  }
  for (let index = 0; index < doc.lengths.length; index += 1) mem.totalLen[index] += doc.lengths[index]
  mem.dirty = true
}

function removeSearchDoc(mem, rel) {
  const doc = mem.docs.get(rel)
  if (doc === undefined) return
  for (const token of doc.tokenFreq.keys()) {
    const postings = mem.postings.get(token)
    if (postings === undefined) continue
    postings.delete(rel)
    if (postings.size === 0) mem.postings.delete(token)
  }
  for (let index = 0; index < doc.lengths.length; index += 1) mem.totalLen[index] -= doc.lengths[index]
  mem.docs.delete(rel)
  mem.files.delete(rel)
  mem.dirty = true
}

function searchIndexFile(projectDir) {
  return join(projectDir, SEARCH_INDEX_REL)
}

function searchMemoryFromPersisted(projectDir, payload) {
  const mem = emptySearchMemory()
  for (const [rel, entry] of Object.entries(payload.entries)) {
    const fileInfo = payload.files[rel]
    if (fileInfo === undefined || typeof fileInfo.mtimeMs !== 'number' || typeof fileInfo.size !== 'number') continue
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || typeof entry.title !== 'string') continue
    addSearchDoc(mem, rel, { ...entry, file: join(projectDir, rel) }, fileInfo)
  }
  mem.dirty = false
  return mem
}

async function scanEntryFileInfos(projectDir) {
  const infos = []
  for (const type of ENTRY_TYPES) {
    const dir = join(projectDir, 'entries', type)
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of entries) {
      if (!dirent.isFile() || !dirent.name.endsWith('.md')) continue
      const file = join(dir, dirent.name)
      let info
      try {
        info = await stat(file)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      infos.push({
        rel: `entries/${type}/${dirent.name}`,
        file,
        mtimeMs: info.mtimeMs,
        size: info.size,
      })
    }
  }
  return infos
}

async function persistSearchMemory(projectDir, mem) {
  const files = {}
  for (const [rel, info] of mem.files) files[rel] = { mtimeMs: info.mtimeMs, size: info.size }
  const entries = {}
  for (const [rel, doc] of mem.docs) {
    const stored = { ...doc.entry }
    delete stored.file
    entries[rel] = stored
  }
  const payload = {
    schemaVersion: SEARCH_INDEX_VERSION,
    tokenizer: SEARCH_INDEX_TOKENIZER,
    generatedAt: nowIso(),
    files,
    entries,
  }
  const indexPath = searchIndexFile(projectDir)
  try {
    await withProjectWriteLock(projectDir, () => writeAtomicFile(indexPath, `${JSON.stringify(payload)}\n`))
    const info = await stat(indexPath)
    mem.persisted = { mtimeMs: info.mtimeMs, size: info.size }
    mem.dirty = false
    return true
  } catch {
    return false
  }
}

/**
 * Load the derived search memory. Canonical entry files are always reconciled by
 * mtime+size so external edits are picked up incrementally. A missing, corrupt or
 * schema-mismatched cache is rebuilt from Markdown; persistence is skipped for
 * read-only/subagent callers so those sessions stay strictly side-effect free.
 */
async function ensureSearchMemory(projectDir, options = {}) {
  const persist = options.persist === true
  const indexPath = searchIndexFile(projectDir)
  let mem = searchIndexCache.get(projectDir)
  let rebuilt = false
  let updated = 0
  let removed = 0

  if (mem !== undefined && persist && mem.persisted !== null) {
    let info = null
    try {
      info = await stat(indexPath)
    } catch {
      info = null
    }
    if (
      info === null ||
      info.mtimeMs !== mem.persisted.mtimeMs ||
      info.size !== mem.persisted.size
    ) {
      searchIndexCache.delete(projectDir)
      mem = undefined
    }
  }

  if (mem === undefined) {
    let loaded = false
    let indexInfo = null
    try {
      indexInfo = await stat(indexPath)
    } catch {
      indexInfo = null
    }
    if (indexInfo !== null && indexInfo.isFile()) {
      try {
        const text = await readFile(indexPath, 'utf8')
        const parsed = JSON.parse(text)
        if (
          parsed?.schemaVersion === SEARCH_INDEX_VERSION &&
          parsed?.tokenizer === SEARCH_INDEX_TOKENIZER &&
          parsed?.files !== null &&
          typeof parsed?.files === 'object' &&
          parsed?.entries !== null &&
          typeof parsed?.entries === 'object'
        ) {
          mem = searchMemoryFromPersisted(projectDir, parsed)
          mem.persisted = { mtimeMs: indexInfo.mtimeMs, size: indexInfo.size }
          loaded = true
        }
      } catch {
        loaded = false
      }
    }
    if (!loaded) {
      mem = emptySearchMemory()
      rebuilt = true
    }
    searchIndexCache.set(projectDir, mem)
  }

  const scanned = await scanEntryFileInfos(projectDir)
  const seen = new Set()
  for (const info of scanned) {
    seen.add(info.rel)
    const prior = mem.docs.get(info.rel)
    if (
      prior !== undefined &&
      prior.fingerprint.mtimeMs === info.mtimeMs &&
      prior.fingerprint.size === info.size
    ) {
      continue
    }
    if (prior !== undefined) removeSearchDoc(mem, info.rel)
    let text = null
    try {
      text = await readFile(info.file, 'utf8')
    } catch {
      text = null
    }
    if (text === null) continue
    const entry = parseEntry(text, info.file, projectDir)
    if (entry === null) continue
    addSearchDoc(mem, info.rel, entry, info)
    updated += 1
  }
  for (const rel of [...mem.docs.keys()]) {
    if (seen.has(rel)) continue
    removeSearchDoc(mem, rel)
    removed += 1
  }

  if (persist && (mem.dirty || rebuilt || mem.persisted === null || updated > 0 || removed > 0)) {
    await persistSearchMemory(projectDir, mem)
  }
  return { mem, rebuilt, updated, removed }
}

function invalidateSearchIndex(projectDir) {
  searchIndexCache.delete(projectDir)
}

function bm25ScoresFromMemory(mem, tokens) {
  const scores = new Map()
  const totalDocs = mem.docs.size
  if (totalDocs === 0 || tokens.length === 0) return scores
  // Normalize each field over documents that actually carry that field. Sparse
  // fields (tags/module are often empty) would otherwise over-penalize a single
  // tag/module hit until a body token outranks it.
  const averages = BM25_FIELDS.map((_, fieldIndex) => {
    let total = 0
    let count = 0
    for (const doc of mem.docs.values()) {
      if (doc.lengths[fieldIndex] > 0) {
        total += doc.lengths[fieldIndex]
        count += 1
      }
    }
    return count > 0 ? total / count : 1
  })
  for (const token of tokens) {
    const postings = mem.postings.get(token)
    if (postings === undefined || postings.size === 0) continue
    const df = postings.size
    const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5))
    for (const rel of postings) {
      const doc = mem.docs.get(rel)
      const counts = doc?.tokenFreq.get(token)
      if (doc === undefined || counts === undefined) continue
      let weightedTf = 0
      for (let fieldIndex = 0; fieldIndex < BM25_FIELDS.length; fieldIndex += 1) {
        const tf = counts[fieldIndex]
        if (tf <= 0) continue
        const field = BM25_FIELDS[fieldIndex]
        const average = averages[fieldIndex] > 0 ? averages[fieldIndex] : 1
        const normalized = 1 - field.b + field.b * (doc.lengths[fieldIndex] / average)
        weightedTf += (field.weight * tf) / Math.max(0.0001, normalized)
      }
      const contribution = (idf * weightedTf * (BM25_K1 + 1)) / (weightedTf + BM25_K1)
      scores.set(rel, (scores.get(rel) ?? 0) + contribution)
    }
  }
  return scores
}

function entryMatchesQueryText(entry, tokens) {
  if (tokens.length === 0) return false
  const haystack = `${entry.title}\n${(entry.tags ?? []).join(' ')}\n${entry.module ?? ''}\n${entry.body ?? ''}`.toLowerCase()
  return tokens.some((token) => haystack.includes(String(token).toLowerCase()))
}

function rankEntriesWithSearchMemory(mem, query, filtered, scopeContext, now = Date.now()) {
  const queryTerms = indexQueryTokens(query)
  if (queryTerms.length === 0) return []
  const bm25 = bm25ScoresFromMemory(mem, queryTerms)
  const gateTokens = queryTokens(query)
  const ranked = []
  for (const entry of filtered) {
    const base = bm25.get(entry.path)
    if (base === undefined || base <= 0) continue
    // BM25F ranks candidates; the whole-token gate preserves the original phrase
    // semantics (for example "旧约束" must not hit a body that only says "约束").
    if (!entryMatchesQueryText(entry, gateTokens)) continue
    const scopeMatched = entryMatchesScope(entry, scopeContext)
    const total =
      base +
      (scopeMatched ? 4 : 0) +
      (entry.status === 'active' ? 2 : 0) +
      recencyBonus(entry, now)
    ranked.push({ entry, score: total })
  }
  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      String(right.entry.updated || right.entry.created || '').localeCompare(
        String(left.entry.updated || left.entry.created || ''),
      ) ||
      left.entry.id.localeCompare(right.entry.id),
  )
  return ranked.map((candidate) => candidate.entry)
}

async function loadRecallEntries(projectDir, options = {}) {
  if (options.useIndex !== false) {
    try {
      const result = await ensureSearchMemory(projectDir, { persist: options.persist === true })
      const entries = [...result.mem.docs.values()].map((doc) => doc.entry)
      entries.sort(
        (left, right) =>
          String(right.updated || right.created || '').localeCompare(String(left.updated || left.created || '')) ||
          left.id.localeCompare(right.id),
      )
      return {
        entries,
        memory: result.mem,
        via: 'index',
        rebuilt: result.rebuilt,
        updated: result.updated,
        removed: result.removed,
      }
    } catch {
      // fall through to the original scan implementation
    }
  }
  const entries = await readEntries(projectDir)
  return { entries, memory: null, via: 'scan', rebuilt: false, updated: 0, removed: 0 }
}

function usageFile(projectDir) {
  return join(projectDir, USAGE_FILE)
}

function emptyUsage() {
  return { schemaVersion: 1, updatedAt: '', entries: {} }
}

async function readUsage(projectDir) {
  const text = await readOptional(usageFile(projectDir))
  if (text === null) return emptyUsage()
  try {
    const parsed = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object' && parsed.entries !== null && typeof parsed.entries === 'object') {
      return { schemaVersion: 1, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '', entries: parsed.entries }
    }
  } catch {
    // corrupt derived usage statistics are rebuilt on the next recorded use
  }
  return emptyUsage()
}

/** Update access statistics in a sidecar so recall never rewrites entry content. */
async function recordUsage(projectDir, ids, mode) {
  const unique = [...new Set((ids ?? []).filter((id) => typeof id === 'string' && id.length > 0))]
  if (unique.length === 0) return null
  return withProjectWriteLock(projectDir, async () => {
    const usage = await readUsage(projectDir)
    const stamp = nowIso()
    for (const id of unique) {
      const previous = usage.entries[id]
      const accessCount = Number.isInteger(previous?.accessCount) && previous.accessCount >= 0 ? previous.accessCount : 0
      usage.entries[id] = { accessCount: accessCount + 1, lastUsedAt: stamp, lastMode: mode }
    }
    usage.updatedAt = stamp
    await writeAtomicFile(usageFile(projectDir), `${JSON.stringify(usage, null, 2)}\n`)
    return usage
  })
}

const AUTO_RECALL_STATS_REL = join('cache', 'auto-recall-stats.json')

function autoRecallStatsFile(projectDir) {
  return join(projectDir, AUTO_RECALL_STATS_REL)
}

function emptyAutoRecallStats() {
  return {
    schemaVersion: 1,
    updatedAt: '',
    checks: 0,
    withTokens: 0,
    zeroHit: 0,
    injected: 0,
    entriesInjected: 0,
    duplicateSuppressed: 0,
    restoredAfterCompaction: 0,
    byEntry: {},
    recent: [],
  }
}

async function readAutoRecallStats(projectDir) {
  const stats = emptyAutoRecallStats()
  const text = await readOptional(autoRecallStatsFile(projectDir))
  if (text === null) return stats
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return stats
    for (const field of ['checks', 'withTokens', 'zeroHit', 'injected', 'entriesInjected', 'duplicateSuppressed', 'restoredAfterCompaction']) {
      if (Number.isInteger(parsed[field]) && parsed[field] >= 0) stats[field] = parsed[field]
    }
    stats.updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : ''
    if (parsed.byEntry !== null && typeof parsed.byEntry === 'object') stats.byEntry = parsed.byEntry
    if (Array.isArray(parsed.recent)) stats.recent = parsed.recent.slice(-20)
  } catch {
    // corrupt derived statistics restart from zero
  }
  return stats
}

async function updateAutoRecallStats(projectDir, mutate) {
  return withProjectWriteLock(projectDir, async () => {
    const stats = await readAutoRecallStats(projectDir)
    mutate(stats)
    stats.recent = stats.recent.slice(-20)
    stats.updatedAt = nowIso()
    await writeAtomicFile(autoRecallStatsFile(projectDir), `${JSON.stringify(stats, null, 2)}\n`)
    return stats
  })
}

// ---------------------------------------------------------------------------
// memory lifecycle: audit (read-only reports) and explicit review/restore
// ---------------------------------------------------------------------------

const AUDIT_SEVERITY_RANK = { error: 0, warn: 1, info: 2 }

function normalizeAuditText(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

function bodyTrigramSet(body) {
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
function findNearDuplicatePairs(entries, threshold = 0.82) {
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
async function auditProject(project, config, options = {}) {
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

function renderAuditReport(report, maxIssues = 100) {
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

const REVIEW_RULES = ['expired', 'low-confidence', 'stale-note']

function normalizeReviewRules(value) {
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

function reviewReasonFor(entry, rules, config, now) {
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

async function planReview(projectDir, config, rules, now) {
  const entries = await readEntries(projectDir)
  const candidates = []
  for (const entry of entries) {
    const rule = reviewReasonFor(entry, rules, config, now)
    if (rule !== null) candidates.push({ entry, rule })
  }
  candidates.sort((a, b) => a.entry.id.localeCompare(b.entry.id))
  return candidates
}

function formatReviewCandidates(candidates) {
  if (candidates.length === 0) return 'No active entries matched the review rules.'
  return candidates.map(({ entry, rule }) => `- [${rule}] ${entry.id} ${entry.type} ${entry.title}`).join('\n')
}

async function applyReviewArchive(project, config, rules, now) {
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

async function restoreReviewArchive(project, backupId) {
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

function matchesFilters(entry, args) {
  if (args.type !== undefined && entry.type !== args.type) return false
  if (args.status !== undefined && args.status !== 'any' && entry.status !== args.status) return false
  if (Array.isArray(args.tags) && args.tags.length > 0) {
    const wanted = args.tags.map((tag) => String(tag).toLowerCase())
    const own = entry.tags.map((tag) => tag.toLowerCase())
    if (!wanted.some((tag) => own.some((ownTag) => ownTag.includes(tag)))) return false
  }
  return true
}

// ---------------------------------------------------------------------------
// session state and injection
// ---------------------------------------------------------------------------

const sessionState = new WeakMap()

function stateFor(session) {
  let state = sessionState.get(session)
  if (state === undefined) {
    state = {
      digest: null,
      injected: false,
      pendingResume: false,
      turnsSinceHandoff: null,
      autoRecallSeen: new Set(),
    }
    sessionState.set(session, state)
  }
  return state
}

/** The digest of the last injected brief still visible in derived history, if any. */
function visibleBriefDigest(session) {
  try {
    let found = null
    for (const message of session.deriveMessages()) {
      const source = message?.source
      if (
        source?.kind === SOURCE_KIND &&
        source.form !== 'auto-recall' &&
        typeof source.digest === 'string'
      ) {
        found = source.digest
      }
    }
    return found
  } catch {
    return null
  }
}

function visibleAutoRecallDigest(session) {
  try {
    let found = null
    for (const message of session.deriveMessages()) {
      const source = message?.source
      if (
        source?.kind === SOURCE_KIND &&
        source.form === 'auto-recall' &&
        typeof source.digest === 'string'
      ) {
        found = source.digest
      }
    }
    return found
  } catch {
    return null
  }
}

function makeInjectedMessage(text, digest, form) {
  const content = [{ type: 'text', text }]
  const source = { kind: SOURCE_KIND, form, digest }
  try {
    return createUserMessage({ content, source })
  } catch {
    return { role: 'user', content, source }
  }
}

function sessionCwd(ctx, session) {
  try {
    return ctx.workingDirectory.get(session)
  } catch {
    return session?.header?.cwd ?? null
  }
}

function emptyToolResult(name) {
  return { hits: [], total: 0, hint: `${name} requires an owning agent session.` }
}

function isSubagentSession(session) {
  const header = session?.header ?? {}
  return (
    header.origin === 'subagent' ||
    (header.parentSession !== undefined && (header.delegationDepth ?? 0) > 0)
  )
}

/** Single guard for every tool/command path that persists project memory. */
function assertWritable(config, feature, session) {
  if (config.readOnly) {
    throw new Error(`dsh-project is configured read-only; ${feature} is disabled`)
  }
  if (isSubagentSession(session)) {
    throw new Error(
      `dsh-project: subagent/team sessions inherit read-only project memory; ${feature} is disabled. Report new facts to the parent session instead.`,
    )
  }
}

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
    subagentBriefChars: Math.min(maxBriefChars, clampInt(rawConfig?.subagentBriefChars, 600, 120, 4000)),
    searchIndex: rawConfig?.searchIndex !== false,
    usageTracking: rawConfig?.usageTracking !== false,
    reviewEnabled: rawConfig?.reviewEnabled === true,
    reviewConfidenceThreshold: clampFloat(rawConfig?.reviewConfidenceThreshold, 0.4, 0, 1),
    auditStaleDays: clampInt(rawConfig?.auditStaleDays, 180, 1, 3650),
    auditNoteAgeDays: clampInt(rawConfig?.auditNoteAgeDays, 30, 1, 3650),
    readOnly: rawConfig?.readOnly === true,
  }

  // Timers are plugin-scoped: unloading the plugin must not fire a late export.
  ctx.effect(() => () => clearAutoExports(), 'dsh-project.auto-export')

  // ---- injection -----------------------------------------------------------
  ctx.on('agent/pre-step', async (payload, next) => {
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
      return output
    } catch (error) {
      try {
        ctx.logger.warn('dsh-project: brief injection skipped: %o', error)
      } catch {
        // logging must never fail the step
      }
      return decision
    }
  })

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
      const cwd = sessionCwd(ctx, session)
      if (cwd === null) return null
      return { url, session, project: await projectFor(cwd) }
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
              })
              return
            }
            const entries = await readEntries(project.dir)
            const binding = await resolveBinding(ctx, session, project)
            const brief = await buildBrief(project, config, binding)
            const handoff = await readHandoffForSession(project.dir, session.id, binding.module?.id ?? null)
            const usage = await readUsage(project.dir)
            const autoRecallStats = config.autoRecallStats ? await readAutoRecallStats(project.dir) : null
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
  })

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

  ctx.on('session/event', (session, event) => {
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
  })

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

  // ---- project_remember ----------------------------------------------------
  ctx.tools.register(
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
        const type = ENTRY_TYPES.includes(args.type) ? args.type : 'note'
        const contractMetadata = ['key', 'version', 'breaking', 'migration']
        if (
          type !== 'contract' &&
          contractMetadata.some((field) => typeof args[field] === 'string' && args[field].trim().length > 0)
        ) {
          throw new Error('key, version, breaking and migration are only valid for type "contract"')
        }
        const reviewAfter = normalizedOptionalTimestamp(args.reviewAfter, 'reviewAfter')
        const expiresAt = normalizedOptionalTimestamp(args.expiresAt, 'expiresAt')
        const confidence = normalizedOptionalConfidence(args.confidence)
        const contractFields =
          type === 'contract'
            ? {
                key: normalizedOptionalText(args.key, 80),
                version: normalizedOptionalText(args.version, 40),
                breaking: normalizedOptionalText(args.breaking, 300),
                migration: normalizedOptionalText(args.migration, 600),
              }
            : { key: null, version: null, breaking: null, migration: null }
        const project = await projectFor(cwd)
        return withProjectWriteLock(project.dir, async () => {
          const binding = await resolveBinding(ctx, session, { ...project, hasProject: true })
          const moduleId = chooseModuleId(binding, args.module)
          await mkdir(join(project.dir, 'entries', type), { recursive: true })

          const id = mintId(type)
          const now = nowIso()
          const record = {
            id,
            type,
            title: clip(args.title, MAX_TITLE_CHARS),
            status: ['active', 'rejected', 'proposed', 'breaking'].includes(args.status) ? args.status : 'active',
            tags: normalizedList(args.tags, MAX_TAGS),
            created: now,
            updated: now,
            supersedes: normalizedIdList(args.supersedes),
            superseded_by: null,
            scope: normalizedList(args.scope, 8),
            module: moduleId,
            ...contractFields,
            reviewAfter,
            expiresAt,
            confidence,
            body: String(args.body ?? '').slice(0, MAX_BODY_CHARS),
          }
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
  ctx.tools.register(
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
  ctx.tools.register(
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
  ctx.tools.register(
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
          enum: ['list', 'get', 'update', 'bind', 'open'],
          description:
            'list all modules, get one card, upsert one card, bind this session to a module, or open a new session in a module.',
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
          return [
            {
              type: 'text',
              text: [
                head,
                ...body,
                ...contractLines,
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
          args.action === 'get' || args.action === 'update' || args.action === 'bind' || args.action === 'open'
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
  ctx.tools.register(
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
  ctx.tools.register(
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
        return auditProject(project, config)
      },
    }),
  )

  // ---- project_review ------------------------------------------------------
  ctx.tools.register(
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

  // ---- /project command ----------------------------------------------------
  ctx.commands.register({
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
  ctx.commands.register({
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
  ctx.commands.register({
    name: 'module',
    description: 'List project modules or bind this session to one',
    input: { hint: '[list | use <id> | use none | open <id> [--worktree]]' },
    handler: async (invocation) => {
      const session = invocation?.agent?.session
      if (session === undefined || session === null) return { kind: 'error', text: 'No active session.' }
      const cwd = sessionCwd(ctx, session)
      if (cwd === null) return { kind: 'error', text: 'Cannot resolve the session working directory.' }
      const project = await projectFor(cwd)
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
      const graph = validateModuleGraph(binding.modules)
      if (!graph.ok) {
        lines.push('Dependency errors:')
        for (const error of graph.errors) lines.push(`- ${error}`)
      }
      return { kind: 'success', text: lines.join('\n') }
    },
  })
}

// helpers that need the resolved project path

function recordPath(projectDir, file) {
  return relative(projectDir, file).split('\\').join('/')
}

function clampInt(value, fallback, min, max) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, number))
}

function clampFloat(value, fallback, min, max) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, number))
}

async function markSuperseded(projectDir, ids, newId) {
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
