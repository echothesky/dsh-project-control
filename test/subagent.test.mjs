import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

function humanMessage(text) {
  return { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

async function preStep(app, agent, text) {
  const message = humanMessage(text)
  const [decision] = await app.fire(
    'agent/pre-step',
    { agent, step: 2, messages: [message] },
    async () => ({ kind: 'ok', messages: [message] }),
  )
  return decision
}

async function snapshot(root) {
  const rows = []
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = relative(root, full).split('\\').join('/')
      if (entry.isDirectory()) {
        rows.push(`dir:${rel}`)
        await walk(full)
      } else if (entry.isFile()) {
        rows.push(`file:${rel}:${createHash('sha256').update(await readFile(full)).digest('hex')}`)
      }
    }
  }
  await walk(root)
  return rows.sort()
}

async function seedAlpha(projectDir, app) {
  await app.executeTool('project_module', {
    action: 'update',
    id: 'alpha',
    title: 'Alpha 模块',
    path: 'packages/alpha',
    goal: 'Alpha 子会话继承目标',
    nextStep: 'Alpha 子会话继承下一步',
  })
  await app.executeTool('project_module', { action: 'bind', id: 'alpha' })
  return app.executeTool('project_remember', {
    type: 'constraint',
    title: 'Alpha 继承约束',
    body: '子代理必须知道这条模块约束。',
    module: 'alpha',
    scope: ['packages/alpha'],
  })
}

test('subagents inherit the parent module brief with a smaller budget and safe fallback for non-subagent children', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, subagentBriefChars: 200 },
    { sessionId: 'session-parent' },
  )
  try {
    await seedAlpha(project.dir, app)
    const child = app.addSession({
      id: 'session-child',
      cwd: project.dir,
      header: { origin: 'subagent', parentSession: 'session-parent', delegationDepth: 1 },
    })

    const decision = await preStep(app, child.agent, '请处理这个子任务')
    const inherited = decision.messages.filter((message) => message.source?.form === 'inherited')
    assert.equal(inherited.length, 1)
    const text = inherited[0].content[0].text
    assert.match(text, /子会话只读项目简报/)
    assert.match(text, /不要写入项目记忆/)
    assert.match(text, /模块：alpha/)
    assert.equal(decision.messages.some((message) => message.source?.form === 'brief'), false)

    const match = /^<system-reminder[^>]*>\n[^\n]*\n\n([\s\S]*)\n<\/system-reminder>$/.exec(text)
    assert.ok(match)
    assert.ok(match[1].length <= 200)

    // A side-conversation child without origin=subagent keeps the existing skip.
    const side = app.addSession({
      id: 'session-side',
      cwd: project.dir,
      header: { origin: 'side', parentSession: 'session-parent' },
    })
    const sideDecision = await preStep(app, side.agent, '侧会话')
    assert.equal(
      sideDecision.messages.some((message) => message.source?.kind === 'dsh-project'),
      false,
    )
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('a subagent whose parent is no longer live still inherits the persisted explicit binding', async () => {
  const project = await makeProject()
  const parentApp = await createHarness(project.dir, { autoExport: false }, { sessionId: 'session-parent' })
  let constraint
  try {
    constraint = await seedAlpha(project.dir, parentApp)
  } finally {
    parentApp.dispose()
  }

  const childApp = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: true },
    {
      sessionId: 'session-child-persisted',
      header: { origin: 'subagent', parentSession: 'session-parent', delegationDepth: 1 },
    },
  )
  try {
    const decision = await preStep(childApp, childApp.agent, '请核对 Alpha 继承约束的细节')
    assert.equal(decision.messages.filter((message) => message.source?.form === 'inherited').length, 1)
    const inheritedText = decision.messages.find((message) => message.source?.form === 'inherited').content[0].text
    assert.match(inheritedText, /模块：alpha/)
    assert.match(inheritedText, /Alpha 继承约束/)
    assert.ok(constraint.id.length > 0)

    // Automatic recall also sees the inherited module binding.
    const recall = decision.messages.find((message) => message.source?.form === 'auto-recall')
    assert.ok(recall)
    assert.ok(recall.content[0].text.includes('Alpha 继承约束'))
  } finally {
    childApp.dispose()
    await project.dispose()
  }
})

