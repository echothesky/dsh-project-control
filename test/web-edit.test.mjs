import assert from 'node:assert/strict'
import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

function lines(diff, type) {
  return diff.filter((row) => row.type === type).map((row) => row.text)
}

test('mutate API validates transport, creates/updates entry fields, previews diffs, and re-exports skills', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-web-edit' },
  )
  try {
    await app.executeTool('project_module', { action: 'update', id: 'alpha', title: 'Alpha', path: 'packages/alpha' })

    const wrongMethod = await app.apiJson('/dsh-project/api/mutate', {}, { method: 'GET' })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.body.ok, false)
    const wrongType = await app.apiJson(
      '/dsh-project/api/mutate',
      {},
      { method: 'POST', headers: { 'x-dsh-project-api': 'mutate', 'content-type': 'text/plain' }, body: '{}' },
    )
    assert.equal(wrongType.status, 415)
    const missingHeader = await app.apiJson(
      '/dsh-project/api/mutate',
      {},
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: { sessionId: 'session-web-edit', action: 'create', entry: { title: 'x' } },
      },
    )
    assert.equal(missingHeader.status, 403)
    const unknownSession = await app.apiMutate({ action: 'create', entry: { title: 'x' } }, 'session-missing')
    assert.equal(unknownSession.status, 404)
    const unknownAction = await app.apiMutate({ action: 'drop-everything' })
    assert.equal(unknownAction.status, 400)

    const previewCreate = await app.apiMutate({
      action: 'preview',
      entry: { type: 'decision', title: '预览新增决策', body: '预览正文', module: 'alpha', tags: ['preview'], scope: ['packages/alpha'] },
    })
    assert.equal(previewCreate.status, 200)
    assert.equal(previewCreate.body.applied, false)
    assert.equal(previewCreate.body.mode, 'create')
    assert.ok(previewCreate.body.summary.added > 0)
    assert.ok(lines(previewCreate.body.diff, 'add').some((line) => line.includes('title: 预览新增决策')))
    assert.equal((await app.apiJson('/dsh-project/api/state', { sessionId: 'session-web-edit' })).body.counts.total, 0)

    const created = await app.apiMutate({
      action: 'create',
      entry: {
        type: 'decision',
        title: 'Web 新增决策',
        body: 'Web 面板直接写入的正文。',
        module: 'alpha',
        tags: ['web', 'edit'],
        scope: ['packages/alpha'],
        confidence: 0.7,
      },
    })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const id = created.body.id
    assert.equal(created.body.applied, true)
    assert.equal(created.body.entry.module, 'alpha')
    assert.ok(lines(created.body.diff, 'add').some((line) => line.includes('title: Web 新增决策')))
    let state = (await app.apiJson('/dsh-project/api/state', { sessionId: 'session-web-edit' })).body
    let item = state.entries.find((entry) => entry.id === id)
    assert.equal(item.module, 'alpha')
    assert.deepEqual(item.scope, ['packages/alpha'])
    assert.equal(item.confidence, 0.7)
    const entryFile = join(project.dir, '.dsh', 'project', item.path)

    const future = new Date(Date.now() + 7 * 86400000).toISOString()
    const previewUpdate = await app.apiMutate({
      action: 'preview',
      id,
      entry: { title: 'Web 更新后的决策', body: '修改后的正文。', tags: ['web', 'updated'], confidence: 0.9, reviewAfter: future, expiresAt: future },
    })
    assert.equal(previewUpdate.status, 200)
    assert.equal(previewUpdate.body.mode, 'update')
    assert.ok(lines(previewUpdate.body.diff, 'del').some((line) => line.includes('title: Web 新增决策')))
    assert.ok(lines(previewUpdate.body.diff, 'add').some((line) => line.includes('title: Web 更新后的决策')))
    assert.match(await readFile(entryFile, 'utf8'), /title: Web 新增决策/, 'preview must not modify the entry')

    const updated = await app.apiMutate({
      action: 'update',
      id,
      entry: { title: 'Web 更新后的决策', body: '修改后的正文。', tags: ['web', 'updated'], confidence: 0.9, reviewAfter: future, expiresAt: future },
    })
    assert.equal(updated.status, 200, JSON.stringify(updated.body))
    assert.equal(updated.body.applied, true)
    assert.equal(updated.body.id, id)
    const updatedText = await readFile(entryFile, 'utf8')
    assert.match(updatedText, /title: Web 更新后的决策/)
    assert.match(updatedText, /tags: \[web, updated\]/)
    assert.match(updatedText, /confidence: 0.9/)
    assert.match(updatedText, new RegExp(`reviewAfter: ${future}`))
    state = (await app.apiJson('/dsh-project/api/state', { sessionId: 'session-web-edit' })).body
    item = state.entries.find((entry) => entry.id === id)
    assert.equal(item.title, 'Web 更新后的决策')
    assert.deepEqual(item.tags, ['web', 'updated'])
    assert.equal(item.expiresAt, future)

    const badModule = await app.apiMutate({ action: 'update', id, entry: { module: 'ghost' } })
    assert.equal(badModule.status, 400)
    assert.match(badModule.body.error, /unknown module "ghost"/)
    const emptyTitle = await app.apiMutate({ action: 'update', id, entry: { title: '   ' } })
    assert.equal(emptyTitle.status, 400)
    assert.match(emptyTitle.body.error, /title must not be empty/)
    const unknownId = await app.apiMutate({ action: 'restore', id: 'dec-20260101-000000-dead' })
    assert.equal(unknownId.status, 400)
    assert.match(unknownId.body.error, /unknown entry/)
    await assert.rejects(access(join(project.dir, '.dsh', 'skills')), 'autoExport false should not export on web create/update')

    const exported = await app.apiMutate({ action: 'export', target: 'all' })
    assert.equal(exported.status, 200, JSON.stringify(exported.body))
    assert.equal(exported.body.action, 'export')
    assert.equal(exported.body.written.length, 3)
    await access(join(project.dir, '.dsh', 'skills', 'project-memory', 'SKILL.md'))
    await access(join(project.dir, '.dsh', 'skills', 'project-contracts', 'SKILL.md'))
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('mutate API supports reject, restore, mark-stale, and supersede workflows with audit-friendly metadata', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-web-lifecycle' },
  )
  try {
    await app.executeTool('project_module', { action: 'update', id: 'alpha', title: 'Alpha', path: 'packages/alpha' })
    const created = await app.apiMutate({
      action: 'create',
      entry: { type: 'decision', title: '生命周期编辑探针', body: '初始正文。', module: 'alpha', tags: ['life'] },
    })
    const id = created.body.id
    const file = join(project.dir, '.dsh', 'project', 'entries', 'decision', `${id}.md`)

    const rejected = await app.apiMutate({ action: 'reject', id })
    assert.equal(rejected.status, 200)
    assert.equal(rejected.body.entry.status, 'rejected')
    assert.match(await readFile(file, 'utf8'), /status: rejected/)
    const rejectedAgain = await app.apiMutate({ action: 'reject', id })
    assert.equal(rejectedAgain.body.applied, false)
    const updatedRejected = await app.apiMutate({ action: 'update', id, entry: { body: '否决原因补充。' } })
    assert.equal(updatedRejected.status, 200)
    assert.equal(updatedRejected.body.entry.status, 'rejected')
    const restored = await app.apiMutate({ action: 'restore', id })
    assert.equal(restored.status, 200)
    assert.equal(restored.body.entry.status, 'active')
    assert.match(await readFile(file, 'utf8'), /status: active/)
    const restoreActive = await app.apiMutate({ action: 'restore', id })
    assert.equal(restoreActive.status, 400)
    assert.match(restoreActive.body.error, /only rejected or proposed/)

    const proposed = await app.apiMutate({
      action: 'create',
      entry: { type: 'contract', title: '提议中契约', body: '提案正文。', module: 'alpha', key: 'alpha-api', version: '0.1.0', status: 'proposed' },
    })
    const restoredProposal = await app.apiMutate({ action: 'restore', id: proposed.body.id })
    assert.equal(restoredProposal.status, 200)
    assert.equal(restoredProposal.body.entry.status, 'active')

    const stale = await app.apiMutate({ action: 'mark-stale', id })
    assert.equal(stale.status, 200)
    assert.equal(stale.body.entry.status, 'active')
    const staleText = await readFile(file, 'utf8')
    assert.match(staleText, /reviewAfter: 20\d\d-/)
    const audit = await app.executeTool('project_audit', {})
    assert.ok(audit.issues.some((issue) => issue.code === 'review-due' && issue.entryId === id))

    const previewSupersede = await app.apiMutate({
      action: 'preview',
      mode: 'supersede',
      id,
      entry: { title: '替代版本预览', body: '新版本正文。', tags: ['v2'] },
    })
    assert.equal(previewSupersede.status, 200)
    assert.equal(previewSupersede.body.mode, 'supersede')
    assert.ok(lines(previewSupersede.body.diff, 'del').some((line) => line.includes('title: 生命周期编辑探针')))
    assert.ok(lines(previewSupersede.body.diff, 'add').some((line) => line.includes('title: 替代版本预览')))
    assert.match(await readFile(file, 'utf8'), /status: active/, 'supersede preview must not change the old entry')

    const superseded = await app.apiMutate({
      action: 'supersede',
      id,
      entry: { title: '替代版本决策', body: '完全替代旧版本。', tags: ['v2'] },
    })
    assert.equal(superseded.status, 200, JSON.stringify(superseded.body))
    const newId = superseded.body.id
    assert.notEqual(newId, id)
    assert.equal(superseded.body.supersededId, id)
    assert.equal(superseded.body.entry.module, 'alpha')
    const oldText = await readFile(file, 'utf8')
    assert.match(oldText, /status: superseded/)
    assert.match(oldText, new RegExp(`superseded_by: ${newId}`))
    const newFile = join(project.dir, '.dsh', 'project', 'entries', 'decision', `${newId}.md`)
    const newText = await readFile(newFile, 'utf8')
    assert.match(newText, /status: active/)
    assert.match(newText, new RegExp(`supersedes: \\[${id}\\]`))
    assert.match(newText, /module: alpha/)
    const editSuperseded = await app.apiMutate({ action: 'update', id, entry: { title: '不应允许' } })
    assert.equal(editSuperseded.status, 400)
    assert.match(editSuperseded.body.error, /superseded entries are immutable/)
    const again = await app.apiMutate({ action: 'supersede', id, entry: { title: '再次替代' } })
    assert.equal(again.status, 400)
    assert.match(again.body.error, /already superseded/)
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('mutate API reuses readOnly and subagent guards while previews stay read-only', async () => {
  const project = await makeProject()
  const seed = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-web-seed' },
  )
  let id
  let beforeNames
  try {
    const created = await seed.apiMutate({
      action: 'create',
      entry: { type: 'decision', title: '受保护条目', body: '只允许可写会话修改。', module: 'none' },
    })
    id = created.body.id
    beforeNames = (await readdir(join(project.dir, '.dsh', 'project', 'entries', 'decision'))).sort()
    const file = join(project.dir, '.dsh', 'project', 'entries', 'decision', `${id}.md`)
    const beforeText = await readFile(file, 'utf8')

    const readOnly = await createHarness(
      project.dir,
      { readOnly: true, autoExport: false, autoRecall: false, usageTracking: false },
      { sessionId: 'session-web-readonly' },
    )
    try {
      const preview = await readOnly.apiMutate({ action: 'preview', id, entry: { title: '只读预览仍可用' } })
      assert.equal(preview.status, 200)
      assert.equal(preview.body.applied, false)
      for (const payload of [
        { action: 'create', entry: { title: '不应写入' } },
        { action: 'update', id, entry: { title: '不应写入' } },
        { action: 'reject', id },
        { action: 'restore', id: 'dec-20260101-000000-dead' },
        { action: 'mark-stale', id },
        { action: 'supersede', id, entry: { title: '不应写入' } },
        { action: 'export', target: 'all' },
      ]) {
        const blocked = await readOnly.apiMutate(payload)
        assert.equal(blocked.status, 403, `${payload.action} should be forbidden in readOnly mode: ${JSON.stringify(blocked.body)}`)
        assert.match(blocked.body.error, /read-only|disabled|inherit/)
      }
      assert.equal(await readFile(file, 'utf8'), beforeText)
    } finally {
      readOnly.dispose()
    }

    const parent = await createHarness(
      project.dir,
      { autoExport: false, autoRecall: false, usageTracking: false },
      { sessionId: 'session-web-parent' },
    )
    try {
      const child = parent.addSession({
        id: 'session-web-child',
        cwd: project.dir,
        header: { origin: 'subagent', parentSession: 'session-web-parent', delegationDepth: 1 },
      })
      const preview = await parent.apiMutate({ action: 'preview', id, entry: { title: '子会话只读预览' } }, child.session.id)
      assert.equal(preview.status, 200)
      for (const payload of [
        { action: 'create', entry: { title: '子代理不应写入' } },
        { action: 'update', id, entry: { title: '子代理不应写入' } },
        { action: 'reject', id },
        { action: 'mark-stale', id },
        { action: 'supersede', id, entry: { title: '子代理不应写入' } },
        { action: 'export', target: 'all' },
      ]) {
        const blocked = await parent.apiMutate(payload, child.session.id)
        assert.equal(blocked.status, 403, `${payload.action} should be forbidden for subagent: ${JSON.stringify(blocked.body)}`)
        assert.match(blocked.body.error, /inherit read-only|read-only/)
      }
    } finally {
      parent.dispose()
    }
    assert.equal(await readFile(file, 'utf8'), beforeText)
    assert.deepEqual((await readdir(join(project.dir, '.dsh', 'project', 'entries', 'decision'))).sort(), beforeNames)
  } finally {
    seed.dispose()
    await project.dispose()
  }
})
