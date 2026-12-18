import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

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

async function snapshot(root) {
  const rows = []
  async function walk(dir) {
    const items = await readdir(dir, { withFileTypes: true })
    for (const item of items) {
      const full = join(dir, item.name)
      const rel = relative(root, full).split('\\').join('/')
      if (item.isDirectory()) {
        rows.push(`dir:${rel}`)
        await walk(full)
      } else if (item.isFile()) {
        const digest = createHash('sha256').update(await readFile(full)).digest('hex')
        rows.push(`file:${rel}:${digest}`)
      }
    }
  }
  await walk(root)
  return rows.sort()
}

function renderRawEntry({
  id,
  type = 'decision',
  title,
  body,
  status = 'active',
  tags = [],
  module = null,
  supersedes = [],
  supersededBy = null,
  updated = '2026-12-18T00:00:00.000Z',
  extra = '',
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
    `supersedes: [${supersedes.join(', ')}]`,
    `superseded_by: ${supersededBy ?? 'null'}`,
    'scope: []',
    `module: ${module ?? 'null'}`,
    ...(extra ? [extra] : []),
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

async function writeRawModule(project, module) {
  const dir = join(project.dir, '.dsh', 'project', 'modules')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${module.id}.md`)
  const text = [
    '---',
    `id: ${module.id}`,
    `title: ${module.title ?? module.id}`,
    `path: ${module.path ?? `packages/${module.id}`}`,
    `owner: ${module.owner ?? ''}`,
    `status: ${module.status ?? 'active'}`,
    `deps: [${(module.deps ?? []).join(', ')}]`,
    'tags: []',
    'updated: 2026-12-18T00:00:00.000Z',
    '---',
    '',
    '## 模块目标',
    module.goal ?? `${module.id} goal`,
    '',
    '## 对外提供',
    'contract',
    '',
    '## 当前下一步',
    'next',
    '',
  ].join('\n')
  await writeFile(file, text, 'utf8')
  return file
}

test('lifecycle metadata is stored and expired entries stay hidden unless status is explicit', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    {
      autoExport: false,
      autoRecall: true,
      autoRecallStats: false,
      usageTracking: false,
      autoRecallMaxHits: 5,
    },
    { sessionId: 'session-lifecycle-meta' },
  )
  try {
    const future = new Date(Date.now() + 30 * 86400000).toISOString()
    const past = new Date(Date.now() - 30 * 86400000).toISOString()
    const live = await app.executeTool('project_remember', {
      type: 'decision',
      title: '长期有效策略探针',
      body: '长期有效的策略正文。',
      module: 'none',
      reviewAfter: future,
      expiresAt: future,
      confidence: 0.85,
    })
    const expired = await app.executeTool('project_remember', {
      type: 'decision',
      title: '过期清理预案探针',
      body: '该条目已过期但仍保留在磁盘上。',
      module: 'none',
      reviewAfter: past,
      expiresAt: past,
      confidence: 0.2,
    })
    await assert.rejects(
      app.executeTool('project_remember', {
        type: 'decision',
        title: '非法时间',
        body: 'x',
        module: 'none',
        expiresAt: 'not-a-timestamp',
      }),
      /ISO date\/time/,
    )
    await assert.rejects(
      app.executeTool('project_remember', {
        type: 'decision',
        title: '非法置信度',
        body: 'x',
        module: 'none',
        confidence: 2,
      }),
      /between 0 and 1/,
    )
    await assert.rejects(
      app.executeTool('project_remember', {
        type: 'decision',
        title: '非契约结构化字段',
        body: 'x',
        module: 'none',
        key: 'not-allowed',
      }),
      /only valid for type "contract"/,
    )

    const state = await app.apiJson('/dsh-project/api/state', { sessionId: 'session-lifecycle-meta' })
    const liveState = state.body.entries.find((entry) => entry.id === live.id)
    const expiredState = state.body.entries.find((entry) => entry.id === expired.id)
    assert.equal(liveState.reviewAfter, future)
    assert.equal(liveState.expiresAt, future)
    assert.equal(liveState.confidence, 0.85)
    assert.equal(expiredState.expiresAt, past)
    assert.equal(expiredState.confidence, 0.2)

    const defaultRecall = await app.executeTool('project_recall', { query: '过期清理预案探针' })
    assert.equal(defaultRecall.total, 0)
    const explicitActive = await app.executeTool('project_recall', {
      query: '过期清理预案探针',
      status: 'active',
    })
    assert.equal(explicitActive.total, 1)
    assert.equal(explicitActive.hits[0].id, expired.id)
    const explicitAny = await app.executeTool('project_recall', {
      query: '过期清理预案探针',
      status: 'any',
    })
    assert.equal(explicitAny.total, 1)

    const decision = await runPreStep(app, '继续过期清理预案探针')
    const briefMessage = decision.messages.find(
      (message) => message.source?.form === 'brief' || message.source?.form === 'brief-update',
    )
    assert.ok(briefMessage)
    assert.ok(briefMessage.content[0].text.includes('长期有效策略探针'))
    assert.ok(!briefMessage.content[0].text.includes('过期清理预案探针'))
    const recalls = autoRecallMessages(decision)
    assert.equal(recalls.length, 1)
    const text = recalls[0].content[0].text
    assert.ok(text.includes(live.id), 'live matching entry should still be auto-recalled')
    assert.ok(!text.includes(expired.id), 'expired entry must not enter automatic recall')
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('auto recall stats record score sources, dedup, compaction restoration, threshold and optional logs', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: true, autoRecallLog: true, autoRecallMaxHits: 2, autoRecallMinScore: 4 },
    { sessionId: 'session-observe' },
  )
  try {
    const hit = await app.executeTool('project_remember', {
      type: 'decision',
      title: '遥测指标告警规则',
      body: '遥测指标用于观测自动召回效果。',
      tags: ['observability'],
      module: 'none',
    })
    const prompt = '请继续遥测指标告警规则'
    const first = await runPreStep(app, prompt)
    const firstRecall = autoRecallMessages(first)[0]
    assert.ok(firstRecall)
    const statsFile = join(project.dir, '.dsh', 'project', 'cache', 'auto-recall-stats.json')
    let stats = JSON.parse(await readFile(statsFile, 'utf8'))
    assert.equal(stats.checks, 1)
    assert.ok(stats.withTokens >= 1)
    assert.equal(stats.injected, 1)
    assert.equal(stats.entriesInjected, 1)
    assert.equal(stats.zeroHit, 0)
    assert.equal(stats.duplicateSuppressed, 0)
    assert.equal(stats.restoredAfterCompaction, 0)
    assert.equal(stats.byEntry[hit.id].injected, 1)
    assert.ok(stats.byEntry[hit.id].lastScore >= 4)
    assert.ok(stats.byEntry[hit.id].lastSources.title >= 1)
    assert.ok(Array.isArray(stats.byEntry[hit.id].lastTokens))
    assert.ok(stats.byEntry[hit.id].lastTokens.length > 0)
    assert.ok(
      app.logs.info.some((args) => args.join(' ').includes('auto-recall check') && args.join(' ').includes(hit.id)),
      'autoRecallLog should emit the hit id and score source summary',
    )

    // The visible reminder makes the next identical check a deduplicated no-op.
    app.session.messages.push(firstRecall)
    const second = await runPreStep(app, prompt)
    assert.equal(autoRecallMessages(second).length, 0)
    stats = JSON.parse(await readFile(statsFile, 'utf8'))
    assert.equal(stats.checks, 2)
    assert.equal(stats.duplicateSuppressed, 1)
    assert.equal(stats.injected, 1)

    // Compaction removes the reminder from visible history; the same digest is
    // injected again and counted as restored.
    app.session.messages.length = 0
    const restored = await runPreStep(app, prompt)
    assert.equal(autoRecallMessages(restored).length, 1)
    stats = JSON.parse(await readFile(statsFile, 'utf8'))
    assert.equal(stats.checks, 3)
    assert.equal(stats.injected, 2)
    assert.equal(stats.entriesInjected, 2)
    assert.equal(stats.restoredAfterCompaction, 1)
    assert.equal(stats.byEntry[hit.id].injected, 2)

    const status = await app.executeCommand('project', '')
    assert.equal(status.kind, 'success')
    assert.match(status.text, /Auto recall: checks 3/)
    assert.match(status.text, /restored 1/)
  } finally {
    app.dispose()
    await project.dispose()
  }

  const thresholdProject = await makeProject()
  const thresholdApp = await createHarness(
    thresholdProject.dir,
    { autoExport: false, autoRecall: true, autoRecallMinScore: 50 },
    { sessionId: 'session-threshold' },
  )
  try {
    await thresholdApp.executeTool('project_remember', {
      type: 'decision',
      title: '阈值下标题命中',
      body: '单次标题命中但是阈值更高。',
      module: 'none',
    })
    const decision = await runPreStep(thresholdApp, '请继续阈值下标题命中')
    assert.equal(autoRecallMessages(decision).length, 0)
    const stats = JSON.parse(
      await readFile(join(thresholdProject.dir, '.dsh', 'project', 'cache', 'auto-recall-stats.json'), 'utf8'),
    )
    assert.equal(stats.injected, 0)
    assert.equal(stats.zeroHit, 1)
  } finally {
    thresholdApp.dispose()
    await thresholdProject.dispose()
  }
})

test('brief history stores privacy-safe summaries only, dedups unchanged injections, and can be disabled', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-brief-history' },
  )
  try {
    await writeFile(join(project.dir, '.dsh', 'project', 'brief.notes.md'), '目标/铁律：SECRET-GOAL-TEXT 不可写入统计\n', 'utf8')
    const first = await app.executeTool('project_remember', {
      type: 'decision',
      title: '敏感项目决策标题',
      body: 'TOP-SECRET-BODY-VALUE 不应当进入简报历史旁路文件。',
      module: 'none',
    })
    const decision = await runPreStep(app, '继续')
    assert.ok(decision.messages.some((message) => message.source?.form === 'brief'))
    const historyFile = join(project.dir, '.dsh', 'project', 'cache', 'brief-history.json')
    let history = JSON.parse(await readFile(historyFile, 'utf8'))
    assert.equal(history.schemaVersion, 1)
    assert.equal(history.events.length, 1)
    const firstEvent = history.events[0]
    assert.equal(firstEvent.form, 'brief')
    assert.equal(firstEvent.chars > 0, true)
    assert.ok(firstEvent.counts.activeTotal >= 1)
    assert.ok(firstEvent.decisions.some((item) => item.id === first.id && item.title === '敏感项目决策标题'))
    assert.equal(Object.hasOwn(firstEvent, 'body'), false)
    assert.equal(JSON.stringify(firstEvent).includes('TOP-SECRET-BODY-VALUE'), false)
    assert.equal(JSON.stringify(firstEvent).includes('SECRET-GOAL-TEXT'), false)
    assert.equal(JSON.stringify(firstEvent).includes('不应当进入简报历史'), false)

    await runPreStep(app, '继续')
    history = JSON.parse(await readFile(historyFile, 'utf8'))
    assert.equal(history.events.length, 1, 'unchanged visible brief must not append another history event')

    await app.executeTool('project_remember', {
      type: 'decision',
      title: '第二条简报历史决策',
      body: '第二条正文。',
      module: 'none',
    })
    const updated = await runPreStep(app, '继续')
    assert.ok(updated.messages.some((message) => message.source?.form === 'brief-update'))
    history = JSON.parse(await readFile(historyFile, 'utf8'))
    assert.equal(history.events.length, 2)
    assert.equal(history.events[1].form, 'brief-update')
    assert.ok(history.events[1].decisions.some((item) => item.title === '第二条简报历史决策'))
  } finally {
    app.dispose()
  }

  const offProject = await makeProject()
  const off = await createHarness(
    offProject.dir,
    { autoExport: false, autoRecall: false, usageTracking: false, briefHistory: false },
    { sessionId: 'session-brief-history-off' },
  )
  try {
    await off.executeTool('project_remember', {
      type: 'decision',
      title: '不记录历史',
      body: 'briefHistory false。',
      module: 'none',
    })
    await runPreStep(off, '继续')
    await assert.rejects(access(join(offProject.dir, '.dsh', 'project', 'cache', 'brief-history.json')))
    const state = await off.apiJson('/dsh-project/api/state', { sessionId: 'session-brief-history-off' })
    assert.equal(state.body.briefHistory, null)
  } finally {
    off.dispose()
    await project.dispose()
    await offProject.dispose()
  }
})

test('project_audit reports lifecycle, duplicates, broken links and module graph issues without modifying files', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, auditStaleDays: 30, auditNoteAgeDays: 30 },
    { sessionId: 'session-audit' },
  )
  try {
    await writeRawModule(project, { id: 'alpha', path: 'packages/alpha' })
    await writeRawModule(project, { id: 'beta', path: 'packages/beta', deps: ['alpha'] })
    await writeRawModule(project, { id: 'orphan', path: 'packages/orphan' })
    await writeRawModule(project, { id: 'cycle-a', path: 'packages/cycle-a', deps: ['cycle-b'] })
    await writeRawModule(project, { id: 'cycle-b', path: 'packages/cycle-b', deps: ['cycle-a', 'ghost-dep'] })

    const expiredId = 'dec-20200101-000000-0001'
    const reviewId = 'dec-20200101-000000-0002'
    const staleId = 'dec-20200101-000000-0003'
    const noteId = 'not-20200101-000000-0004'
    const emptyId = 'not-20260101-000000-0005'
    const dupA = 'dec-20260101-000000-0006'
    const dupB = 'dec-20260101-000000-0007'
    const nearA = 'dec-20260101-000000-0008'
    const nearB = 'dec-20260101-000000-0009'
    const brokenSupId = 'dec-20261218-000000-000a'
    const brokenById = 'dec-20261218-000000-000b'
    const noLinkId = 'dec-20261218-000000-000c'
    const unknownModuleId = 'dec-20261218-000000-000d'
    const validOldId = 'con-20261218-000000-0010'
    const validNewId = 'dec-20261218-000000-0011'

    await writeRawEntry(project, {
      id: expiredId,
      title: '过期活跃条目',
      body: '已经超过 expiresAt 但仍为 active。',
      module: 'alpha',
      extra: 'expiresAt: 2020-01-02T00:00:00.000Z',
    })
    await writeRawEntry(project, {
      id: reviewId,
      title: '待复查活跃条目',
      body: '已经超过 reviewAfter 但仍为 active。',
      module: 'alpha',
      extra: 'reviewAfter: 2020-01-02T00:00:00.000Z\nconfidence: 0.8',
    })
    await writeRawEntry(project, {
      id: staleId,
      title: '长期未更新的活跃决策',
      body: '这条决策最后更新于 2020 年。',
      module: 'alpha',
      updated: '2020-01-01T00:00:00.000Z',
    })
    await writeRawEntry(project, {
      id: noteId,
      type: 'note',
      title: '未归档的旧笔记',
      body: '这条笔记最后更新于 2020 年。',
      module: 'alpha',
      updated: '2020-01-01T00:00:00.000Z',
    })
    await writeRawEntry(project, {
      id: emptyId,
      type: 'note',
      title: '空正文条目',
      body: '',
    })
    for (const id of [dupA, dupB]) {
      await writeRawEntry(project, {
        id,
        title: '重复标题探针',
        body: '完全相同的正文用于重复检测。',
        module: 'alpha',
      })
    }
    await writeRawEntry(project, {
      id: nearA,
      title: '近似重复正文甲',
      body: '本条目记录了跨模块缓存迁移的完整步骤与注意事项，包括备份、校验、切换和回滚演练。',
      module: 'alpha',
    })
    await writeRawEntry(project, {
      id: nearB,
      title: '近似重复正文乙',
      body: '本条目记录了跨模块缓存迁移的完整步骤与注意事项，包括备份、校验、切换及回滚演练。',
      module: 'beta',
    })
    await writeRawEntry(project, {
      id: brokenSupId,
      title: '断掉的取代引用',
      body: 'supersedes 指向不存在的条目。',
      supersedes: ['dec-20200101-000000-dead'],
    })
    await writeRawEntry(project, {
      id: brokenById,
      title: '断掉的反向取代引用',
      body: 'superseded_by 指向不存在的条目。',
      status: 'superseded',
      supersededBy: 'dec-20200101-000000-beef',
    })
    await writeRawEntry(project, {
      id: noLinkId,
      title: '缺少反向链接的取代项',
      body: '状态为 superseded 但没有 superseded_by。',
      status: 'superseded',
    })
    await writeRawEntry(project, {
      id: unknownModuleId,
      title: '未知模块归属条目',
      body: 'module 指向不存在的模块。',
      module: 'ghost-module',
    })
    await writeRawEntry(project, {
      id: validOldId,
      type: 'constraint',
      title: '被正常取代的旧规则',
      body: '这条记录的反向链接与取代链接都完整。',
      status: 'superseded',
      supersededBy: validNewId,
    })
    await writeRawEntry(project, {
      id: validNewId,
      title: '正常取代旧规则的新决策',
      body: '这条记录正确指向被它取代的旧规则。',
      supersedes: [validOldId],
    })

    const before = await snapshot(project.dir)
    const report = await app.executeTool('project_audit', {})
    assert.equal(report.ok, false)
    const codes = new Set(report.issues.map((issue) => issue.code))
    for (const expected of [
      'expired-active',
      'review-due',
      'stale-active',
      'unarchived-note',
      'empty-body',
      'duplicate-title',
      'duplicate-body',
      'near-duplicate',
      'broken-supersedes',
      'broken-superseded-by',
      'superseded-without-link',
      'unknown-module',
      'orphan-module',
      'unknown-dependency',
      'dependency-cycle',
    ]) {
      assert.ok(codes.has(expected), `audit should report ${expected}`)
    }
    assert.ok(report.summary.errors >= 2)
    assert.match(
      report.issues.find((issue) => issue.code === 'dependency-cycle').message,
      /cycle-a → cycle-b → cycle-a/,
    )
    assert.match(
      report.issues.find((issue) => issue.code === 'unknown-dependency').message,
      /cycle-b → ghost-dep/,
    )
    assert.match(
      report.issues.find((issue) => issue.code === 'orphan-module').message,
      /orphan/,
    )
    assert.equal(
      report.issues.some((issue) => issue.message.includes(validOldId) || issue.message.includes(validNewId)),
      false,
      'a complete supersedes/superseded_by pair must not be reported as broken',
    )
    assert.ok(report.issues.some((issue) => issue.message.includes(nearA) && issue.message.includes(nearB)))
    const rendered = app.tools.get('project_audit').output.render({}, report)[0].text
    assert.match(rendered, /Audit is report-only: no files were modified/)

    const repeat = await app.executeTool('project_audit', {})
    assert.deepEqual(
      repeat.issues.map((issue) => `${issue.code}:${issue.message}`),
      report.issues.map((issue) => `${issue.code}:${issue.message}`),
    )
    const doctor = await app.executeCommand('project', 'doctor')
    assert.equal(doctor.kind, 'success')
    assert.match(doctor.text, /dependency-cycle/)
    assert.match(doctor.text, /duplicate-title/)
    assert.deepEqual(await snapshot(project.dir), before, 'audit and doctor must not write or modify files')
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('project_review is disabled by default, archives with backups, restores, and can be driven by /project prune', async () => {
  const project = await makeProject()
  const baseConfig = {
    autoExport: false,
    autoRecall: false,
    usageTracking: false,
    auditNoteAgeDays: 30,
    reviewConfidenceThreshold: 0.4,
  }
  const disabled = await createHarness(project.dir, { ...baseConfig, reviewEnabled: false }, { sessionId: 'session-review' })
  let expired
  let low
  let kept
  let expiredFile
  let lowFile
  try {
    expired = await disabled.executeTool('project_remember', {
      type: 'decision',
      title: '过期归档探针',
      body: '用于验证过期归档与回滚。',
      module: 'none',
      expiresAt: '2020-01-02T00:00:00.000Z',
    })
    low = await disabled.executeTool('project_remember', {
      type: 'decision',
      title: '低置信归档探针',
      body: '用于验证低置信度归档。',
      module: 'none',
      confidence: 0.1,
    })
    kept = await disabled.executeTool('project_remember', {
      type: 'decision',
      title: '保留正常探针',
      body: '正常条目不应被默认规则归档。',
      module: 'none',
      confidence: 0.9,
    })
    expiredFile = join(project.dir, '.dsh', 'project', expired.path)
    lowFile = join(project.dir, '.dsh', 'project', low.path)
    await writeRawEntry(project, {
      id: 'not-20200101-000000-0f01',
      type: 'note',
      title: '陈旧笔记归档探针',
      body: '只有显式要求 stale-note 规则时才归档。',
      updated: '2020-01-01T00:00:00.000Z',
    })
    const expiredBefore = await readFile(expiredFile, 'utf8')
    const lowBefore = await readFile(lowFile, 'utf8')

    const report = await disabled.executeTool('project_review', {})
    assert.equal(report.action, 'report')
    assert.equal(report.applied, false)
    assert.equal(report.reviewEnabled, false)
    assert.deepEqual(report.candidates.map((item) => item.id).sort(), [expired.id, low.id].sort())
    assert.match(report.message, /Preview only; no files were modified/)
    assert.match(report.message, /disabled by default/)
    await assert.rejects(
      disabled.executeTool('project_review', { action: 'apply' }),
      /disabled by default/,
    )
    const blockedApply = await disabled.executeCommand('project', 'prune --apply')
    assert.equal(blockedApply.kind, 'error')
    assert.match(blockedApply.text, /disabled by default/)
    const preview = await disabled.executeCommand('project', 'prune')
    assert.equal(preview.kind, 'success')
    assert.match(preview.text, new RegExp(expired.id))
    assert.match(preview.text, /Preview only; no files were modified/)
    await assert.rejects(access(join(project.dir, '.dsh', 'project', 'reviews')))
    await disabled.executeTool('project_review', { action: 'report' })
    assert.equal(await readFile(expiredFile, 'utf8'), expiredBefore)
  } finally {
    disabled.dispose()
  }

  const enabled = await createHarness(project.dir, { ...baseConfig, reviewEnabled: true }, { sessionId: 'session-review' })
  try {
    const expiredBefore = await readFile(expiredFile, 'utf8')
    const lowBefore = await readFile(lowFile, 'utf8')
    const applied = await enabled.executeTool('project_review', { action: 'apply' })
    assert.equal(applied.applied, true)
    assert.match(applied.backupId, /^review-/)
    assert.deepEqual(applied.candidates.map((item) => item.id).sort(), [expired.id, low.id].sort())
    const manifest = JSON.parse(
      await readFile(join(project.dir, '.dsh', 'project', applied.manifestPath), 'utf8'),
    )
    assert.equal(manifest.entries.length, 2)
    await assert.rejects(access(expiredFile))
    await assert.rejects(access(lowFile))
    await access(join(project.dir, '.dsh', 'project', kept.path))
    let state = await enabled.apiJson('/dsh-project/api/state', { sessionId: 'session-review' })
    assert.deepEqual(
      state.body.entries.map((entry) => entry.id).sort(),
      ['not-20200101-000000-0f01', kept.id].sort(),
    )

    const restored = await enabled.executeTool('project_review', {
      action: 'restore',
      backupId: applied.backupId,
    })
    assert.equal(restored.restored.length, 2)
    assert.equal(await readFile(expiredFile, 'utf8'), expiredBefore)
    assert.equal(await readFile(lowFile, 'utf8'), lowBefore)
    state = await enabled.apiJson('/dsh-project/api/state', { sessionId: 'session-review' })
    assert.ok(state.body.entries.some((entry) => entry.id === expired.id))
    assert.ok(state.body.entries.some((entry) => entry.id === low.id))
    const manifestAfter = JSON.parse(
      await readFile(join(project.dir, '.dsh', 'project', applied.manifestPath), 'utf8'),
    )
    assert.equal(manifestAfter.restoreCount, 1)
    assert.ok(manifestAfter.restoredAt)

    const noteFile = join(project.dir, '.dsh', 'project', 'entries', 'note', 'not-20200101-000000-0f01.md')
    const prune = await enabled.executeCommand('project', 'prune --apply stale-note')
    assert.equal(prune.kind, 'success')
    assert.match(prune.text, /not-20200101-000000-0f01/)
    await assert.rejects(access(noteFile))
    const backupId = /Archived 1 entries into (review-[a-z0-9-]+)/.exec(prune.text)?.[1]
    assert.ok(backupId)
    const restoreCommand = await enabled.executeCommand('project', `restore ${backupId}`)
    assert.equal(restoreCommand.kind, 'success')
    assert.match(restoreCommand.text, /Restored: not-20200101-000000-0f01/)
    await access(noteFile)

    const readOnly = await createHarness(
      project.dir,
      { ...baseConfig, readOnly: true, reviewEnabled: true },
      { sessionId: 'session-review-readonly' },
    )
    try {
      await assert.rejects(
        readOnly.executeTool('project_review', { action: 'apply' }),
        /configured read-only/,
      )
      const report = await readOnly.executeTool('project_review', {})
      assert.equal(report.action, 'report')
    } finally {
      readOnly.dispose()
    }

    const child = enabled.addSession({
      id: 'session-review-child',
      cwd: project.dir,
      header: { origin: 'subagent', parentSession: 'session-review', delegationDepth: 1 },
    })
    await assert.rejects(
      enabled.executeTool('project_review', { action: 'apply' }, child.agent),
      /inherit read-only project memory/,
    )
    const childReport = await enabled.executeTool('project_review', {}, child.agent)
    assert.equal(childReport.action, 'report')
  } finally {
    enabled.dispose()
    await project.dispose()
  }
})
