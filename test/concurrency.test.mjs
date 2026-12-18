import assert from 'node:assert/strict'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

async function allFiles(root) {
  const out = []
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) out.push(relative(root, full).split('\\').join('/'))
    }
  }
  await walk(root)
  return out
}

test('concurrent bindings and remembers from many sessions do not lose updates', async () => {
  const project = await makeProject()
  const apps = []
  try {
    const seed = await createHarness(project.dir, { autoExport: false }, { sessionId: 'session-seed' })
    try {
      for (const id of ['alpha', 'beta', 'gamma']) {
        await seed.executeTool('project_module', {
          action: 'update',
          id,
          title: id,
          path: `packages/${id}`,
        })
      }
    } finally {
      seed.dispose()
    }

    const modules = ['alpha', 'beta', 'gamma']
    for (let index = 0; index < 12; index += 1) {
      apps.push(
        await createHarness(
          project.dir,
          { autoExport: false },
          { sessionId: `session-concurrent-${index}` },
        ),
      )
    }

    const bindings = await Promise.all(
      apps.map((app, index) =>
        app.executeTool('project_module', { action: 'bind', id: modules[index % modules.length] }),
      ),
    )
    assert.equal(bindings.length, 12)

    const sessions = JSON.parse(await readFile(join(project.dir, '.dsh', 'project', 'sessions.json'), 'utf8')).sessions
    assert.equal(Object.keys(sessions).length, 12)
    for (let index = 0; index < 12; index += 1) {
      assert.equal(sessions[`session-concurrent-${index}`].module, modules[index % modules.length])
    }

    const remembered = await Promise.all(
      apps.map((app, index) =>
        app.executeTool('project_remember', {
          type: 'note',
          title: `并发笔记 ${index}`,
          body: `来自 session-concurrent-${index}`,
          module: 'none',
        }),
      ),
    )
    assert.equal(new Set(remembered.map((item) => item.id)).size, 12)

    const noteDir = join(project.dir, '.dsh', 'project', 'entries', 'note')
    const noteFiles = (await readdir(noteDir)).filter((name) => name.endsWith('.md'))
    assert.equal(noteFiles.length, 12)
    const catalog = JSON.parse(await readFile(join(project.dir, '.dsh', 'project', 'catalog.json'), 'utf8'))
    assert.equal(catalog.entries.filter((entry) => entry.type === 'note').length, 12)

    const files = await allFiles(project.dir)
    assert.deepEqual(files.filter((name) => name.includes('.tmp')), [])
    JSON.parse(await readFile(join(project.dir, '.dsh', 'project', 'sessions.json'), 'utf8'))
  } finally {
    for (const app of apps) app.dispose()
    await project.dispose()
  }
})

test('binding write failures are reported and leave no temp file behind', async () => {
  const project = await makeProject()
  const seed = await createHarness(project.dir, { autoExport: false }, { sessionId: 'session-seed' })
  const app = await createHarness(project.dir, { autoExport: false }, { sessionId: 'session-failure' })
  try {
    await seed.executeTool('project_module', {
      action: 'update',
      id: 'alpha',
      title: 'Alpha',
      path: 'packages/alpha',
    })
    const blockedTarget = join(project.dir, '.dsh', 'project', 'sessions.json')
    await mkdir(blockedTarget, { recursive: true })

    await assert.rejects(
      app.executeTool('project_module', { action: 'bind', id: 'alpha' }),
      /EISDIR|EPERM|EACCES|EEXIST|directory/i,
    )

    const parent = join(project.dir, '.dsh', 'project')
    const leftovers = (await readdir(parent)).filter((name) => name.startsWith('sessions.json.') && name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  } finally {
    app.dispose()
    seed.dispose()
    await project.dispose()
  }
})
