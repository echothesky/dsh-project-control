/**
 * Local BM25F search index, scope/glob/tag matching, automatic recall scoring, usage and observability sidecars plus filter helpers.
 * @module dsh-project/lib/search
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
import { assembleBrief } from './brief.js'
import { PROJECT_STATE_SCHEMA_VERSION, isPlainObject } from './governance.js'
import { ENTRY_TYPES, clip, digestOf, escapeFrame, isRecallableEntry, nowIso, parseEntry, readEntries, readOptional, summaryOf } from './store.js'
// ---------------------------------------------------------------------------
// recall
// ---------------------------------------------------------------------------

export function queryTokens(query) {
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

export const AUTO_RECALL_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'you', 'your', 'can',
  'will', 'not', 'are', 'was', 'were', 'but', 'into', 'about', 'after', 'before',
  'please', 'help', 'need', 'needs', 'want', 'wants', 'what', 'when', 'where',
  'which', 'there', 'their', 'then', 'than', 'also', 'just', 'some', 'more', 'most',
  'very', 'much', 'only', 'over', 'under', 'again', 'still', 'already', 'using',
  'used', 'make', 'made', 'like', 'look', 'file', 'files', 'code', 'check', 'review',
])
export const AUTO_RECALL_STOP_BIGRAMS = new Set([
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
export function autoRecallTokens(text) {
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

export function latestHumanText(messages) {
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

export function normalizeScopePath(value) {
  let text = String(value ?? '').trim().replace(/\\/g, '/').toLowerCase()
  while (text.startsWith('./')) text = text.slice(2)
  return text.replace(/\/+$/, '')
}

export function pathHasPrefix(path, prefix) {
  return prefix.length > 0 && (path === prefix || path.startsWith(`${prefix}/`))
}

export const scopeGlobCache = new Map()

export function scopeGlobRegExp(pattern) {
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
export function scopeHasGlob(value) {
  return /[*?]/.test(value)
}

export function scopeMatchesPath(scope, path) {
  if (scopeHasGlob(scope)) return scopeGlobRegExp(scope).test(path)
  return pathHasPrefix(path, scope)
}

export function scopeMatchesModule(scope, moduleId) {
  const normalized = String(moduleId ?? '').toLowerCase()
  return scopeHasGlob(scope) ? scopeGlobRegExp(scope).test(normalized) : scope === normalized
}

/** Build the path/module context that gives an entry's `scope` field meaning. */
export function buildScopeContext({ cwd, projectRoot, binding, files = [] }) {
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

export function entryMatchesScope(entry, context) {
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

export function autoRecallScore(entry, tokens, options = {}) {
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

export function selectAutoRecall(entries, { tokens, scopeContext, binding, maxHits, minScore = 4, now = Date.now() }) {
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

export function renderAutoRecall(selected, config) {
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

export function scoreEntry(entry, tokens, scopeMatched = false) {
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

export function recencyBonus(entry, now = Date.now()) {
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

export const SEARCH_INDEX_VERSION = 1
export const SEARCH_INDEX_TOKENIZER = 'dsh-project-bm25f-unicode-grams-v1'
export const SEARCH_INDEX_REL = join('cache', 'search-index-v1.json')
export const USAGE_FILE = 'usage.json'
export const BM25_K1 = 1.2
export const BM25_FIELDS = [
  { key: 'title', weight: 3.4, b: 0.75 },
  { key: 'tags', weight: 2.6, b: 0.75 },
  { key: 'module', weight: 1.8, b: 0.4 },
  { key: 'body', weight: 1.0, b: 0.75 },
]
export const searchIndexCache = new Map()

export function indexAsciiTokens(lower) {
  return lower.match(/[a-z0-9_]{2,}/g) ?? []
}

/** Document analysis: lowercase ASCII words plus Han unigrams and bigrams. */
export function documentIndexTokens(text) {
  const lower = String(text ?? '').toLowerCase()
  const tokens = indexAsciiTokens(lower)
  for (const run of lower.match(/[\p{Script=Han}]+/gu) ?? []) {
    for (const char of run) tokens.push(char)
    for (let index = 0; index + 1 < run.length; index += 1) tokens.push(run.slice(index, index + 2))
  }
  return tokens
}

/** Query analysis: Han bigrams (or a single Han character) and meaningful ASCII words. */
export function indexQueryTokens(text) {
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

export function emptySearchMemory() {
  return {
    files: new Map(),
    docs: new Map(),
    postings: new Map(),
    totalLen: [0, 0, 0, 0],
    persisted: null,
    dirty: false,
  }
}

export function createSearchDoc(entry, fileInfo) {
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

export function addSearchDoc(mem, rel, entry, fileInfo) {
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

export function removeSearchDoc(mem, rel) {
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

export function searchIndexFile(projectDir) {
  return join(projectDir, SEARCH_INDEX_REL)
}

export function searchMemoryFromPersisted(projectDir, payload) {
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

export async function scanEntryFileInfos(projectDir) {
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

export async function persistSearchMemory(projectDir, mem) {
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
export async function ensureSearchMemory(projectDir, options = {}) {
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

export function invalidateSearchIndex(projectDir) {
  searchIndexCache.delete(projectDir)
}

export function bm25ScoresFromMemory(mem, tokens) {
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

export function entryMatchesQueryText(entry, tokens) {
  if (tokens.length === 0) return false
  const haystack = `${entry.title}\n${(entry.tags ?? []).join(' ')}\n${entry.module ?? ''}\n${entry.body ?? ''}`.toLowerCase()
  return tokens.some((token) => haystack.includes(String(token).toLowerCase()))
}

export function rankEntriesWithSearchMemory(mem, query, filtered, scopeContext, now = Date.now()) {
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

export async function loadRecallEntries(projectDir, options = {}) {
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

export function usageFile(projectDir) {
  return join(projectDir, USAGE_FILE)
}

export function emptyUsage() {
  return { schemaVersion: 1, updatedAt: '', entries: {} }
}

export async function readUsage(projectDir) {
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
export async function recordUsage(projectDir, ids, mode) {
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

export const AUTO_RECALL_STATS_REL = join('cache', 'auto-recall-stats.json')

export function autoRecallStatsFile(projectDir) {
  return join(projectDir, AUTO_RECALL_STATS_REL)
}

export function emptyAutoRecallStats() {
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

export async function readAutoRecallStats(projectDir) {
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

export async function updateAutoRecallStats(projectDir, mutate) {
  return withProjectWriteLock(projectDir, async () => {
    const stats = await readAutoRecallStats(projectDir)
    mutate(stats)
    stats.recent = stats.recent.slice(-20)
    stats.updatedAt = nowIso()
    await writeAtomicFile(autoRecallStatsFile(projectDir), `${JSON.stringify(stats, null, 2)}\n`)
    return stats
  })
}

export const BRIEF_HISTORY_REL = join('cache', 'brief-history.json')

export function briefHistoryFile(projectDir) {
  return join(projectDir, BRIEF_HISTORY_REL)
}

export function emptyBriefHistory() {
  return { schemaVersion: PROJECT_STATE_SCHEMA_VERSION, updatedAt: '', events: [] }
}

export async function readBriefHistory(projectDir) {
  const history = emptyBriefHistory()
  const text = await readOptional(briefHistoryFile(projectDir))
  if (text === null) return history
  try {
    const parsed = JSON.parse(text)
    if (!isPlainObject(parsed)) return history
    if (typeof parsed.updatedAt === 'string') history.updatedAt = parsed.updatedAt
    if (Array.isArray(parsed.events)) history.events = parsed.events.slice(-20)
  } catch {
    // derived history is best-effort and rebuilds from future injections
  }
  return history
}

/**
 * Privacy-preserving brief observability: store only timestamps, form/digest,
 * character budgets, counts and clipped decision/question/contract titles.
 * Free-form bodies and brief.notes.md contents never enter this sidecar.
 */
export function briefHistoryEvent(brief, delivery) {
  return {
    at: nowIso(),
    form: delivery.form,
    digest: delivery.digest,
    chars: brief.briefChars,
    counts: {
      total: brief.counts.total,
      activeTotal: brief.counts.activeTotal,
      inactiveTotal: brief.counts.inactiveTotal,
    },
    decisions: brief.decisions.slice(0, 5).map((item) => ({ id: item.id, title: clip(item.title, 40) })),
    questions: brief.questions.slice(0, 5).map((item) => ({ id: item.id, title: clip(item.title, 40) })),
    contracts: brief.contracts.slice(0, 6).map((item) => ({ id: item.id, title: clip(item.title, 40), status: item.status })),
  }
}

export async function recordBriefHistory(projectDir, event) {
  return withProjectWriteLock(projectDir, async () => {
    const history = await readBriefHistory(projectDir)
    const last = history.events[history.events.length - 1]
    if (last && last.digest === event.digest && last.form === event.form) return history
    history.events.push(event)
    if (history.events.length > 20) history.events = history.events.slice(-20)
    history.updatedAt = event.at
    await writeAtomicFile(briefHistoryFile(projectDir), `${JSON.stringify(history, null, 2)}\n`)
    return history
  })
}

export function matchesFilters(entry, args) {
  if (args.type !== undefined && entry.type !== args.type) return false
  if (args.status !== undefined && args.status !== 'any' && entry.status !== args.status) return false
  if (Array.isArray(args.tags) && args.tags.length > 0) {
    const wanted = args.tags.map((tag) => String(tag).toLowerCase())
    const own = entry.tags.map((tag) => tag.toLowerCase())
    if (!wanted.some((tag) => own.some((ownTag) => ownTag.includes(tag)))) return false
  }
  return true
}
