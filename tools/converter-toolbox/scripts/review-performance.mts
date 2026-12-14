import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpus } from 'node:os'
import { runOperation } from '../src/core/operations.ts'
import { ToolError } from '../src/core/errors.ts'

// Same synthetic samples, fresh process per run, three runs per sample. No timing assertions.
const scenario = process.argv[2]
if (scenario) {
  const n = Number(process.argv[3])
  let input: string
  if (scenario === 'same')
    input = JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: i, name: 'row' })))
  else if (scenario === 'sparse')
    input = JSON.stringify(
      Array.from({ length: n }, (_, i) => ({ id: i, ['k' + Math.floor(i / 100)]: i })),
    )
  else if (scenario === 'growing')
    input = JSON.stringify(Array.from({ length: n }, (_, i) => ({ ['k' + i]: i })))
  else if (scenario === 'wide')
    input = JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => ['k' + i, i])))
  else if (scenario === 'collision')
    input = JSON.stringify(Array.from({ length: n }, (_, i) => ({ ['x' + '-'.repeat(i + 1)]: i })))
  else if (scenario === 'url') input = JSON.stringify({ q: '&'.repeat(n) })
  else if (scenario === 'java-budget') input = JSON.stringify({ ['x'.repeat(n)]: 1 })
  else input = '\n'.repeat(n)
  const heap = process.memoryUsage().heapUsed
  const start = performance.now()
  let output = ''
  let errorCode: string | undefined
  let warnings: string[] = []
  try {
    const result = runOperation(
      scenario === 'url' ? 'url' : scenario === 'escape' ? 'escape' : 'java',
      input,
    )
    output = result.output
    warnings = result.warnings ?? []
  } catch (error) {
    if (!(error instanceof ToolError)) throw error
    errorCode = error.code
    output = (error as Error).message
  }
  const ms = performance.now() - start
  const heapMiB = (process.memoryUsage().heapUsed - heap) / 1024 ** 2
  const rssMiB = process.resourceUsage().maxRSS / 1024
  process.stdout.write(
    JSON.stringify({
      ms,
      heapMiB,
      rssMiB,
      inputBytes: Buffer.byteLength(input),
      outputBytes: Buffer.byteLength(output),
      digest: createHash('sha256').update(output).digest('hex'),
      warningDigest: createHash('sha256').update(JSON.stringify(warnings)).digest('hex'),
      errorCode,
    }),
  )
} else {
  console.log(
    JSON.stringify({
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0].model,
    }),
  )
  const samples: Array<[string, number]> = [
    ...['same', 'sparse', 'growing', 'wide'].flatMap((s) =>
      [1000, 2000, 4000].map((n) => [s, n] as [string, number]),
    ),
    ['collision', 1000],
    ['url', 7 * 1024 ** 2],
    ['url', 15 * 1024 ** 2],
    ['escape', 20 * 1024 ** 2],
    ['java-budget', 3 * 1024 ** 2],
    ['java-budget', 7 * 1024 ** 2],
  ]
  for (const [name, n] of samples) {
    const runs = Array.from({ length: 3 }, () => {
      const child = spawnSync(
        process.execPath,
        ['--experimental-strip-types', import.meta.filename, name, String(n)],
        { encoding: 'utf8' },
      )
      if (child.status !== 0) throw new Error(child.stderr)
      return JSON.parse(child.stdout)
    })
    const median = (key: string) => runs.map((r) => r[key]).sort((a, b) => a - b)[1]
    if (
      !runs.every(
        (r) =>
          r.digest === runs[0].digest &&
          r.warningDigest === runs[0].warningDigest &&
          r.errorCode === runs[0].errorCode,
      )
    )
      throw new Error(`Non-deterministic sample: ${name}/${n}`)
    console.log(
      JSON.stringify({
        name,
        n,
        ...runs[0],
        ms: median('ms'),
        heapMiB: median('heapMiB'),
        rssMiB: median('rssMiB'),
      }),
    )
  }
}
