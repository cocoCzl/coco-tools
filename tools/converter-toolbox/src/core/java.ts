import { ToolError } from './errors.ts'
import { isCompactObject, RawNumber, visitRootObjects, type CompactJson } from './compact-json.ts'
import { LimitedWriter } from './limits.ts'
import { nonJavaWordCharacters } from './java-identifiers.ts'

export type JavaOptions = {
  rootClassName?: string
  packageName?: string
  jackson?: boolean
  lombok?: boolean
}
export type JavaResult = {
  output: string
  outputBytes: number
  warnings: string[]
  fileName: string
}
type Type = { name: string; model?: Model; item?: Type }
type Field = { original: string; name: string; type: Type }
type Model = {
  name: string
  fields: Field[]
  byKey: Map<string, Field>
  used: Set<string>
  accessors: Set<string>
  suffixes: Map<string, number>
}
type Context = { warnings: string[]; classNames: Set<string> }
type InferenceHint = { name: string; label: string }
const reservedTypes = [
  'String',
  'Object',
  'Integer',
  'Long',
  'Boolean',
  'List',
  'BigInteger',
  'BigDecimal',
  'Data',
  'JsonProperty',
  'Null',
]
const keywords = new Set([
  'abstract',
  'assert',
  'boolean',
  'break',
  'byte',
  'case',
  'catch',
  'char',
  'class',
  'const',
  'continue',
  'default',
  'do',
  'double',
  'else',
  'enum',
  'extends',
  'final',
  'finally',
  'float',
  'for',
  'goto',
  'if',
  'implements',
  'import',
  'instanceof',
  'int',
  'interface',
  'long',
  'native',
  'new',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'short',
  'static',
  'strictfp',
  'super',
  'switch',
  'synchronized',
  'this',
  'throw',
  'throws',
  'transient',
  'try',
  'void',
  'volatile',
  'while',
  'true',
  'false',
  'null',
  'record',
  'sealed',
  'permits',
  'yield',
  'var',
])

export function generateJavaDataClass(input: string, options: JavaOptions = {}): JavaResult {
  const requestedName = className(options.rootClassName?.trim() || 'Root', 'Root')
  const packageName = options.packageName?.trim() || ''
  if (
    packageName &&
    packageName
      .split('.')
      .some((part) => !/^[A-Za-z_$][\w$]*$/.test(part) || keywords.has(part) || part === '_')
  ) {
    throw new ToolError(
      'INVALID_PACKAGE',
      '包名每一段必须是合法 Java 标识符，不能使用 Java 关键字。',
    )
  }
  const context: Context = { warnings: [], classNames: new Set(reservedTypes) }
  const rootName = unique(requestedName, context.classNames)
  if (options.rootClassName?.trim() && requestedName !== options.rootClassName.trim())
    context.warnings.push(`根类“${options.rootClassName.trim()}”已规范化为“${requestedName}”。`)
  if (rootName !== requestedName)
    context.warnings.push(`根类“${requestedName}”与 Java 类型冲突，已改为“${rootName}”。`)
  const root = createModel(rootName)
  visitRootObjects(input, (object) => mergeObject(root, object, context))
  for (const field of root.fields) warnUnknown(field.type, field.original, context)
  if (!root.fields.length) context.warnings.push('根对象没有可推断字段，已生成空数据类。')
  const jackson = options.jackson ?? true
  const lombok = options.lombok ?? false
  return {
    ...render(root, packageName, jackson, lombok, context.warnings),
    warnings: [...new Set(context.warnings)],
    fileName: `${rootName}.java`,
  }
}

