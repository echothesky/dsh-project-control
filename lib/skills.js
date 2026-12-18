/**
 * Generated on-demand skills and explicit project-root skill discovery provider.
 * @module dsh-project/lib/skills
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
import { countByType } from './brief.js'
import { clip, moduleDependencyOrder, modulesFor, readEntries, unquote } from './store.js'
// ---------------------------------------------------------------------------
// skills export: on-demand knowledge under <projectRoot>/.dsh/skills
// ---------------------------------------------------------------------------

export const SKILL_DIR = join('.dsh', 'skills')

/** JSON string literals are valid YAML scalars, so quotes/colons stay safe. */
export function yamlString(value) {
  return JSON.stringify(String(value))
}

export function skillFrontmatter(skillName, description, whenToUse) {
  return [
    '---',
    `name: ${skillName}`,
    `description: ${yamlString(description)}`,
    ...(whenToUse !== undefined ? [`whenToUse: ${yamlString(whenToUse)}`] : []),
    '---',
    '',
  ].join('\n')
}

export function moduleSkill(module, entries) {
  const moduleEntries = entries.filter((entry) => entry.module === module.id)
  const contracts = moduleEntries.filter((entry) => entry.type === 'contract')
  const constraints = moduleEntries.filter((entry) => entry.type === 'constraint' && entry.status === 'active').slice(0, 6)
  const decisions = moduleEntries.filter((entry) => entry.type === 'decision' && entry.status === 'active').slice(0, 6)
  const questions = moduleEntries.filter((entry) => entry.type === 'question' && entry.status === 'active').slice(0, 4)
  const lines = [
    skillFrontmatter(
      `module-${module.id}`,
      `${module.id}（${module.title}）：${clip(module.goal.length > 0 ? module.goal : module.title, 90)}`,
      `当任务涉及模块 ${module.id}${module.path.length > 0 ? `（${module.path}）` : ''}，或需要该模块的契约、约束与近期决策时`,
    ),
    `# 模块：${module.id}（${module.title}）`,
    '',
    `- 路径：${module.path || '（未设置）'}`,
    `- 负责人：${module.owner || '（未设置）'}`,
    `- 状态：${module.status}`,
    `- 依赖：${module.deps.length > 0 ? module.deps.join(', ') : '（无）'}`,
    ...(module.nextStep.length > 0 ? ['', '## 当前下一步', module.nextStep] : []),
    ...(module.goal.length > 0 ? ['', '## 模块目标', module.goal] : []),
    ...(module.contract.length > 0 ? ['', '## 对外提供', module.contract] : []),
    ...(contracts.length > 0
      ? [
          '',
          '## 契约',
          ...contracts
            .slice()
            .sort((a, b) => String(a.key ?? a.id).localeCompare(String(b.key ?? b.id)) || a.id.localeCompare(b.id))
            .map((entry) => {
              const label = `${entry.key ? `${entry.key}${entry.version ? `@${entry.version}` : ''} · ` : ''}${entry.id} ${entry.title}（${entry.path}）`
              const lines = [`- [${entry.status}] ${label}`]
              if (entry.breaking) lines.push(`  - 破坏性摘要：${entry.breaking}`)
              if (entry.migration) lines.push(`  - 迁移步骤：${entry.migration}`)
              return lines
            })
            .flat(),
        ]
      : []),
    ...(constraints.length > 0 ? ['', '## 约束', ...constraints.map((entry) => `- ${entry.id} ${entry.title}`)] : []),
    ...(decisions.length > 0 ? ['', '## 近期决策', ...decisions.map((entry) => `- ${entry.id} ${entry.title}`)] : []),
    ...(questions.length > 0 ? ['', '## 未决问题', ...questions.map((entry) => `- ${entry.id} ${entry.title}`)] : []),
    '',
    '## 详细检索',
    `调用 project_recall(query, module: "${module.id}") 取条目摘要；完整正文在 .dsh/project/entries/ 下。`,
    `模块卡：.dsh/project/modules/${module.id}.md — 需要改目标/下一步时用 project_module update。`,
    '',
  ]
  return { name: `module-${module.id}`, text: lines.join('\n') }
}

