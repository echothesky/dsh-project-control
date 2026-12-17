import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

async function snapshot(root) {
  const rows = []
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const rel = relative(root, full).split('\\').join('/')
      if (entry.isDirectory()) {
        rows.push(`dir:${rel}`)
        await walk(full)
      } else if (entry.isFile()) {
        const digest = createHash('sha256').update(await readFile(full)).digest('hex')
        rows.push(`file:${rel}:${digest}`)
      }
    }
  }
  await walk(root)
  return rows.sort()
}

test('readOnly blocks every tool/command write path while reads and dryRun remain usable', async () => {
  const project = await makeProject()
  const baseline = await createHarness(project.dir, { autoExport: false })
  try {
    await baseline.executeTool('project_remember', {
      type: 'decision',
      title: '只读测试现有条目',
      body: '用于验证只读模式下仍能检索。',
      module: 'none',
    })
    await baseline.executeTool('project_module', {
      action: 'update',
      id: 'alpha',
      title: 'Alpha',
      path: 'packages/alpha',
      goal: 'Alpha goal',
      nextStep: 'Alpha next',
    })
    await baseline.executeTool('project_export', { target: 'all' })
  } finally {
    baseline.dispose()
  }

  const before = await snapshot(project.dir)
  const readOnly = await createHarness(
    project.dir,
    { readOnly: true, autoExport: false, handoffEveryTurns: 1 },
    { sessionId: 'session-readonly' },
  )
  try {
    const blockedTools = [
      ['project_remember', { type: 'decision', title: '不应写入', body: 'x' }],
      ['project_handoff', { nextStep: '不应写入', injectResume: true }],
      ['project_module', { action: 'update', id: 'beta', title: 'Beta' }],
      ['project_module', { action: 'bind', id: 'alpha' }],
      ['project_module', { action: 'open', id: 'alpha' }],
      ['project_export', { target: 'all' }],
    ]
    for (const [name, args] of blockedTools) {
      await assert.rejects(
        readOnly.executeTool(name, args),
        /read-only/,
        `${name} ${JSON.stringify(args)} must be rejected in readOnly mode`,
      )
    }

    const blockedCommands = [
      ['project', 'export all'],
      ['handoff', '不应写入'],
      ['module', 'use alpha'],
      ['module', 'use none'],
      ['module', 'open alpha'],
    ]
    for (const [name, rawInput] of blockedCommands) {
      const result = await readOnly.executeCommand(name, rawInput)
      assert.equal(result.kind, 'error', `/${name} ${rawInput} must be rejected`)
      assert.match(result.text, /read-only/)
    }

    // Read paths and dryRun still work.
    const recalled = await readOnly.executeTool('project_recall', {
      query: '只读测试',
      module: '*',
    })
    assert.equal(recalled.total, 1)
    const modules = await readOnly.executeTool('project_module', { action: 'list' })
    assert.equal(modules.modules.length, 1)
    assert.equal((await readOnly.executeCommand('project', '')).kind, 'success')
    assert.equal((await readOnly.executeCommand('module', 'list')).kind, 'success')
    const dryRun = await readOnly.executeTool('project_export', { target: 'all', dryRun: true })
    assert.match(dryRun.hint, /Dry run only/)

    // Automatic hooks must not persist counters or handoffs in readOnly mode.
    for (let index = 0; index < 3; index += 1) {
      await readOnly.fire('session/event', readOnly.session, { type: 'turn/end' })
    }
    await readOnly.fire('session/event', readOnly.session, { type: 'compaction/end' })
    const [decision] = await readOnly.fire(
      'agent/pre-step',
      { agent: readOnly.agent, step: 2, messages: [] },
      async () => ({ kind: 'ok', messages: [] }),
    )
    assert.ok(decision.messages.some((message) => message.source?.form === 'resume'))
  } finally {
    readOnly.dispose()
  }

  assert.deepEqual(await snapshot(project.dir), before)
  await project.dispose()
})
