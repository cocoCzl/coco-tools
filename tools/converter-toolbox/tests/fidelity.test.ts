import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCompactJson, RawNumber, type CompactJson } from '../src/core/compact-json.ts'
import {
  formatYaml,
  jsonToYaml,
  yamlToJson,
  jsonToQuery,
  queryToJson,
  runOperation,
} from '../src/core/operations.ts'
import { MAX_NESTING_DEPTH } from '../src/core/limits.ts'
import { ToolError } from '../src/core/errors.ts'

function semantic(value: CompactJson): unknown {
  if (value instanceof RawNumber) {
    const [, sign, whole, fraction = '', exponent = '0'] =
      /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value.raw)!
    const digits = (whole + fraction).replace(/^0+/, '')
    if (!digits) return ['number', '0', '0']
    const coefficient = digits.replace(/0+$/, '')
    const scale =
      BigInt(exponent) - BigInt(fraction.length) + BigInt(digits.length - coefficient.length)
    return ['number', sign + coefficient, String(scale)]
  }
  if (Array.isArray(value)) return ['array', value.map(semantic)]
  if (value && typeof value === 'object')
    return [
      'object',
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, semantic(item)]),
    ]
  return [value === null ? 'null' : typeof value, value]
}
const meaning = (text: string) => semantic(parseCompactJson(text))

test('YAML 单独短横线可作映射键，不误判为紧凑嵌套序列', () => {
  for (const [source, expected] of [
    ['-: 1', '{"-":1}'],
    ['- -: a', '[{"-":"a"}]'],
    ['parent:\n  -: 1', '{"parent":{"-":1}}'],
    ['"-": "- 1"', '{"-":"- 1"}'],
    ['- -1\n- a-b\n- "- 1"', '[-1,"a-b","- 1"]'],
  ]) {
    assert.deepEqual(meaning(runOperation('yaml-json', source).output), meaning(expected))
    assert.deepEqual(
      meaning(yamlToJson(runOperation('yaml-format', source).output).output),
      meaning(expected),
    )
  }
  for (const source of ['- - 1', '- - a: 1', 'a: - b'])
    for (const operation of ['yaml-json', 'yaml-format'] as const)
      assert.throws(() => runOperation(operation, source), /紧凑嵌套序列/)
})

test('YAML LF、CRLF、CR 与混合换行不会因注释丢失字段，保留 BOM 和数字精度', () => {
  for (const newline of ['\n', '\r\n', '\r']) {
    const source = `\uFEFFa: 9007199254740993${newline}# aux${newline}b: [1.234567890123456789, -0]${newline}`
    const expected = parseCompactJson('{"a":9007199254740993,"b":[1.234567890123456789,-0]}')
    assert.deepEqual(parseCompactJson(runOperation('yaml-json', source).output), expected)
    assert.deepEqual(
      parseCompactJson(yamlToJson(runOperation('yaml-format', source).output).output),
      expected,
    )
    assert.deepEqual(JSON.parse(yamlToJson(`-   a: 1${newline}    b: 2`).output), [{ a: 1, b: 2 }])
    assert.deepEqual(JSON.parse(yamlToJson(`{"items": []${newline}}`).output), { items: [] })
    for (const operation of ['yaml-json', 'yaml-format'] as const)
      assert.throws(
        () => runOperation(operation, `[]${newline}# aux${newline}extra: 1`),
        /多余内容/,
      )
  }
  for (const source of ['a: 1\r# aux\rb: 2', 'a: 1\r# aux\nb: 2\r\n# end']) {
    assert.deepEqual(JSON.parse(runOperation('yaml-json', source).output), { a: 1, b: 2 })
    assert.deepEqual(JSON.parse(yamlToJson(runOperation('yaml-format', source).output).output), {
      a: 1,
      b: 2,
    })
  }
})

