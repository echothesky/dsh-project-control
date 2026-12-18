/**
 * Read-only inheritance for subagent/team sessions: parent binding lookup, injected session state, digest visibility and the single write guard.
 * @module dsh-project/lib/subagent-binding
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
  deactivateContextFs,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
} from './io.js'
import { withProjectWriteLock, writeAtomicFile } from './lock.js'
import { SOURCE_KIND, modulesFor, readSessionBindings, resolveBinding } from './store.js'
/**
 * Subagent/team members inherit their parent's module binding. An explicit
 * binding on the child wins; when the parent is not live, its persisted
 * explicit binding is still honored. Nested subagents walk the lineage.
 */
export async function resolveBindingWithInheritance(ctx, session, project) {
  const modules = await modulesFor(project.dir)
  if (modules.length === 0) return { module: null, source: 'none', modules }
  const bindings = await readSessionBindings(project.dir)
  const own = bindings[session.id]?.module
  if (typeof own === 'string') {
    const found = modules.find((module) => module.id === own)
    if (found !== undefined) return { module: found, source: 'explicit', modules }
  }

  const parentId = session.header?.parentSession
  if (typeof parentId === 'string' && parentId.length > 0) {
    const parent = ctx.sessions.get(parentId)
    if (parent !== undefined) {
      const inherited = await resolveBindingWithInheritance(ctx, parent, project)
      if (inherited.module !== null) return { module: inherited.module, source: 'inherited', modules }
    } else {
      const persistedParent = bindings[parentId]?.module
      if (typeof persistedParent === 'string') {
        const found = modules.find((module) => module.id === persistedParent)
        if (found !== undefined) return { module: found, source: 'inherited', modules }
      }
    }
  }
  return resolveBinding(ctx, session, project)
}

// ---------------------------------------------------------------------------
// session state and injection
// ---------------------------------------------------------------------------

export const sessionState = new WeakMap()

export function stateFor(session) {
  let state = sessionState.get(session)
  if (state === undefined) {
    state = {
      digest: null,
      injected: false,
      pendingResume: false,
      turnsSinceHandoff: null,
      autoRecallSeen: new Set(),
    }
    sessionState.set(session, state)
  }
  return state
}

/** The digest of the last injected brief still visible in derived history, if any. */
export function visibleBriefDigest(session) {
  try {
    let found = null
    for (const message of session.deriveMessages()) {
      const source = message?.source
      if (
        source?.kind === SOURCE_KIND &&
        source.form !== 'auto-recall' &&
        typeof source.digest === 'string'
      ) {
        found = source.digest
      }
    }
    return found
  } catch {
    return null
  }
}

export function visibleAutoRecallDigest(session) {
  try {
    let found = null
    for (const message of session.deriveMessages()) {
      const source = message?.source
      if (
        source?.kind === SOURCE_KIND &&
        source.form === 'auto-recall' &&
        typeof source.digest === 'string'
      ) {
        found = source.digest
      }
    }
    return found
  } catch {
    return null
  }
}

export function makeInjectedMessage(text, digest, form) {
  const content = [{ type: 'text', text }]
  const source = { kind: SOURCE_KIND, form, digest }
  try {
    return createUserMessage({ content, source })
  } catch {
    return { role: 'user', content, source }
  }
}

export function sessionCwd(ctx, session) {
  try {
    return ctx.workingDirectory.get(session)
  } catch {
    return session?.header?.cwd ?? null
  }
}

export function emptyToolResult(name) {
  return { hits: [], total: 0, hint: `${name} requires an owning agent session.` }
}
export function isSubagentSession(session) {
  const header = session?.header ?? {}
  return (
    header.origin === 'subagent' ||
    (header.parentSession !== undefined && (header.delegationDepth ?? 0) > 0)
  )
}

/** Single guard for every tool/command path that persists project memory. */
export function assertWritable(config, feature, session) {
  if (config.readOnly) {
    throw new Error(`dsh-project is configured read-only; ${feature} is disabled`)
  }
  if (isSubagentSession(session)) {
    throw new Error(
      `dsh-project: subagent/team sessions inherit read-only project memory; ${feature} is disabled. Report new facts to the parent session instead.`,
    )
  }
}
