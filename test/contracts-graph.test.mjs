import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

async function writeRawModule(project, module) {
  const dir = join(project.dir, '.dsh', 'project', 'modules')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${module.id}.md`)
  const text = [
    '---',
    `id: ${module.id}`,
    `title: ${module.title ?? module.id}`,
    `path: ${module.path ?? `packages/${module.id}`}`,
    `owner: ${module.owner ?? ''}`,
    `status: ${module.status ?? 'active'}`,
    `deps: [${(module.deps ?? []).join(', ')}]`,
    'tags: []',
    'updated: 2026-12-18T00:00:00.000Z',
    '---',
    '',
    '## 模块目标',
    `${module.id} goal`,
    '',
    '## 对外提供',
    'contract',
    '',
    '## 当前下一步',
    'next',
    '',
  ].join('\n')
  await writeFile(file, text, 'utf8')
  return file
}

test('project_module update rejects unknown, self, and cyclic deps with the full dependency path', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-deps' },
  )
  try {
    for (const id of ['alpha', 'beta']) {
      await app.executeTool('project_module', { action: 'update', id, title: id, path: `packages/${id}` })
    }
    const betaFile = join(project.dir, '.dsh', 'project', 'modules', 'beta.md')
    const betaBefore = await readFile(betaFile, 'utf8')
    await assert.rejects(
      app.executeTool('project_module', { action: 'update', id: 'alpha', deps: ['ghost'] }),
      /unknown module dependencies for "alpha": ghost/,
    )
    await assert.rejects(
      app.executeTool('project_module', { action: 'update', id: 'alpha', deps: ['alpha'] }),
      /module dependency cycle: alpha → alpha/,
    )
    await app.executeTool('project_module', { action: 'update', id: 'gamma', title: 'gamma', path: 'packages/gamma', deps: ['beta'] })
    await assert.rejects(
      app.executeTool('project_module', { action: 'update', id: 'beta', deps: ['gamma'] }),
      /module dependency cycle: beta → gamma → beta/,
    )
    assert.equal(await readFile(betaFile, 'utf8'), betaBefore, 'rejected dependency updates must not rewrite the card')

    const valid = await app.executeTool('project_module', { action: 'update', id: 'gamma', deps: ['alpha'] })
    assert.deepEqual(valid.module.deps, ['alpha'])
    const state = await app.apiJson('/dsh-project/api/state', { sessionId: 'session-deps' })
    assert.equal(state.body.graph.ok, true)
    assert.deepEqual(state.body.modules.find((module) => module.id === 'gamma').deps, ['alpha'])
    assert.equal(state.body.modules.find((module) => module.id === 'beta').deps.length, 0)
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('structured contracts persist, render in module skills, and contractsSkill is dependency-ordered and stable', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-contracts' },
  )
  try {
    await app.executeTool('project_module', { action: 'update', id: 'core', title: 'Core', path: 'packages/core', goal: 'Core goal' })
    await app.executeTool('project_module', { action: 'update', id: 'ui', title: 'UI', path: 'packages/ui', deps: ['core'], goal: 'UI goal' })
    await app.executeTool('project_module', { action: 'update', id: 'app', title: 'App', path: 'packages/app', deps: ['ui'], goal: 'App goal' })

    const coreContract = await app.executeTool('project_remember', {
      type: 'contract',
      title: '核心存储接口',
      body: '这是自由正文，描述接口语义与边界。',
      status: 'breaking',
      module: 'core',
      key: 'core-api',
      version: '2.0.0',
      breaking: 'Removed legacy field old_id; callers must send id.',
      migration: '1) Update clients to send id. 2) Remove old_id fallback.',
      tags: ['storage'],
    })
    const projectContract = await app.executeTool('project_remember', {
      type: 'contract',
      title: '项目级事件规范',
      body: '事件命名与投递语义保持自由正文。',
      status: 'active',
      module: 'none',
      key: 'project-log',
      version: '1.0.0',
    })
    await app.executeTool('project_remember', {
      type: 'contract',
      title: 'UI 组件接口',
      body: '按钮属性和主题 token 约定。',
      status: 'active',
      module: 'ui',
      key: 'ui-button',
      version: '1.2.0',
      breaking: 'Theme token button-bg renamed to button-surface.',
      migration: 'Replace button-bg with button-surface in theme overrides.',
    })
    await app.executeTool('project_remember', {
      type: 'contract',
      title: '应用壳接口',
      body: '应用壳插槽约定。',
      status: 'proposed',
      module: 'app',
      key: 'app-shell',
      version: '0.9.0',
    })

    const state = await app.apiJson('/dsh-project/api/state', { sessionId: 'session-contracts' })
    const coreEntry = state.body.entries.find((entry) => entry.id === coreContract.id)
    assert.equal(coreEntry.key, 'core-api')
    assert.equal(coreEntry.version, '2.0.0')
    assert.equal(coreEntry.breaking, 'Removed legacy field old_id; callers must send id.')
    assert.equal(coreEntry.migration, '1) Update clients to send id. 2) Remove old_id fallback.')
    assert.equal(coreEntry.status, 'breaking')

    const exported = await app.executeTool('project_export', { target: 'contracts' })
    assert.deepEqual(exported.written.map((item) => item.name), ['project-contracts'])
    const contractsFile = join(project.dir, '.dsh', 'skills', 'project-contracts', 'SKILL.md')
    const skill = await readFile(contractsFile, 'utf8')
    assert.match(skill, /按模块依赖拓扑顺序稳定输出/)
    const projectIndex = skill.indexOf('## 项目级 / 未归属模块')
    const coreIndex = skill.indexOf('## 模块 core')
    const uiIndex = skill.indexOf('## 模块 ui')
    const appIndex = skill.indexOf('## 模块 app')
    assert.ok(projectIndex >= 0 && coreIndex > projectIndex && uiIndex > coreIndex && appIndex > uiIndex)
    assert.match(skill, /键：project-log · 版本：1\.0\.0/)
    assert.match(skill, /键：core-api · 版本：2\.0\.0/)
    assert.match(skill, /破坏性摘要：Removed legacy field old_id; callers must send id\./)
    assert.match(skill, /迁移步骤：1\) Update clients to send id\. 2\) Remove old_id fallback\./)
    assert.match(skill, /破坏性摘要：Theme token button-bg renamed to button-surface\./)
    assert.ok(skill.includes(projectContract.id))

    // Updating only timestamps/cards must not reshuffle the generated skill.
    await app.executeTool('project_module', {
      action: 'update',
      id: 'core',
      title: 'Core',
      path: 'packages/core',
      goal: 'Core goal',
    })
    await app.executeTool('project_export', { target: 'contracts' })
    assert.equal(await readFile(contractsFile, 'utf8'), skill)

    await app.executeTool('project_export', { target: 'modules' })
    const coreModuleSkill = await readFile(
      join(project.dir, '.dsh', 'skills', 'module-core', 'SKILL.md'),
      'utf8',
    )
    assert.match(coreModuleSkill, /core-api@2\.0\.0/)
    assert.match(coreModuleSkill, /破坏性摘要：Removed legacy field old_id/)
    assert.match(coreModuleSkill, /迁移步骤：1\) Update clients to send id\./)
  } finally {
    app.dispose()
    await project.dispose()
  }
})

test('dependency graph API highlights breaking chains and surfaces cycles/dangling deps as errors', async () => {
  const project = await makeProject()
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-graph' },
  )
  try {
    await app.executeTool('project_module', { action: 'update', id: 'core', title: 'Core', path: 'packages/core' })
    await app.executeTool('project_module', { action: 'update', id: 'ui', title: 'UI', path: 'packages/ui', deps: ['core'] })
    await app.executeTool('project_module', { action: 'update', id: 'app', title: 'App', path: 'packages/app', deps: ['ui'] })
    await app.executeTool('project_remember', {
      type: 'contract',
      title: '核心存储接口',
      body: 'breaking contract body',
      status: 'breaking',
      module: 'core',
      key: 'core-api',
      version: '2.0.0',
      breaking: 'Removed legacy field old_id.',
      migration: 'Use id.',
    })
    const state = await app.apiJson('/dsh-project/api/state', { sessionId: 'session-graph' })
    const graph = state.body.graph
    assert.equal(graph.ok, true)
    const byId = new Map(graph.nodes.map((node) => [node.id, node]))
    assert.equal(byId.get('core').breakingContracts.length, 1)
    assert.equal(byId.get('core').breakingContracts[0].key, 'core-api')
    assert.equal(byId.get('core').onBreakingChain, true)
    assert.equal(byId.get('ui').onBreakingChain, true)
    assert.equal(byId.get('app').onBreakingChain, true)
    assert.ok(graph.edges.some((edge) => edge.from === 'app' && edge.to === 'ui' && edge.breaking === true))
    assert.ok(graph.edges.some((edge) => edge.from === 'ui' && edge.to === 'core' && edge.breaking === true))
    assert.deepEqual(
      graph.breakingChains.map((chain) => chain.path),
      [
        ['app', 'ui', 'core'],
        ['ui', 'core'],
      ],
    )
    assert.ok(graph.breakingChains.every((chain) => chain.contracts[0].key === 'core-api'))
  } finally {
    app.dispose()
    await project.dispose()
  }

  const invalidProject = await makeProject()
  await writeRawModule(invalidProject, { id: 'bad-a', deps: ['bad-b'] })
  await writeRawModule(invalidProject, { id: 'bad-b', deps: ['bad-a', 'ghost'] })
  const invalidApp = await createHarness(
    invalidProject.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    { sessionId: 'session-invalid-graph' },
  )
  try {
    const state = await invalidApp.apiJson('/dsh-project/api/state', { sessionId: 'session-invalid-graph' })
    const graph = state.body.graph
    assert.equal(graph.ok, false)
    assert.ok(graph.errors.some((error) => error.includes('dependency-cycle: bad-a → bad-b → bad-a')))
    assert.ok(graph.errors.some((error) => error.includes('unknown dependency: bad-b → ghost')))
    assert.deepEqual(graph.dangling, [{ module: 'bad-b', dep: 'ghost' }])
    assert.deepEqual(graph.cycles, [['bad-a', 'bad-b', 'bad-a']])
    const list = await invalidApp.executeCommand('module', 'list')
    assert.equal(list.kind, 'success')
    assert.match(list.text, /Dependency errors:/)
    assert.match(list.text, /dependency-cycle: bad-a → bad-b → bad-a/)
    assert.match(list.text, /unknown dependency: bad-b → ghost/)
    const audit = await invalidApp.executeTool('project_audit', {})
    assert.ok(audit.issues.some((issue) => issue.code === 'dependency-cycle'))
    assert.ok(audit.issues.some((issue) => issue.code === 'unknown-dependency'))
  } finally {
    invalidApp.dispose()
    await invalidProject.dispose()
  }
})
