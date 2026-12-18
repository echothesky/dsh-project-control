/**
 * Git worktree provider integration (ctx.subprocess/ctx.sandbox), worktree tracking records, manual close/list and optional stale cleanup.
 * @module dsh-project/lib/worktrees
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { watch as watchFileSystem } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  activateContextFs,
  cp,
  currentSandboxPolicy,
  deactivateContextFs,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
} from './io.js'
import { withProjectWriteLock, writeAtomicFile } from './lock.js'
import { PROJECT_STATE_SCHEMA_VERSION, isPlainObject } from './governance.js'
import { nowIso, pathKind, readOptional, writeSessionBinding } from './store.js'
/**
 * Share the project state with a worktree checkout. A directory junction keeps one
 * canonical `.dsh/project`; filesystems that reject junctions fall back to a
 * snapshot copy so the new session still starts with memory.
 */
export async function linkWorktreeMemory(project, worktreePath) {
  const target = join(worktreePath, '.dsh')
  if ((await pathKind(target)) !== null) return 'kept'
  await mkdir(join(worktreePath, '.dsh'), { recursive: true })
  try {
    await symlink(join(project.root, '.dsh'), target, 'junction')
    return 'linked'
  } catch {
    await cp(project.dir, join(target, 'project'), { recursive: true })
    return 'copied'
  }
}

export const execFileAsync = promisify(execFile)

export function resolveProcessSandboxPolicy(ctx, session) {
  try {
    const provider = ctx?.get?.('sandboxPolicy')
    if (provider === undefined || typeof provider.resolve !== 'function') return undefined
    try {
      return provider.resolve(session !== undefined && session !== null ? { session } : undefined)
    } catch {
      return provider.resolve()
    }
  } catch {
    return undefined
  }
}

/**
 * Run a literal argv git command. Production compositions use
 * `ctx.subprocess` (confined with the session/deployment sandbox policy when
 * available); minimal/test compositions fall back to `execFile` with
 * `windowsHide` and the same timeout buffer.
 */
export async function runGit(ctx, cwd, args, options = {}) {
  const subprocess = ctx?.get?.('subprocess')
  if (subprocess && typeof subprocess.spawn === 'function' && typeof subprocess.resolveExecutable === 'function') {
    const callerSignal = options.signal
    const timeoutSignal = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? AbortSignal.timeout(options.timeoutMs)
      : undefined
    const signal = callerSignal !== undefined && timeoutSignal !== undefined
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : callerSignal ?? timeoutSignal
    const executable = await subprocess.resolveExecutable('git', undefined, signal)
    let argv = [executable, ...args]
    const policy = currentSandboxPolicy() ?? resolveProcessSandboxPolicy(ctx, options.session)
    const sandbox = ctx?.get?.('sandbox')
    if (policy !== undefined && policy.mode !== 'danger-full-access' && typeof sandbox?.confine === 'function') {
      const confined = await sandbox.confine(argv, policy, signal)
      if (Array.isArray(confined?.argv)) argv = confined.argv
    }
    const child = subprocess.spawn({
      argv,
      cwd,
      env: { ...(options.env ?? {}), GIT_TERMINAL_PROMPT: '0' },
      ...(signal !== undefined ? { signal } : {}),
      graceMs: 3000,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: options.maxBuffer ?? 8 * 1024 * 1024 },
        stderr: { maxBytes: 2 * 1024 * 1024 },
      },
    })
    try {
      const outcome = await child.done
      const stdout = child.collected?.stdout?.readFrom(0) ?? { text: '', lossy: false }
      const stderr = child.collected?.stderr?.readFrom(0) ?? { text: '', lossy: false }
      if (stdout.lossy || stderr.lossy) {
        throw new Error(`git ${args.join(' ')} output exceeded the configured buffer`)
      }
      if (outcome.exitCode !== 0) {
        const error = new Error(
          `git ${args.join(' ')} failed (${outcome.signal ?? outcome.exitCode}): ${stderr.text.trim()}`,
        )
        error.exitCode = outcome.exitCode
        error.stdout = stdout.text
        error.stderr = stderr.text
        throw error
      }
      return { stdout: stdout.text, stderr: stderr.text }
    } finally {
      try {
        child.terminate()
      } catch {
        // already exited
      }
      await child.waitForExit().catch(() => undefined)
    }
  }
  const result = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(Number.isFinite(options.timeoutMs) ? { timeout: options.timeoutMs } : {}),
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

