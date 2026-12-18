/**
 * Session/module handoff snapshots, activity collection, periodic counters and compaction resume rendering.
 * @module dsh-project/lib/handoff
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
import { assembleBrief, buildBrief } from './brief.js'
import { PROJECT_DIR, clip, digestOf, escapeFrame, nowIso, projectFor, readOptional, resolveBinding } from './store.js'
import { assertWritable, sessionCwd, stateFor } from './subagent-binding.js'
// ---------------------------------------------------------------------------
// handoff: compaction continuity
// ---------------------------------------------------------------------------

export const FILE_TOOLS = new Set(['read', 'write', 'edit'])
export const handoffMemory = new Map()
export const handoffJobs = new Map()
export const turnJobs = new Map()
export const HANDOFF_RECENT_MS = 24 * 60 * 60 * 1000

export function filePathFromArguments(raw) {
  try {
    const args = JSON.parse(raw)
    if (args !== null && typeof args === 'object') {
      for (const key of ['file_path', 'path']) {
        if (typeof args[key] === 'string' && args[key].trim().length > 0) return args[key].trim()
      }
    }
  } catch {
    // tool arguments are model-authored JSON; malformed input simply yields no path
  }
  return null
}

/** Derive the recent activity a compacted session cannot afford to lose. */
export function displayProjectPath(filePath, cwd, projectRoot) {
  if (filePath === null) return null
  try {
    const absolute = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd ?? '.', filePath)
    if (typeof projectRoot === 'string' && projectRoot.length > 0) {
      const relativePath = relative(projectRoot, absolute)
      if (relativePath.startsWith('..') || isAbsolute(relativePath)) return null
      return relativePath.split('\\').join('/')
    }
    return filePath
  } catch {
    return null
  }
}

export function collectActivity(session, options = {}) {
  let lastUser = ''
  const activeFiles = []
  try {
    const messages = session.deriveMessages()
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      // Only direct human prompts count as "the last instruction"; runtime context and
      // plugin-injected reminders carry their own sources.
      if (message?.role === 'user' && lastUser === '' && message.source?.kind === 'user') {
        const text = (message.content ?? [])
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join(' ')
          .trim()
        if (text.length > 0) lastUser = clip(text, 200)
        continue
      }
      if (message?.role !== 'assistant' || activeFiles.length >= 5) continue
      for (const block of message.content ?? []) {
        if (block?.type !== 'tool-call' || !FILE_TOOLS.has(block.name)) continue
        const display = displayProjectPath(filePathFromArguments(block.arguments), options.cwd, options.projectRoot)
        if (display !== null && !activeFiles.includes(display)) activeFiles.push(display)
        if (activeFiles.length >= 5) break
      }
    }
  } catch {
    // activity is best-effort; a derivation failure yields an empty snapshot
  }
  return { lastUser, activeFiles }
}

/** Read the live goal objective when the optional goal service is composed. */
export function readGoalObjective(ctx, agent) {
  try {
    const goals = ctx.get('goals')
    const view = goals?.get?.(agent)
    if (view === undefined || view === null) return ''
    for (const key of ['objective', 'title', 'text']) {
      if (typeof view[key] === 'string' && view[key].trim().length > 0) return clip(view[key], 200)
    }
  } catch {
    // the goal service is optional in some compositions
  }
  return ''
}

export function parseHandoff(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const out = { generated: '', reason: '', session: '', module: null, nextStep: '', activeFiles: [] }
  const generated = /^generated:\s*(.+)$/m.exec(text)
  if (generated !== null) out.generated = generated[1].trim()
  const reason = /^reason:\s*(.+)$/m.exec(text)
  if (reason !== null) out.reason = reason[1].trim()
  const session = /^session:\s*(.+)$/m.exec(text)
  if (session !== null) out.session = session[1].trim()
  const module = /^module:\s*(.+)$/m.exec(text)
  if (module !== null) {
    const value = module[1].trim()
    out.module = value.length > 0 && value !== 'null' ? value : null
  }
  const next = /## 下一步\n([\s\S]*?)(?=\n## |$)/.exec(text)
  if (next !== null) out.nextStep = clip(next[1], 200)
  const files = /## 活跃文件\n([\s\S]*?)(?=\n## |$)/.exec(text)
  if (files !== null) {
    out.activeFiles = files[1]
      .split('\n')
      .map((line) => line.replace(/^[-*]\s*/, '').trim())
      .filter((line) => line.length > 0 && line !== '（无）')
  }
  return out
}

/**
 * Handoffs are per session. Module-bound sessions additionally mirror their
 * latest snapshot into a module-scoped file so a new session in the same module
 * can pick it up. The old globally shared `handoff/latest.md` is read only as a
 * same-session legacy fallback; unrelated sessions can never claim it.
 */
