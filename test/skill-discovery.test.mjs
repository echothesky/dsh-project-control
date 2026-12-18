import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness, makeProject } from './helpers/harness.mjs'

test('explicit skill provider discovers exported skills from a nested subdirectory without .git', async () => {
  const project = await makeProject({ markMemory: true })
  let provider = null
  const app = await createHarness(
    project.dir,
    { autoExport: false, autoRecall: false, usageTracking: false },
    {
      sessionId: 'session-skill-root',
      services: {
        skills: {
          registerProvider(create) {
            provider = create({ signal: new AbortController().signal, invalidate() {} })
            return () => {
              provider = null
            }
          },
        },
      },
    },
  )
  const nested = join(project.dir, 'packages', 'deep', 'nested')
  const unrelated = await mkdtemp(join(tmpdir(), 'dsh-project-no-memory-'))
  try {
    assert.ok(provider, 'plugin should register its explicit project skill provider')
    await mkdir(nested, { recursive: true })
    await app.executeTool('project_remember', {
      type: 'decision',
      title: '子目录技能发现探针',
      body: '用于验证无 .git 时仍可从项目根发现技能。',
      module: 'none',
    })
    const exported = await app.executeTool('project_export', { target: 'all' })
    assert.deepEqual(
      exported.written.map((item) => item.name).sort(),
      ['project-contracts', 'project-memory'],
    )
    const listed = await provider.list({ cwd: nested })
    assert.equal(listed.complete, false, 'results are intentionally non-cacheable for direct-edit freshness')
    assert.deepEqual(listed.candidates.map((item) => item.name), ['project-contracts', 'project-memory'])
    for (const candidate of listed.candidates) {
      assert.equal(candidate.provider, 'dsh-project-control-skills')
      assert.equal(typeof candidate.description, 'string')
      assert.ok(candidate.description.length > 0)
      assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
      assert.equal(candidate.rank, 320)
      assert.ok(candidate.locator.file.startsWith(join(project.dir, '.dsh', 'skills')))
      const definition = await provider.get(candidate, { cwd: nested })
      assert.equal(definition.name, candidate.name)
      assert.equal(definition.provider, candidate.provider)
      assert.equal(typeof definition.content, 'string')
      assert.match(definition.content, /^---\nname: /)
    }
    const memory = await provider.get(listed.candidates.find((item) => item.name === 'project-memory'))
    assert.match(memory.content, /# 项目记忆/)
    assert.match(memory.content, /project_audit/)
    assert.deepEqual((await provider.list({ cwd: unrelated })).candidates, [])
    assert.deepEqual((await provider.list({})).candidates, [])
  } finally {
    app.dispose()
    await project.dispose()
    await rm(unrelated, { recursive: true, force: true })
  }
})
