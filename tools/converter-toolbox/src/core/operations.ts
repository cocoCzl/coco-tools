import {
  formatJson as formatLosslessJson,
  minifyJson as minifyLosslessJson,
  locate,
} from './lossless-json.ts'
import { generateJavaDataClass } from './java.ts'
import { jsonToYamlSubset } from './yaml-subset.ts'
import { parseCompactJson, RawNumber, isCompactObject } from './compact-json.ts'
import { ToolError } from './errors.ts'
import {
  assertInputLimit,
  assertOutputLimit,
  LimitedWriter,
  OUTPUT_LIMIT_BYTES,
  utf8Bytes,
} from './limits.ts'
import type { OperationId, OperationOptions } from './protocol.ts'
import { yamlSubsetToJson } from './yaml-to-json.ts'

export type Result = {
  output: string
  outputBytes?: number
  warnings?: string[]
  fileName?: string
  mimeType?: string
}

export class ConverterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConverterError'
  }
}

export function formatJson(input: string, indent: 2 | 4 | 'tab' = 2): Result {
  try {
    return { output: formatLosslessJson(input, indent) }
  } catch (error) {
    throw displayJsonError(error)
  }
}

export function minifyJson(input: string): Result {
  try {
    return { output: minifyLosslessJson(input) }
  } catch (error) {
    throw displayJsonError(error)
  }
}

function displayJsonError(error: unknown): Error {
  if (error instanceof ToolError && error.location) {
    const { line, column } = error.location
    return new ToolError(
      error.code,
      `第 ${line} 行，第 ${column} 列：${error.message}`,
      error.location,
    )
  }
  return error instanceof Error ? error : new ConverterError('发生未知错误。')
}

export function escapeJson(input: string, escapeNonAscii = false): Result {
  if (!escapeNonAscii) {
    let bytes = utf8Bytes(input) + 2
    for (let index = 0; index < input.length; index++) {
      const code = input.charCodeAt(index)
      if (code === 34 || code === 92 || [8, 9, 10, 12, 13].includes(code)) bytes++
      else if (code < 32) bytes += 5
      else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        input.charCodeAt(index + 1) >= 0xdc00 &&
        input.charCodeAt(index + 1) <= 0xdfff
      )
        index++
      else if (code >= 0xd800 && code <= 0xdfff) bytes += 3
      if (bytes > OUTPUT_LIMIT_BYTES)
        throw new ToolError('OUTPUT_TOO_LARGE', '转换结果超过 40 MiB，请缩小输入后重试。')
    }
    return { output: JSON.stringify(input) }
  }
  const writer = new LimitedWriter()
  writer.write('"')
  for (const char of input) {
    const encoded = JSON.stringify(char).slice(1, -1)
    if (char.codePointAt(0)! >= 0x80)
      for (let index = 0; index < char.length; index += 1)
        writer.write(`\\u${char.charCodeAt(index).toString(16).padStart(4, '0')}`)
    else writer.write(encoded)
  }
  writer.write('"')
  return { output: writer.finish() }
}

export function unescapeJson(input: string): Result {
  const value = parseCompactJson(input)
  if (typeof value !== 'string')
    throw new ConverterError('反转义输入必须是包含外层双引号的 JSON 字符串。')
  return { output: value }
}

function decode(raw: string, source: string, offset: number, fullUrl = false): string {
  // WHATWG URL parsing removes ASCII tabs/newlines and converts isolated surrogates to U+FFFD.
  // Keep the raw component for diagnostics instead of using normalized URL offsets.
  const value = fullUrl
    ? raw
        .replace(
          /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
          '\ufffd',
        )
        .replace(/[\t\r\n]/g, '')
    : raw
  const location = (index: number) => {
    if (!fullUrl) return locate(source, offset + index)
    let original = 0
    for (let normalized = 0; original < raw.length; original++) {
      if (raw[original] === '\t' || raw[original] === '\r' || raw[original] === '\n') continue
      if (normalized++ === index) break
    }
    return locate(source, offset + original)
  }
  for (let index = 0; index < value.length; index += 1)
    if (value[index] === '%' && !/^[0-9a-f]{2}$/i.test(value.slice(index + 1, index + 3)))
      throw new ToolError('INVALID_QUERY_ENCODING', '存在非法百分号编码。', location(index))
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    // Only inspect code points on the error path; report the first invalid encoded sequence.
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] !== '%') continue
      const byte = parseInt(value.slice(index + 1, index + 3), 16)
      const length =
        byte < 0x80
          ? 1
          : byte >= 0xc2 && byte <= 0xdf
            ? 2
            : byte >= 0xe0 && byte <= 0xef
              ? 3
              : byte >= 0xf0 && byte <= 0xf4
                ? 4
                : 0
      try {
        const token = value.slice(index, index + length * 3)
        if (!length || !new RegExp(`^(?:%[0-9a-f]{2}){${length}}$`, 'i').test(token))
          throw new Error()
        decodeURIComponent(token)
      } catch {
        throw new ToolError(
          'INVALID_QUERY_ENCODING',
          '查询参数包含无效的 UTF-8 百分号编码。',
          location(index),
        )
      }
      index += length * 3 - 1
    }
    throw new ToolError(
      'INVALID_QUERY_ENCODING',
      '查询参数包含无效的 UTF-8 百分号编码。',
      location(0),
    )
  }
}