export function contractsSkill(entries, modules) {
  const contracts = entries
    .filter((entry) => entry.type === 'contract')
    .slice()
    .sort((a, b) => String(a.key ?? `~${a.id}`).localeCompare(String(b.key ?? `~${b.id}`)) || a.id.localeCompare(b.id))
  const knownIds = new Set(modules.map((module) => module.id))
  const unassigned = contracts.filter((entry) => entry.module === null || entry.module === undefined || !knownIds.has(entry.module))
  const orderedModules = moduleDependencyOrder(modules)
  const detail = (entry) => {
    const lines = [
      `- [${entry.status}] ${entry.key ?? entry.id}${entry.version ? ` v${entry.version}` : ''} — ${entry.title} (${entry.id})`,
      `  - 键：${entry.key ?? '（未设置）'} · 版本：${entry.version ?? '（未设置）'}`,
    ]
    if (entry.breaking) lines.push(`  - 破坏性摘要：${entry.breaking}`)
    if (entry.migration) lines.push(`  - 迁移步骤：${entry.migration}`)
    lines.push(`  - 条目：${entry.id} · ${entry.path}`)
    return lines
  }
  const sections = []
  if (unassigned.length > 0) {
    sections.push('## 项目级 / 未归属模块', '', ...unassigned.flatMap(detail), '')
  }
  for (const module of orderedModules) {
    const owned = contracts.filter((entry) => entry.module === module.id)
    if (owned.length === 0) continue
    sections.push(
      `## 模块 ${module.id}（${module.title}）`,
      module.deps.length > 0 ? `- 依赖：${module.deps.join(', ')}` : '- 依赖：（无）',
      '',
      ...owned.flatMap(detail),
      '',
    )
  }
  const lines = [
    skillFrontmatter(
      'project-contracts',
      '项目契约总览：各模块对外接口、状态与破坏性变更',
      '集成、跨模块改动或需要确认接口是否兼容时',
    ),
    '# 项目契约总览',
    '',
    '> 按模块依赖拓扑顺序稳定输出（被依赖模块在前）；同名条目按 key、id 排序，摘要与迁移步骤来自结构化契约字段。',
    '',
    ...(contracts.length === 0
      ? ['（暂无契约条目）']
      : sections),
    '',
    '破坏性变更（breaking）需要在依赖模块的会话里确认破坏性摘要与迁移步骤。',
    '',
  ]
  return { name: 'project-contracts', text: lines.join('\n') }
}

