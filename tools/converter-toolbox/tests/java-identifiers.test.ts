import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('Unicode 范围表可由 JDK 21 全码点重复生成，源码不漂移', (t) => {
  const java = spawnSync('java', ['-version'], { encoding: 'utf8' })
  if (java.status !== 0) {
    if (process.env.CI) assert.fail('CI 必须提供 JDK 21。')
    t.skip('缺少 JDK 21。')
    return
  }
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      fileURLToPath(new URL('../scripts/generate-java-identifiers.mts', import.meta.url)),
      '--check',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(result.status, 0, result.stderr || result.stdout)
})