test('YAML 三种换行的原始错误索引和行列正确，CRLF 只算一次换行', () => {
  for (const newline of ['\n', '\r\n', '\r']) {
    for (const [source, index, line, column] of [
      [
        `\uFEFFa: 1${newline}# aux${newline}b: *bad`,
        `\uFEFFa: 1${newline}# aux${newline}b: `.length,
        3,
        4,
      ],
      [`a: 1${newline}\tchild: 2`, `a: 1${newline}`.length, 2, 1],
      [`a: 1${newline}a: 2`, `a: 1${newline}`.length, 2, 1],
      [`{"a":1,${newline}"a":2}`, `{"a":1,${newline}`.length, 2, 1],
    ] as const) {
      for (const operation of ['yaml-json', 'yaml-format'] as const)
        assert.throws(
          () => runOperation(operation, source),
          (error: unknown) =>
            error instanceof ToolError &&
            error.location?.index === index &&
            error.location.line === line &&
            error.location.column === column,
        )
    }
  }
  const mixed = '\uFEFFa: 1\r# aux\nb: 2\r\nc: *bad'
  for (const operation of ['yaml-json', 'yaml-format'] as const)
    assert.throws(
      () => runOperation(operation, mixed),
      (error: unknown) =>
        error instanceof ToolError &&
        error.location?.index === mixed.indexOf('*') &&
        error.location.line === 4 &&
        error.location.column === 4,
    )
  const source = Array.from(
    { length: MAX_NESTING_DEPTH + 2 },
    (_, i) => `${'  '.repeat(i)}a:`,
  ).join('\r')
  for (const operation of ['yaml-json', 'yaml-format'] as const)
    assert.throws(() => runOperation(operation, source), /512 层/)
})

test('YAML 紧凑嵌套序列明确拒绝，定位第二个短横线并给出换行示例', () => {
  for (const source of ['- - 1\n- - 2', '- - a: 1', 'a: - b'])
    for (const operation of ['yaml-json', 'yaml-format'] as const)
      assert.throws(
        () => runOperation(operation, source),
        (error: unknown) =>
          error instanceof ToolError &&
          error.location?.index === (source.startsWith('-') ? 2 : 3) &&
          /换行/.test(error.message),
      )
  assert.deepEqual(JSON.parse(yamlToJson('- "- 1"\n- -1\n- a-b\n-\n  - 2').output), [
    '- 1',
    -1,
    'a-b',
    [2],
  ])
})

test('YAML 多行 JSON 根、BOM 及紧凑映射实际缩进保留语义和原始位置', () => {
  for (const [source, expected] of [
    ['{"items": []\n}', { items: [] }],
    ['[{"a":1}\n]', [{ a: 1 }]],
    ['\uFEFFa: 1\r\nb: 2', { a: 1, b: 2 }],
    ['-   a: 1\n    b: 2', [{ a: 1, b: 2 }]],
    ['[1] # comment', [1]],
    ['\uFEFF{"a": 1\n}', { a: 1 }],
  ] as const) {
    assert.deepEqual(JSON.parse(yamlToJson(source).output), expected)
    assert.deepEqual(JSON.parse(yamlToJson(formatYaml(source).output).output), expected)
  }
  for (const source of ['{"a": []\n} garbage', '[{"a":1,"a":2}\n]', '-   a: 1\n  b: 2'])
    for (const operation of ['yaml-json', 'yaml-format'] as const)
      assert.throws(() => runOperation(operation, source))
  const source = '\uFEFFa: 1\r\nb: *bad'
  assert.throws(
    () => yamlToJson(source),
    (error: unknown) =>
      error instanceof ToolError &&
      error.location?.index === source.indexOf('*') &&
      error.location.line === 2 &&
      error.location.column === 4,
  )
})

const cases = [
  '{"id":9007199254740993,"s":"9007199254740993"}',
  '{"a":{},"b":[],"c":[{},[],{"x":[]}]}',
  '{"true":"x","false":1,"null":null,"123":"n","":"empty","a:b":"colon","a#b":false}',
  '{"a":"x *thing","b":"x &thing !tag # text: value","quote":"can\'t # stop","slash":"\\\\"}',
  '{"n":[-9007199254740993,1.234567890123456789,1e+400,-1.00,0,-0],"s":["1e3","true","null"]}',
  '{"__proto__":"x","constructor":{"toString":"y"}}',
  '{}',
  '[]',
  'null',
  'true',
  '123456789012345678901',
  '"hello"',
  '{"a ":"abc ","b":"two  ","c":" leading","d":"  "}',
  '"abc "',
  '[1,{"x":[]}]',
]
for (const json of cases)
  test(`YAML 语义往返：${json.slice(0, 60)}`, () => {
    const yaml = jsonToYaml(json).output
    const result = yamlToJson(yaml).output
    assert.deepEqual(meaning(result), meaning(json))
    assert.deepEqual(meaning(yamlToJson(formatYaml(yaml).output).output), meaning(json))
    assert.deepEqual(meaning(yamlToJson(json).output), meaning(json))
  })