export function handoffKey(id) {
  const text = String(id ?? '')
  if (/^[A-Za-z0-9._-]{1,120}$/.test(text) && text !== '.' && text !== '..') return text
  return `h-${createHash('sha256').update(text).digest('hex').slice(0, 32)}`
}

export function sessionHandoffFile(projectDir, sessionId) {
  return join(projectDir, 'handoff', 'sessions', `${handoffKey(sessionId)}.md`)
}

export function moduleHandoffFile(projectDir, moduleId) {
  return join(projectDir, 'handoff', 'modules', `${handoffKey(moduleId)}.md`)
}

export function turnStateFile(projectDir, sessionId) {
  return join(projectDir, 'handoff', 'sessions', `${handoffKey(sessionId)}.turns.json`)
}

export async function readTurnCount(projectDir, sessionId) {
  const text = await readOptional(turnStateFile(projectDir, sessionId))
  if (text === null) return 0
  try {
    const parsed = JSON.parse(text)
    return Number.isInteger(parsed?.turnsSinceHandoff) && parsed.turnsSinceHandoff >= 0
      ? parsed.turnsSinceHandoff
      : 0
  } catch {
    return 0
  }
}

export async function writeTurnCount(projectDir, sessionId, count) {
  try {
    await writeAtomicFile(
      turnStateFile(projectDir, sessionId),
      `${JSON.stringify({ schemaVersion: 1, session: sessionId, turnsSinceHandoff: count }, null, 2)}\n`,
    )
  } catch {
    // Cadence persistence is best-effort; an in-memory count still works.
  }
}

export async function readHandoffFile(file, projectDir) {
  const handoff = parseHandoff(await readOptional(file))
  if (handoff === null) return null
  handoff.path = relative(projectDir, file).split('\\').join('/')
  handoff.displayPath = `${PROJECT_DIR}/${handoff.path}`
  return handoff
}

export async function readHandoffForSession(projectDir, sessionId, moduleId = null) {
  const own = await readHandoffFile(sessionHandoffFile(projectDir, sessionId), projectDir)
  if (own !== null && own.session === sessionId) return own

  // v0.2 and earlier wrote one global latest.md. Honor it only for the exact
  // session that produced it; otherwise it would leak unrelated task state.
  const legacy = await readHandoffFile(join(projectDir, 'handoff', 'latest.md'), projectDir)
  if (legacy !== null && legacy.session === sessionId) return legacy

  if (moduleId !== null && moduleId !== undefined) {
    const module = await readHandoffFile(moduleHandoffFile(projectDir, moduleId), projectDir)
    if (module !== null && module.module === moduleId) return module
  }
  return null
}

export function previousNextStep(handoff) {
  if (handoff === null || typeof handoff.nextStep !== 'string' || handoff.nextStep.length === 0) return ''
  if (handoff.nextStep === '（未设置）') return ''
  const stamp = Date.parse(handoff.generated ?? '')
  if (!Number.isFinite(stamp)) return ''
  return Date.now() - stamp < HANDOFF_RECENT_MS ? handoff.nextStep : ''
}

export async function buildHandoff(ctx, project, brief, session, agent, options) {
  const activity = collectActivity(session, { cwd: options.cwd, projectRoot: project.root })
  const previous = await readHandoffForSession(project.dir, session.id, brief?.module ?? null)
  const notes = brief?.notes ?? ''
  const decisions = brief?.decisions ?? []
  const questions = brief?.questions ?? []
  const goal = readGoalObjective(ctx, agent) || notes
  const moduleId = brief?.module ?? null
  const moduleTitle = brief?.moduleTitle ?? null
  const explicitNext = options.nextStep ?? previousNextStep(previous)
  const nextStep = clip(explicitNext.length > 0 ? explicitNext : (brief?.moduleNextStep ?? ''), 200)
  const reason = options.reason ?? 'manual'
  const lines = [
    '---',
    `generated: ${nowIso()}`,
    `session: ${session.id}`,
    `reason: ${reason}`,
    `module: ${moduleId ?? 'null'}`,
    '---',
    '',
    '## 目标',
    goal.length > 0 ? goal : '（未设置：编辑 brief.notes.md）',
    '',
    ...(moduleId !== null
      ? [
          '## 模块',
          `${moduleId}${moduleTitle !== null && moduleTitle !== moduleId ? `（${moduleTitle}）` : ''}${
            brief?.moduleStatus !== null && brief?.moduleStatus !== undefined ? ` · ${brief.moduleStatus}` : ''
          }`,
          '',
        ]
      : []),
    ...(Array.isArray(brief?.contracts) && brief.contracts.length > 0
      ? [
          '## 契约',
          ...brief.contracts
            .slice(0, 6)
            .map((item) => `- ${item.module ?? 'project'} [${item.status}] ${clip(item.title, 60)}`),
          '',
        ]
      : []),
    '## 下一步',
    nextStep.length > 0 ? nextStep : '（未设置）',
    '',
    '## 未决问题',
    ...(questions.length > 0 ? questions.map((item) => `- ${clip(item.title, 80)}`) : ['- （无）']),
    '',
    '## 最近决策',
    ...(decisions.length > 0 ? decisions.map((item) => `- ${item.id} ${clip(item.title, 60)}`) : ['- （无）']),
    '',
    '## 活跃文件',
    ...(activity.activeFiles.length > 0 ? activity.activeFiles.map((file) => `- ${file}`) : ['- （无）']),
    '',
    '## 最近指令',
    activity.lastUser.length > 0 ? clip(activity.lastUser, 200) : '（无）',
    '',
  ]
  return {
    text: lines.join('\n'),
    meta: {
      generated: nowIso(),
      reason,
      module: moduleId,
      nextStep: nextStep.length > 0 ? nextStep : '',
      activeFiles: activity.activeFiles,
      openQuestions: questions.length,
    },
  }
}

