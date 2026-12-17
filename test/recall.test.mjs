import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

let project
let app
let oldConstraintId

before(async () => {
  project = await makeProject()
  app = await createHarness(project.dir)

  const old = await app.executeTool('project_remember', {
    type: 'constraint',
    title: '旧约束：游戏本体需要从旧包中补齐',
    body: '这是后来被替代的历史约束。',
    tags: ['legacy'],
    module: 'none',
  })
  oldConstraintId = old.id

  await app.executeTool('project_remember', {
    type: 'decision',
    title: '改用离线游戏数据恢复运行',
    body: '新决策替代了旧的缺失数据约束。',
    tags: ['migration'],
    supersedes: [oldConstraintId],
    module: 'none',
  })

  await app.executeTool('project_remember', {
    type: 'decision',
    title: '模拟器必须关闭 CheckJNI',
    body: '否则游戏子进程在 procInit 阶段崩溃。',
    tags: ['emulator', 'jni'],
    module: 'none',
  })

  await app.executeTool('project_remember', {
    type: 'note',
    title: '天气出行原型交付记录',
    body: '这是与检索关键词无关的另一条活跃记忆。',
    tags: [],
    module: 'none',
  })

  await app.executeTool('project_remember', {
    type: 'note',
    title: '前端脚本入口记录',
    body: '入口是打包后的 bundle.mjs，不包含业务数据。',
    tags: [],
    module: 'none',
  })
})

after(async () => {
  app?.dispose()
  await project?.dispose()
})

test('a query with no token match returns no hits', async () => {
  const result = await app.executeTool('project_recall', {
    query: '完全不存在的关键词xyzzy',
    module: '*',
  })
  assert.equal(result.total, 0)
  assert.deepEqual(result.hits, [])
  assert.match(result.hint, /No match/)
})

test('active status and freshness do not turn unrelated entries into hits', async () => {
  const result = await app.executeTool('project_recall', {
    query: '天气',
    module: '*',
  })
  assert.equal(result.total, 1)
  assert.equal(result.hits.length, 1)
  assert.match(result.hits[0].title, /天气/)
})

test('short ASCII fragments do not make a multi-word query match unrelated identifiers', async () => {
  const result = await app.executeTool('project_recall', {
    query: '不含游戏本体 JS',
    module: '*',
  })
  // The only active occurrence of "js" is inside the filename bundle.mjs.
  // The meaningful Chinese fragment does not match any active entry.
  assert.equal(result.total, 0)
  assert.deepEqual(result.hits, [])
})

test('recall defaults to active entries and exposes archived history explicitly', async () => {
  const activeOnly = await app.executeTool('project_recall', {
    query: '旧约束',
    module: '*',
  })
  assert.equal(activeOnly.total, 0)

  const superseded = await app.executeTool('project_recall', {
    query: '旧约束',
    module: '*',
    status: 'superseded',
  })
  assert.equal(superseded.total, 1)
  assert.equal(superseded.hits[0].status, 'superseded')

  const anyStatus = await app.executeTool('project_recall', {
    module: '*',
    status: 'any',
  })
  assert.equal(anyStatus.total, 5)
  assert.ok(anyStatus.hits.some((hit) => hit.status === 'superseded'))

  const defaultAll = await app.executeTool('project_recall', { module: '*' })
  assert.equal(defaultAll.total, 4)
  assert.ok(defaultAll.hits.every((hit) => hit.status === 'active'))
})
