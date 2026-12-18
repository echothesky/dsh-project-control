import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

function humanMessage(text) {
  return { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

function addReadActivity(app, relativePath) {
  app.session.messages.push({
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        name: 'read',
        arguments: JSON.stringify({ file_path: relativePath }),
      },
    ],
  })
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

test('automatic recall injects relevant active memory once and ignores rejected or unrelated entries', async () => {
  const project = await makeProject()
  const app = await createHarness(project.dir, { autoExport: false }, { sessionId: 'session-auto' })
  try {
    await app.executeTool('project_module', {
      action: 'update',
      id: 'alpha',
      title: 'Alpha',
      path: 'packages/alpha',
    })
    await app.executeTool('project_module', { action: 'bind', id: 'alpha' })

    const weather = await app.executeTool('project_remember', {
      type: 'decision',
      title: '和风天气服务配置',
      body: '和风天气 API key 与服务配置说明。',
      tags: ['weather'],
    })
    const rejected = await app.executeTool('project_remember', {
      type: 'decision',
      title: '和风天气服务配置旧版',
      body: '已否决的旧版天气配置。',
      tags: ['weather'],
      status: 'rejected',
    })
    const unrelated = await app.executeTool('project_remember', {
      type: 'decision',
      title: '数据库迁移注意事项',
      body: '数据库 schema 与备份。',
    })

    const prompt = '请继续帮我检查一下和风天气服务的配置'
    const decision = await runPreStep(app, prompt)
    const recalls = autoRecallMessages(decision)
    assert.equal(recalls.length, 1)
    const recall = recalls[0]
    assert.equal(recall.source.kind, 'dsh-project')
    assert.match(recall.content[0].text, /^<system-reminder data-dsh-project="auto-recall"/)
    assert.match(recall.content[0].text, /和风天气服务配置/)
    assert.ok(recall.content[0].text.includes(weather.id))
    assert.ok(!recall.content[0].text.includes(rejected.id))
    assert.ok(!recall.content[0].text.includes(unrelated.id))

    // The normal brief is separate from automatic recall and remains intact.
    assert.ok(decision.messages.some((message) => message.source?.form === 'brief'))

    // Once this recall message is visible in session history, the same prompt
    // does not inject it again.
    app.session.messages.push(recall)
    const second = await runPreStep(app, prompt)
    assert.equal(autoRecallMessages(second).length, 0)

    // If compaction removes the recall from visible history, it can be restored.
    app.session.messages.length = 0
    const restored = await runPreStep(app, prompt)
    assert.equal(autoRecallMessages(restored).length, 1)
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('scope matches active files, bound module ids, and respects module visibility', async () => {
  const project = await makeProject()
  const app = await createHarness(project.dir, { autoExport: false }, { sessionId: 'session-scope' })
  try {
    for (const [id, path] of [['alpha', 'packages/alpha'], ['beta', 'packages/beta']]) {
      await app.executeTool('project_module', { action: 'update', id, title: id, path })
    }
    await app.executeTool('project_module', { action: 'bind', id: 'alpha' })

    const betaScoped = await app.executeTool('project_remember', {
      type: 'decision',
      title: '路径定向规则',
      body: 'beta cache relocation note.',
      module: 'beta',
      scope: ['packages/beta/cache'],
    })
    const moduleScoped = await app.executeTool('project_remember', {
      type: 'decision',
      title: '模块级别规则',
      body: 'alpha module binding marker.',
      module: 'alpha',
      scope: ['alpha'],
    })
    const ordinary = await app.executeTool('project_remember', {
      type: 'decision',
      title: '无关普通记忆',
      body: 'nothing relevant.',
      module: 'alpha',
    })

    addReadActivity(app, 'packages/beta/cache/store.js')
    const decision = await runPreStep(app, '请检查这个文件')
    const recall = autoRecallMessages(decision)[0]
    assert.ok(recall, 'scope-targeted entries should be recalled without textual overlap')
    const text = recall.content[0].text
    assert.ok(text.includes(betaScoped.id), 'active file under a scope prefix should match even from another module')
    assert.ok(text.includes(moduleScoped.id), 'scope equal to the bound module id should match')
    assert.ok(!text.includes(ordinary.id))
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('scope boosts manual recall ranking but never makes a non-matching query a hit', async () => {
  const project = await makeProject()
  const app = await createHarness(project.dir, { autoExport: false }, { sessionId: 'session-rank' })
  try {
    await app.executeTool('project_module', {
      action: 'update',
      id: 'alpha',
      title: 'Alpha',
      path: 'packages/alpha',
    })
    await app.executeTool('project_module', { action: 'bind', id: 'alpha' })

    const scoped = await app.executeTool('project_remember', {
      type: 'decision',
      title: '缓存策略路径限定',
      body: 'caching rules for alpha cache.',
      scope: ['packages/alpha/cache'],
    })
    const unscoped = await app.executeTool('project_remember', {
      type: 'decision',
      title: '缓存策略通用说明',
      body: 'caching rules for everything.',
    })

    const before = await app.executeTool('project_recall', { query: '缓存策略' })
    assert.equal(before.hits[0].id, unscoped.id)

    addReadActivity(app, 'packages/alpha/cache/store.js')
    const after = await app.executeTool('project_recall', { query: '缓存策略' })
    assert.equal(after.hits[0].id, scoped.id)
    assert.equal(after.total, 2)

    const noMatch = await app.executeTool('project_recall', { query: '完全不存在的关键词xyzzy' })
    assert.equal(noMatch.total, 0)
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('automatic recall can be disabled and stays within its configured hit and character budgets', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecallMaxHits: 1, autoRecallChars: 180 },
    { sessionId: 'session-budget' },
  )
  const off = await createHarness(project.dir, { autoExport: false, autoRecall: false }, { sessionId: 'session-off' })
  try {
    for (const title of ['预算测试规则甲', '预算测试规则乙']) {
      await app.executeTool('project_remember', {
        type: 'decision',
        title,
        body: '用于检查自动召回预算。',
        module: 'none',
      })
    }
    const decision = await runPreStep(app, '请继续预算测试规则甲')
    const recalls = autoRecallMessages(decision)
    assert.equal(recalls.length, 1)
    assert.ok(recalls[0].content[0].text.includes('预算测试规则甲'))
    assert.ok(!recalls[0].content[0].text.includes('预算测试规则乙'))
    assert.ok(recalls[0].content[0].text.length <= 260)

    const disabled = await runPreStep(off, '请继续预算测试规则')
    assert.equal(autoRecallMessages(disabled).length, 0)
  } finally {
    off.dispose()
    app.dispose()
    await project.dispose()
  }
})