export function queryToJson(input: string): Result {
  let text = input.trim()
  if (!text) throw new ConverterError('请输入 URL 或查询字符串。')
  let base = input.length - input.trimStart().length
  // URL parsing trims C0 controls and ASCII space at the whole URL's boundaries only.
  // Keep the existing trim rule for plain queries and retain original offsets for errors.
  const urlText = text.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
  const fullUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(urlText)
  if (fullUrl) {
    base += text.length - text.replace(/^[\u0000-\u0020]+/, '').length
    text = urlText
  }
  let start = text.startsWith('?') ? 1 : 0
  const fragment = text.indexOf('#')
  const end = fragment < 0 ? text.length : fragment
  if (fullUrl) {
    try {
      new URL(text)
      const question = text.indexOf('?')
      start = question >= 0 && question < end ? question + 1 : end
    } catch {
      throw new ConverterError('请输入合法的完整 URL。')
    }
  }
  const query = text.slice(start, end)
  base += start
  const output: Record<string, string | string[]> = Object.create(null)
  let offset = base
  for (const pair of query ? query.split('&') : []) {
    const pairOffset = offset
    offset += pair.length + 1
    if (!pair || (fullUrl && !pair.replace(/[\t\r\n]/g, ''))) continue
    const at = pair.indexOf('=')
    const key = decode(at < 0 ? pair : pair.slice(0, at), input, pairOffset, fullUrl)
    const value = decode(
      at < 0 ? '' : pair.slice(at + 1),
      input,
      pairOffset + (at < 0 ? pair.length : at + 1),
      fullUrl,
    )
    const old = output[key]
    if (old === undefined) output[key] = value
    else if (Array.isArray(old)) old.push(value)
    else output[key] = [old, value]
  }
  return { output: JSON.stringify(output, null, 2) }
}

export function jsonToQuery(input: string): Result {
  const data = parseCompactJson(input)
  if (!isCompactObject(data)) throw new ConverterError('JSON 转 URL 参数时，根节点必须是对象。')
  const writer = new LimitedWriter()
  let first = true
  const encode = (text: string) => {
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 8192, text.length)
      // Do not split a UTF-16 pair between independently encoded chunks.
      const last = text.charCodeAt(end - 1)
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
      writer.write(new URLSearchParams([['', text.slice(start, end)]]).toString().slice(1))
      start = end
    }
  }
  const warnings: string[] = []
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    const values = Array.isArray(value) ? value : [value]
    if (Array.isArray(value) && value.length === 0) {
      warnings.push(`字段“${key}”是空数组，已跳过。`)
      continue
    }
    for (const item of values) {
      if (item !== null && typeof item === 'object' && !(item instanceof RawNumber))
        throw new ConverterError(`字段“${key}”包含嵌套对象或数组，暂不支持。`)
      if (!first) writer.write('&')
      first = false
      encode(key)
      writer.write('=')
      encode(item instanceof RawNumber ? item.raw : item === null ? 'null' : String(item))
    }
  }
  return { output: writer.finish(), outputBytes: writer.byteLength, warnings }
}

export function yamlToJson(input: string): Result {
  if (!input.trim()) throw new ConverterError('请输入 YAML。')
  try {
    return { output: yamlSubsetToJson(input) }
  } catch (error) {
    throw displayJsonError(error)
  }
}

export function jsonToYaml(input: string): Result {
  return { output: jsonToYamlSubset(input) }
}
export function formatYaml(input: string): Result {
  return { output: jsonToYamlSubset(yamlSubsetToJson(input)) }
}

export function generateJava(
  input: string,
  options: {
    rootClassName?: string
    packageName?: string
    lombok?: boolean
    jackson?: boolean
  } = {},
): Result {
  return generateJavaDataClass(input, options)
}

export function runOperation(
  operation: OperationId,
  input: string,
  options: OperationOptions = {},
): Result {
  assertInputLimit(input)
  let result: Result
  switch (operation) {
    case 'format':
      result = formatJson(
        input,
        options.indent === '4' || options.indent === 'tab'
          ? options.indent === '4'
            ? 4
            : options.indent
          : 2,
      )
      break
    case 'minify':
      result = minifyJson(input)
      break
    case 'escape':
      result = escapeJson(input, options.escapeNonAscii === true)
      break
    case 'unescape':
      result = unescapeJson(input)
      break
    case 'query':
      result = queryToJson(input)
      break
    case 'url':
      result = jsonToQuery(input)
      break
    case 'json-yaml':
      result = jsonToYaml(input)
      break
    case 'yaml-json':
      result = yamlToJson(input)
      break
    case 'yaml-format':
      result = formatYaml(input)
      break
    case 'java':
      result = generateJava(input, options)
      break
    default:
      throw new ConverterError('未知转换操作。')
  }
  const outputBytes = result.outputBytes ?? assertOutputLimit(result.output)
  const json = ['format', 'minify', 'escape', 'query', 'yaml-json'].includes(operation)
  const yaml = ['json-yaml', 'yaml-format'].includes(operation)
  return {
    ...result,
    outputBytes,
    fileName: result.fileName ?? (json ? 'result.json' : yaml ? 'result.yaml' : 'result.txt'),
    mimeType: json
      ? 'application/json;charset=utf-8'
      : yaml
        ? 'application/yaml;charset=utf-8'
        : operation === 'java'
          ? 'text/x-java-source;charset=utf-8'
          : 'text/plain;charset=utf-8',
  }
}
