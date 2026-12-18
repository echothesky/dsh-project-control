import assert from 'node:assert/strict'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

async function waitFor(check, timeoutMs = 4000, intervalMs = 50) {
  const started = Date.now()
  let lastError
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw lastError ?? new Error(`condition not met within ${timeoutMs}ms`)
}

test('direct edits under .dsh/project invalidate caches immediately and trigger auto export when enabled', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-watch-cache' },
  )
  try {
    const created = await app.executeTool('project_remember', {
      type: 'decision',
      title: '外部编辑前标题',
      body: '手动编辑前的正文。',
      module: 'none',
    })
    const file = join(project.dir, '.dsh', 'project', created.path)
    const first = await app.fire(
      'agent/pre-step',
      { agent: app.agent, step: 2, messages: [] },
      async () => ({ kind: 'ok', messages: [] }),
    )
    assert.ok(first[0].messages.some((message) => message.source?.form === 'brief'))
    const oldText = await readFile(file, 'utf8')
    await writeFile(file, oldText.replace('外部编辑前标题', '外部编辑新标题'), 'utf8')
    await new Promise((resolve) => setTimeout(resolve, 350))
    const second = await app.fire(
      'agent/pre-step',
      { agent: app.agent, step: 2, messages: [] },
      async () => ({ kind: 'ok', messages: [] }),
    )
    const update = second[0].messages.find((message) => message.source?.form === 'brief-update')
    assert.ok(update, 'watcher-invalidated brief cache should deliver an immediate brief-update')
    assert.match(update.content[0].text, /外部编辑新标题/)
    await assert.rejects(access(join(project.dir, '.dsh', 'skills')), 'autoExport false stays disabled')
  } finally {
    app.dispose()
    await project.dispose()
  }

  const exportProject = await makeProject()
  const exportApp = await createHarness(
    exportProject.dir,
    { autoExport: true, autoExportDelayMs: 180, autoRecall: false, usageTracking: false },
    { sessionId: 'session-watch-export' },
  )
  try {
    // Any normal project entry point starts the watcher.
    const status = await exportApp.executeCommand('project', '')
    assert.equal(status.kind, 'success')
    await new Promise((resolve) => setTimeout(resolve, 100))
    const contractId = 'ctr-20261218-000000-f00d'
    const dir = join(exportProject.dir, '.dsh', 'project', 'entries', 'contract')
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, `${contractId}.md`),
      [
        '---',
        `id: ${contractId}`,
        'type: contract',
        'title: 外部编辑触发自动导出契约',
        'status: active',
        'tags: [external]',
        'created: 2026-12-18T00:00:00.000Z',
        'updated: 2026-12-18T00:00:00.000Z',
        'supersedes: []',
        'superseded_by: null',
        'scope: []',
        'module: null',
        '---',
        '',
        '通过直接写文件模拟人工编辑。',
        '',
      ].join('\n'),
      'utf8',
    )
    const skillFile = join(exportProject.dir, '.dsh', 'skills', 'project-contracts', 'SKILL.md')
    const text = await waitFor(async () => {
      const value = await readFile(skillFile, 'utf8')
      return value.includes('外部编辑触发自动导出契约') ? value : null
    })
    assert.match(text, /外部编辑触发自动导出契约/)
    assert.match(text, new RegExp(contractId))
  } finally {
    exportApp.dispose()
    await exportProject.dispose()
  }
})
