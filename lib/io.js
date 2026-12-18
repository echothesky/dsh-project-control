/**
 * Project IO facade. When the Host composes `ctx.fs`, project file reads,
 * listings, stats, deletes and atomic writes go through that service (which
 * enforces the deployment `sandboxPolicy`). Node `fs/promises` remains the
 * fallback for minimal/test compositions and for operations the fs service
 * deliberately does not expose (creating empty directories, symlinks and
 * recursive copies used only by worktree memory linking).
 *
 * @module dsh-project/lib/io
 */
import { createHash } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import * as nodeFs from 'node:fs/promises'

/** @type {{ ctx: any, fs: any } | null} */
let active = null
const sandboxContext = new AsyncLocalStorage()

/** Activate ctx.fs for this plugin instance if the composition provides it. */
export function activateContextFs(ctx) {
  const fs = ctx?.get?.('fs') ?? ctx?.fs
  if (fs && typeof fs.resolve === 'function' && typeof fs.readText === 'function') {
    active = { ctx, fs }
    return true
  }
  return false
}

/** Release the facade only if this ctx still owns it. */
export function deactivateContextFs(ctx) {
  if (active?.ctx === ctx) active = null
}

/** Resolve and bind the session's sandbox policy for all async work below. */
export function withContextSession(session, operation) {
  if (active === null || session === undefined || session === null) return operation()
  let policy
  try {
    policy = active.ctx.get?.('sandboxPolicy')?.resolve?.({ session })
  } catch {
    policy = undefined
  }
  if (policy === undefined || policy === null) return operation()
  return sandboxContext.run(policy, operation)
}

/** Run a deferred callback (timer/watcher) under a previously captured policy. */
export function runWithSandboxPolicy(policy, operation) {
  return policy === undefined || policy === null ? operation() : sandboxContext.run(policy, operation)
}

/** Current AsyncLocalStorage sandbox policy, or null outside a session scope. */
export function currentSandboxPolicy() {
  return sandboxContext.getStore() ?? null
}

function activePolicy() {
  if (active === null) return undefined
  const scoped = sandboxContext.getStore()
  if (scoped !== undefined) return scoped
  try {
    return active.ctx.get?.('sandboxPolicy')?.resolve?.()
  } catch {
    return undefined
  }
}

function missingError(path, operation) {
  const error = new Error(`ENOENT: no such file or directory, ${operation} '${path}'`)
  error.code = 'ENOENT'
  return error
}

function isMissingFsError(error) {
  return error?.code === 'FS_NOT_FOUND' || error?.code === 'FS_STALE_VERSION'
}

function pseudoMtime(info) {
  const digest = createHash('sha256').update(String(info?.version ?? '')).digest()
  return digest.readUIntBE(0, 6)
}

async function resolveTarget(path) {
  return active.fs.resolve(String(path))
}

/** Read UTF-8 text through ctx.fs when active. */
export async function readFile(path, options) {
  if (active !== null) {
    try {
      return await active.fs.readText(await resolveTarget(path))
    } catch (error) {
      if (error?.code === 'FS_NOT_FOUND') throw missingError(path, 'open')
      throw error
    }
  }
  return nodeFs.readFile(path, options)
}

/** List direct children (strings or Dirent-compatible objects). */
export async function readdir(path, options) {
  if (active !== null) {
    let entries
    try {
      entries = await active.fs.listDir(await resolveTarget(path))
    } catch (error) {
      if (error?.code === 'FS_NOT_FOUND') throw missingError(path, 'scandir')
      throw error
    }
    if (options?.withFileTypes === true) {
      return entries.map((entry) => ({
        name: entry.name,
        isFile: () => entry.type === 'file',
        isDirectory: () => entry.type === 'directory',
        isSymbolicLink: () => false,
      }))
    }
    return entries.map((entry) => entry.name)
  }
  return nodeFs.readdir(path, options)
}

/**
 * Stat a path. ctx.fs has no numeric mtime, so its opaque version is hashed
 * into a stable pseudo-mtime used only for cache fingerprint comparisons.
 */
export async function stat(path) {
  if (active !== null) {
    let info
    try {
      info = await active.fs.stat(await resolveTarget(path))
    } catch (error) {
      if (error?.code === 'FS_NOT_FOUND') throw missingError(path, 'stat')
      throw error
    }
    if (info === undefined || info === null) throw missingError(path, 'stat')
    return {
      isFile: () => info.type === 'file',
      isDirectory: () => info.type === 'directory',
      size: typeof info.size === 'number' ? info.size : 0,
      mtimeMs: pseudoMtime(info),
      version: info.version,
    }
  }
  return nodeFs.stat(path)
}

/** ctx.fs has no mkdir; recursive directory creation stays a Node primitive. */
export async function mkdir(path, options) {
  return nodeFs.mkdir(path, options)
}

/** Remove a file through ctx.fs.deleteFile (directories fall back to Node). */
export async function rm(path, options = {}) {
  if (active !== null) {
    let info
    try {
      info = await active.fs.stat(await resolveTarget(path))
    } catch (error) {
      if (!isMissingFsError(error)) throw error
      info = undefined
    }
    if (info === undefined || info === null) {
      if (options.force === true) return undefined
      throw missingError(path, 'unlink')
    }
    if (info.type === 'file') {
      try {
        return await active.fs.deleteFile(await resolveTarget(path), undefined, undefined, activePolicy())
      } catch (error) {
        if (isMissingFsError(error) && options.force === true) return undefined
        if (error?.code === 'FS_STALE_VERSION' || error?.code === 'FS_NOT_FOUND') throw missingError(path, 'unlink')
        throw error
      }
    }
  }
  return nodeFs.rm(path, options)
}

/** Worktree linking/copying primitives are not part of the ctx.fs API. */
export async function cp(source, destination, options) {
  return nodeFs.cp(source, destination, options)
}

export async function symlink(target, path, type) {
  return nodeFs.symlink(target, path, type)
}

/**
 * Atomic complete-file replacement through ctx.fs.writeText (which stages,
 * fsyncs and renames internally). Returns false when ctx.fs is not active so
 * the caller can use the Node temp+rename fallback.
 */
export async function writeAtomicViaContextFs(file, text) {
  if (active === null) return false
  const target = await resolveTarget(file)
  const policy = activePolicy()
  const write = async () => {
    let info
    try {
      info = await active.fs.stat(target)
    } catch (error) {
      if (error?.code === 'FS_NOT_FOUND') info = undefined
      else throw error
    }
    if (info !== undefined && info !== null && info.type !== 'file') {
      throw new Error(`cannot write project file over non-file target: ${file}`)
    }
    const expected = info !== undefined && info !== null
      ? { kind: 'replaceIfVersion', version: info.version }
      : { kind: 'createIfAbsent' }
    await active.fs.writeText(target, text, expected, undefined, policy)
  }
  try {
    await write()
    return true
  } catch (error) {
    if (error?.code !== 'FS_STALE_VERSION' && error?.code !== 'FS_NOT_OBSERVED') throw error
    await write()
    return true
  }
}

/** True when ctx.fs is wired for this plugin process. */
export function hasContextFs() {
  return active !== null
}
