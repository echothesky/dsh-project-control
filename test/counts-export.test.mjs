import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

let project
let app

before(async () => {
  project = await makeProject()
  app = await createHarness(project.dir, { autoExport: false })

  const old = await app.executeTool('project_remember', {
    type: 'constraint',
    title: '已经过期的约束',
    body: '被后续决策替代。',
    module: 'none',
  })
  await app.executeTool('project_remember', {
    type: 'decision',
    title: '当前生效的决策',
    body: '替代旧约束。',
    supersedes: [old.id],
    module: 'none',
  })
  await app.executeTool('project_remember', {
    type: 'decision',
    title: '被否决的方案',
    body: '不再采用。',
    status: 'rejected',
    module: 'none',
  })
  await app.executeTool('project_remember', {
    type: 'note',
    title: '一条验证笔记',
    body: '记录验证结果。',
    module: 'none',
  })
  await app.executeTool('project_remember', {
    type: 'contract',
    title: '当前接口契约',
    body: '当前生效。',
    status: 'active',
    module: 'none',
  })
  await app.executeTool('project_remember', {
    type: 'glossary',
    title: '术语定义',
    body: '解释一个缩写。',
    module: 'none',
  })
  await app.executeTool('project_remember', {
    type: 'question',
    title: '待确认的问题',
    body: '需要进一步确认。',
    module: 'none',
  })
})

after(async () => {
  app?.dispose()
  await project?.dispose()
})

test('counts distinguish total, active and inactive and cover every entry type', async () => {
  const state = await app.apiJson('/dsh-project/api/state', { sessionId: 'session-test' })
  assert.equal(state.status, 200)
  assert.deepEqual(state.body.counts, {
    total: 7,
    activeTotal: 5,
    inactiveTotal: 2,
    decision: 1,
    constraint: 0,
    glossary: 1,
    question: 1,
    contract: 1,
    note: 1,
  })

  const [decision] = await app.fire(
    'agent/pre-step',
    { agent: app.agent, step: 2, messages: [] },
    async () => ({ kind: 'ok', messages: [] }),
  )
  const brief = decision.messages[0].content[0].text
  assert.match(brief, /索引：共 7 条（活跃 5 \/ 非活跃 2）/)
  assert.match(brief, /活跃分类：决策 1 \/ 约束 0 \/ 术语 1 \/ 问题 1 \/ 契约 1 \/ 笔记 1/)
})

test('the exported project-memory skill uses the same complete accounting', async () => {
  await app.executeTool('project_export', { target: 'project' })
  const skill = await readFile(
    join(project.dir, '.dsh', 'skills', 'project-memory', 'SKILL.md'),
    'utf8',
  )
  assert.match(skill, /条目：共 7（活跃 5 \/ 非活跃 2）/)
  assert.match(skill, /决策 1 \/ 约束 0 \/ 术语 1 \/ 问题 1 \/ 契约 1 \/ 笔记 1/)
})

test('dryRun does not write files and its rendered message says so', async () => {
  const local = await makeProject()
  const dry = await createHarness(local.dir, { autoExport: false })
  try {
    await dry.executeTool('project_remember', {
      type: 'decision',
      title: 'A decision',
      body: 'Body.',
      module: 'none',
    })
    const result = await dry.executeTool('project_export', { target: 'all', dryRun: true })
    assert.equal(result.written.length, 2)
    assert.match(result.hint, /Dry run only: no files were written/)
    await assert.rejects(access(join(local.dir, '.dsh', 'skills')))

    const rendered = dry.tools.get('project_export').output.render(
      { target: 'all', dryRun: true },
      result,
    )
    assert.match(rendered[0].text, /^Dry run — would export 2 skill\(s\)/)
    assert.doesNotMatch(rendered[0].text, /^Exported /)
  } finally {
    dry.dispose()
    await local.dispose()
  }
})

test('module update and explicit binding refresh the human-readable brief mirror', async () => {
  const local = await makeProject()
  const mirrorApp = await createHarness(local.dir, { autoExport: false })
  const mirrorFile = join(local.dir, '.dsh', 'project', 'brief.md')
  try {
    await mirrorApp.executeTool('project_module', {
      action: 'update',
      id: 'alpha',
      title: 'Alpha',
      path: 'packages/alpha',
      goal: 'Alpha goal',
      nextStep: 'Alpha next',
    })
    const unboundMirror = await readFile(mirrorFile, 'utf8')
    assert.match(unboundMirror, /模块地图：alpha/)

    await mirrorApp.executeTool('project_module', { action: 'bind', id: 'alpha' })
    const boundMirror = await readFile(mirrorFile, 'utf8')
    assert.match(boundMirror, /模块：alpha（Alpha）/)
    assert.match(boundMirror, /下一步：Alpha next/)
  } finally {
    mirrorApp.dispose()
    await local.dispose()
  }
})