export function projectSkill(project, modules, entries) {
  const counts = countByType(entries)
  const lines = [
    skillFrontmatter(
      'project-memory',
      '项目记忆库使用说明：模块、契约、决策、交接与检索方式',
      '开始新会话、需要了解项目状态或恢复上下文时',
    ),
    '# 项目记忆',
    `- 项目目录：${project.dir}`,
    `- 条目：共 ${counts.total}（活跃 ${counts.activeTotal} / 非活跃 ${counts.inactiveTotal}）· ` +
      `活跃分类：决策 ${counts.decision} / 约束 ${counts.constraint} / 术语 ${counts.glossary} / ` +
      `问题 ${counts.question} / 契约 ${counts.contract} / 笔记 ${counts.note}`,
    `- 模块：${modules.length > 0 ? modules.map((module) => `${module.id}(${module.status})`).join(', ') : '（无）'}`,
    '',
    '## 怎么用',
    '- 检索：`project_recall(query, type?, module?, limit?)`，默认只看当前绑定模块；`module: "*"` 跨模块。本地 BM25F 索引是可删除重建的派生缓存，索引缺失/损坏/关闭时自动回退 Markdown 扫描；`scope` 支持路径前缀、glob、模块 id 与 `tag:<模块标签>`。',
    '- 记录：`project_remember(type, title, body, ...)`，type 可为 decision / constraint / glossary / question / contract / note；可选 `reviewAfter` / `expiresAt` / `confidence`。过期条目默认不进入简报、普通召回与自动召回，显式 `status` 才可检索。',
    '- 契约：`type: "contract"` 可带结构化字段 `key` / `version` / `breaking` / `migration`，自由正文保留；`project-contracts` 技能按依赖拓扑稳定输出。',
    '- 模块：`project_module` 的 list / get / update / bind / open；`deps` 必须指向已有模块且拒绝自依赖/环；`/module use <id>` 切换绑定。',
    '- 治理：`project_audit` 或 `/project doctor` 只报告过期、重复、断链、孤立/未知模块与依赖环；`project_review` / `/project prune` 预览始终可用，归档/恢复默认关闭，需配置 `reviewEnabled: true`，备份可在 `reviews/<backupId>/` 回滚。',
    '- 交接：`project_handoff` 或 `/handoff`；压缩结束后会自动写 handoff 并注入 resume 简报。',
    '',
    '## 目录',
    '- `.dsh/project/brief.notes.md`：人工置顶的目标 / 铁律',
    '- `.dsh/project/entries/<type>/`：条目',
    '- `.dsh/project/modules/`：模块卡',
    '- `.dsh/project/handoff/sessions/<session>.md`：当前会话的交接快照',
    '- `.dsh/project/cache/search-index-v1.json`、`cache/auto-recall-stats.json`、`usage.json`：可删除重建的索引、自动召回统计与访问统计旁路文件',
    '- `.dsh/project/reviews/<backupId>/`：`project_review` 归档备份与 manifest',
    '',
  ]
  return { name: 'project-memory', text: lines.join('\n') }
}

export async function exportSkills(project, modules, entries, options = {}) {
  const target = options.target ?? 'all'
  const skills = []
  if (target === 'modules' || target === 'all') {
    for (const module of modules) {
      if (options.module !== undefined && module.id !== options.module) continue
      skills.push(moduleSkill(module, entries))
    }
  }
  if (target === 'contracts' || target === 'all') skills.push(contractsSkill(entries, modules))
  if (target === 'project' || target === 'all') skills.push(projectSkill(project, modules, entries))
  const written = skills.map((skill) => {
    const dir = join(project.root, SKILL_DIR, skill.name)
    const file = join(dir, 'SKILL.md')
    const path = relative(project.root, file).split('\\').join('/')
    return { name: skill.name, path, file, text: skill.text }
  })
  if (options.dryRun !== true) {
    await withProjectWriteLock(project.dir, async () => {
      for (const item of written) await writeAtomicFile(item.file, item.text)
    })
  }
  return written.map(({ name, path }) => ({ name, path }))
}

export function parseSkillFrontmatterValue(raw) {
  const text = String(raw ?? '').trim()
  if (text.startsWith('"')) {
    try {
      return JSON.parse(text)
    } catch {
      return unquote(text)
    }
  }
  return unquote(text)
}

export function parseSkillDocument(text) {
  const source = String(text ?? '')
  if (!source.startsWith('---')) return null
  const end = source.indexOf('\n---', 3)
  if (end < 0) return null
  const meta = {}
  for (const line of source.slice(3, end).split('\n')) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    meta[line.slice(0, index).trim()] = parseSkillFrontmatterValue(line.slice(index + 1))
  }
  if (typeof meta.name !== 'string' || meta.name.length === 0) return null
  if (typeof meta.description !== 'string' || meta.description.length === 0) return null
  return {
    name: meta.name,
    description: meta.description,
    ...(typeof meta.whenToUse === 'string' && meta.whenToUse.length > 0 ? { whenToUse: meta.whenToUse } : {}),
  }
}