/** Walk up from `startDir` to the nearest directory containing `.git`. */
export async function findGitRoot(startDir) {
  let dir = resolve(startDir)
  for (let depth = 0; depth < 64; depth += 1) {
    if ((await pathKind(join(dir, '.git'))) !== null) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return null
}

/** Branch + checkout paths are siblings of the repository, outside its working tree. */
export function worktreeTarget(repoRoot, moduleId) {
  const stamp = Date.now().toString(36)
  const safe = moduleId.replace(/[^a-z0-9-]/g, '-').slice(0, 24)
  return {
    branch: `dsh-${safe}-${stamp}`,
    path: join(dirname(repoRoot), '.dsh-worktrees', `${basename(repoRoot)}-${safe}-${stamp}`),
  }
}

export async function createGitWorktree(ctx, repoRoot, moduleId, signal) {
  const target = worktreeTarget(repoRoot, moduleId)
  await mkdir(dirname(target.path), { recursive: true })
  await runGit(ctx, repoRoot, ['worktree', 'add', '-b', target.branch, target.path], { signal })
  const { stdout } = await runGit(ctx, target.path, ['rev-parse', 'HEAD'], { signal, maxBuffer: 1024 * 1024 })
  return { ...target, baseCommit: stdout.trim(), repositoryRoot: repoRoot }
}

export async function removeGitWorktree(ctx, repoRoot, path, branch, options = {}) {
  try {
    await runGit(ctx, repoRoot, ['worktree', 'remove', '--force', '--', path], { signal: options.signal })
  } catch {
    // best effort: a failed cleanup leaves the checkout for the user to inspect
  }
  try {
    await runGit(ctx, repoRoot, ['branch', '-D', '--', branch], { signal: options.signal })
  } catch {
    // best effort
  }
}

export const WORKTREES_FILE = 'worktrees.json'

export function worktreesStateFile(projectDir) {
  return join(projectDir, WORKTREES_FILE)
}

export function emptyWorktreesState() {
  return { schemaVersion: PROJECT_STATE_SCHEMA_VERSION, updatedAt: '', worktrees: [] }
}

export async function readWorktreesState(projectDir) {
  const text = await readOptional(worktreesStateFile(projectDir))
  if (text === null) return emptyWorktreesState()
  try {
    const parsed = JSON.parse(text)
    if (isPlainObject(parsed) && Array.isArray(parsed.worktrees)) {
      return { schemaVersion: PROJECT_STATE_SCHEMA_VERSION, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '', worktrees: parsed.worktrees.filter(isPlainObject) }
    }
  } catch {
    // corrupt tracking state restarts empty; canonical memory files stay intact
  }
  return emptyWorktreesState()
}

export async function writeWorktreesState(projectDir, state) {
  state.schemaVersion = PROJECT_STATE_SCHEMA_VERSION
  state.updatedAt = nowIso()
  await writeAtomicFile(worktreesStateFile(projectDir), `${JSON.stringify(state, null, 2)}\n`)
  return state
}

export async function recordTrackedWorktree(projectDir, record) {
  return withProjectWriteLock(projectDir, async () => {
    const state = await readWorktreesState(projectDir)
    state.worktrees = state.worktrees.filter((item) => item.sessionId !== record.sessionId && item.path !== record.path)
    state.worktrees.push(record)
    return writeWorktreesState(projectDir, state)
  })
}

export async function worktreeHasLocalChanges(ctx, record, options = {}) {
  const status = await runGit(ctx, record.path, ['status', '--porcelain'], {
    timeoutMs: 15000,
    signal: options.signal,
  })
  // `.dsh` is the plugin-owned memory junction/snapshot inside the checkout,
  // never user work; ignore it for dirty detection.
  return status.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0 && !/^\?\? \.dsh(\/|$)/.test(line))
    .length > 0
}

export async function removeWorktreeMemoryAttachment(record) {
  if (record.memory !== 'linked' && record.memory !== 'copied') return
  const attachment = join(record.path, '.dsh')
  try {
    if ((await pathKind(attachment)) !== null) await rm(attachment, { recursive: true, force: true })
  } catch {
    // worktree removal below reports any remaining obstruction
  }
}

