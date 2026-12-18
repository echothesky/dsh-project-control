/**
 * Layered character-budgeted brief assembly and sourced injection rendering.
 * @module dsh-project/lib/brief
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
import { BRIEF_TTL_MS, clip, digestOf, escapeFrame, isEntryExpired, moduleMapLine, modulesFor, readEntries, readOptional } from './store.js'
// ---------------------------------------------------------------------------
// brief assembly
// ---------------------------------------------------------------------------

export const briefCache = new Map()

export function countByType(entries) {
  const counts = {
    total: entries.length,
    activeTotal: 0,
    inactiveTotal: 0,
    decision: 0,
    constraint: 0,
    glossary: 0,
    question: 0,
    contract: 0,
    note: 0,
  }
  for (const entry of entries) {
    if (entry.status !== 'active') {
      counts.inactiveTotal += 1
      continue
    }
    counts.activeTotal += 1
    if (Object.hasOwn(counts, entry.type)) counts[entry.type] += 1
  }
  return counts
}

/** Keep blocks by priority until the character budget is exhausted. */
export function assembleBrief(blocks, maxChars) {
  const kept = []
  let total = 0
  for (const block of blocks) {
    if (block === null || block.text.length === 0) continue
    const cost = (kept.length === 0 ? 0 : 1) + block.text.length
    if (block.priority >= 9 || total + cost <= maxChars) {
      kept.push(block)
      total += cost
    }
  }
  return kept.map((block) => block.text).join('\n')
}

export async function buildBrief(project, config, binding = null) {
  if (!project.hasProject) return null
  // Only the entry scan is cached; `brief.notes.md` is a human-pinned file that must be
  // picked up on the very next request, so it is read fresh every time.
  const cached = briefCache.get(project.dir)
  let entries
  if (cached !== undefined && Date.now() - cached.at < BRIEF_TTL_MS) {
    entries = cached.entries
  } else {
    entries = await readEntries(project.dir)
    briefCache.set(project.dir, { at: Date.now(), entries })
  }
  const modules = binding !== null && binding.modules !== undefined ? binding.modules : await modulesFor(project.dir)
  const bound = binding !== null ? binding.module : null
  if (entries.length === 0 && modules.length === 0) return null
  const notes = await readOptional(join(project.dir, 'brief.notes.md'))
  const active = entries.filter((entry) => entry.status === 'active' && !isEntryExpired(entry))
  const counts = countByType(entries)
  const moduleId = bound !== null ? bound.id : null
  const scoped = (list) => (moduleId === null ? [] : list.filter((entry) => entry.module === moduleId))
  const global = (list) => list.filter((entry) => entry.module === null || entry.module === undefined)
  const moduleEntries = moduleId === null ? [] : active.filter((entry) => entry.module === moduleId)
  // Contracts are status-bearing (proposed/breaking), so they are read from every entry
  // rather than from the active-only slice.
  const moduleAllEntries = moduleId === null ? [] : entries.filter((entry) => entry.module === moduleId)

  const blocks = []
  const goal = notes === null ? '' : clip(notes, 200)
  if (goal.length > 0) {
    const labeled = /^(目标|铁律|目标\/铁律)[：:]/.test(goal)
    blocks.push({ priority: 0, text: labeled ? goal : `目标/铁律：${goal}` })
  }

  if (bound !== null) {
    const head = [`模块：${bound.id}${bound.title !== bound.id ? `（${clip(bound.title, 40)}）` : ''}`]
    if (bound.goal.length > 0) head.push(`模块目标：${clip(bound.goal, 120)}`)
    if (bound.nextStep.length > 0) head.push(`下一步：${clip(bound.nextStep, 100)}`)
    blocks.push({ priority: 1, text: head.join('\n') })

    const moduleConstraints = scoped(active).filter((entry) => entry.type === 'constraint').slice(0, 3)
    if (moduleConstraints.length > 0) {
      blocks.push({
        priority: 2,
        text: ['模块约束：', ...moduleConstraints.map((entry) => `- ${clip(entry.title, 80)}`)].join('\n'),
      })
    }
    const moduleDecisions = moduleEntries.filter((entry) => entry.type === 'decision').slice(0, 3)
    if (moduleDecisions.length > 0) {
      blocks.push({
        priority: 3,
        text: ['模块决策：', ...moduleDecisions.map((entry) => `- ${entry.id} ${clip(entry.title, 60)}`)].join('\n'),
      })
    }
    const moduleQuestions = moduleEntries.filter((entry) => entry.type === 'question').slice(0, 2)
    if (moduleQuestions.length > 0) {
      blocks.push({
        priority: 4,
        text: ['模块未决：', ...moduleQuestions.map((entry) => `- ${clip(entry.title, 70)}`)].join('\n'),
      })
    }

    const moduleContracts = moduleAllEntries.filter((entry) => entry.type === 'contract').slice(0, 3)
    if (moduleContracts.length > 0) {
      blocks.push({
        priority: 2,
        text: [
          '模块契约：',
          ...moduleContracts.map((entry) => `- ${entry.id} [${entry.status}] ${clip(entry.title, 60)}`),
        ].join('\n'),
      })
    }

    // A dependency's breaking contract is the integration risk the bound module
    // must know about before it changes anything.
    const depIds = Array.isArray(bound.deps) ? bound.deps : []
    const dependencyBreaking = entries.filter(
      (entry) =>
        entry.type === 'contract' &&
        entry.status === 'breaking' &&
        entry.module !== moduleId &&
        depIds.includes(entry.module ?? ''),
    )
    if (dependencyBreaking.length > 0) {
      blocks.push({
        priority: 2,
        text: [
          '依赖契约变更：',
          ...dependencyBreaking.slice(0, 3).map((entry) => `- ${entry.module} ${clip(entry.title, 60)}`),
        ].join('\n'),
      })
    }
  }

  // Unbound sessions in a modular project are integration sessions: they see
  // project-level entries and the module map, not every module's memory.
  // With no modules every entry is project-level, so global(active) === active.
  const globalActive = global(active)
  const constraints = globalActive.filter((entry) => entry.type === 'constraint').slice(0, 5)
  if (constraints.length > 0) {
    blocks.push({
      priority: 5,
      text: ['硬约束：', ...constraints.map((entry) => `- ${clip(entry.title, 80)}`)].join('\n'),
    })
  }

  const decisions = globalActive.filter((entry) => entry.type === 'decision').slice(0, 3)
  if (decisions.length > 0) {
    blocks.push({
      priority: 6,
      text: ['最近决策：', ...decisions.map((entry) => `- ${entry.id} ${clip(entry.title, 60)}`)].join('\n'),
    })
  }

  const questions = globalActive.filter((entry) => entry.type === 'question').slice(0, 3)
  if (questions.length > 0) {
    blocks.push({
      priority: 7,
      text: ['未决问题：', ...questions.map((entry) => `- ${clip(entry.title, 70)}`)].join('\n'),
    })
  }

  if (moduleId === null) {
    const breaking = entries
      .filter((entry) => entry.type === 'contract' && entry.status === 'breaking')
      .slice(0, 5)
    if (breaking.length > 0) {
      blocks.push({
        priority: 5,
        text: [
          '契约告警：',
          ...breaking.map((entry) => `- ${entry.module ?? 'project'} ${clip(entry.title, 60)}`),
        ].join('\n'),
      })
    }
  }

  if (modules.length > 0 && bound === null) blocks.push({ priority: 8, text: moduleMapLine(modules) })

  blocks.push({
    priority: 9,
    text:
      `索引：共 ${counts.total} 条（活跃 ${counts.activeTotal} / 非活跃 ${counts.inactiveTotal}）· ` +
      `活跃分类：决策 ${counts.decision} / 约束 ${counts.constraint} / 术语 ${counts.glossary} / ` +
      `问题 ${counts.question} / 契约 ${counts.contract} / 笔记 ${counts.note} · ` +
      '用法：project_recall(query, type?, module?, limit?)',
  })

  const text = assembleBrief(blocks, config.maxBriefChars)
  const scopedDecisions = moduleId === null ? decisions : moduleEntries.filter((entry) => entry.type === 'decision').slice(0, 3)
  const scopedQuestions = moduleId === null ? questions : moduleEntries.filter((entry) => entry.type === 'question').slice(0, 3)
  const depIds = bound !== null && Array.isArray(bound.deps) ? bound.deps : []
  const scopedContracts = entries.filter(
    (entry) =>
      entry.type === 'contract' &&
      (moduleId === null || entry.module === moduleId || depIds.includes(entry.module ?? '')),
  )
  return {
    text,
    digest: digestOf(text),
    counts,
    briefChars: text.length,
    notes: goal,
    module: moduleId,
    moduleTitle: bound !== null ? bound.title : null,
    moduleNextStep: bound !== null ? bound.nextStep : '',
    moduleStatus: bound !== null ? bound.status : null,
    modules: modules.map((module) => ({ id: module.id, title: module.title, status: module.status })),
    decisions: scopedDecisions.map((entry) => ({ id: entry.id, title: entry.title })),
    questions: scopedQuestions.map((entry) => ({ id: entry.id, title: entry.title })),
    contracts: scopedContracts.map((entry) => ({
      id: entry.id,
      module: entry.module,
      title: entry.title,
      status: entry.status,
    })),
  }
}

