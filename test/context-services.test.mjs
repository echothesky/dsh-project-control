import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

function hashText(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 20)
}

function createFakeFsService() {
  const calls = []
  const versions = new Map()
  const targetOf = (path) => {
    const absolute = resolve(String(path))
    return { targetKey: absolute, displayPath: absolute }
  }
  const infoOf = async (target) => {
    let real
    try {
      real = await stat(target.displayPath)
    } catch {
      return undefined
    }
    if (real.isFile()) {
      const version = versions.get(target.displayPath) ?? hashText(await readFile(target.displayPath, 'utf8'))
      return { version, type: 'file', size: real.size }
    }
    if (real.isDirectory()) return { version: `dir-${target.displayPath}`, type: 'directory' }
    return { version: `other-${target.displayPath}`, type: 'other' }
  }
  return {
    calls,
    async resolve(path, options = {}) {
      const absolute = options.cwd ? resolve(options.cwd, String(path)) : resolve(String(path))
      calls.push(['resolve', absolute])
      return targetOf(absolute)
    },
    async readText(target) {
      calls.push(['readText', target.displayPath])
      return readFile(target.displayPath, 'utf8')
    },
    async stat(target) {
      calls.push(['stat', target.displayPath])
      return infoOf(target)
    },
    async listDir(target) {
      calls.push(['listDir', target.displayPath])
      const entries = await readdir(target.displayPath, { withFileTypes: true })
      const result = []
      for (const entry of entries) {
        const child = targetOf(join(target.displayPath, entry.name))
        const info = await infoOf(child)
        result.push({
          name: entry.name,
          type: entry.isFile() ? 'file' : entry.isDirectory() ? 'directory' : 'other',
          target: child,
          ...(info ? { version: info.version } : {}),
          ...(entry.isFile() && info?.size !== undefined ? { size: info.size } : {}),
        })
      }
      return result.sort((left, right) => left.name.localeCompare(right.name))
    },
    async writeText(target, content, expected, _signal, policy) {
      calls.push(['writeText', target.displayPath, expected?.kind ?? 'none', policy?.mode ?? 'default'])
      let existing
      try {
        existing = await stat(target.displayPath)
      } catch {
        existing = undefined
      }
      if (expected?.kind === 'createIfAbsent' && existing !== undefined) {
        const error = new Error('already exists')
        error.code = 'FS_NOT_OBSERVED'
        throw error
      }
      if (expected?.kind === 'replaceIfVersion') {
        const current = existing === undefined ? undefined : (await infoOf(target))?.version
        if (existing === undefined || current !== expected.version) {
          const error = new Error('stale version')
          error.code = 'FS_STALE_VERSION'
          throw error
        }
      }
      await mkdir(dirname(target.displayPath), { recursive: true })
      await writeFile(target.displayPath, content, 'utf8')
      const version = hashText(content)
      versions.set(target.displayPath, version)
      return { operation: existing === undefined ? 'create' : 'update', version, before: null, after: content }
    },
    async deleteFile(target) {
      calls.push(['deleteFile', target.displayPath])
      try {
        await rm(target.displayPath, { force: false })
      } catch {
        const error = new Error('stale version')
        error.code = 'FS_STALE_VERSION'
        throw error
      }
      versions.delete(target.displayPath)
      return { before: null }
    },
    async moveFile(source, destination) {
      calls.push(['moveFile', source.displayPath, destination.displayPath])
      await rename(source.displayPath, destination.displayPath)
      return { sourceBefore: null, destination: { operation: 'create', version: 'moved' }, sourceDeleted: true }
    },
  }
}

