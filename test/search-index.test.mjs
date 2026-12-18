import assert from 'node:assert/strict'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

function renderRawEntry({
  id,
  type = 'decision',
  title,
  body,
  status = 'active',
  tags = [],
  module = null,
  scope = [],
  updated = '2026-12-18T00:00:00.000Z',
}) {
  return [
    '---',
    `id: ${id}`,
    `type: ${type}`,
    `title: ${title}`,
    `status: ${status}`,
    `tags: [${tags.join(', ')}]`,
    `created: ${updated}`,
    `updated: ${updated}`,
    'supersedes: []',
    'superseded_by: null',
    `scope: [${scope.join(', ')}]`,
    `module: ${module ?? 'null'}`,
    '---',
    '',
    body,
    '',
  ].join('\n')
}

async function writeRawEntry(project, entry) {
  const dir = join(project.dir, '.dsh', 'project', 'entries', entry.type ?? 'decision')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${entry.id}.md`)
  await writeFile(file, renderRawEntry(entry), 'utf8')
  return file
}

function humanMessage(text) {
  return { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

async function runPreStep(app, text) {
  const message = humanMessage(text)
  const [decision] = await app.fire(
    'agent/pre-step',
    { agent: app.agent, step: 2, messages: [message] },
    async () => ({ kind: 'ok', messages: [message] }),
  )
  return decision
}

function autoRecallMessages(decision) {
  return decision.messages.filter((message) => message.source?.form === 'auto-recall')
}

test('BM25F index ranks title over body, persists, rebuilds when deleted/corrupt, and updates incrementally', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false },
    { sessionId: 'session-index-large' },
  )
  const total = 800
  const titleTargetId = 'dec-20260101-000000-0001'
  const bodyTargetId = 'dec-20260101-000000-0002'
  try {
    const titleTargetFile = await writeRawEntry(project, {
      id: titleTargetId,
      title: '量子缓存策略核心规范',
      body: '量子缓存策略定义了缓存键、失效与回源规则。',
    })
    const bodyTargetFile = await writeRawEntry(project, {
      id: bodyTargetId,
      title: '普通运维说明',
      body: '本文只记录日常维护事项，正文中顺带提到量子缓存策略及其注意事项。',
    })
    for (let index = 0; index < total - 2; index += 1) {
      await writeRawEntry(project, {
        id: `dec-20260101-000001-${(0x1000 + index).toString(16).padStart(4, '0')}`,
        title: `通用维护记录 ${index}`,
        body: `第 ${index} 条通用项目记录，记录了对普通模块的日常维护事项与例行检查结果。`,
      })
    }
    const beforeRecall = await readFile(titleTargetFile, 'utf8')
    const warm = await app.executeTool('project_recall', { query: '量子缓存策略', limit: 5 })
    assert.equal(warm.total, 2)
    assert.equal(warm.hits[0].id, titleTargetId)
    assert.equal(warm.hits[1].id, bodyTargetId)

    const timings = []
    for (let index = 0; index < 5; index += 1) {
      const started = performance.now()
      const result = await app.executeTool('project_recall', { query: '量子缓存策略', limit: 5 })
      timings.push(performance.now() - started)
      assert.equal(result.hits[0].id, titleTargetId)
    }
    timings.sort((left, right) => left - right)
    const median = timings[Math.floor(timings.length / 2)]
    console.log(`search-index benchmark: ${total} entries, indexed query median ${median.toFixed(2)} ms`)
    assert.ok(median < 500, `indexed recall median should stay fast, got ${median.toFixed(1)} ms`)

    const indexPath = join(project.dir, '.dsh', 'project', 'cache', 'search-index-v1.json')
    const firstIndex = JSON.parse(await readFile(indexPath, 'utf8'))
    assert.equal(firstIndex.schemaVersion, 1)
    assert.match(firstIndex.tokenizer, /bm25f/)
    assert.equal(Object.keys(firstIndex.entries).length, total)
    assert.equal(
      firstIndex.entries[`entries/decision/${titleTargetId}.md`].title,
      '量子缓存策略核心规范',
    )
    assert.equal(await readFile(titleTargetFile, 'utf8'), beforeRecall, 'recall must not rewrite canonical entries')

    const usage = JSON.parse(await readFile(join(project.dir, '.dsh', 'project', 'usage.json'), 'utf8'))
    assert.ok(usage.entries[titleTargetId].accessCount >= 6)

    // Deleting the derived cache must rebuild from Markdown with identical results.
    await rm(indexPath)
    const afterDelete = await app.executeTool('project_recall', { query: '量子缓存策略', limit: 5 })
    assert.equal(afterDelete.total, 2)
    assert.deepEqual(afterDelete.hits.map((hit) => hit.id), [titleTargetId, bodyTargetId])
    await access(indexPath)
    assert.equal(Object.keys(JSON.parse(await readFile(indexPath, 'utf8')).entries).length, total)

    // A corrupt cache is also rebuilt rather than leaking an error into recall.
    await writeFile(indexPath, '{not valid json', 'utf8')
    const afterCorrupt = await app.executeTool('project_recall', { query: '量子缓存策略', limit: 5 })
    assert.equal(afterCorrupt.total, 2)
    assert.equal(afterCorrupt.hits[0].id, titleTargetId)
    assert.equal(Object.keys(JSON.parse(await readFile(indexPath, 'utf8')).entries).length, total)

    // Incremental update: same byte length, only mtime/content differ.
    const oldText = await readFile(bodyTargetFile, 'utf8')
    const newText = oldText.replace('普通运维说明', '增量刷新验证')
    assert.equal(Buffer.byteLength(newText), Buffer.byteLength(oldText))
    await new Promise((resolve) => setTimeout(resolve, 30))
    await writeFile(bodyTargetFile, newText, 'utf8')
    const incremental = await app.executeTool('project_recall', { query: '增量刷新验证', limit: 5 })
    assert.equal(incremental.total, 1)
    assert.equal(incremental.hits[0].id, bodyTargetId)
    assert.match(incremental.hits[0].title, /增量刷新验证/)
    const updatedIndex = JSON.parse(await readFile(indexPath, 'utf8'))
    assert.match(updatedIndex.entries[`entries/decision/${bodyTargetId}.md`].title, /增量刷新验证/)
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('BM25F field weights rank title, tags, module and body matches in order', async () => {
  const project = await makeProject()
  const app = await createHarness(project.dir, { autoExport: false, autoRecall: false }, { sessionId: 'session-fields' })
  try {
    const ids = {
      title: 'dec-20260101-000000-0101',
      tags: 'dec-20260101-000000-0102',
      module: 'dec-20260101-000000-0103',
      body: 'dec-20260101-000000-0104',
    }
    const neutral = '通用说明文字用于保持字段长度接近。'
    await writeRawEntry(project, { id: ids.title, title: 'aurora title entry', body: neutral })
    await writeRawEntry(project, { id: ids.tags, title: 'tag field entry', body: neutral, tags: ['aurora'] })
    await writeRawEntry(project, { id: ids.module, title: 'module field entry', body: neutral, module: 'aurora-core' })
    await writeRawEntry(project, { id: ids.body, title: 'body field entry', body: `${neutral} aurora` })
    const result = await app.executeTool('project_recall', { query: 'aurora', module: '*', limit: 10 })
    assert.equal(result.total, 4)
    assert.deepEqual(result.hits.map((hit) => hit.id), [ids.title, ids.tags, ids.module, ids.body])
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('searchIndex: false falls back to the scan scorer without creating a cache', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, searchIndex: false, usageTracking: false },
    { sessionId: 'session-fallback' },
  )
  try {
    const id = 'dec-20260101-000000-0201'
    await writeRawEntry(project, {
      id,
      title: '回退扫描评分标记',
      body: '当配置关闭本地索引时，仍使用原始 Markdown 扫描实现。',
    })
    const result = await app.executeTool('project_recall', { query: '回退扫描评分标记' })
    assert.equal(result.total, 1)
    assert.equal(result.hits[0].id, id)
    const indexPath = join(project.dir, '.dsh', 'project', 'cache', 'search-index-v1.json')
    await assert.rejects(access(indexPath))
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('scope supports path globs and module-tag aliases in automatic recall', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: true, autoRecallStats: false, usageTracking: false, autoRecallMaxHits: 5 },
    { sessionId: 'session-scope-glob' },
  )
  try {
    await app.executeTool('project_module', { action: 'update', id: 'alpha', title: 'Alpha', path: 'packages/alpha', tags: ['frontend'] })
    await app.executeTool('project_module', { action: 'update', id: 'beta', title: 'Beta', path: 'packages/beta', tags: ['backend'] })
    await app.executeTool('project_module', { action: 'bind', id: 'alpha' })
    const globEntry = await app.executeTool('project_remember', {
      type: 'decision',
      title: 'Glob 范围规则',
      body: 'file scoped marker.',
      module: 'beta',
      scope: ['packages/*/cache/**'],
    })
    const tagEntry = await app.executeTool('project_remember', {
      type: 'decision',
      title: 'Tag 范围规则',
      body: 'tag scoped marker.',
      module: 'alpha',
      scope: ['tag:frontend'],
    })
    const unrelated = await app.executeTool('project_remember', {
      type: 'decision',
      title: 'Unrelated scope rule',
      body: 'nothing here.',
      module: 'alpha',
      scope: ['packages/*/never/**'],
    })
    app.session.messages.push({
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          name: 'read',
          arguments: JSON.stringify({ file_path: 'packages/beta/cache/store.js' }),
        },
      ],
    })
    const decision = await runPreStep(app, '继续处理')
    const recalls = autoRecallMessages(decision)
    assert.equal(recalls.length, 1)
    const text = recalls[0].content[0].text
    assert.ok(text.includes(globEntry.id), 'glob scope should match the recently read file')
    assert.ok(text.includes(tagEntry.id), 'tag:frontend should match the bound module tags')
    assert.ok(!text.includes(unrelated.id), 'a non-matching glob must not inject')
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('usage sidecar counts manual and automatic recall without rewriting entry content', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: true },
    { sessionId: 'session-usage' },
  )
  try {
    const entry = await app.executeTool('project_remember', {
      type: 'decision',
      title: '访问统计探针规则',
      body: '用于验证访问次数记录不会修改条目正文。',
      module: 'none',
    })
    const entryFile = join(project.dir, '.dsh', 'project', entry.path)
    const canonicalBefore = await readFile(entryFile, 'utf8')
    await app.executeTool('project_recall', { query: '访问统计探针规则' })
    await app.executeTool('project_recall', { query: '访问统计探针规则' })
    let usage = JSON.parse(await readFile(join(project.dir, '.dsh', 'project', 'usage.json'), 'utf8'))
    assert.equal(usage.entries[entry.id].accessCount, 2)
    assert.equal(usage.entries[entry.id].lastMode, 'recall')

    const decision = await runPreStep(app, '继续访问统计探针规则')
    assert.equal(autoRecallMessages(decision).length, 1)
    usage = JSON.parse(await readFile(join(project.dir, '.dsh', 'project', 'usage.json'), 'utf8'))
    assert.equal(usage.entries[entry.id].accessCount, 3)
    assert.equal(usage.entries[entry.id].lastMode, 'auto')
    assert.equal(await readFile(entryFile, 'utf8'), canonicalBefore)
    assert.doesNotMatch(canonicalBefore, /accessCount:/, 'canonical frontmatter should not get usage fields')
  } finally {
    app.dispose()
    await project.dispose()
  }
})