export async function inspectTrackedWorktree(ctx, record, config, now) {
  const exists = (await pathKind(record.path)) === 'dir'
  let dirty = null
  if (exists) {
    try {
      dirty = await worktreeHasLocalChanges(ctx, record, { timeoutMs: 10000 })
    } catch {
      dirty = null
    }
  }
  const created = Date.parse(record.createdAt ?? '')
  const ageDays = Number.isFinite(created) ? (now - created) / 86400000 : 0
  return {
    id: String(record.id ?? record.sessionId ?? record.path),
    sessionId: String(record.sessionId ?? ''),
    moduleId: String(record.moduleId ?? ''),
    path: String(record.path ?? ''),
    branch: String(record.branch ?? ''),
    repositoryRoot: String(record.repositoryRoot ?? ''),
    createdAt: String(record.createdAt ?? ''),
    ageDays: Math.round(ageDays * 10) / 10,
    exists,
    dirty,
    live: ctx.agents?.get?.(record.sessionId) !== undefined,
    stale: config.worktreeAutoCleanupDays > 0 && ageDays > config.worktreeAutoCleanupDays,
  }
}

export async function listTrackedWorktrees(ctx, projectDir, config) {
  const state = await readWorktreesState(projectDir)
  const now = Date.now()
  const items = []
  for (const record of state.worktrees) items.push(await inspectTrackedWorktree(ctx, record, config, now))
  return items.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
}

