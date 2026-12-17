import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

let project
let app

before(async () => {
  project = await makeProject()
  app = await createHarness(project.dir)

  for (const [id, title] of [['alpha', '甲模块'], ['beta', '乙模块']]) {
    await app.executeTool('project_module', {
      action: 'update',
      id,
      title,
      path: `packages/${id}`,
      goal: `${title}目标`,
      nextStep: `${title}下一步`,
    })
  }

  await app.executeTool('project_module', { action: 'bind', id: 'alpha' })
  await app.executeTool('project_remember', {
    type: 'decision',
    title: '甲模块隔离标记',
    body: '只在甲模块内可见。',
  })

  await app.executeTool('project_module', { action: 'bind', id: 'beta' })
  await app.executeTool('project_remember', {
    type: 'decision',
    title: '乙模块隔离标记',
    body: '只在乙模块内可见。',
  })

  await app.executeTool('project_module', { action: 'bind', id: 'none' })
})

after(async () => {
  app?.dispose()
  await project?.dispose()
})

test('unbound recall sees project-level entries only; "*" is an explicit cross-module request', async () => {
  const unbound = await app.executeTool('project_recall', { query: '隔离标记' })
  assert.equal(unbound.total, 0)
  assert.match(unbound.hint, /pass module: "\*" to search module-owned entries/)

  const allModules = await app.executeTool('project_recall', { query: '隔离标记', module: '*' })
  assert.equal(allModules.total, 2)

  await app.executeTool('project_module', { action: 'bind', id: 'alpha' })
  const alpha = await app.executeTool('project_recall', { query: '隔离标记' })
  assert.equal(alpha.total, 1)
  assert.equal(alpha.hits[0].title, '甲模块隔离标记')

  await app.executeTool('project_module', { action: 'bind', id: 'none' })
})

test('the unbound brief shows the module map but not module-owned decisions', async () => {
  const next = async () => ({ kind: 'ok', messages: [] })
  const [decision] = await app.fire(
    'agent/pre-step',
    { agent: app.agent, step: 2, messages: [] },
    next,
  )
  const text = decision.messages[0].content[0].text
  assert.match(text, /模块地图：alpha/)
  assert.match(text, /beta/)
  assert.doesNotMatch(text, /甲模块隔离标记/)
  assert.doesNotMatch(text, /乙模块隔离标记/)
})