export async function writeHandoff(projectDir, sessionId, moduleId, text) {
  const file = await writeAtomicFile(sessionHandoffFile(projectDir, sessionId), text)
  if (moduleId !== null && moduleId !== undefined) {
    try {
      await writeAtomicFile(moduleHandoffFile(projectDir, moduleId), text)
    } catch {
      // The session snapshot is canonical; a module mirror failure must not lose it.
    }
  }
  return file
}

export async function performHandoff(ctx, config, session, agent, options = {}) {
  assertWritable(config, 'handoff writes', session)
  const cwd = sessionCwd(ctx, session)
  if (cwd === null) throw new Error('cannot resolve the session working directory')
  const project = await projectFor(cwd)
  return withProjectWriteLock(project.dir, async () => {
    await mkdir(join(project.dir, 'entries'), { recursive: true })
    const target = { ...project, hasProject: true }
    const binding = await resolveBinding(ctx, session, target)
    const brief = await buildBrief(target, config, binding)
    const result = await buildHandoff(ctx, target, brief, session, agent, { ...options, cwd, projectRoot: project.root })
    const moduleId = brief?.module ?? null
    const file = await writeHandoff(project.dir, session.id, moduleId, result.text)
    const relPath = relative(project.dir, file).split('\\').join('/')
    handoffMemory.set(session.id, {
      ...result.meta,
      session: session.id,
      path: relPath,
      displayPath: `${PROJECT_DIR}/${relPath}`,
    })
    stateFor(session).turnsSinceHandoff = 0
    await writeTurnCount(project.dir, session.id, 0)
    return {
      ...result.meta,
      path: relPath,
    }
  })
}

export function renderResume(brief, handoff, config) {
  const blocks = []
  if (brief.notes.length > 0) {
    const goal = clip(brief.notes, 70).replace(/^目标[：:]\s*/, '')
    blocks.push({ priority: 0, text: `目标：${goal}` })
  }
  if (brief.module !== null && brief.module !== undefined) {
    const title = brief.moduleTitle !== null && brief.moduleTitle !== brief.module ? `（${clip(brief.moduleTitle, 30)}）` : ''
    blocks.push({ priority: 1, text: `模块：${brief.module}${title}` })
  }
  const nextStepText =
    handoff !== null && handoff.nextStep.length > 0 && handoff.nextStep !== '（未设置）'
      ? handoff.nextStep
      : (brief.moduleNextStep ?? '')
  if (nextStepText.length > 0) {
    blocks.push({ priority: 2, text: `下一步：${clip(nextStepText, 80)}` })
  }
  if (handoff !== null && handoff.activeFiles.length > 0) {
    blocks.push({ priority: 3, text: `活跃文件：${clip(handoff.activeFiles.join(', '), 80)}` })
  }
  const decisions = brief.decisions.slice(0, 2).map((item) => clip(item.title, 36))
  if (decisions.length > 0) blocks.push({ priority: 4, text: `最近决策：${decisions.join(' / ')}` })
  const breaking = (brief.contracts ?? []).filter((item) => item.status === 'breaking').slice(0, 2)
  if (breaking.length > 0) {
    blocks.push({ priority: 4, text: `契约变更：${breaking.map((item) => clip(item.title, 30)).join(' / ')}` })
  }
  const handoffPath = handoff !== null && typeof handoff.displayPath === 'string' ? handoff.displayPath : ''
  blocks.push({
    priority: 9,
    text: `细节：project_recall("关键词")${handoffPath.length > 0 ? ` 或 read ${handoffPath}` : ''}`,
  })
  const body = assembleBrief(blocks, config.resumeBriefChars)
  const digest = digestOf(body)
  return `<system-reminder data-dsh-project="resume" data-digest="${digest}">\n（上下文已压缩）继续工作所需的项目状态：\n${escapeFrame(body)}\n</system-reminder>`
}