function createModel(name: string): Model {
  // Lombok suppresses accessors case-insensitively, unlike javac method overload lookup.
  return {
    name,
    fields: [],
    byKey: new Map(),
    used: new Set(),
    accessors: new Set(['CLASS']),
    suffixes: new Map(),
  }
}
function mergeObject(model: Model, object: { [key: string]: CompactJson }, context: Context): void {
  const rejected: string[] = []
  for (const [original, value] of Object.entries(object)) {
    const hint = { name: original, label: original }
    const existing = model.byKey.get(original)
    if (existing) existing.type = mergeType(existing.type, value, hint, context)
    else {
      let name = unique(fieldName(original), model.used, model.suffixes)
      while (model.accessors.has(accessorName(name))) {
        rejected.push(name)
        name = unique(`${name}Value`, model.used, model.suffixes)
      }
      model.accessors.add(accessorName(name))
      if (name !== original) context.warnings.push(`字段“${original}”已规范化为“${name}”。`)
      const field = { original, name, type: inferValue(value, hint, context) }
      model.fields.push(field)
      model.byKey.set(original, field)
    }
  }
  // The original allocator reserved rejected candidates only for this one object.
  // Cached suffixes may have scanned those temporary reservations; discard them too.
  if (rejected.length) {
    for (const name of rejected) model.used.delete(name)
    model.suffixes.clear()
  }
}
function arrayItemHint(field: InferenceHint): InferenceHint {
  // Separate naming words from diagnostic prose; normalize only when an object needs a class.
  return { name: `${field.name} Item`, label: `${field.label} 的数组元素` }
}
function inferValue(value: CompactJson, field: InferenceHint, context: Context): Type {
  if (value === null) return primitive('Null')
  if (value instanceof RawNumber) return primitive(numberType(value))
  if (typeof value === 'string') return primitive('String')
  if (typeof value === 'boolean') return primitive('Boolean')
  if (Array.isArray(value)) {
    let item = primitive('Null')
    for (const entry of value) item = mergeType(item, entry, arrayItemHint(field), context)
    return list(item)
  }
  const base = className(field.name, 'NestedObject')
  const name = unique(base, context.classNames)
  if (name !== base) context.warnings.push(`内部类“${base}”已调整为“${name}”以避免名称冲突。`)
  const model = createModel(name)
  mergeObject(model, value, context)
  return { name, model }
}
function mergeType(type: Type, value: CompactJson, field: InferenceHint, context: Context): Type {
  if (value === null) return type
  if (type.name === 'Null') return inferValue(value, field, context)
  if (type.name === 'Object') return type
  if (
    value instanceof RawNumber &&
    ['Integer', 'Long', 'BigInteger', 'BigDecimal'].includes(type.name)
  )
    return primitive(widerNumber(type.name, numberType(value)))
  if (
    (typeof value === 'string' && type.name === 'String') ||
    (typeof value === 'boolean' && type.name === 'Boolean')
  )
    return type
  if (isCompactObject(value) && type.model) {
    mergeObject(type.model, value, context)
    return type
  }
  if (Array.isArray(value) && type.name === 'List') {
    for (const entry of value)
      type.item = mergeType(type.item!, entry, arrayItemHint(field), context)
    return type
  }
  context.warnings.push(`字段“${field.label}”包含不兼容类型，已使用 Object。`)
  return primitive('Object')
}
function widerNumber(left: string, right: string): string {
  const order = ['Integer', 'Long', 'BigInteger', 'BigDecimal']
  return order[Math.max(order.indexOf(left), order.indexOf(right))]
}
function warnUnknown(type: Type, field: string, context: Context): void {
  if (type.name === 'Null') context.warnings.push(`字段“${field}”全部为 null，已使用 Object。`)
  else if (type.name === 'List' && type.item?.name === 'Null')
    context.warnings.push(`字段“${field}”是空数组或仅包含 null，已使用 List<Object>。`)
  if (type.item) warnUnknown(type.item, `${field} 的数组元素`, context)
  if (type.model)
    for (const child of type.model.fields) warnUnknown(child.type, child.original, context)
}
function numberType(node: RawNumber): string {
  return /[.eE]/.test(node.raw) ? 'BigDecimal' : integerType(node.raw)
}
function integerType(raw: string): string {
  const value = BigInt(raw)
  return value >= -2147483648n && value <= 2147483647n
    ? 'Integer'
    : value >= -9223372036854775808n && value <= 9223372036854775807n
      ? 'Long'
      : 'BigInteger'
}
function primitive(name: string): Type {
  return { name }
}
function list(item: Type): Type {
  return { name: 'List', item }
}
function render(
  root: Model,
  packageName: string,
  jackson: boolean,
  lombok: boolean,
  warnings: string[],
): { output: string; outputBytes: number } {
  const imports = new Set<string>()
  visit(root, (type) => {
    if (type.name === 'List') imports.add('java.util.List')
    if (type.name === 'BigInteger') imports.add('java.math.BigInteger')
    if (type.name === 'BigDecimal') imports.add('java.math.BigDecimal')
  })
  const renamed = models(root).some((item) =>
    item.fields.some((field) => field.name !== field.original),
  )
  if (jackson && renamed) imports.add('com.fasterxml.jackson.annotation.JsonProperty')
  if (!jackson && renamed)
    warnings.push('Jackson 已关闭，规范化字段可能需要手工配置原始 JSON 映射。')
  if (lombok) imports.add('lombok.Data')
  const writer = new LimitedWriter()
  if (packageName) writer.write(`package ${packageName};\n\n`)
  if (imports.size)
    writer.write(
      [...imports]
        .sort()
        .map((item) => `import ${item};\n`)
        .join('') + '\n',
    )
  let started = false
  let blanks = 0
  const line = (...parts: string[]) => {
    if (!parts.length) {
      blanks++
      return
    }
    if (started) writer.write('\n'.repeat(blanks + 1))
    blanks = 0
    started = true
    for (const part of parts) writer.write(part)
  }
  classSource(root, jackson, lombok, 0, false, line, () => {
    blanks = 0
  })
  writer.write('\n')
  return { output: writer.finish(), outputBytes: writer.byteLength }
}
function classSource(
  item: Model,
  jackson: boolean,
  lombok: boolean,
  depth: number,
  isNested: boolean,
  line: (...parts: string[]) => void,
  trim: () => void,
): void {
  const pad = '    '.repeat(depth),
    body = '    '.repeat(depth + 1)
  if (lombok) line(`${pad}@Data`)
  line(`${pad}public ${isNested ? 'static ' : ''}class `, item.name, ' {')
  for (const field of item.fields) {
    if (jackson && field.name !== field.original)
      line(`${body}@JsonProperty(`, JSON.stringify(field.original), ')')
    line(`${body}private ${typeSource(field.type)} `, field.name, ';')
    line()
  }
  if (!lombok)
    for (const field of item.fields) {
      const cap = field.name[0].toUpperCase() + field.name.slice(1),
        type = typeSource(field.type)
      line(`${body}public ${type} get`, cap, '() { return ', field.name, '; }')
      line()
      line(
        `${body}public void set`,
        cap,
        `(${type} `,
        field.name,
        ') { this.',
        field.name,
        ' = ',
        field.name,
        '; }',
      )
      line()
    }
  for (const child of children(item)) {
    classSource(child, jackson, lombok, depth + 1, true, line, trim)
    line()
  }
  trim()
  line(`${pad}}`)
}
function typeSource(type: Type): string {
  return type.name === 'List'
    ? `List<${typeSource(type.item!)}>`
    : type.name === 'Null'
      ? 'Object'
      : type.name
}
function children(model: Model): Model[] {
  return model.fields.flatMap((field) => child(field.type))
}
function child(type: Type): Model[] {
  return type.model ? [type.model] : type.item ? child(type.item) : []
}
function models(root: Model): Model[] {
  return [root, ...children(root).flatMap(models)]
}
function visit(model: Model, fn: (type: Type) => void) {
  for (const field of model.fields) walk(field.type, fn)
}
function walk(type: Type, fn: (type: Type) => void) {
  fn(type)
  if (type.item) walk(type.item, fn)
  if (type.model) visit(type.model, fn)
}
function unique(base: string, used: Set<string>, suffixes?: Map<string, number>): string {
  let value = base,
    suffix = suffixes?.get(base) ?? 2
  while (used.has(value)) value = `${base}${suffix++}`
  suffixes?.set(base, suffix)
  used.add(value)
  return value
}
function words(value: string): string[] {
  const text = value
    .replace(/([\p{Ll}\d])([\p{Lu}])/gu, '$1 $2')
    .replace(nonJavaWordCharacters, ' ')
    .trim()
  return text ? text.split(/\s+/u) : []
}
function className(value: string, fallback: string): string {
  let result =
    words(value)
      .map((part) =>
        (part[0].toUpperCase() + part.slice(1).toLowerCase()).replace(nonJavaWordCharacters, ''),
      )
      .join('') || fallback
  if (!/^[$_\p{L}]/u.test(result)) result = `Value${result}`
  return keywords.has(result) ? `${result}Type` : result
}
function fieldName(value: string): string {
  const parts = words(value)
  let result = parts.length
    ? parts[0].toLowerCase().replace(nonJavaWordCharacters, '') +
      parts
        .slice(1)
        .map((part) =>
          (part[0].toUpperCase() + part.slice(1).toLowerCase()).replace(nonJavaWordCharacters, ''),
        )
        .join('')
    : 'value'
  if (!/^[$_\p{L}]/u.test(result))
    result = `value${result[0]?.toLocaleUpperCase() ?? ''}${result.slice(1)}`
  // Lombok uses JDK Character casing: avoid JS expansions and newer Unicode capitals.
  const first = String.fromCodePoint(result.codePointAt(0)!)
  const upper = first.toUpperCase()
  if (
    first.length === 1 &&
    (upper.length > 1 || upper.replace(nonJavaWordCharacters, '') !== upper)
  )
    result = `value${result}`
  return keywords.has(result) ? `${result}Value` : result
}

function accessorName(name: string): string {
  return (name[0].toUpperCase() + name.slice(1)).toUpperCase()
}
