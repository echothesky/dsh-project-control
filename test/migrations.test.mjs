import assert from 'node:assert/strict'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

const LEGACY_ENTRY_ID = 'dec-20260101-000000-a001'

test('project_migrate reports legacy state read-only, backs up and normalizes on apply, and is idempotent', async () => {
  const project = await makeProject()
  const entryDir = join(project.dir, '.dsh', 'project', 'entries', 'decision')
  await mkdir(entryDir, { recursive: true })
  await writeFile(
    join(entryDir, `${LEGACY_ENTRY_ID}.md`),
    [
      '---',
      `id: ${LEGACY_ENTRY_ID}`,
      'type: decision',
      'title: 旧格式条目仍可迁移',
      'status: active',
      'tags: [legacy]',
      'created: 2026-01-01T00:00:00.000Z',
      'updated: 2026-01-01T00:00:00.000Z',
      'supersedes: []',
      'superseded_by: null',
      'scope: []',
      'module: null',
      '---',
      '',
      '旧版本缺少新增的可选字段。',
      '',
    ].join('\n'),
    'utf8',
  )
  const stateDir = join(project.dir, '.dsh', 'project')
  await writeFile(
    join(stateDir, 'sessions.json'),
    `${JSON.stringify({ sessions: { 'session-legacy': { module: 'alpha', updated: '2026-01-01T00:00:00.000Z' } } }, null, 2)}\n`,
    'utf8',
  )
  await writeFile(
    join(stateDir, 'catalog.json'),
    `${JSON.stringify({ schemaVersion: 0, entries: [{ id: 'stale-derived-row' }] }, null, 2)}\n`,
    'utf8',
  )
  await writeFile(
    join(stateDir, 'usage.json'),
    `${JSON.stringify({ entries: { [LEGACY_ENTRY_ID]: { accessCount: 2, lastUsedAt: '2026-01-02T00:00:00.000Z' } } }, null, 2)}\n`,
    'utf8',
  )
  await mkdir(join(stateDir, 'cache'), { recursive: true })
  await writeFile(
    join(stateDir, 'cache', 'auto-recall-stats.json'),
    `${JSON.stringify({ checks: 4, injected: 1, byEntry: { [LEGACY_ENTRY_ID]: { injected: 1 } } }, null, 2)}\n`,
    'utf8',
  )
  await writeFile(
    join(stateDir, 'cache', 'brief-history.json'),
    `${JSON.stringify({ events: [{ form: 'brief', digest: 'legacy-digest', at: '2026-01-01T00:00:00.000Z' }] }, null, 2)}\n`,
    'utf8',
  )
  await writeFile(
    join(stateDir, 'cache', 'search-index-v1.json'),
    JSON.stringify({ schemaVersion: 0, tokenizer: 'legacy', entries: {} }),
    'utf8',
  )
  const legacySessions = await readFile(join(stateDir, 'sessions.json'), 'utf8')
  const legacyCatalog = await readFile(join(stateDir, 'catalog.json'), 'utf8')
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-migrate' },
  )
  try {
    const report = await app.executeTool('project_migrate', {})
    assert.equal(report.action, 'report')
    assert.equal(report.applied, false)
    assert.equal(report.needsMigration, true)
    assert.deepEqual(
      report.changes.map((change) => change.file).sort(),
      [
        'cache/auto-recall-stats.json',
        'cache/brief-history.json',
        'cache/search-index-v1.json',
        'catalog.json',
        'sessions.json',
        'usage.json',
      ].sort(),
    )
    assert.match(report.message, /6 file\(s\) need migration/)
    assert.equal(await readFile(join(stateDir, 'sessions.json'), 'utf8'), legacySessions)
    assert.equal(await readFile(join(stateDir, 'catalog.json'), 'utf8'), legacyCatalog)

    const readOnly = await createHarness(
      project.dir,
      { readOnly: true, autoExport: false, autoRecall: false, usageTracking: false },
      { sessionId: 'session-migrate-readonly' },
    )
    try {
      await assert.rejects(readOnly.executeTool('project_migrate', { action: 'apply' }), /configured read-only/)
    } finally {
      readOnly.dispose()
    }
    assert.equal(await readFile(join(stateDir, 'sessions.json'), 'utf8'), legacySessions)

    const applied = await app.executeTool('project_migrate', { action: 'apply' })
    assert.equal(applied.applied, true)
    assert.equal(applied.changes.length, 6)
    assert.match(applied.backupPath, /^\.dsh\/backups\/project-control-migrate-/)
    const backupDir = join(project.dir, applied.backupPath)
    const manifest = JSON.parse(await readFile(join(backupDir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.files.length, 6)
    assert.equal(await readFile(join(backupDir, 'project', 'sessions.json'), 'utf8'), legacySessions)
    assert.equal(await readFile(join(backupDir, 'project', 'catalog.json'), 'utf8'), legacyCatalog)

    const sessions = JSON.parse(await readFile(join(stateDir, 'sessions.json'), 'utf8'))
    assert.equal(sessions.schemaVersion, 1)
    assert.equal(sessions.sessions['session-legacy'].module, 'alpha')
    const catalog = JSON.parse(await readFile(join(stateDir, 'catalog.json'), 'utf8'))
    assert.equal(catalog.schemaVersion, 1)
    assert.equal(catalog.entries.length, 1)
    assert.equal(catalog.entries[0].id, LEGACY_ENTRY_ID)
    const usage = JSON.parse(await readFile(join(stateDir, 'usage.json'), 'utf8'))
    assert.equal(usage.schemaVersion, 1)
    assert.equal(usage.entries[LEGACY_ENTRY_ID].accessCount, 2)
    assert.equal(usage.entries[LEGACY_ENTRY_ID].lastMode, 'recall')
    const stats = JSON.parse(await readFile(join(stateDir, 'cache', 'auto-recall-stats.json'), 'utf8'))
    assert.equal(stats.schemaVersion, 1)
    assert.equal(stats.checks, 4)
    assert.equal(stats.byEntry[LEGACY_ENTRY_ID].injected, 1)
    const history = JSON.parse(await readFile(join(stateDir, 'cache', 'brief-history.json'), 'utf8'))
    assert.equal(history.schemaVersion, 1)
    assert.equal(history.events.length, 1)
    assert.equal(history.events[0].digest, 'legacy-digest')
    await assert.rejects(access(join(stateDir, 'cache', 'search-index-v1.json')))

    const second = await app.executeTool('project_migrate', {})
    assert.equal(second.needsMigration, false)
    assert.deepEqual(second.changes, [])
    const noop = await app.executeTool('project_migrate', { action: 'apply' })
    assert.equal(noop.applied, false)
    assert.equal(noop.backupPath, '')
  } finally {
    app.dispose()
    await project.dispose()
  }
})