test('ctx.fs facade routes project reads, listings, atomic writes and deletes through the service with sandbox policy', async () => {
  const project = await makeProject()
  const fakeFs = createFakeFsService()
  const policyCalls = []
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: true, reviewEnabled: true },
    {
      sessionId: 'session-ctx-fs',
      services: {
        fs: fakeFs,
        sandboxPolicy: {
          resolve(request = {}) {
            policyCalls.push(request)
            return { mode: request.session?.id === 'session-ctx-fs' ? 'session-policy' : 'deployment-default' }
          },
        },
      },
    },
  )
  try {
    const created = await app.executeTool('project_remember', {
      type: 'decision',
      title: '通过 ctx.fs 写入的条目',
      body: '正文写入必须经过组合的文件系统服务。',
      module: 'none',
      expiresAt: '2020-01-02T00:00:00.000Z',
    })
    const entryFile = join(project.dir, '.dsh', 'project', created.path)
    assert.match(await readFile(entryFile, 'utf8'), /title: 通过 ctx.fs 写入的条目/)
    assert.ok(fakeFs.calls.some((call) => call[0] === 'writeText' && call[1] === entryFile))
    assert.ok(
      fakeFs.calls.filter((call) => call[0] === 'writeText').every((call) => call[3] === 'session-policy'),
      'mutations must receive the policy resolved for the invoking session, not the deployment default',
    )
    assert.ok(
      policyCalls.some((call) => call.session?.id === 'session-ctx-fs'),
      'sandbox policy resolver should receive the owning session',
    )

    const recalled = await app.executeTool('project_recall', {
      query: 'ctx.fs 写入',
      module: '*',
      status: 'any',
    })
    assert.equal(recalled.total, 1)
    const callsBeforeRecall = fakeFs.calls.length
    await app.executeTool('project_recall', { query: '写入必须', status: 'active' })
    assert.ok(fakeFs.calls.slice(callsBeforeRecall).some((call) => call[0] === 'listDir'))
    assert.ok(fakeFs.calls.some((call) => call[0] === 'writeText' && call[1].includes('search-index-v1.json')))
    assert.ok(fakeFs.calls.some((call) => call[0] === 'writeText' && call[1].endsWith('usage.json')))

    const reviewed = await app.executeTool('project_review', { action: 'apply', rules: ['expired'] })
    assert.equal(reviewed.applied, true)
    assert.ok(
      fakeFs.calls.some((call) => call[0] === 'deleteFile' && call[1] === entryFile),
      'archive removal should use ctx.fs.deleteFile',
    )
    await assert.rejects(access(entryFile))
    const restored = await app.executeTool('project_review', { action: 'restore', backupId: reviewed.backupId })
    assert.equal(restored.restored.length, 1)
    await access(entryFile)

    // Direct Node fallback is not used while the service is active: deleting
    // through ctx.fs is observable and all canonical content round-trips.
    const count = (op) => fakeFs.calls.filter((call) => call[0] === op).length
    assert.ok(count('resolve') > 0 && count('readText') > 0 && count('writeText') > 0 && count('deleteFile') > 0)
  } finally {
    app.dispose()
  }
  const callsAfterDispose = fakeFs.calls.length
  try {
    // After dispose the facade deactivates and plain Node fallback works.
    const offline = await createHarness(
      project.dir,
      { autoExport: false, autoRecall: false, usageTracking: false },
      { sessionId: 'session-node-fallback' },
    )
    try {
      const result = await offline.executeTool('project_recall', { query: 'ctx.fs 写入', status: 'any' })
      assert.equal(result.total, 1)
    } finally {
      offline.dispose()
    }
    assert.equal(fakeFs.calls.length, callsAfterDispose)
  } finally {
    await project.dispose()
  }
})

function createFakeSubprocessService(calls) {
  return {
    async resolveExecutable(command) {
      calls.push(['resolveExecutable', command])
      return command
    },
    spawn(spec) {
      calls.push(['spawn', spec.argv.slice(1).join(' '), spec.cwd])
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      const done = new Promise((resolveDone, rejectDone) => {
        child.on('error', rejectDone)
        child.on('close', (exitCode, signal) => resolveDone({ exitCode, signal }))
      })
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: stdout, lossy: false }) },
          stderr: { readFrom: () => ({ text: stderr, lossy: false }) },
        },
        terminate() {
          try {
            child.kill()
          } catch {
            // already closed
          }
        },
        waitForExit: async () => true,
      }
    },
  }
}

test('git worktree operations use ctx.subprocess with literal argv and sandbox confinement when available', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-project-subproc-'))
  const repo = join(root, 'repo')
  const calls = []
  const sandboxCalls = []
  try {
    await mkdir(join(repo, 'packages', 'demo'), { recursive: true })
    await writeFile(join(repo, 'packages', 'demo', 'index.js'), 'export const demo = true\n', 'utf8')
    const run = (args) =>
      new Promise((resolveRun, rejectRun) => {
        const child = spawn('git', args, { cwd: repo, windowsHide: true, stdio: 'ignore' })
        child.on('error', rejectRun)
        child.on('close', (code) => (code === 0 ? resolveRun() : rejectRun(new Error(`git ${args.join(' ')} failed`))))
      })
    await run(['init'])
    await run(['config', 'user.email', 'test@example.com'])
    await run(['config', 'user.name', 'Test User'])
    await run(['add', '.'])
    await run(['commit', '-m', 'initial fixture'])

    const subprocess = createFakeSubprocessService(calls)
    const app = await createHarness(
      repo,
      { autoExport: false, autoRecall: false, usageTracking: false },
      {
        sessionId: 'session-subprocess-parent',
        createAgent(request, addSession) {
          return addSession({ id: request.sessionId, cwd: request.meta.cwd })
        },
        services: {
          subprocess,
          sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
          sandbox: {
            async confine(argv) {
              sandboxCalls.push(argv.slice(1).join(' '))
              return { argv }
            },
          },
        },
      },
    )
    try {
      await app.executeTool('project_module', { action: 'update', id: 'demo', title: 'Demo', path: 'packages/demo' })
      const opened = await app.executeTool('project_module', { action: 'open', id: 'demo', worktree: true })
      assert.match(opened.hint, /Isolated worktree/)
      const state = JSON.parse(await readFile(join(repo, '.dsh', 'project', 'worktrees.json'), 'utf8'))
      const record = state.worktrees[0]
      app.removeAgent(record.sessionId)
      const closed = await app.executeTool('project_module', { action: 'close', id: 'demo' })
      assert.match(closed.hint, /Closed worktree/)
      assert.ok(calls.some((call) => call[0] === 'resolveExecutable' && call[1] === 'git'))
      assert.ok(calls.some((call) => call[0] === 'spawn' && call[1].startsWith('worktree add -b dsh-demo-')))
      assert.ok(calls.some((call) => call[0] === 'spawn' && call[1].startsWith('rev-parse HEAD')))
      assert.ok(calls.some((call) => call[0] === 'spawn' && call[1].startsWith('worktree remove')))
      assert.ok(sandboxCalls.length > 0, 'restricted policy should confine git argv through ctx.sandbox')
      assert.ok(sandboxCalls.some((line) => line.includes('worktree add')))
    } finally {
      app.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
