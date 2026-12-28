/** What Databricks does in its own way, next to the SQL that it shares with other databases. */
import { splitBlocks } from './blocks'
import type { PlanNode } from './plan'
import { tokenize, type Statement } from './sql'
import type { ColumnKind } from './types'

export interface DatabricksOptions {
  /** What runs the queries, and is paid for while it does. */
  warehouse?: string
  schema?: string
}
/** Where the workspaces of Databricks answer. Any other host is a server for testing, or one that stands in front. */
export const isDatabricks = (host: string): boolean => /\.(?:cloud\.databricks\.(?:com|us|mil)|azuredatabricks\.(?:net|cn|us)|gcp\.databricks\.com|databricksapps\.com)$/i.test(host.trim())

/** The ID of a warehouse, also from the path that Databricks shows for it, or from its page. */
export const warehouseId = (text: string): string => /(?:warehouses|endpoints)\/([\da-f-]+)/i.exec(text)?.[1] ?? text.trim()

export function databricksOptions(text: string): DatabricksOptions {
  const out: DatabricksOptions = {}
  for (const [name, raw] of new URLSearchParams(text)) {
    const value = raw.trim()
    if (name !== 'warehouse' && name !== 'schema') throw new Error(`${name} is not a setting of a Databricks connection. There are warehouse and schema.`)
    if (!value) continue
    if (name === 'warehouse') {
      const id = warehouseId(value)
      if (!/^[\da-z-]{4,64}$/i.test(id)) throw new Error('Enter the HTTP path or the ID of the SQL warehouse, which its page shows under Connection details.')
      out.warehouse = id
    } else out.schema = value
  }
  return out
}
export const writeDatabricksOptions = (options: DatabricksOptions): string => new URLSearchParams(Object.entries(options).filter((e): e is [string, string] => Boolean(e[1]))).toString()
export const databricksHost = (text: string): string => text.trim().replace(/^https?:\/\//i, '').replace(/[/?#:].*$/, '')

export function databricksKind(type: string): ColumnKind {
  if (/^(?:tinyint|smallint|int|integer|bigint|long|short|byte|float|real|double|decimal|dec|numeric)\b/i.test(type)) return 'number'
  if (/^(?:string|varchar|char)\b/i.test(type)) return 'text'
  if (/^binary\b/i.test(type)) return 'binary'
  if (/^boolean\b/i.test(type)) return 'boolean'
  if (/^(?:date|timestamp)/i.test(type)) return 'temporal'
  if (/^(?:array|map|struct|variant|object)\b/i.test(type)) return 'json'
  return 'other'
}

/** Values come as text, moments as on the web and bytes in base64. */
export function readDatabricks(type: string, value: string | null): string | null {
  if (value === null) return null
  if (/^binary/i.test(type)) return `0x${Array.from(atob(value), (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}`
  if (/^timestamp/i.test(type)) return value.replace(/^([+-]?\d{4,}-\d\d-\d\d)T/, '$1 ').replace(/(\.\d*?)0*(?=Z|[+-]\d\d:\d\d$|$)/, (_all, part: string) => (part === '.' ? '' : part)).replace(/Z$/, '+00:00')
  return value
}

export const databricksText = (text: string): string => {
  if (text.includes('\0')) throw new Error('Text cannot contain a NUL character here.')
  return `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
export function databricksLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'NULL'
  if (kind === 'number') {
    const v = value.trim()
    if (NUMBER.test(v)) return v
    if (/^(?:nan|[+-]?inf(?:inity)?)$/i.test(v)) return `double('${v}')`
    throw new Error(`"${value}" is not a number.`)
  }
  if (kind === 'boolean' && /^(?:true|false|0|1)$/i.test(value.trim())) return /^(?:true|1)$/i.test(value.trim()) ? 'TRUE' : 'FALSE'
  if (kind === 'binary') {
    if (!/^0x(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as 0x followed by pairs of hex digits.')
    return `X'${value.slice(2)}'`
  }
  return databricksText(value)
}
/** Lists and records are shown as JSON, and are read from it again. */
export function databricksTyped(value: string | null, type: string): string {
  const kind = databricksKind(type)
  if (value === null) return 'NULL'
  if (/^variant/i.test(type)) return `PARSE_JSON(${databricksText(value)})`
  if (kind === 'json') return `FROM_JSON(${databricksText(value)}, ${databricksText(type)})`
  return databricksLiteral(value, kind)
}
export function databricksAsText(name: string, type: string): string {
  if (databricksKind(type) === 'json') return `TO_JSON(${name})`
  if (/^binary/i.test(type)) return `CONCAT('0x', LOWER(HEX(${name})))`
  return `CAST(${name} AS STRING)`
}

/** What is made or set for later, which the server forgets, because each request has a session of its own. */
export function databricksHolds(words: string[]): boolean {
  const [first, second = '', , fourth = ''] = words
  if (first === 'SET' || first === 'RESET' || first === 'DECLARE' || first === 'CACHE') return true
  if (first === 'BEGIN' || first === 'START') return second === 'TRANSACTION'
  return first === 'CREATE' && /^TEMP(?:ORARY)?$/.test(second === 'OR' ? fourth : second)
}
/** A block from BEGIN to END is one statement. */
export const splitDatabricks = (script: string): Statement[] => splitBlocks(script, 'databricks', () => false)

/** Functions that ask models or other servers, run code of the cluster, or read files. */
const OUT = /^(?:ai_\w+|vector_search|http_request|remote_query|read_files|read_kafka|read_kinesis|read_pubsub|read_pulsar|read_state\w*|cloud_files\w*|list_secrets|secret|try_secret|java_method|reflect|try_reflect|identifier)$/i
export function databricksOutside(sql: string): string | null {
  const tokens = tokenize(sql, 'databricks').filter((t) => t.kind !== 'comment')
  for (const [i, t] of tokens.entries()) {
    const name = t.text.replace(/^`|`$/g, '')
    if (tokens[i + 1]?.text === '(' && (t.kind === 'word' || t.kind === 'ident') && OUT.test(name)) return `${name} can read or do more than this query, or cost money for every row.`
    if (tokens[i + 1]?.text === '.' && /^(?:parquet|delta|csv|json|text|binaryfile|avro|orc|iceberg|xml)$/i.test(name) && /^`.*[/:]/.test(tokens[i + 2]?.text ?? '')) return `${tokens[i + 2]!.text} would be read as files, which can hold more than this database does.`
  }
  return null
}

