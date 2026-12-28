/** What IBM Db2 for Linux, Unix and Windows does in its own way. */
import { splitBlocks } from './blocks'
import type { PlanNode } from './plan'
import type { Statement } from './sql'
import type { ColumnKind } from './types'

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

/**
 * Procedures, functions, triggers and `BEGIN … END` hold statements of their own. Scripts for the command line of Db2 often
 * end their statements with another sign, which they name with `--#SET TERMINATOR`, or which stands after the last END.
 */
export function splitDb2(script: string): Statement[] {
  const named = [...script.matchAll(/^[ \t]*--#SET[ \t]+TERMINATOR[ \t]+(\S)[^\n]*$/gim)].map((m) => ({ at: m.index, end: m.index + m[0].length, sign: m[1]! }))
  const parts = named.length ? [{ at: 0, end: 0, sign: ';' }, ...named] : [{ at: 0, end: 0, sign: /^[ \t]*END[ \t]*@[ \t]*$/im.test(script) ? '@' : ';' }]
  return parts.flatMap(({ end, sign }, i) => {
    const text = script.slice(end, parts[i + 1]?.at)
    if (sign === ';') return splitBlocks(text, 'db2', () => false).map((s) => ({ ...s, start: s.start + end, end: s.end + end }))
    const out: Statement[] = []
    let from = 0
    // Such a sign ends a statement only at the end of a line, so one inside a text stays what it is.
    for (const stop of [...text.matchAll(new RegExp(`${sign.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')}[ \\t]*$`, 'gm')), null]) {
      const piece = text.slice(from, stop?.index)
      const start = end + from + (piece.length - piece.trimStart().length)
      const sql = piece.trim()
      if (sql.replace(/--.*$/gm, '').trim()) out.push({ sql, start, end: start + sql.length })
      from = stop ? stop.index + stop[0].length : from
    }
    return out
  })
}

/** One piece of text in quotes may hold 32 672 bytes, and a sign of four bytes counts as two here. */
const PIECE = 10_000
function pieces(text: string, size: number): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + size, text.length)
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1]!)) end--
    out.push(text.slice(i, end))
    i = end
  }
  return out
}

export function db2Literal(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'NULL'
  if (kind === 'number') {
    if (!NUMBER.test(value.trim())) throw new Error(`"${value}" is not a number.`)
    return value.trim()
  }
  if (kind === 'boolean' && /^(?:true|false|0|1)$/i.test(value.trim())) return /^(?:true|1)$/i.test(value.trim()) ? 'TRUE' : 'FALSE'
  if (kind === 'binary') return bytes(value, "BX'")
  // It writes a moment without the T that ISO has.
  const plain = kind === 'temporal' ? value.trim().replace(/^(\d{4}-\d\d-\d\d)T(?=\d)/, '$1 ') : value
  const quoted = (s: string): string => {
    const text = `'${s.replaceAll("'", "''")}'`
    return s.includes('\0') ? `(${text.split('\0').join("' || CHR(0) || '")})` : text
  }
  return plain.length <= PIECE ? quoted(plain) : `(${pieces(plain, PIECE).map((p) => `CLOB(${quoted(p)})`).join(' || ')})`
}

