import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  escapeJson,
  formatJson,
  formatYaml,
  generateJava,
  jsonToQuery,
  jsonToYaml,
  minifyJson,
  queryToJson,
  runOperation,
  unescapeJson,
  yamlToJson,
} from '../src/core/operations.ts'
import {
  currentTimeDescription,
  localDateTimeToTimestamps,
  timestampToLocal,
  utcOffset,
} from '../src/core/timestamp.ts'
import {
  INPUT_LIMIT_BYTES,
  MAX_NESTING_DEPTH,
  OUTPUT_LIMIT_BYTES,
  utf8Bytes,
} from '../src/core/limits.ts'
import { ToolError } from '../src/core/errors.ts'

test('完整 URL 只裁掉首尾 C0 和空格，保留内部、fragment 前及编码的控制字符', () => {
  const sources = [
    'https://example.test/?a=ok\u0000',
    'https://example.test/?a=ok\u001f',
    'https://example.test/?a=x \u0000',
    '\u0000\u001f https://example.test/?a=ok\u0000',
    'https://example.test/?a=x\u0000y',
    'https://example.test/?a=x \u0000#fragment',
    'https://example.test/?a=x\u001f&b=1',
    'https://example.test/?a=x\u0000#\u001f',
    'https://example.test/?a=%00',
    'https://example.test/?a=x%20%00',
    ...Array.from(
      { length: 32 },
      (_, code) => `https://example.test/?a=x ${String.fromCharCode(code)}`,
    ),
  ]
  for (const source of sources)
    assert.deepEqual(
      JSON.parse(queryToJson(source).output),
      Object.fromEntries(new URL(source).searchParams),
      JSON.stringify(source),
    )
  for (const [source, expected] of [
    ['a=ok\u0000', { a: 'ok\u0000' }],
    ['a=x \u0000', { a: 'x \u0000' }],
    ['\u0000a=ok', { '\u0000a': 'ok' }],
  ] as const)
    assert.deepEqual(JSON.parse(queryToJson(source).output), expected)
  for (const source of [
    '\u0000https://example.test/?a=%XY\u001f',
    '\u0000\r\nhttps://example.test/?a=%FF\u0000',
  ])
    assert.throws(
      () => queryToJson(source),
      (error: unknown) =>
        error instanceof ToolError && error.location?.index === source.indexOf('%'),
    )
})

test('查询参数跳过空片段，保留显式空键、空值、顺序及原型键', () => {
  assert.deepEqual(
    JSON.parse(queryToJson(' ?a=1&&b=2&=x&flag&a=&q=中文+%2B&__proto__=ok&#fragment').output),
    { a: ['1', ''], b: '2', '': 'x', flag: '', q: '中文 +', ['__proto__']: 'ok' },
  )
  assert.deepEqual(JSON.parse(queryToJson('https://example.test/path?a=1&&b=2&#f').output), {
    a: '1',
    b: '2',
  })
})

test('分段 URL 编码与浏览器表单规则一致，包含块边界、代理对和孤立代理项', () => {
  for (const value of ['a'.repeat(8191) + '😀中', '\ud800', '\udc00', " ~!'()*&=+%\n"]) {
    const input = { ['键'.repeat(3000)]: [value, ''] }
    const expected = new URLSearchParams()
    for (const item of Object.values(input)[0]) expected.append(Object.keys(input)[0], item)
    assert.equal(jsonToQuery(JSON.stringify(input)).output, expected.toString())
  }
  assert.throws(
    () => runOperation('url', JSON.stringify({ q: '&'.repeat(15 * 1024 ** 2) })),
    /40 MiB/,
  )
})

test('默认 JSON 转义预算保留所有控制字符、Unicode 与代理项语义', () => {
  for (const text of ['\u0000\b\t\n\f\r"\\', '中😀é', '\ud800x\udc00', '\u2028\u2029'])
    assert.equal(escapeJson(text).output, JSON.stringify(text))
  assert.throws(() => runOperation('escape', '\n'.repeat(INPUT_LIMIT_BYTES)), /40 MiB/)
})

test('查询编码错误定位原文中的键或值，包含 UTF-8 错误', () => {
  for (const source of [
    'a=1&test=%XY',
    '  ?a=1&test=%XY#f',
    'https://example.test/中?a=1&a=%XY#f',
    'a=1&%XY=x',
    'x=%E4%B8',
    'x=%41%E4%B8',
    'x=%FF',
    'x=%ED%A0%80',
  ]) {
    const at = source.includes('%XY')
      ? source.indexOf('%XY')
      : source.includes('%41')
        ? source.indexOf('%E4')
        : source.indexOf('%')
    assert.throws(
      () => queryToJson(source),
      (error: unknown) =>
        error instanceof ToolError &&
        error.location?.index === at &&
        error.location.column === at + 1,
    )
  }
})