/** The tree under "Physical Plan", where +- and :- stand before each step below another. */
export function databricksPlan(text: string): PlanNode[] {
  const roots: PlanNode[] = []
  const stack: { depth: number; node: PlanNode }[] = []
  const tree = /== Physical Plan ==\n([\s\S]*?)(?:\n\s*\n|$)/.exec(text)?.[1] ?? text
  for (const line of tree.split('\n')) {
    const found = /^([\s:]*(?:[+:]-\s)?)(?:\*\(\d+\)\s*)?(.+)$/.exec(line)
    if (!found || /^==/.test(found[2]!)) continue
    const depth = found[1]!.length
    const [, title = '', rest = ''] = /^(\w+(?: \w+)*?(?: [\w.`]+)?)(?=\s*[([]|$)([\s\S]*)$/.exec(found[2]!) ?? ['', found[2]!, '']
    const scan = /Scan\b/.test(title)
    const node: PlanNode = {
      title: title.trim(), detail: rest.trim().replace(/#\d+L?/g, '').slice(0, 400), estimatedRows: null, actualRows: null, ms: null, cost: null,
      fullScan: scan && !/\b(?:Partition|Data|RequiredData)Filters: \[[^\]]/.test(rest) && !/OneRow|LocalTable|ExistingRDD|Range/.test(title), advice: 'It reads every file of the table. A filter on a column that the table is clustered or divided by lets it skip most of them.', children: [],
    }
    while (stack.length && stack.at(-1)!.depth >= depth) stack.pop()
    ;(stack.at(-1)?.node.children ?? roots).push(node)
    stack.push({ depth, node })
  }
  // This only says that the plan can still change while it runs.
  return roots.flatMap((r) => (r.title.startsWith('AdaptiveSparkPlan') ? r.children : [r]))
}
