import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

test('manifest accepts DSH 0.4.0-rc.1 while retaining the verified 0.3 line', () => {
  const range = '^0.3.0-rc.3 || ^0.4.0-rc.1'
  assert.equal(manifest.engines.dsh, range)
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-llm'], range)
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-tools'], range)
  assert.equal(manifest.dsh.compatibility.dshReleases['0.3.0-rc.3'], 'compatible')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.3.0-rc.4'], 'compatible')
  assert.equal(manifest.dsh.compatibility.dshReleases['0.4.0-rc.1'], 'compatible')
})
