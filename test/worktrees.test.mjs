import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createHarness } from './helpers/harness.mjs'

const execFileAsync = promisify(execFile)

async function git(cwd, args) {
  const result = await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  return result.stdout
}

test('worktree open is tracked, listed, refuses dirty/live removal, and close removes checkout and branch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-project-wt-'))
  const repo = join(root, 'repo')
  try {
    await mkdir(join(repo, 'packages', 'demo'), { recursive: true })
    await writeFile(join(repo, 'README.md'), '# worktree fixture\n', 'utf8')
    await writeFile(join(repo, 'packages', 'demo', 'index.js'), 'export const demo = true\n', 'utf8')
    await git(repo, ['init'])
    await git(repo, ['config', 'user.email', 'test@example.com'])
    await git(repo, ['config', 'user.name', 'Test User'])
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'initial fixture'])

    const app = await createHarness(
      repo,
      { autoExport: false, autoRecall: false, usageTracking: false },
      {
        sessionId: 'session-wt-parent',
        createAgent(request, addSession) {
          return addSession({ id: request.sessionId, cwd: request.meta.cwd })
        },
      },
    )
    try {
      await app.executeTool('project_module', {
        action: 'update',
        id: 'demo',
        title: 'Demo module',
        path: 'packages/demo',
        goal: 'worktree lifecycle fixture',
      })
      const opened = await app.executeTool('project_module', { action: 'open', id: 'demo', worktree: true })
      assert.match(opened.hint, /Isolated worktree dsh-demo-/)
      const stateFile = join(repo, '.dsh', 'project', 'worktrees.json')
      let state = JSON.parse(await readFile(stateFile, 'utf8'))
      assert.equal(state.schemaVersion, 1)
      assert.equal(state.worktrees.length, 1)
      const first = state.worktrees[0]
      assert.equal(first.moduleId, 'demo')
      assert.match(first.branch, /^dsh-demo-/)
      assert.ok(first.path.startsWith(join(root, '.dsh-worktrees')))
      await access(first.path)
      assert.match(first.sessionId, /^session-/)

      let listed = await app.executeTool('project_module', { action: 'worktrees' })
      assert.equal(listed.worktrees.length, 1)
      assert.equal(listed.worktrees[0].moduleId, 'demo')
      assert.equal(listed.worktrees[0].exists, true)
      assert.equal(listed.worktrees[0].live, true)
      assert.equal(listed.worktrees[0].dirty, false)
      assert.match(listed.hint, /1 tracked worktree/)
      await assert.rejects(
        app.executeTool('project_module', { action: 'close', id: 'demo' }),
        /still live/,
      )

      // Simulate an archived/ended session, then verify dirty-worktree protection.
      app.removeAgent(first.sessionId)
      await writeFile(join(first.path, 'uncommitted.txt'), 'local work\n', 'utf8')
      listed = await app.executeTool('project_module', { action: 'worktrees' })
      assert.equal(listed.worktrees[0].live, false)
      assert.equal(listed.worktrees[0].dirty, true)
      await assert.rejects(
        app.executeTool('project_module', { action: 'close', id: 'demo' }),
        /uncommitted changes/,
      )
      assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).worktrees.length, 1)

      const forced = await app.executeTool('project_module', { action: 'close', id: 'demo', force: true })
      assert.match(forced.hint, /Closed worktree/)
      assert.match(forced.hint, /Branch dsh-demo-.* deleted/)
      await assert.rejects(access(first.path))
      state = JSON.parse(await readFile(stateFile, 'utf8'))
      assert.equal(state.worktrees.length, 0)
      const branches = await git(repo, ['branch', '--list', first.branch])
      assert.equal(branches.trim(), '')

      // /module worktrees and /module close drive the same lifecycle.
      const openedAgain = await app.executeTool('project_module', { action: 'open', id: 'demo', worktree: true })
      assert.match(openedAgain.hint, /Isolated worktree/)
      state = JSON.parse(await readFile(stateFile, 'utf8'))
      assert.equal(state.worktrees.length, 1)
      const second = state.worktrees[0]
      app.removeAgent(second.sessionId)
      const cmdList = await app.executeCommand('module', 'worktrees')
      assert.equal(cmdList.kind, 'success', cmdList.text)
      assert.match(cmdList.text, /Tracked worktrees: 1/)
      assert.match(cmdList.text, new RegExp(second.branch))
      const cmdClose = await app.executeCommand('module', 'close demo')
      assert.equal(cmdClose.kind, 'success', cmdClose.text)
      assert.match(cmdClose.text, /Closed worktree/)
      await assert.rejects(access(second.path))
      assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).worktrees.length, 0)
    } finally {
      app.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
