/**
 * Project write serialization and atomic file replacement.
 *
 * Writes are queued per canonical project path inside this process, then guarded
 * by an exclusive lock file named `.write.lock` beside the project state. The
 * lock records pid/host/token and refreshes its mtime as a lease; stale leases
 * from crashed processes are renamed aside and removed before retrying. This
 * keeps concurrent Host processes from interleaving read-modify-write cycles
 * while preserving the in-process Promise queue as the fast first layer.
 *
 * @module dsh-project/lib/lock
 */
import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { writeAtomicViaContextFs } from './io.js'

/** @typedef {{ timeoutMs?: number, staleMs?: number, retryMs?: number }} LockOptions */

/** Lock defaults used by every plugin write path unless a caller overrides them. */
export const DEFAULT_LOCK_OPTIONS = Object.freeze({
  timeoutMs: 30_000,
  staleMs: 120_000,
  retryMs: 25,
})

/** Per-project mutation queues shared across plugin instances in one Host process. */
const projectWriteQueues = new Map()

/** Stable case-folded queue/lock key for a project state directory. */
export function projectWriteKey(projectDir) {
  const absolute = resolve(projectDir)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** Path of the inter-process lease file inside `.dsh/project/`. */
export function projectWriteLockPath(projectDir) {
  return join(resolve(projectDir), '.write.lock')
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function normalizedOptions(options = {}) {
  return {
    timeoutMs: Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_LOCK_OPTIONS.timeoutMs,
    staleMs: Number.isFinite(options.staleMs) && options.staleMs > 0 ? options.staleMs : DEFAULT_LOCK_OPTIONS.staleMs,
    retryMs: Number.isFinite(options.retryMs) && options.retryMs > 0 ? options.retryMs : DEFAULT_LOCK_OPTIONS.retryMs,
  }
}

async function releaseFileLock(lockFile, token) {
  try {
    const text = await readFile(lockFile, 'utf8')
    const parsed = JSON.parse(text)
    if (parsed?.token === token) await rm(lockFile, { force: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // A release failure must not mask the operation's real result; the lease
      // becomes stale and is reclaimed by the next writer.
    }
  }
}

async function acquireFileLock(projectDir, options) {
  const lockFile = projectWriteLockPath(projectDir)
  await mkdir(dirname(lockFile), { recursive: true })
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`
  const startedAt = Date.now()
  const createdAt = new Date(startedAt).toISOString()

  for (;;) {
    try {
      const handle = await open(lockFile, 'wx')
      try {
        await handle.writeFile(
          `${JSON.stringify({ pid: process.pid, host: hostname(), token, createdAt })}\n`,
          'utf8',
        )
      } finally {
        await handle.close()
      }
      const heartbeat = setInterval(() => {
        const now = new Date()
        void utimes(lockFile, now, now).catch(() => undefined)
      }, Math.max(10, Math.floor(options.staleMs / 4)))
      heartbeat.unref?.()
      return async () => {
        clearInterval(heartbeat)
        await releaseFileLock(lockFile, token)
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }

    let stale = false
    try {
      const info = await stat(lockFile)
      stale = Date.now() - info.mtimeMs > options.staleMs
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      stale = false
    }
    if (stale) {
      const stalePath = `${lockFile}.stale.${process.pid}.${randomBytes(3).toString('hex')}`
      try {
        await rename(lockFile, stalePath)
        await rm(stalePath, { force: true })
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // Another waiter may hold/remove it on Windows; retry until timeout.
        }
      }
      continue
    }
    if (Date.now() - startedAt >= options.timeoutMs) {
      let holder = ''
      try {
        holder = await readFile(lockFile, 'utf8')
      } catch {
        // only diagnostic context
      }
      throw new Error(
        `dsh-project: timed out waiting ${options.timeoutMs}ms for project write lock ${lockFile}` +
          (holder.trim().length > 0 ? ` (held by ${holder.trim().slice(0, 180)})` : ''),
      )
    }
    await sleep(options.retryMs)
  }
}

/**
 * Run one write operation under both the in-process per-project queue and the
 * cross-process `.write.lock` lease. Nested use for the same project is not
 * supported; callers keep all read-modify-write steps inside one operation.
 *
 * @template T
 * @param {string} projectDir Project state directory (`.dsh/project`)
 * @param {() => Promise<T> | T} operation
 * @param {LockOptions} [options]
 * @returns {Promise<T>}
 */
export function withProjectWriteLock(projectDir, operation, options = {}) {
  const key = projectWriteKey(projectDir)
  const settings = normalizedOptions(options)
  const previous = projectWriteQueues.get(key) ?? Promise.resolve()
  const result = previous
    .catch(() => undefined)
    .then(async () => {
      const release = await acquireFileLock(projectDir, settings)
      try {
        return await operation()
      } finally {
        await release()
      }
    })
  const tail = result.catch(() => undefined)
  projectWriteQueues.set(key, tail)
  void tail.finally(() => {
    if (projectWriteQueues.get(key) === tail) projectWriteQueues.delete(key)
  })
  return result
}

/**
 * Write a complete file beside the target, then atomically replace it. Failures
 * remove the temporary sibling and propagate so callers can report them.
 *
 * @param {string} file Absolute target path
 * @param {string} text Complete UTF-8 contents
 * @returns {Promise<string>}
 */
export async function writeAtomicFile(file, text) {
  if (await writeAtomicViaContextFs(file, text)) return file
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(temp, text, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  return file
}