export async function closeTrackedWorktree(ctx, project, config, record, options = {}) {
  const liveAgent = ctx.agents?.get?.(record.sessionId)
  if (liveAgent !== undefined && options.force !== true) {
    throw new Error(`worktree session ${record.sessionId} is still live; archive/close it first or pass force: true`)
  }
  if (liveAgent !== undefined && options.force === true && typeof liveAgent.dispose === 'function') {
    await liveAgent.dispose().catch(() => undefined)
  }
  const exists = (await pathKind(record.path)) === 'dir'
  let dirty = false
  if (exists) {
    try {
      dirty = await worktreeHasLocalChanges(ctx, record, { signal: options.signal })
    } catch (error) {
      if (options.force !== true) {
        throw new Error(`cannot inspect worktree ${record.path}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  if (exists && dirty && options.force !== true) {
    throw new Error(`worktree ${record.path} has uncommitted changes; commit/stash them or pass force: true to discard them`)
  }
  if (exists) await removeWorktreeMemoryAttachment(record)
  if (exists) {
    await runGit(
      ctx,
      record.repositoryRoot,
      ['worktree', 'remove', ...(options.force === true ? ['--force'] : []), '--', record.path],
      { timeoutMs: 30000, signal: options.signal },
    )
  } else {
    try {
      await runGit(ctx, record.repositoryRoot, ['worktree', 'prune'], { timeoutMs: 15000, signal: options.signal })
    } catch {
      // repository may be gone; removing the stale tracking record still helps
    }
  }
  let branchDeleted = false
  let branchKept = false
  try {
    await runGit(ctx, record.repositoryRoot, ['branch', '-d', '--', record.branch], { timeoutMs: 15000, signal: options.signal })
    branchDeleted = true
  } catch {
    branchKept = true
  }
  await withProjectWriteLock(project.dir, async () => {
    const state = await readWorktreesState(project.dir)
    state.worktrees = state.worktrees.filter((item) => item.id !== record.id && item.sessionId !== record.sessionId)
    await writeWorktreesState(project.dir, state)
  })
  return {
    id: record.id,
    sessionId: record.sessionId,
    moduleId: record.moduleId,
    path: record.path,
    branch: record.branch,
    removed: true,
    existed: exists,
    branchDeleted,
    branchKept,
    forced: options.force === true,
  }
}

export async function autoCleanupStaleWorktrees(ctx, project, config, session, options = {}) {
  if (config.worktreeAutoCleanupDays <= 0) return { checked: 0, removed: [] }
  const state = await readWorktreesState(project.dir)
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const removed = []
  for (const record of state.worktrees) {
    const created = Date.parse(record.createdAt ?? '')
    if (!Number.isFinite(created) || now - created <= config.worktreeAutoCleanupDays * 86400000) continue
    if (ctx.agents?.get?.(record.sessionId) !== undefined) continue
    try {
      removed.push(await closeTrackedWorktree(ctx, project, config, record, { signal: options.signal }))
    } catch {
      // dirty/missing repository or live branch errors keep the record for the next sweep
    }
  }
  return { checked: state.worktrees.length, removed }
}

/** Create a new session for a module; with `worktree` it gets an isolated checkout. */
export async function openModuleSession(ctx, project, module, options = {}) {
  const modulePath = typeof module.path === 'string' ? module.path.trim() : ''
  if (modulePath.length === 0) throw new Error(`module "${module.id}" has no path; set one before opening a session`)
  const moduleDir = resolve(project.root, modulePath)
  if ((await pathKind(moduleDir)) !== 'dir') throw new Error(`module path does not exist: ${moduleDir}`)
  const agents = ctx.get('agents')
  if (agents === undefined) throw new Error('agent service is unavailable in this composition')

  const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
  const agentOptions =
    selection !== null &&
    selection !== undefined &&
    typeof selection.provider === 'string' &&
    typeof selection.model === 'string'
      ? { provider: selection.provider, model: selection.model }
      : undefined
  const createAgent = (cwd) =>
    agents.create({
      sessionId: `session-${randomUUID()}`,
      meta: { cwd },
      ...(agentOptions !== undefined ? { agentOptions } : {}),
    })

  if (options.worktree !== true) {
    const handle = await createAgent(moduleDir)
    return { sessionId: handle.agent.id, cwd: moduleDir, worktree: null }
  }

  const repoRoot = await findGitRoot(moduleDir)
  if (repoRoot === null) throw new Error(`worktree isolation requires a Git repository containing ${moduleDir}`)
  // The desktop profile does not mount the `worktrees` service, so the git CLI is the
  // fallback; when the service is composed it owns policy, cleanup, and cwd publication.
  const worktrees = ctx.get('worktrees')
  const handle = await createAgent(moduleDir)
  let created
  let viaService = false
  try {
    if (worktrees !== undefined) {
      viaService = true
      const safe = module.id.replace(/[^a-z0-9-]/g, '-').slice(0, 24)
      const result = await worktrees.create(
        handle.agent,
        { name: `dsh-${safe}-${Date.now().toString(36)}` },
        options.signal,
      )
      created = {
        path: result.path,
        branch: result.branch,
        baseCommit: result.baseCommit,
        repositoryRoot: result.repositoryRoot,
      }
    } else {
      created = await createGitWorktree(ctx, repoRoot, module.id, options.signal)
    }
    const memory = await linkWorktreeMemory(project, created.path)
    const inWorktree = resolve(created.path, modulePath)
    const finalCwd = (await pathKind(inWorktree)) === 'dir' ? inWorktree : created.path
    if (finalCwd !== created.path) {
      try {
        await ctx.workingDirectory.set(handle.agent, finalCwd, options.signal)
      } catch {
        // the explicit binding below still points the session at its module
      }
    }
    await withProjectWriteLock(project.dir, () => writeSessionBinding(project.dir, handle.agent.id, module.id))
    const trackedRecord = {
      id: `wt-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      sessionId: handle.agent.id,
      moduleId: module.id,
      path: created.path,
      branch: created.branch,
      repositoryRoot: created.repositoryRoot,
      baseCommit: created.baseCommit,
      createdAt: nowIso(),
      memory,
      via: viaService ? 'service' : 'git',
    }
    let tracked = true
    try {
      await recordTrackedWorktree(project.dir, trackedRecord)
    } catch (error) {
      tracked = false
      try {
        ctx.logger?.warn?.('dsh-project: worktree created but tracking record failed: %o', error)
      } catch {
        // tracking failure must not hide the created worktree path
      }
    }
    return {
      sessionId: handle.agent.id,
      cwd: finalCwd,
      worktree: { ...created, memory, via: viaService ? 'service' : 'git', tracked, id: trackedRecord.id, createdAt: trackedRecord.createdAt },
    }
  } catch (error) {
    try {
      await handle.dispose()
    } catch {
      // disposing is best-effort; the error below is the actionable one
    }
    if (!viaService && created !== undefined) await removeGitWorktree(ctx, repoRoot, created.path, created.branch, { signal: options.signal })
    throw new Error(`worktree isolation failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
