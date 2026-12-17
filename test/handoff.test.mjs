import assert from 'node:assert/strict'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

let project
let first

before(async () => {
  project = await makeProject()
  first = await createHarness(project.dir, {}, { sessionId: 'session-first' })
  await first.executeTool('project_module', {
    action: 'update',
    id: 'alpha',
    title: 'Alpha',
    path: 'packages/alpha',
  })
  await first.executeTool('project_module', { action: 'bind', id: 'alpha' })
})

after(() => {
  first?.dispose()
  return project?.dispose()
})

test('manual handoff is written per session, mirrored per module, and drives its own resume', async () => {
  const result = await first.executeTool('project_handoff', {
    nextStep: '完成 alpha 的回归测试',
    injectResume: true,
  })
  assert.equal(result.path, 'handoff/sessions/session-first.md')
  assert.deepEqual(Object.keys(result).sort(), [
    'activeFiles',
    'generated',
    'nextStep',
    'openQuestions',
    'path',
    'reason',
  ])

  const sessionFile = join(project.dir, '.dsh', 'project', 'handoff', 'sessions', 'session-first.md')
  const moduleFile = join(project.dir, '.dsh', 'project', 'handoff', 'modules', 'alpha.md')
  const text = await readFile(sessionFile, 'utf8')
  assert.match(text, /^session: session-first$/m)
  assert.match(text, /^module: alpha$/m)
  assert.match(text, /完成 alpha 的回归测试/)
  assert.equal(await readFile(moduleFile, 'utf8'), text)

  await assert.rejects(access(join(project.dir, '.dsh', 'project', 'handoff', 'latest.md')))

  const state = await first.apiJson('/dsh-project/api/state', { sessionId: 'session-first' })
  assert.equal(state.status, 200)
  assert.equal(state.body.handoff.nextStep, '完成 alpha 的回归测试')

  const [decision] = await first.fire(
    'agent/pre-step',
    { agent: first.agent, step: 2, messages: [] },
    async () => ({ kind: 'ok', messages: [] }),
  )
  const resume = decision.messages.find((message) => message.source?.form === 'resume')
  assert.ok(resume)
  const resumeText = resume.content[0].text
  assert.match(resumeText, /完成 alpha 的回归测试/)
  assert.match(resumeText, /\.dsh\/project\/handoff\/sessions\/session-first\.md/)
})

test('another unbound session cannot claim this session handoff', async () => {
  const other = await createHarness(project.dir, {}, { sessionId: 'session-other' })
  try {
    const state = await other.apiJson('/dsh-project/api/state', { sessionId: 'session-other' })
    assert.equal(state.status, 200)
    assert.equal(state.body.handoff, null)
  } finally {
    other.dispose()
  }
})

test('a new session in the same module can see the module-scoped snapshot', async () => {
  const teammate = await createHarness(project.dir, {}, { sessionId: 'session-teammate' })
  try {
    await teammate.executeTool('project_module', { action: 'bind', id: 'alpha' })
    const state = await teammate.apiJson('/dsh-project/api/state', { sessionId: 'session-teammate' })
    assert.equal(state.status, 200)
    assert.equal(state.body.handoff.nextStep, '完成 alpha 的回归测试')
  } finally {
    teammate.dispose()
  }
})

test('legacy handoff/latest.md is ignored unless it belongs to the same session', async () => {
  const legacy = [
    '---',
    'generated: 2026-12-11T07:58:36.937Z',
    'session: session-legacy-owner',
    'reason: turns',
    'module: null',
    '---',
    '',
    '## 下一步',
    '这是其他会话的旧交接。',
    '',
    '## 活跃文件',
    '- unrelated/cve.ps1',
    '',
  ].join('\n')
  await writeFile(join(project.dir, '.dsh', 'project', 'handoff', 'latest.md'), legacy, 'utf8')

  const unrelated = await createHarness(project.dir, {}, { sessionId: 'session-unrelated' })
  try {
    const state = await unrelated.apiJson('/dsh-project/api/state', { sessionId: 'session-unrelated' })
    assert.equal(state.body.handoff, null)
  } finally {
    unrelated.dispose()
  }

  const owner = await createHarness(project.dir, {}, { sessionId: 'session-legacy-owner' })
  try {
    const state = await owner.apiJson('/dsh-project/api/state', { sessionId: 'session-legacy-owner' })
    assert.equal(state.body.handoff.nextStep, '这是其他会话的旧交接。')
  } finally {
    owner.dispose()
  }
})

test('compaction resume waits for the fresh per-session handoff', async () => {
  const app = await createHarness(project.dir, {}, { sessionId: 'session-compaction' })
  try {
    await app.fire('session/event', app.session, { type: 'compaction/end' })
    const [decision] = await app.fire(
      'agent/pre-step',
      { agent: app.agent, step: 2, messages: [] },
      async () => ({ kind: 'ok', messages: [] }),
    )
    const resume = decision.messages.find((message) => message.source?.form === 'resume')
    assert.ok(resume)
    assert.match(resume.content[0].text, /session-compaction\.md/)
    const text = await readFile(
      join(project.dir, '.dsh', 'project', 'handoff', 'sessions', 'session-compaction.md'),
      'utf8',
    )
    assert.match(text, /^reason: compaction$/m)
  } finally {
    app.dispose()
  }
})

test('the periodic handoff turn counter survives a plugin restart', async () => {
  const config = { autoExport: false, handoffEveryTurns: 2 }
  const beforeRestart = await createHarness(project.dir, config, { sessionId: 'session-persist' })
  try {
    await beforeRestart.executeTool('project_module', { action: 'bind', id: 'alpha' })
    await beforeRestart.fire('session/event', beforeRestart.session, { type: 'turn/end' })
    const countFile = join(
      project.dir,
      '.dsh',
      'project',
      'handoff',
      'sessions',
      'session-persist.turns.json',
    )
    assert.equal(JSON.parse(await readFile(countFile, 'utf8')).turnsSinceHandoff, 1)
  } finally {
    beforeRestart.dispose()
  }

  const afterRestart = await createHarness(project.dir, config, { sessionId: 'session-persist' })
  try {
    await afterRestart.fire('session/event', afterRestart.session, { type: 'turn/end' })
    const text = await readFile(
      join(project.dir, '.dsh', 'project', 'handoff', 'sessions', 'session-persist.md'),
      'utf8',
    )
    assert.match(text, /^reason: turns$/m)
    assert.match(text, /^module: alpha$/m)
  } finally {
    afterRestart.dispose()
  }
})