test('所有语义转换路径拒绝重复键，包括流式集合与 Unicode 等价键', () => {
  for (const operation of ['format', 'minify', 'url', 'json-yaml', 'java'] as const) {
    assert.throws(() => runOperation(operation, '{"a":1,"\\u0061":2}'), /重复/)
  }
  for (const operation of ['yaml-json', 'yaml-format'] as const) {
    for (const source of ['a: 1\na: 2', 'ids: [{"a":1,"a":2}]', '- a: 1\n  a: 2']) {
      assert.throws(() => runOperation(operation, source), /重复/)
    }
  }
})

test('YAML 两条路径都保留流式大整数、小数、指数与数字字符串', () => {
  const source = 'ids: [9007199254740993, -1.234567890123456789, 1e+400, "9007199254740993"]'
  const expected = parseCompactJson(
    '{"ids":[9007199254740993,-1.234567890123456789,1e+400,"9007199254740993"]}',
  )
  assert.deepEqual(parseCompactJson(yamlToJson(source).output), expected)
  assert.deepEqual(parseCompactJson(yamlToJson(formatYaml(source).output).output), expected)
  assert.equal(
    jsonToQuery('{"id":9007199254740993,"n":[-1.00,1e+400]}').output,
    'id=9007199254740993&n=-1.00&n=1e%2B400',
  )
})

test('YAML 重复模式及大量不同键仍按各自原始值转换，含长键和转义键', () => {
  const longKey = '长键'.repeat(80)
  const yaml = Array.from(
    { length: 160 },
    (_, i) =>
      `- key${i}: ${i}\n  "\\u0069d": 9007199254740993\n  name: 'row ${i}'\n  "${longKey}": [${i}, "${i}"]\n  __proto__: value${i}`,
  ).join('\n')
  const expected = `[${Array.from(
    { length: 160 },
    (_, i) =>
      `{"key${i}":${i},"id":9007199254740993,"name":"row ${i}","${longKey}":[${i},"${i}"],"__proto__":"value${i}"}`,
  ).join(',')}]`
  assert.equal(yamlToJson(yaml).output, runOperation('format', expected).output)
  assert.deepEqual(meaning(yamlToJson(formatYaml(yaml).output).output), meaning(expected))
})

test('YAML 重复出现的键不跳过重复键检查，错误位置指向当前行', () => {
  const source = '- "a": 1\n- "\\u0061": 2\n  a: 3'
  for (const operation of ['yaml-json', 'yaml-format'] as const)
    assert.throws(
      () => runOperation(operation, source),
      (error: unknown) =>
        error instanceof ToolError &&
        error.message.includes('重复键“a”') &&
        error.location?.index === source.lastIndexOf('a: 3') &&
        error.location.line === 3 &&
        error.location.column === 3,
    )
})

test('YAML 行扫描保留 BOM、CRLF、注释、值内 Tab 及缩进 Tab 的位置规则', () => {
  assert.equal(
    yamlToJson('\uFEFF# heading\r\n  a: "x # text" # comment\r\n  b: x\ttext\r\n').output,
    '{\n  "a": "x # text",\n  "b": "x\\ttext"\n}',
  )
  for (const tail of ['\t', '\t# comment', '  \t# comment']) {
    const source = `a: 1\n${tail}`
    assert.throws(
      () => yamlToJson(source),
      (error: unknown) =>
        error instanceof ToolError &&
        error.message.includes('Tab') &&
        error.location?.line === 2 &&
        error.location.index === source.indexOf('\t') &&
        error.location.column === tail.indexOf('\t') + 1,
    )
  }
})

test('特殊字段作为普通自有键处理，不改变原型', () => {
  const before = Object.getOwnPropertyDescriptors(Object.prototype)
  const output = queryToJson(
    '__proto__=abc&constructor=x&toString=y&__proto__=def&constructor=z',
  ).output
  const result = JSON.parse(output)
  assert.deepEqual(result.__proto__, ['abc', 'def'])
  assert.deepEqual(result.constructor, ['x', 'z'])
  assert.equal(result.toString, 'y')
  assert.equal(Object.getPrototypeOf(result), Object.prototype)
  assert.equal(formatYaml('__proto__: x\na: 1').output, '__proto__: x\na: 1\n')
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), before)
})