export async function writeBriefFile(project, brief) {
  try {
    await writeAtomicFile(join(project.dir, 'brief.md'), `${brief.text}\n`)
  } catch {
    // brief.md is a human-readable mirror; failure is non-fatal
  }
}

export async function refreshBriefMirror(project, config, binding) {
  const brief = await buildBrief(project, config, binding)
  if (brief !== null) await writeBriefFile(project, brief)
  return brief
}

export function renderInjection(brief, alreadyInjected) {
  const form = alreadyInjected ? 'brief-update' : 'brief'
  const head = alreadyInjected ? '项目简报已更新（以下内容覆盖此前的项目简报）' : '项目简报（自动生成；细节用 project_recall 查询）'
  return [
    `<system-reminder data-dsh-project="${form}" data-digest="${brief.digest}">`,
    escapeFrame(head),
    '',
    escapeFrame(brief.text),
    '</system-reminder>',
  ].join('\n')
}

export function renderInheritedInjection(brief, alreadyInjected) {
  const form = alreadyInjected ? 'inherited-update' : 'inherited'
  const head = alreadyInjected
    ? '子会话只读项目简报已更新（通过父会话继承模块绑定；不要写入项目记忆，新事实请回报父会话）'
    : '子会话只读项目简报（通过父会话继承模块绑定；不要写入项目记忆，新事实请回报父会话）'
  // Digest the content, not the update label, so an unchanged brief is not
  // re-injected as an "update" on every step.
  const digest = digestOf(`inherited\0${brief.text}`)
  const text = [
    `<system-reminder data-dsh-project="${form}" data-digest="${digest}">`,
    escapeFrame(head),
    '',
    escapeFrame(brief.text),
    '</system-reminder>',
  ].join('\n')
  return { text, digest, form }
}