test('完整 URL 保留浏览器的控制字符与代理项规范化，错误位置仍指向原文', () => {
  for (const input of [
    'https://example.test/?a=x\ny',
    'https://example.test/?a=%\n41',
    'https://example.test/?a=\ud800',
    'https://example.test/?a=x\t&b=%E4\r%B8\n%AD',
    'https://example.test/?a=1&\t&b=2&\r\n',
    'https://example.test/?\t',
    'https://example.test/?a=\ud800\t\udc00',
  ]) {
    assert.deepEqual(
      JSON.parse(queryToJson(input).output),
      Object.fromEntries(new URL(input).searchParams),
    )
  }
  assert.deepEqual(JSON.parse(queryToJson('a=x\ny').output), { a: 'x\ny' })
  const source = 'https://example.test/?a=%\n41%XY'
  assert.throws(
    () => queryToJson(source),
    (error: unknown) =>
      error instanceof ToolError && error.location?.index === source.indexOf('%XY'),
  )
})

test('Worker 结果携带精确 UTF-8 字节数，URL 扩张可超输入限但不超输出限', () => {
  for (const source of [
    'a'.repeat(INPUT_LIMIT_BYTES - 2),
    'a'.repeat(INPUT_LIMIT_BYTES - 1),
    '中😀',
  ]) {
    const result = runOperation('escape', source)
    assert.equal(result.outputBytes, Buffer.byteLength(result.output))
  }
  const result = runOperation('url', JSON.stringify({ q: '&'.repeat(7 * 1024 * 1024) }))
  assert.equal(result.outputBytes, 22_020_098)
  assert.ok(result.outputBytes! > INPUT_LIMIT_BYTES)
})

test('格式化与压缩保留 JSON 原始数字和转义标记', () => {
  const input = '{"id":900719925474099312345,"rate":1.00,"scientific":1e+3,"text":"\\u4e2d\\u6587"}'
  const formatted = formatJson(input).output
  assert.match(formatted, /900719925474099312345/)
  assert.match(formatted, /1\.00/)
  assert.match(formatted, /1e\+3/)
  assert.match(formatted, /\\u4e2d/)
  assert.equal(minifyJson(formatted).output, input)
})

test('严格 JSON 拒绝重复字段并提供位置', () => {
  assert.throws(() => formatJson('{"a": 1, "a": 2}'), /第 1 行，第 10 列.*重复/)
})

test('JSON 转义和反转义保持中文默认可读', () => {
  assert.equal(escapeJson('a\n中文').output, '"a\\n中文"')
  assert.equal(unescapeJson('"a\\n中文"').output, 'a\n中文')
})

test('核心 JSON 转义不修改 CRLF、CR 或 LF，界面换行策略不影响原文语义', () => {
  const source = '中文😀\r\nnext\rline\nend'
  assert.equal(runOperation('escape', source).output, JSON.stringify(source))
  assert.equal(runOperation('unescape', JSON.stringify(source)).output, source)
})

test('核心 JSON 格式化和压缩拒绝空输入', () => {
  assert.throws(() => formatJson('   '), /请输入 JSON/)
  assert.throws(() => minifyJson(''), /请输入 JSON/)
})