test('subagent/team sessions are read-only for every tool and command, while reads and dryRun still work', async () => {
  const project = await makeProject()
  const app = await createHarness(project.dir, { autoExport: false, autoRecall: false }, { sessionId: 'session-parent' })
  try {
    const constraint = await seedAlpha(project.dir, app)
    const child = app.addSession({
      id: 'session-readonly-child',
      cwd: project.dir,
      header: { origin: 'subagent', parentSession: 'session-parent', delegationDepth: 1 },
    })
    const baseline = await snapshot(join(project.dir, '.dsh'))

    const blockedTools = [
      ['project_remember', { type: 'decision', title: '子代理不能写', body: 'x', module: 'none' }],
      ['project_handoff', { nextStep: '子代理不能写交接' }],
      ['project_module', { action: 'update', id: 'beta', title: 'Beta' }],
      ['project_module', { action: 'bind', id: 'alpha' }],
      ['project_module', { action: 'open', id: 'alpha' }],
      ['project_export', { target: 'all' }],
    ]
    for (const [name, args] of blockedTools) {
      await assert.rejects(
        app.executeTool(name, args, child.agent),
        /read-only/,
        `${name} must be read-only for a subagent`,
      )
    }

    for (const [name, rawInput] of [
      ['project', 'export all'],
      ['handoff', '子代理不能写'],
      ['module', 'use alpha'],
      ['module', 'use none'],
      ['module', 'open alpha'],
    ]) {
      const result = await app.executeCommand(name, rawInput, child.agent)
      assert.equal(result.kind, 'error', `/${name} ${rawInput} must fail for a subagent`)
      assert.match(result.text, /read-only/)
    }

    const recall = await app.executeTool('project_recall', { query: 'Alpha 继承约束', module: '*' }, child.agent)
    assert.equal(recall.total, 1)
    assert.equal(recall.hits[0].id, constraint.id)
    assert.equal((await app.executeTool('project_module', { action: 'list' }, child.agent)).modules.length, 1)
    assert.equal((await app.executeCommand('project', '', child.agent)).kind, 'success')
    assert.equal((await app.executeCommand('module', 'list', child.agent)).kind, 'success')
    const dryRun = await app.executeTool('project_export', { target: 'all', dryRun: true }, child.agent)
    assert.match(dryRun.hint, /Dry run only/)

    for (let index = 0; index < 3; index += 1) {
      await app.fire('session/event', child.session, { type: 'turn/end' })
    }
    await app.fire('session/event', child.session, { type: 'compaction/end' })
    assert.deepEqual(await snapshot(join(project.dir, '.dsh')), baseline)
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('after compaction the subagent gets its inherited brief again, while normal brief and update are deduplicated', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false },
    { sessionId: 'session-parent' },
  )
  try {
    await seedAlpha(project.dir, app)
    const child = app.addSession({
      id: 'session-child-compact',
      cwd: project.dir,
      header: { origin: 'subagent', parentSession: 'session-parent', delegationDepth: 1 },
    })

    const first = await preStep(app, child.agent, '开始子任务')
    const inherited = first.messages.find((message) => message.source?.form === 'inherited')
    assert.ok(inherited)

    child.session.messages.push(inherited)
    const second = await preStep(app, child.agent, '继续子任务')
    assert.equal(second.messages.some((message) => message.source?.form?.startsWith('inherited')), false)

    // Simulate compaction removing the visible inherited brief, then re-inject.
    child.session.messages.length = 0
    await app.fire('session/event', child.session, { type: 'compaction/end' })
    const restored = await preStep(app, child.agent, '压缩后继续')
    assert.equal(restored.messages.filter((message) => message.source?.form === 'inherited').length, 1)

    // A real brief change becomes inherited-update, still read-only.
    child.session.messages.push(...restored.messages)
    await app.executeTool('project_module', {
      action: 'update',
      id: 'alpha',
      title: 'Alpha 模块',
      path: 'packages/alpha',
      goal: 'Alpha 子会话继承目标',
      nextStep: '更新后的下一步',
    })
    const updated = await preStep(app, child.agent, '继续')
    assert.ok(updated.messages.some((message) => message.source?.form === 'inherited-update'))
  } finally {
    app.dispose()
    await project.dispose()
  }
})