export async function findSkillProjectRoot(startDir) {
  let dir = resolve(String(startDir ?? '.'))
  for (let depth = 0; depth < 64; depth += 1) {
    let hasProjectMarker = false
    for (const marker of [join(dir, '.git'), join(dir, '.dsh', 'project')]) {
      try {
        await stat(marker)
        hasProjectMarker = true
        break
      } catch {
        // try the next marker / parent
      }
    }
    if (hasProjectMarker) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return null
}

/**
 * Explicit skill provider that finds `<projectRoot>/.dsh/project` by walking up
 * from the viewing cwd instead of relying on a `.git` marker. This closes the
 * subdirectory-session discovery gap without editing the global filesystem
 * skill provider's static roots. Results are intentionally non-cacheable so
 * re-exports and direct edits appear on the next skills lookup.
 */
export function createProjectSkillProvider() {
  return {
    name: 'dsh-project-control-skills',
    async list(options = {}) {
      if (typeof options.cwd !== 'string' || options.cwd.length === 0) return { candidates: [], complete: false }
      let root = null
      try {
        root = await findSkillProjectRoot(options.cwd)
      } catch {
        root = null
      }
      if (root === null) return { candidates: [], complete: false }
      const skillsDir = join(root, '.dsh', 'skills')
      let dirEntries
      try {
        dirEntries = await readdir(skillsDir, { withFileTypes: true })
      } catch {
        return { candidates: [], complete: false }
      }
      const candidates = []
      for (const entry of dirEntries) {
        let file = null
        if (entry.isDirectory()) file = join(skillsDir, entry.name, 'SKILL.md')
        else if (entry.isFile() && entry.name.endsWith('.md')) file = join(skillsDir, entry.name)
        if (file === null) continue
        let text
        try {
          text = await readFile(file, 'utf8')
        } catch {
          continue
        }
        const parsed = parseSkillDocument(text)
        if (parsed === null) continue
        candidates.push({
          name: parsed.name,
          description: parsed.description,
          ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
          invocation: { modelInvocable: true, userInvocable: true },
          source: 'dsh-project',
          provider: 'dsh-project-control-skills',
          rank: 320,
          path: file,
          resourceBase: { kind: 'directory', path: dirname(file) },
          locator: { file },
        })
      }
      candidates.sort((left, right) => left.name.localeCompare(right.name))
      return { candidates, complete: false }
    },
    async get(candidate) {
      const file = candidate?.locator?.file
      if (typeof file !== 'string') return undefined
      let content
      try {
        content = await readFile(file, 'utf8')
      } catch {
        return undefined
      }
      const { locator: _locator, ...skill } = candidate
      return { ...skill, content }
    },
  }
}

// ---------------------------------------------------------------------------
// auto export: debounced refresh of the generated skills after a write
// ---------------------------------------------------------------------------

export const exportTimers = new Map()

export async function runAutoExport(ctx, project, config) {
  if (config.readOnly) return
  if (!project.hasProject) return
  const modules = await modulesFor(project.dir)
  const entries = await readEntries(project.dir)
  if (modules.length === 0 && entries.length === 0) return
  const written = await exportSkills(project, modules, entries, { target: 'all' })
  try {
    ctx.logger.info?.(`dsh-project: auto-exported ${written.length} skill(s)`)
  } catch {
    // logging must never fail a write
  }
}

/** Coalesce bursts of writes into one export per project root. */
export function scheduleAutoExport(ctx, config, project) {
  if (config.autoExport !== true) return
  const key = project.root
  const previous = exportTimers.get(key)
  if (previous !== undefined) clearTimeout(previous)
  const timer = setTimeout(() => {
    exportTimers.delete(key)
    void runAutoExport(ctx, project, config).catch((error) => {
      try {
        ctx.logger.warn('dsh-project: auto-export failed: %o', error)
      } catch {
        // logging must never fail a write
      }
    })
  }, config.autoExportDelayMs)
  if (typeof timer.unref === 'function') timer.unref()
  exportTimers.set(key, timer)
}

export function clearAutoExports() {
  for (const timer of exportTimers.values()) clearTimeout(timer)
  exportTimers.clear()
}