test('YAML 引号、注释、普通文本中的特殊字符区分于语法', () => {
  assert.deepEqual(JSON.parse(yamlToJson('foo[: x\na: x] # comment').output), {
    'foo[': 'x',
    a: 'x]',
  })
  assert.throws(() => yamlToJson('a: foo[ bar: baz'), /加引号/)
  assert.deepEqual(
    JSON.parse(yamlToJson(`a: text " # actual comment\nb: x ' # another comment`).output),
    { a: 'text "', b: "x '" },
  )
  const source = `a: "x *thing &ref !tag # comment: text" # real comment\nb: 'it''s # fine'\nc: x *thing\nd: a&b!c#d\ne: https://example.test\n`
  assert.deepEqual(JSON.parse(yamlToJson(source).output), {
    a: 'x *thing &ref !tag # comment: text',
    b: "it's # fine",
    c: 'x *thing',
    d: 'a&b!c#d',
    e: 'https://example.test',
  })
  for (const [source, fragment] of [
    ['a: 1\nb: *ref', '别名'],
    ['a: &ref x', '锚点'],
    ['a: !tag x', '标签'],
    ['a: |\n  text', '块文本'],
    ['<<: x', '合并键'],
    ['true: x', '字符串'],
    ['a: {x: 1}', '严格 JSON'],
  ]) {
    for (const op of ['yaml-json', 'yaml-format'] as const)
      assert.throws(() => runOperation(op, source), new RegExp(fragment))
  }
  assert.throws(
    () => yamlToJson('a: 1\nb: *ref'),
    (error: unknown) =>
      error instanceof ToolError &&
      error.location?.index === 8 &&
      error.location.line === 2 &&
      error.location.column === 4,
  )
})

test('JSON 根数组流式路径与其他路径一致拒绝非 JSON 空白', () => {
  for (const whitespace of ['\u00a0', '\uFEFF', '\u000b']) {
    for (const source of [
      `${whitespace}[{}]`,
      `[${whitespace}{}]`,
      `[{}${whitespace}]`,
      `[{}]${whitespace}`,
      `[${whitespace}]`,
    ]) {
      for (const op of ['format', 'minify', 'json-yaml', 'java'] as const)
        assert.throws(() => runOperation(op, source), ToolError)
    }
  }
  assert.doesNotThrow(() => jsonToYaml(' \t\r\n[ 1, 2 ]\n'))
})

test('YAML 深度受限，包含流式集合的重复解析不会重置深度边界', () => {
  const source = Array.from(
    { length: MAX_NESTING_DEPTH + 2 },
    (_, i) => `${'  '.repeat(i)}a:`,
  ).join('\n')
  assert.throws(() => yamlToJson(source), /512 层/)
})

test('结果下载元数据依据成功操作而定', () => {
  for (const [op, input, file, mime] of [
    ['yaml-json', 'a: 1', 'result.json', 'application/json'],
    ['json-yaml', '{"a":1}', 'result.yaml', 'application/yaml'],
    ['format', '{}', 'result.json', 'application/json'],
    ['url', '{}', 'result.txt', 'text/plain'],
    ['java', '{}', 'Root.java', 'text/x-java-source'],
  ] as const) {
    const result = runOperation(op, input)
    assert.equal(result.outputBytes, Buffer.byteLength(result.output))
    assert.equal(result.fileName, file)
    assert.ok(result.mimeType?.startsWith(mime))
  }
})

test('流式根数组验证结构、重复键和错误绝对位置', () => {
  for (const input of ['[1,]', '[,1]', '[1,,2]', '[{} }]', '[[]', '[{}] true'])
    assert.throws(() => jsonToYaml(input))
  assert.throws(
    () => runOperation('java', '[\n {"a":1},\n {"a":1,"a":2}\n]'),
    (error: unknown) =>
      error instanceof ToolError && error.location?.line === 3 && error.location.column === 9,
  )
  const input = '['.repeat(MAX_NESTING_DEPTH) + '0' + ']'.repeat(MAX_NESTING_DEPTH)
  assert.doesNotThrow(() => jsonToYaml(input))
  assert.throws(() => jsonToYaml(`[${input}]`), /512 层/)
  const flow =
    'a:\n  b: ' + '['.repeat(MAX_NESTING_DEPTH - 1) + '0' + ']'.repeat(MAX_NESTING_DEPTH - 1)
  assert.throws(() => yamlToJson(flow), /512 层/)
})

test('空集合也按 512 个容器计算深度，各路径一致', () => {
  const valid = '['.repeat(MAX_NESTING_DEPTH) + ']'.repeat(MAX_NESTING_DEPTH)
  const invalid = `[${valid}]`
  for (const operation of ['format', 'minify', 'json-yaml', 'yaml-json', 'yaml-format'] as const) {
    assert.doesNotThrow(() => runOperation(operation, valid))
    assert.throws(() => runOperation(operation, invalid), /512 层/)
  }
})
