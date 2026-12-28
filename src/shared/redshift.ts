/** What Amazon Redshift does in its own way. It came from PostgreSQL 8, and speaks the same protocol. */
import type { PlanNode } from './plan'
import type { ColumnKind } from './types'

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

/** A backslash in an ordinary text starts an escape there, so it is doubled. */
export function redshiftLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'NULL'
  if (value.includes('\0')) throw new Error('Redshift text cannot contain a NUL character.')
  if (kind === 'binary') {
    if (!/^(?:0x)?(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as pairs of hex digits.')
    return `TO_VARBYTE('${value.replace(/^0x/i, '')}', 'hex')`
  }
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}

/** A value for a column of its type. Without JSON_PARSE, a SUPER column would keep the text and not what it means. */
export function redshiftTyped(value: string | null, { kind, type }: { kind: ColumnKind; type: string }): string {
  if (value === null) return 'NULL'
  if (kind === 'number' && NUMBER.test(value.trim())) return value.trim()
  if (type === 'super') {
    try { JSON.parse(value) } catch { return `JSON_PARSE(${redshiftLiteral(JSON.stringify(value), 'text')})` }
    return `JSON_PARSE(${redshiftLiteral(value, 'text')})`
  }
  return redshiftLiteral(value, kind)
}

/** A boolean cannot be cast to text there. */
export function redshiftText(name: string, type: string): string {
  if (type === 'boolean') return `CASE WHEN ${name} THEN 'true' WHEN NOT ${name} THEN 'false' END`
  if (type === 'super') return `JSON_SERIALIZE(${name})`
  if (/^(?:varbyte|binary varying)/.test(type)) return `FROM_VARBYTE(${name}, 'hex')`
  if (/^geo/.test(type)) return `ST_ASTEXT(${name})`
  return `CAST(${name} AS varchar)`
}

export const redshiftKind = (type: string): ColumnKind =>
  /^(?:smallint|integer|bigint|numeric|decimal|real|double)/.test(type) ? 'number' : type === 'boolean' ? 'boolean' : /^(?:char|varchar|text|name|"char")/.test(type) ? 'text' : /^(?:date|time)/.test(type) ? 'temporal' : type === 'super' ? 'json' : /^(?:varbyte|binary varying)/.test(type) ? 'binary' : 'other'

/** The lines of EXPLAIN, where a step stands deeper than the one that waits for it. */
export function redshiftPlan(text: string): PlanNode[] {
  const roots: PlanNode[] = []
  const stack: { depth: number; node: PlanNode }[] = []
  for (const line of text.split('\n')) {
    const found = /^(\s*)(?:->\s+)?(.*?)\s*\(cost=([\d.e+]+)\.\.([\d.e+]+) rows=(\d+) width=\d+\)\s*$/.exec(line)
    if (!found) {
      const more = line.trim()
      const last = stack.at(-1)?.node
      if (last && more && !/^-+/.test(more)) last.detail = [last.detail, more].filter(Boolean).join('. ')
      continue
    }
    const depth = found[1]!.length
    const title = found[2]!.replace(/^XN\s+/, '')
    // What has to be sent from one part of the cluster to another is what makes a join slow.
    const moves = /\bDS_(?:BCAST_INNER|DIST_(?:INNER|OUTER|BOTH|ALL_INNER))\b/.exec(title)?.[0]
    const node: PlanNode = {
      title: title.replace(/\s+DS_\w+/, ''), detail: moves ? `${moves}: ${moves === 'DS_BCAST_INNER' ? 'a copy of the inner table goes to every node' : 'rows are sent between the nodes'}` : '', cost: Number(found[4]), estimatedRows: Number(found[5]), actualRows: null, ms: null,
      fullScan: /^Seq Scan on /.test(title), advice: 'It has no indexes. A sort key on a column that is filtered lets it skip blocks, and a distribution key on the column of a join keeps the rows together.', children: [],
    }
    while (stack.length && stack.at(-1)!.depth >= depth) stack.pop()
    ;(stack.at(-1)?.node.children ?? roots).push(node)
    stack.push({ depth, node })
  }
  return roots
}