test('JSON 格式化支持界面传入的缩进选项', () => {
  assert.match(formatJson('{"a":{"b":1}}', 4).output, /^\{\n {4}"a": \{\n {8}"b": 1/m)
  assert.match(formatJson('{"a":{"b":1}}', 'tab').output, /^\{\n\t"a": \{\n\t\t"b": 1/m)
  assert.match(runOperation('format', '{"a":{"b":1}}', { indent: '4' }).output, /^\{\n {4}"a": \{/m)
})

test('URL 参数保留字符串、重复项和加号语义', () => {
  assert.equal(
    queryToJson('https://example.test/a?code=001&tag=a&tag=b&q=a+b%2Bc').output,
    '{\n  "code": "001",\n  "tag": [\n    "a",\n    "b"\n  ],\n  "q": "a b+c"\n}',
  )
  assert.equal(jsonToQuery('{"code":"001","tag":["a","b"]}').output, 'code=001&tag=a&tag=b')
})

test('YAML 只处理 JSON 兼容安全子集', () => {
  assert.equal(
    yamlToJson('name: coco\nenabled: true\nitems:\n  - 1\n  - two\n').output,
    '{\n  "name": "coco",\n  "enabled": true,\n  "items": [\n    1,\n    "two"\n  ]\n}',
  )
  assert.match(jsonToYaml('{"name":"coco"}').output, /name: coco/)
  assert.match(formatYaml('name: coco\n').output, /name: coco/)
  assert.throws(() => yamlToJson('base: &base\n  name: coco\ncopy: *base\n'), /锚点/)
  assert.equal(yamlToJson('{"name":"coco"}').output, '{\n  "name": "coco"\n}')
})

test('Java 数据类可生成 Lombok 输出和基本类型', () => {
  const result = generateJava('{"user-id":1,"active":true,"tags":["a"]}', {
    rootClassName: 'user result',
    lombok: true,
  }).output
  assert.match(result, /@Data/)
  assert.match(result, /public class UserResult/)
  assert.match(result, /private Integer userId;/)
  assert.match(result, /private Boolean active;/)
  assert.match(result, /private List<String> tags;/)
})

test('Java 数据类合并对象数组、生成安全数字与 Jackson 映射', () => {
  const result = generateJava(
    '[{"user-name":"Ada","id":1,"amount":1.00},{"id":9223372036854775808,"tags":[{"name":"x"}]}]',
    { rootClassName: 'api response', packageName: 'com.example.model', jackson: true },
  )
  assert.equal(result.fileName, 'ApiResponse.java')
  assert.match(result.output, /^package com\.example\.model;/)
  assert.match(result.output, /private BigInteger id;/)
  assert.match(result.output, /private BigDecimal amount;/)
  assert.match(result.output, /@JsonProperty\("user-name"\)/)
  assert.match(result.output, /public static class Tags/)
})

test('Java 数据类拒绝空或混合根数组并报告不确定字段', () => {
  assert.throws(() => generateJava('[]'), /空数组无法推断/)
  assert.throws(() => generateJava('[{"id":1}, false]'), /第 2 个元素不是对象/)
  const result = generateJava('{"empty":[],"unknown":null,"mixed":[1,"two"]}')
  assert.match(result.output, /List<Object> empty/)
  assert.ok(result.warnings?.length)
})

test('YAML 明确拒绝全部不支持的语义特性', () => {
  for (const source of [
    'a: &ref value\nb: *ref',
    'a: !custom value',
    'base: {"x": 1}\nitem:\n  <<: *base',
    '---\na: 1\n...',
  ])
    assert.throws(() => yamlToJson(source), /暂不支持/)
  assert.throws(() => yamlToJson('a: 1\na: 2'), /重复键/)
})

test('YAML 子集支持缩进集合、注释和 JSON 风格流式集合', () => {
  const result = yamlToJson(
    'users:\n  - name: Ada # primary\n    tags: ["dev", "ops"]\n  - name: Bob\n    active: true\n',
  ).output
  assert.equal(
    result,
    '{\n  "users": [\n    {\n      "name": "Ada",\n      "tags": [\n        "dev",\n        "ops"\n      ]\n    },\n    {\n      "name": "Bob",\n      "active": true\n    }\n  ]\n}',
  )
  assert.throws(() => yamlToJson('note: |\n  long text'), /块文本/)
  assert.throws(() => yamlToJson('enabled: yes'), /隐式类型/)
})

test('时间戳以浏览器本地时区完成 10、13 位转换并拒绝非法日期', () => {
  const milliseconds = new Date(2024, 5, 1, 12, 34, 56).getTime()
  assert.match(timestampToLocal(String(Math.floor(milliseconds / 1000))), /2024/)
  assert.equal(
    localDateTimeToTimestamps('2024-06-01', '12:34:56').milliseconds,
    String(milliseconds),
  )
  assert.throws(() => timestampToLocal('123'), /10 位或 13 位/)
  assert.throws(() => localDateTimeToTimestamps('2024-02-31', '12:00:00'), /有效的本地日期/)
  assert.match(utcOffset(new Date()), /^UTC[+-]\d{2}:\d{2}$/)
  assert.match(currentTimeDescription(new Date(milliseconds)), /星期/)
})

test('转换任务强制执行 UTF-8 输入、输出和嵌套深度边界', () => {
  assert.equal(INPUT_LIMIT_BYTES, 20 * 1024 * 1024)
  assert.equal(OUTPUT_LIMIT_BYTES, 40 * 1024 * 1024)
  assert.equal(utf8Bytes('中'), 3)
  assert.throws(
    () => runOperation('escape', '中'.repeat(Math.floor(INPUT_LIMIT_BYTES / 3) + 1)),
    /20 MiB/,
  )
  assert.throws(
    () => runOperation('escape', 'é'.repeat(7_000_000), { escapeNonAscii: true }),
    /40 MiB/,
  )
  const valid = '['.repeat(MAX_NESTING_DEPTH) + '0' + ']'.repeat(MAX_NESTING_DEPTH)
  assert.equal(minifyJson(valid).output, valid)
  const invalid = `[${valid}]`
  assert.throws(() => minifyJson(invalid), /512 层/)
})
