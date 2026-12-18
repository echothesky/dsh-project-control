import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { projectWriteLockPath, withProjectWriteLock } from '../lib/lock.js'

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const LOCK_MODULE_URL = pathToFileURL(resolve(HERE, '..', 'lib', 'lock.js')).href

const WORKER_SOURCE = `
const { withProjectWriteLock } = await import(process.env.DSH_LOCK_URL)
const { readFile, writeFile } = await import('node:fs/promises')
const { join } = await import('node:path')
const dir = process.env.DSH_LOCK_DIR
const file = join(dir, 'counter.txt')
const iterations = Number(process.env.DSH_LOCK_COUNT)
for (let index = 0; index < iterations; index += 1) {
  await withProjectWriteLock(
    dir,
    async () => {
      const value = Number(await readFile(file, 'utf8'))
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 2))
      await writeFile(file, String(value + 1), 'utf8')
    },
    { timeoutMs: 20000, staleMs: 5000, retryMs: 5 },
  )
}
`

test('cross-process write lock serializes read-modify-write across several Node processes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-project-lock-'))
  const counterFile = join(dir, 'counter.txt')
  await writeFile(counterFile, '0', 'utf8')
  const workers = 4
  const iterations = 12
  try {
    const runs = Array.from({ length: workers }, () =>
      execFileAsync(process.execPath, ['--input-type=module', '-e', WORKER_SOURCE], {
        env: {
          ...process.env,
          DSH_LOCK_URL: LOCK_MODULE_URL,
          DSH_LOCK_DIR: dir,
          DSH_LOCK_COUNT: String(iterations),
        },
        timeout: 60000,
        windowsHide: true,
      }),
    )
    const results = await Promise.allSettled(runs)
    const errors = results.filter((result) => result.status === 'rejected')
    assert.equal(errors.length, 0, errors.map((item) => String(item.reason)).join('\n'))
    assert.equal(Number(await readFile(counterFile, 'utf8')), workers * iterations)
    await assert.rejects(access(projectWriteLockPath(dir)))
    const leftovers = (await readdir(dir)).filter((name) => name.includes('.write.lock') || name.includes('.tmp'))
    assert.deepEqual(leftovers, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stale leases are reclaimed, live leases time out with holder details, and errors release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-project-lock-lease-'))
  const lockFile = projectWriteLockPath(dir)
  try {
    // Stale lock from a crashed writer (old mtime).
    await writeFile(lockFile, JSON.stringify({ pid: 999999, token: 'stale-owner' }), 'utf8')
    const old = new Date(Date.now() - 5000)
    await utimes(lockFile, old, old)
    const result = await withProjectWriteLock(dir, async () => 'reclaimed', {
      timeoutMs: 500,
      staleMs: 100,
      retryMs: 5,
    })
    assert.equal(result, 'reclaimed')
    await assert.rejects(access(lockFile))

    // A live lease owned by someone else times out; we never delete it.
    const liveToken = 'live-owner-token'
    await writeFile(lockFile, JSON.stringify({ pid: 4242, token: liveToken }), 'utf8')
    await assert.rejects(
      withProjectWriteLock(dir, async () => 'never', { timeoutMs: 90, staleMs: 5000, retryMs: 10 }),
      /timed out waiting 90ms for project write lock.*live-owner-token/,
    )
    assert.match(await readFile(lockFile, 'utf8'), new RegExp(liveToken))
    await rm(lockFile, { force: true })

    // Same-process queue releases even when the operation throws.
    await assert.rejects(
      withProjectWriteLock(dir, async () => {
        throw new Error('operation failed')
      }),
      /operation failed/,
    )
    await assert.rejects(access(lockFile))
    const afterError = await withProjectWriteLock(dir, async () => 'next-ok', {
      timeoutMs: 500,
      staleMs: 5000,
      retryMs: 5,
    })
    assert.equal(afterError, 'next-ok')
    await assert.rejects(access(lockFile))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