function bytes(value: string, start: string, wrap = ''): string {
  if (!/^(?:0x)?(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as pairs of hex digits.')
  const hex = value.replace(/^0x/i, '')
  if (hex.length > 30_000) return `(${pieces(hex, 30_000).map((p) => `BLOB(X'${p}')`).join(' || ')})`
  return wrap ? `${wrap}(${start}${hex}')` : `${start}${hex}'`
}

/** A value for a column of its type. */
export function db2Typed(value: string | null, { kind, type }: { kind: ColumnKind; type: string }): string {
  if (value === null) return 'NULL'
  // As a plain number it would pass through a DOUBLE first, which rounds it.
  if (/^DECFLOAT/.test(type)) return /^(?:NaN|[+-]?Infinity)$/i.test(value.trim()) ? `DECFLOAT('${value.trim()}')` : `DECFLOAT('${db2Literal(value, 'number')}')`
  if (/^BLOB/.test(type)) return bytes(value, "X'", 'BLOB')
  if (/FOR BIT DATA$/.test(type)) return bytes(value, "X'")
  return db2Literal(value, kind)
}

/** Large values cannot be sorted, grouped or used as they are in every comparison. */
export const isDb2Large = (type: string): boolean => /^(?:DB|C|B)LOB|^XML/.test(type)

/** A value as the text that the app shows. */
export function db2Text(name: string, type: string): string {
  if (/^BLOB/.test(type)) return `'0x' || LOWER(HEX(CAST(${name} AS VARCHAR(16000) FOR BIT DATA)))`
  if (/FOR BIT DATA$|BINARY/.test(type)) return `'0x' || LOWER(HEX(${name}))`
  if (/^XML/.test(type)) return `XMLSERIALIZE(${name} AS CLOB(2G))`
  if (/^TIMESTAMP/.test(type)) return `STRIP(STRIP(VARCHAR_FORMAT(${name}, 'YYYY-MM-DD HH24:MI:SS.FF${/\((\d+)\)/.exec(type)?.[1] ?? 6}'), T, '0'), T, '.')`
  if (type === 'DATE') return `CHAR(${name}, ISO)`
  if (type === 'TIME') return `CHAR(${name}, JIS)`
  if (type === 'BOOLEAN') return `LOWER(VARCHAR(${name}))`
  return /^(?:VARCHAR|CHAR|(?:DB)?CLOB|(?:VAR)?GRAPHIC)/.test(type) ? name : `VARCHAR(${name})`
}

export const db2Kind = (type: string): ColumnKind =>
  /FOR BIT DATA$|^(?:VAR)?BINARY\b|^BLOB\b/.test(type) ? 'binary' : /^(?:SMALLINT|INTEGER|BIGINT|DECIMAL|DECFLOAT|REAL|DOUBLE)\b/.test(type) ? 'number' : type === 'BOOLEAN' ? 'boolean' : /^(?:DATE|TIME|TIMESTAMP(?:\(\d+\))?)$/.test(type) ? 'temporal' : /^(?:VARCHAR|CHAR|LONG VARCHAR|(?:DB)?CLOB|(?:VAR)?GRAPHIC|LONG VARGRAPHIC)\b/.test(type) ? 'text' : 'other'

/** A type as it is written, from what the catalog says of it. `page` is 0 for bytes, and `units` says what the length counts. */
export function db2Type({ schema = 'SYSIBM', name, length, scale, page, units, size }: { schema?: string; name: string; length: string | null; scale: string | null; page?: string | null; units?: string | null; size?: string | null }): string {
  if (schema.trim() !== 'SYSIBM') return `"${schema.trim()}"."${name}"`
  const long = size ?? length
  const word = name === 'CHARACTER' ? 'CHAR' : name
  if (/^(?:VAR)?CHAR$/.test(word)) return `${word}(${long}${units === 'CODEUNITS32' ? ' CODEUNITS32' : ''})${page === '0' ? ' FOR BIT DATA' : ''}`
  if (/^(?:VAR)?GRAPHIC$/.test(word)) return `${word}(${long}${units === 'CODEUNITS32' ? ' CODEUNITS32' : ''})`
  if (/LOB$|BINARY$/.test(word)) return `${word}(${long}${units === 'CODEUNITS32' ? ' CODEUNITS32' : ''})`
  if (word === 'DECIMAL') return `DECIMAL(${length},${scale})`
  if (word === 'DECFLOAT') return length === '8' || length === '16' && scale === '16' ? 'DECFLOAT(16)' : 'DECFLOAT(34)'
  return word === 'TIMESTAMP' && scale !== '6' ? `TIMESTAMP(${scale})` : word
}

const STEPS: Record<string, string> = {
  RETURN: 'Result', TBSCAN: 'Read table', IXSCAN: 'Look up in index', FETCH: 'Fetch rows', RIDSCN: 'Read row addresses', IXAND: 'Combine indexes', HSJOIN: 'Hash join', NLJOIN: 'Nested loop join', MSJOIN: 'Merge join', ZZJOIN: 'Zigzag join',
  GRPBY: 'Group', SORT: 'Sort', TEMP: 'Keep in a temporary table', FILTER: 'Filter', UNION: 'Union', UNIQUE: 'Remove duplicates', CTQ: 'From columns to rows', INSERT: 'Insert', UPDATE: 'Update', DELETE: 'Delete', GENROW: 'Make rows', TQ: 'Send rows', RPD: 'Read remote table', SHIP: 'Ask the remote server',
}
/** The steps that EXPLAIN wrote down, each with the number of the one that takes its rows. */
export function db2Plan(columns: string[], rows: (string | null)[][]): PlanNode[] {
  const nodes = new Map<string, PlanNode>()
  const roots: PlanNode[] = []
  const links: [PlanNode, string][] = []
  for (const row of rows) {
    const at = (name: string): string => (row[columns.indexOf(name)] ?? '').trim()
    if (nodes.has(at('STEP'))) continue
    const size = Number(at('TABLE_ROWS'))
    const kind = at('OPERATION')
    const node: PlanNode = {
      title: `${STEPS[kind] ?? kind}${at('OBJECT') ? ` on ${at('OBJECT')}` : ''}`, detail: at('CONDITION').slice(0, 600), estimatedRows: at('ROWS') === '' ? null : Math.round(Number(at('ROWS'))), actualRows: null, ms: null, cost: at('COST') === '' ? null : Number(at('COST')),
      fullScan: kind === 'TBSCAN' && size > 0, advice: 'It reads the whole table. An index on the columns of the condition can help, if they pick out few rows.', children: [],
    }
    nodes.set(at('STEP'), node)
    links.push([node, at('PARENT')])
  }
  for (const [node, parent] of links) (nodes.get(parent)?.children ?? roots).push(node)
  return roots
}
