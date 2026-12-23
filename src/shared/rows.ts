/** Builds the SQL for browsing and editing table rows. Used for both the preview and the real run. */
import { literal, qualified, quoteIdent } from './sql'
import { FIND_LIMIT, isClipped, type BrowseRequest, type Cell, type ColumnFilter, type Engine, type FindRequest, type RowChange, type TableColumn, type TableDetail } from './types'

function column(detail: TableDetail, name: string): TableColumn {
  const found = detail.columns.find((c) => c.name === name)
  if (!found) throw new Error(`Column ${name} is not in ${detail.name}.`)
  return found
}

const escapeLike = (value: string): string => value.replace(/[!%_]/g, '!$&')

function filterSql(filter: ColumnFilter, detail: TableDetail, engine: Engine): string {
  const col = column(detail, filter.column)
  const name = quoteIdent(col.name, engine)
  const asText = { mysql: `CAST(${name} AS CHAR)`, postgres: `${name}::text`, sqlite: `CAST(${name} AS TEXT)` }[engine]
  const like = engine === 'postgres' ? 'ILIKE' : 'LIKE'
  switch (filter.op) {
    case 'is null':
      return `${name} IS NULL`
    case 'is not null':
      return `${name} IS NOT NULL`
    case 'contains':
      return `${col.kind === 'text' ? name : asText} ${like} ${literal(`%${escapeLike(filter.value)}%`, 'text', engine)} ESCAPE '!'`
    case 'starts with':
      return `${col.kind === 'text' ? name : asText} ${like} ${literal(`${escapeLike(filter.value)}%`, 'text', engine)} ESCAPE '!'`
    case 'in': {
      const values = filter.value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${col.name}, separated by commas.`)
      return `${name} IN (${values.map((v) => literal(v, col.kind, engine)).join(', ')})`
    }
    default:
      return `${name} ${filter.op === '!=' ? '<>' : filter.op} ${literal(filter.value, col.kind, engine)}`
  }
}

function whereSql(request: BrowseRequest, detail: TableDetail, engine: Engine): string {
  const parts = request.filters.map((f) => filterSql(f, detail, engine))
  // The newline keeps a trailing comment from swallowing the bracket.
  if (request.rawWhere.trim()) parts.push(`(${request.rawWhere.trim()}\n)`)
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : ''
}

export function browseSql(request: BrowseRequest, detail: TableDetail, engine: Engine, paged = true): string {
  const order: string[] = []
  if (request.sort) {
    order.push(`${quoteIdent(column(detail, request.sort.column).name, engine)}${request.sort.descending ? ' DESC' : ''}`)
  }
  // Without a unique tail, rows could repeat or go missing between pages.
  for (const key of detail.rowKey) if (key !== request.sort?.column) order.push(quoteIdent(key, engine))
  let sql = `SELECT * FROM ${qualified(detail.schema, detail.name, engine)}${whereSql(request, detail, engine)}`
  if (order.length) sql += ` ORDER BY ${order.join(', ')}`
  if (paged) sql += ` LIMIT ${Math.trunc(request.limit)} OFFSET ${Math.trunc(request.offset)}`
  return sql
}

export function countSql(request: BrowseRequest, detail: TableDetail, engine: Engine): string {
  return `SELECT COUNT(*) FROM ${qualified(detail.schema, detail.name, engine)}${whereSql(request, detail, engine)}`
}

/**
 * Reads the rows that hold a value in any column. For each searched column there is a pair in the
 * result: whether it matches, and its value. Null when no column can hold the value.
 */
export function findSql(detail: TableDetail, { text, exact }: FindRequest, engine: Engine): { sql: string; columns: string[] } | null {
  const number = /^[+-]?\d+(?:\.\d+)?$/.test(text.trim())
  const searched = detail.columns.filter((c) => c.kind !== 'binary' && !(exact && c.kind === 'json') && !(engine === 'mysql' && c.kind === 'other') && (c.kind !== 'number' || /^[+-]?[\d.]+$/.test(text.trim())))
  if (!searched.length) return null
  const tests = searched.map((c): string => {
    if (!exact) return filterSql({ column: c.name, op: 'contains', value: text }, detail, engine)
    // Compared as it is stored where that is possible, because then an index can be used.
    if (c.kind === 'number' && number) return `${quoteIdent(c.name, engine)} = ${literal(text.trim(), 'number', engine)}`
    const name = quoteIdent(c.name, engine)
    const value = literal(text, 'text', engine)
    if (c.kind === 'text' && engine !== 'postgres') return `${name} = ${value}`
    return c.kind === 'text' && /^(?:character|varchar|text)/.test(c.type) ? `${name} = ${value}` : `${engine === 'postgres' ? `${name}::text` : `CAST(${name} AS ${engine === 'mysql' ? 'CHAR' : 'TEXT'})`} = ${value}`
  })
  const pairs = searched.map((c, i) => `(${tests[i]}) AS ${quoteIdent(`m${i}`, engine)}, ${quoteIdent(c.name, engine)} AS ${quoteIdent(`v${i}`, engine)}`)
  return { sql: `SELECT ${pairs.join(', ')} FROM ${qualified(detail.schema, detail.name, engine)} WHERE ${tests.map((t) => `(${t})`).join(' OR ')} LIMIT ${FIND_LIMIT + 1}`, columns: searched.map((c) => c.name) }
}

/** Can the value the user saw be compared reliably with what is stored now? */
function comparable(col: TableColumn, value: Cell): value is string | null {
  if (isClipped(value)) return false
  if (value === null) return true
  if (/^(?:float|double|real|jsonb?$|xml|point|polygon|box|path|line|lseg|circle|bit|money)/i.test(col.type)) return false
  if (col.kind === 'other' && !/^(?:uuid|inet|cidr|interval)/.test(col.type)) return false
  if (col.kind === 'temporal' && value.startsWith('0000-')) return false
  return value.length <= 1000
}

function keySql(key: Record<string, string>, detail: TableDetail, engine: Engine, readable: boolean): string[] {
  if (!detail.rowKey.length) throw new Error(`${detail.name} has no primary key, so its rows cannot be edited safely.`)
  return detail.rowKey.map((name) => {
    const value = key[name]
    if (value === undefined) throw new Error(`The key column ${name} is missing.`)
    return `${quoteIdent(name, engine)} = ${literal(value, column(detail, name).kind, engine, readable)}`
  })
}

export function changeSql(change: RowChange, detail: TableDetail, engine: Engine, readable = false): string {
  const table = qualified(detail.schema, detail.name, engine)
  if (change.type === 'delete') {
    return `DELETE FROM ${table} WHERE ${keySql(change.key, detail, engine, readable).join(' AND ')}`
  }
  if (change.type === 'insert') {
    const names = Object.keys(change.values)
    if (!names.length) return engine === 'mysql' ? `INSERT INTO ${table} () VALUES ()` : `INSERT INTO ${table} DEFAULT VALUES`
    const values = names.map((n) => literal(change.values[n]!, column(detail, n).kind, engine, readable))
    return `INSERT INTO ${table} (${names.map((n) => quoteIdent(n, engine)).join(', ')}) VALUES (${values.join(', ')})`
  }
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  const where = keySql(change.key, detail, engine, readable)
  for (const name of names) {
    const col = column(detail, name)
    const before = change.before[name]
    if (detail.rowKey.includes(name) || before === undefined || !comparable(col, before)) continue
    where.push(before === null ? `${quoteIdent(name, engine)} IS NULL` : `${quoteIdent(name, engine)} = ${literal(before, col.kind, engine, readable)}`)
  }
  const set = names.map((n) => `${quoteIdent(n, engine)} = ${literal(change.set[n]!, column(detail, n).kind, engine, readable)}`)
  return `UPDATE ${table} SET ${set.join(', ')} WHERE ${where.join(' AND ')}`
}

/** One row of a multi-row insert, in the order of `columns`. An undefined value is a gap in the file. */
export function rowValues(row: (string | null)[], columns: string[], detail: TableDetail, engine: Engine): string {
  return `(${columns.map((name, i) => {
    const { kind } = column(detail, name)
    return literal(row[i] ?? null, kind, engine)
  }).join(', ')})`
}

/** With `given`, PostgreSQL takes the numbers of an identity column as they are. */
export function insertSql(columns: string[], values: string[], detail: TableDetail, engine: Engine, given = false): string {
  return `INSERT INTO ${qualified(detail.schema, detail.name, engine)} (${columns.map((n) => quoteIdent(n, engine)).join(', ')})${given && engine === 'postgres' ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES\n${values.join(',\n')}`
}

/** Splits rows so that no statement gets too large for the server. */
export function* chunkRows(rows: (string | null)[][], maxRows = 500, maxChars = 500_000): Generator<(string | null)[][]> {
  let part: (string | null)[][] = []
  let size = 0
  for (const row of rows) {
    const chars = row.reduce((sum, v) => sum + (v?.length ?? 4), 0)
    if (part.length && (part.length >= maxRows || size + chars > maxChars)) {
      yield part
      part = []
      size = 0
    }
    part.push(row)
    size += chars
  }
  if (part.length) yield part
}
