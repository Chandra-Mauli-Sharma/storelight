/** Builds the SQL for browsing and editing table rows. Used for both the preview and the real run. */
import { browseKafka, changeKafka, countKafka, findKafka, insertKafka, kafkaLine } from './kafka'
import { databricksAsText } from './databricks'
import { db2Text, isDb2Large } from './db2'
import { hanaText, isHanaLarge } from './hana'
import { redshiftText } from './redshift'
import { browseCypher, changeCypher, countCypher, cypherRow, findCypher, insertCypher } from './cypher'
import { browseFirestore, changeFirestore, countFirestore, findFirestore, fireLine, insertFirestore } from './firestore'
import { browseCouch, changeCouch, couchLine, countCouch, findCouch, insertCouch } from './couch'
import { browseQdrant, changeQdrant, countQdrant, findQdrant, insertQdrant, qdrantLine } from './qdrant'
import { browseInflux, changeInflux, countInflux, insertLines, rowLine } from './influx'
import { browseCql, changeCql, countCql, rowCql } from './cassandra'
import { browseCosmos, changeCosmos, countCosmos, insertCosmos, rowCosmos } from './cosmos'
import { browseDynamo, changeDynamo, countDynamo, rowDynamo } from './dynamo'
import { browseElastic, changeElastic, countElastic, elasticLines, findElastic, insertElastic } from './elastic'
import { browseMongo, changeMongo, countMongo, documentText, findMongo, insertMongo } from './mongo'
import { changeRedis } from './redis'
import { oracleValue } from './oracle'
import { fromText } from './snowflake'
import { trinoAsText, trinoTyped } from './trino'
import { firstRows, literal, qualified, quoteIdent, typedLiteral } from './sql'
import { FIND_LIMIT, isClipped, isStateless, type BrowseRequest, type Cell, type ColumnFilter, type Engine, type FindRequest, type RowChange, type TableColumn, type TableDetail } from './types'

function column(detail: TableDetail, name: string): TableColumn {
  const found = detail.columns.find((c) => c.name === name)
  if (!found) throw new Error(`Column ${name} is not in ${detail.name}.`)
  return found
}

const escapeLike = (value: string): string => value.replace(/[!%_]/g, '!$&')

/** Keys are read step by step, which no single command can say. */
const NO_SQL = 'Redis keys are not read with a statement.'
export type SqlEngine = Exclude<Engine, 'mongodb' | 'redis' | 'elastic' | 'cassandra' | 'dynamo' | 'cosmos' | 'influx' | 'couch' | 'neo4j' | 'firestore' | 'qdrant' | 'kafka'>

/** A value as the text that people see. In Oracle, large text is cut, because it cannot be compared otherwise. */
export const asText = (name: string, engine: SqlEngine, type = ''): string =>
  ({ db2: db2Text(name, type), hana: hanaText(name, type), databricks: databricksAsText(name, type), redshift: redshiftText(name, type), trino: trinoAsText(name, type), oracle: oracleValue(name, type, false), mysql: `CAST(${name} AS CHAR)`, postgres: `${name}::text`, sqlite: `CAST(${name} AS TEXT)`, mssql: `CAST(${name} AS nvarchar(max))`, clickhouse: `toString(${name})`, duckdb: `CAST(${name} AS VARCHAR)`, snowflake: /^(?:VARIANT|OBJECT|ARRAY|MAP|VECTOR)/.test(type) ? `TO_JSON(${name})` : /^(?:GEOGRAPHY|GEOMETRY)/.test(type) ? `ST_ASTEXT(${name})` : `TO_VARCHAR(${name})`, spanner: /^ARRAY/.test(type) ? `IF(${name} IS NULL, NULL, TO_JSON_STRING(TO_JSON(${name})))` : /^JSON/.test(type) ? `IF(${name} IS NULL, NULL, TO_JSON_STRING(${name}))` : /^BYTES/.test(type) ? `TO_HEX(${name})` : `CAST(${name} AS STRING)`, bigquery: /^(?:ARRAY|STRUCT|JSON|RANGE)/.test(type) ? `TO_JSON_STRING(${name})` : /^BYTES/.test(type) ? `TO_HEX(${name})` : /^GEOGRAPHY/.test(type) ? `ST_ASTEXT(${name})` : `CAST(${name} AS STRING)` })[engine]

function filterSql(filter: ColumnFilter, detail: TableDetail, engine: SqlEngine): string {
  const col = column(detail, filter.column)
  return conditionSql(quoteIdent(col.name, engine), col, filter, engine)
}

/** A condition on something that is written as `name`, such as a quoted column. */
export function conditionSql(name: string, col: Pick<TableColumn, 'name' | 'kind'> & { type?: string }, filter: Omit<ColumnFilter, 'column'>, engine: SqlEngine): string {
  const words = asText(name, engine, isStateless(engine) || engine === 'spanner' || engine === 'redshift' || engine === 'hana' || engine === 'db2' ? col.type : '')
  const like = engine === 'postgres' || engine === 'redshift' || engine === 'duckdb' || engine === 'snowflake' || engine === 'databricks' ? 'ILIKE' : 'LIKE'
  if (engine === 'clickhouse') {
    const value = literal(filter.value, 'text', engine)
    if (filter.op === 'contains') return `positionCaseInsensitiveUTF8(${words}, ${value}) > 0`
    if (filter.op === 'starts with') return `startsWith(lowerUTF8(${words}), lowerUTF8(${value}))`
    if (col.kind === 'json' && filter.op !== 'in' && !filter.op.startsWith('is')) return `${words} ${filter.op === '!=' ? '<>' : filter.op} ${value}`
  }
  if (engine === 'bigquery' || engine === 'spanner') {
    const text = col.kind === 'text' ? name : words
    const value = literal(filter.value, 'text', engine)
    if (filter.op === 'contains') return `STRPOS(LOWER(${text}), LOWER(${value})) > 0`
    if (filter.op === 'starts with') return `STARTS_WITH(LOWER(${text}), LOWER(${value}))`
    // Lists, records and shapes cannot be compared themselves.
    if ((col.kind === 'json' || col.kind === 'other') && filter.op !== 'in' && !filter.op.startsWith('is')) return `${words} ${filter.op === '!=' ? '<>' : filter.op} ${value}`
  }
  // Lists, objects and shapes cannot be compared themselves.
  if ((engine === 'snowflake' || engine === 'redshift' || engine === 'databricks') && (col.kind === 'json' || col.kind === 'other') && /^[<>=!]/.test(filter.op)) return `${words} ${filter.op === '!=' ? '<>' : filter.op} ${literal(filter.value, 'text', engine)}`
  if (engine === 'trino') {
    const text = col.kind === 'text' ? name : words
    const like = (pattern: string): string => `lower(${text}) LIKE lower(${literal(pattern, 'text', engine)}) ESCAPE '!'`
    if (filter.op === 'contains') return like(`%${escapeLike(filter.value)}%`)
    if (filter.op === 'starts with') return like(`${escapeLike(filter.value)}%`)
    // It never reads text as a date or anything else, so the type is said, or both sides are text.
    const typed = col.type !== undefined && (col.kind === 'temporal' || col.kind === 'other' || col.kind === 'number' || col.kind === 'binary')
    if (/^[<>=!]/.test(filter.op) && col.kind !== 'boolean' && col.kind !== 'text') return `${typed ? name : words} ${filter.op === '!=' ? '<>' : filter.op} ${typed ? trinoTyped(filter.value, col.type!) : literal(filter.value, 'text', engine)}`
    if (filter.op === 'in' && col.kind !== 'number' && col.kind !== 'boolean' && col.kind !== 'text') return conditionSql(words, { name: col.name, kind: 'text' }, filter, engine)
  }
  if (engine === 'oracle') {
    const whole = oracleValue(name, col.type ?? '', true)
    const like = (pattern: string): string => `UPPER(${col.kind === 'text' ? name : whole}) LIKE UPPER(${literal(pattern, 'text', engine)}) ESCAPE '!'`
    if (filter.op === 'contains') return like(`%${escapeLike(filter.value)}%`)
    if (filter.op === 'starts with') return like(`${escapeLike(filter.value)}%`)
    // It keeps an empty text as no value at all.
    if (filter.value === '' && (filter.op === '=' || filter.op === '!=')) return `${name} IS ${filter.op === '=' ? '' : 'NOT '}NULL`
    if (whole !== name && col.kind === 'json') return `${asText(name, engine, col.type)} ${filter.op === '!=' ? '<>' : filter.op} ${literal(filter.value, 'text', engine)}`
    if (/clob$/.test(col.type ?? '') && /^[<>=!]/.test(filter.op)) return `DBMS_LOB.COMPARE(${name}, ${literal(filter.value, 'text', engine)}) ${filter.op === '!=' ? '<>' : filter.op} 0`
  }
  if (engine === 'db2') {
    if (filter.op === 'contains' || filter.op === 'starts with') return `UPPER(${words}) LIKE UPPER(${literal(`${filter.op === 'contains' ? '%' : ''}${escapeLike(filter.value)}%`, 'text', engine)}) ESCAPE '!'`
    if (/^[<>=!]/.test(filter.op) && (col.kind === 'other' || col.kind === 'binary')) return `${words} ${filter.op === '!=' ? '<>' : filter.op} ${literal(filter.value, 'text', engine)}`
  }
  if (engine === 'hana') {
    // LIKE looks at capitals, and large values can only be compared as text.
    const text = col.kind === 'text' && !isHanaLarge(col.type ?? '') ? name : words
    if (filter.op === 'contains' || filter.op === 'starts with') return `UPPER(${text}) LIKE UPPER(${literal(`${filter.op === 'contains' ? '%' : ''}${escapeLike(filter.value)}%`, 'text', engine)}) ESCAPE '!'`
    if (/^[<>=!]/.test(filter.op) && (col.kind === 'other' || text !== name && col.kind === 'text' || col.type === 'BLOB')) return `${words} ${filter.op === '!=' ? '<>' : filter.op} ${literal(filter.value, 'text', engine)}`
    if (filter.op === 'in' && text !== name && col.kind === 'text') return conditionSql(words, { name: col.name, kind: 'text' }, filter, engine)
  }
  switch (filter.op) {
    case 'is null':
      return `${name} IS NULL`
    case 'is not null':
      return `${name} IS NOT NULL`
    case 'contains':
      return `${col.kind === 'text' ? name : words} ${like} ${literal(`%${escapeLike(filter.value)}%`, 'text', engine)} ESCAPE '!'`
    case 'starts with':
      return `${col.kind === 'text' ? name : words} ${like} ${literal(`${escapeLike(filter.value)}%`, 'text', engine)} ESCAPE '!'`
    case 'in': {
      const values = filter.value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${col.name}, separated by commas.`)
      return `${name} IN (${values.map((v) => literal(v, col.kind, engine)).join(', ')})`
    }
    default:
      return `${name} ${filter.op === '!=' ? '<>' : filter.op} ${literal(filter.value, col.kind, engine)}`
  }
}

export function whereSql(request: BrowseRequest, detail: TableDetail, engine: SqlEngine): string {
  const parts = request.filters.map((f) => filterSql(f, detail, engine))
  // The newline keeps a trailing comment from swallowing the bracket.
  if (request.rawWhere.trim()) parts.push(`(${request.rawWhere.trim()}\n)`)
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : ''
}

export function browseSql(request: BrowseRequest, detail: TableDetail, engine: Engine, paged = true): string {
  if (engine === 'mongodb') return browseMongo(request, detail, paged)
  if (engine === 'elastic') return browseElastic(request, detail, paged)
  if (engine === 'cassandra') return browseCql(request, detail, paged)
  if (engine === 'dynamo') return browseDynamo(request, detail)
  if (engine === 'cosmos') return browseCosmos(request, detail, paged)
  if (engine === 'neo4j') return browseCypher(request, detail, paged)
  if (engine === 'couch') return browseCouch(request, detail, paged)
  if (engine === 'kafka') return browseKafka(request, detail, paged)
  if (engine === 'qdrant') return browseQdrant(request, detail, paged)
  if (engine === 'firestore') return browseFirestore(request, detail, paged)
  if (engine === 'influx') return browseInflux(request, detail, paged)
  if (engine === 'redis') throw new Error(NO_SQL)
  const order: string[] = []
  if (request.sort) {
    order.push(`${quoteIdent(column(detail, request.sort.column).name, engine)}${request.sort.descending ? ' DESC' : ''}`)
  }
  // Without a unique tail, rows could repeat or go missing between pages.
  for (const key of detail.pageOrder ?? detail.rowKey) if (key !== request.sort?.column) order.push(quoteIdent(key, engine))
  let sql = `SELECT * FROM ${qualified(detail.schema, detail.name, engine)}${whereSql(request, detail, engine)}`
  if (order.length) sql += ` ORDER BY ${order.join(', ')}`
  if (paged && engine === 'mssql') return `${sql}${order.length ? '' : ' ORDER BY (SELECT NULL)'} OFFSET ${Math.trunc(request.offset)} ROWS FETCH NEXT ${Math.trunc(request.limit)} ROWS ONLY`
  if (paged && engine === 'oracle') return `${sql} OFFSET ${Math.trunc(request.offset)} ROWS FETCH NEXT ${Math.trunc(request.limit)} ROWS ONLY`
  if (paged && engine === 'trino') return `${sql} OFFSET ${Math.trunc(request.offset)} LIMIT ${Math.trunc(request.limit)}`
  if (paged) sql += ` LIMIT ${Math.trunc(request.limit)} OFFSET ${Math.trunc(request.offset)}`
  return sql
}

export function countSql(request: BrowseRequest, detail: TableDetail, engine: Engine): string {
  if (engine === 'mongodb') return countMongo(request, detail)
  if (engine === 'elastic') return countElastic(request, detail)
  if (engine === 'cassandra') return countCql(request, detail)
  if (engine === 'dynamo') return countDynamo(request, detail)
  if (engine === 'cosmos') return countCosmos(request, detail)
  if (engine === 'neo4j') return countCypher(request, detail)
  if (engine === 'couch') return countCouch(request, detail)
  if (engine === 'kafka') return countKafka(request, detail)
  if (engine === 'qdrant') return countQdrant(request, detail)
  if (engine === 'firestore') return countFirestore(request, detail)
  if (engine === 'influx') return countInflux(request, detail)
  if (engine === 'redis') throw new Error(NO_SQL)
  return `SELECT ${engine === 'mssql' ? 'COUNT_BIG' : 'COUNT'}(*) FROM ${qualified(detail.schema, detail.name, engine)}${whereSql(request, detail, engine)}`
}

/**
 * Reads the rows that hold a value in any column. For each searched column there is a pair in the
 * result: whether it matches, and its value. Null when no column can hold the value.
 */
export function findSql(detail: TableDetail, { text, exact }: FindRequest, engine: Engine): { sql: string; columns: string[] } | null {
  if (engine === 'mongodb') return findMongo(detail, { text, exact }, FIND_LIMIT + 1)
  if (engine === 'neo4j') return findCypher(detail, { text, exact }, FIND_LIMIT + 1)
  if (engine === 'couch') return findCouch(detail, { text, exact }, FIND_LIMIT + 1)
  if (engine === 'kafka') return findKafka(detail, { text, exact }, FIND_LIMIT + 1)
  if (engine === 'qdrant') return findQdrant(detail, { text, exact }, FIND_LIMIT + 1)
  if (engine === 'firestore') return findFirestore(detail, { text, exact }, FIND_LIMIT + 1)
  if (engine === 'elastic') return findElastic(detail, { text, exact }, FIND_LIMIT + 1)
  // Redis and Cassandra cannot look inside every value, and AWS and Azure charge for each item that DynamoDB and Cosmos DB look at.
  if (engine === 'redis' || engine === 'cassandra' || engine === 'dynamo' || engine === 'cosmos' || engine === 'influx') return null
  const number = /^[+-]?\d+(?:\.\d+)?$/.test(text.trim())
  const searched = detail.columns.filter((c) => c.kind !== 'binary' && !(exact && c.kind === 'json') && !(engine === 'mysql' && c.kind === 'other') && !(engine === 'oracle' && c.kind === 'other' && !c.type.startsWith('interval')) && (c.kind !== 'number' || /^[+-]?[\d.]+$/.test(text.trim())))
  if (!searched.length) return null
  const tests = searched.map((c): string => {
    if (!exact) return filterSql({ column: c.name, op: 'contains', value: text }, detail, engine)
    // Compared as it is stored where that is possible, because then an index can be used.
    // DuckDB fails on a number that a column has no room for, and rounds one with more decimals.
    if (engine === 'duckdb' && c.kind === 'number' && number) {
      const [column, value] = [quoteIdent(c.name, engine), literal(text.trim(), 'text', engine)]
      return `${column} = TRY_CAST(${value} AS ${c.type})${c.type === 'float' ? '' : ` AND CAST(${column} AS DOUBLE) = CAST(${value} AS DOUBLE)`}`
    }
    if (c.kind === 'number' && number) return `${quoteIdent(c.name, engine)} = ${literal(text.trim(), 'number', engine)}`
    const name = quoteIdent(c.name, engine)
    const value = literal(text, 'text', engine)
    if (engine === 'oracle') return c.kind === 'text' ? filterSql({ column: c.name, op: '=', value: text }, detail, engine) : `${asText(name, engine, c.type)} = ${value}`
    if (engine === 'duckdb') return c.type === 'varchar' ? `${name} = ${value}` : `CAST(${name} AS VARCHAR) = ${value}`
    if (engine === 'bigquery' || engine === 'spanner' || engine === 'snowflake' || engine === 'trino' || engine === 'redshift' || engine === 'databricks' || engine === 'hana' || engine === 'db2') return c.kind === 'text' && !isHanaLarge(engine === 'hana' ? c.type : '') ? `${name} = ${value}` : `${asText(name, engine, c.type)} = ${value}`
    if (c.kind === 'text' && engine !== 'postgres' && !/^n?text$/.test(engine === 'mssql' ? c.type : '')) return `${name} = ${value}`
    return c.kind === 'text' && /^(?:character|varchar|text)/.test(c.type) ? `${name} = ${value}` : `${engine === 'postgres' ? `${name}::text` : engine === 'clickhouse' ? `toString(${name})` : `CAST(${name} AS ${{ mysql: 'CHAR', mssql: 'nvarchar(max)', sqlite: 'TEXT', postgres: 'TEXT' }[engine]})`} = ${value}`
  })
  const test = (sql: string): string => (engine === 'mssql' || engine === 'oracle' || engine === 'hana' ? `CASE WHEN ${sql} THEN 1 ELSE 0 END` : `(${sql})`)
  const pairs = searched.map((c, i) => `${test(tests[i]!)} AS ${quoteIdent(`m${i}`, engine)}, ${quoteIdent(c.name, engine)} AS ${quoteIdent(`v${i}`, engine)}`)
  return { sql: `SELECT ${engine === 'mssql' ? `TOP (${FIND_LIMIT + 1}) ` : ''}${pairs.join(', ')} FROM ${qualified(detail.schema, detail.name, engine)} WHERE ${tests.map((t) => `(${t})`).join(' OR ')}${engine === 'mssql' ? '' : firstRows(FIND_LIMIT + 1, engine)}`, columns: searched.map((c) => c.name) }
}

/** Can the value the user saw be compared reliably with what is stored now? */
function comparable(col: TableColumn, value: Cell, engine: Engine): value is string | null {
  if (isClipped(value)) return false
  if (value === null) return true
  if (engine === 'spanner' && col.kind === 'json') return false
  // These cannot be compared at all.
  if (engine === 'hana' && isHanaLarge(col.type)) return false
  if (engine === 'db2' && isDb2Large(col.type)) return false
  if (engine === 'mssql' && (/^(?:n?text|image|geography|geometry)$/.test(col.type) || (col.kind === 'other' && col.type !== 'uniqueidentifier'))) return false
  if (engine === 'mssql' && col.type === 'uniqueidentifier') return true
  if (engine === 'oracle' && (col.kind === 'other' || /^(?:n?clob|long|binary_)/.test(col.type))) return false
  if (/^(?:float|double|real|jsonb?$|xml|point|polygon|box|path|line|lseg|circle|bit|money)/i.test(col.type)) return false
  if (col.kind === 'other' && !/^(?:uuid|inet|cidr|interval)/.test(col.type)) return false
  if (col.kind === 'temporal' && value.startsWith('0000-')) return false
  return value.length <= 1000
}

export function keySql(key: Record<string, string>, detail: TableDetail, engine: Engine, readable: boolean): string[] {
  if (!detail.rowKey.length) throw new Error(`${detail.name} has no primary key, so its rows cannot be edited safely.`)
  return detail.rowKey.map((name) => {
    const value = key[name]
    if (value === undefined) throw new Error(`The key column ${name} is missing.`)
    return `${quoteIdent(name, engine)} = ${literal(value, column(detail, name).kind, engine, readable)}`
  })
}

/** Holds only when these columns still have the values that were seen. */
function sameSql(before: Record<string, Cell>, names: string[], detail: TableDetail, engine: Engine, readable: boolean): string[] {
  return names.flatMap((name) => {
    const col = column(detail, name)
    const value = before[name]
    if (detail.rowKey.includes(name) || value === undefined || !comparable(col, value, engine)) return []
    return [value === null ? `${quoteIdent(name, engine)} IS NULL` : `${quoteIdent(name, engine)} = ${literal(value, col.kind, engine, readable)}`]
  })
}

export function changeSql(change: RowChange, detail: TableDetail, engine: Engine, readable = false): string {
  if (engine === 'mongodb') return changeMongo(change, detail)
  if (engine === 'elastic') return changeElastic(change, detail)
  if (engine === 'cassandra') return changeCql(change, detail)
  if (engine === 'dynamo') return changeDynamo(change, detail)
  if (engine === 'cosmos') return changeCosmos(change, detail)
  if (engine === 'neo4j') return changeCypher(change, detail)
  if (engine === 'couch') return changeCouch(change, detail)
  if (engine === 'kafka') return changeKafka(change, detail)
  if (engine === 'qdrant') return changeQdrant(change, detail)
  if (engine === 'firestore') return changeFirestore(change, detail)
  if (engine === 'influx') return changeInflux(change, detail)
  if (engine === 'redis') return changeRedis(change, detail)
  // A list of Spanner is shown as JSON, and a shape of HANA as text, and neither is written like that.
  const newValue = (value: string | null, name: string): string => (engine === 'spanner' || engine === 'hana' || engine === 'db2' ? typedLiteral(value, column(detail, name), engine) : literal(value, column(detail, name).kind, engine, readable))
  const table = qualified(detail.schema, detail.name, engine)
  if (change.type === 'delete') {
    return `DELETE FROM ${table} WHERE ${[...keySql(change.key, detail, engine, readable), ...sameSql(change.before ?? {}, Object.keys(change.before ?? {}), detail, engine, readable)].join(' AND ')}`
  }
  if (change.type === 'insert') {
    const names = Object.keys(change.values)
    if (!names.length && (engine === 'oracle' || engine === 'db2')) return `INSERT INTO ${table} (${quoteIdent(detail.columns.find((c) => !c.generated)!.name, engine)}) VALUES (DEFAULT)`
    if (!names.length && engine === 'hana') {
      const free = detail.columns.find((c) => !c.generated && !c.autoIncrement && c.default) ?? detail.columns.find((c) => !c.generated && c.nullable)
      if (!free) throw new Error('SAP HANA only adds a row with at least one value.')
      return `INSERT INTO ${table} (${quoteIdent(free.name, engine)}) VALUES (${free.default ?? 'NULL'})`
    }
    if (!names.length) return engine === 'mysql' ? `INSERT INTO ${table} () VALUES ()` : `INSERT INTO ${table} DEFAULT VALUES`
    const values = names.map((n) => newValue(change.values[n]!, n))
    // An identity column of PostgreSQL may refuse a number that it did not give out itself.
    const given = engine === 'postgres' && names.some((n) => column(detail, n).autoIncrement) ? ' OVERRIDING SYSTEM VALUE' : ''
    return numbered(names, detail, engine, `INSERT INTO ${table} (${names.map((n) => quoteIdent(n, engine)).join(', ')})${given} VALUES (${values.join(', ')})`)
  }
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  const where = keySql(change.key, detail, engine, readable)
  where.push(...sameSql(change.before, names, detail, engine, readable))
  const set = names.map((n) => `${quoteIdent(n, engine)} = ${newValue(change.set[n]!, n)}`)
  return `UPDATE ${table} SET ${set.join(', ')} WHERE ${where.join(' AND ')}`
}

/** SQL Server gives out the numbers of an identity column itself, unless it is told not to. */
function numbered(names: string[], detail: TableDetail, engine: Engine, sql: string): string {
  if (engine !== 'mssql' || !names.some((n) => column(detail, n).autoIncrement)) return sql
  const set = `SET IDENTITY_INSERT ${qualified(detail.schema, detail.name, engine)}`
  return `${set} ON;\n${sql};\n${set} OFF`
}

/** One row of a multi-row insert, in the order of `columns`. An undefined value is a gap in the file. */
export function rowValues(row: (string | null)[], columns: string[], detail: TableDetail, engine: Engine): string {
  if (engine === 'mongodb') return documentText(row, columns, detail)
  if (engine === 'elastic') return elasticLines(row, columns, detail)
  if (engine === 'cassandra') return rowCql(row, columns, detail)
  if (engine === 'dynamo') return rowDynamo(row, columns, detail)
  if (engine === 'cosmos') return rowCosmos(row, columns, detail)
  if (engine === 'neo4j') return cypherRow(row, columns, detail)
  if (engine === 'couch') return couchLine(row, columns, detail)
  if (engine === 'kafka') return kafkaLine(row, columns, (name) => detail.columns.find((c) => c.name === name)?.kind ?? 'text')
  if (engine === 'qdrant') return qdrantLine(row, columns, detail)
  if (engine === 'firestore') return fireLine(row, columns, detail)
  if (engine === 'influx') return rowLine(row, columns, detail)
  return `(${columns.map((name, i) => {
    const col = column(detail, name)
    const value = typedLiteral(row[i] ?? null, col, engine)
    // Every row of one statement has to say the same type.
    return engine === 'oracle' && /clob$/.test(col.type) && !value.startsWith('TO_CLOB(') ? `TO_CLOB(${value})` : value
  }).join(', ')})`
}

/** With `given`, PostgreSQL takes the numbers of an identity column as they are. */
export function insertSql(columns: string[], values: string[], detail: TableDetail, engine: Engine, given = false): string {
  if (engine === 'mongodb') return insertMongo(values, detail)
  if (engine === 'elastic') return insertElastic(values, detail)
  if (engine === 'cassandra' || engine === 'dynamo') return values.map((v) => `${v};`).join('\n')
  if (engine === 'cosmos') return insertCosmos(values, detail)
  if (engine === 'neo4j') return insertCypher(columns, values, detail)
  if (engine === 'couch') return insertCouch(values, detail)
  if (engine === 'kafka') return insertKafka(values, columns, detail)
  if (engine === 'qdrant') return insertQdrant(values, detail)
  if (engine === 'firestore') return insertFirestore(values)
  if (engine === 'influx') return insertLines(values)
  // Oracle takes a list of rows only since 23ai, and HANA takes none.
  if ((engine === 'oracle' || engine === 'hana') && values.length > 1) return `INSERT INTO ${qualified(detail.schema, detail.name, engine)} (${columns.map((n) => quoteIdent(n, engine)).join(', ')})\n${values.map((v) => `SELECT ${v.slice(1, -1)} FROM ${engine === 'hana' ? 'DUMMY' : 'DUAL'}`).join(' UNION ALL\n')}`
  if (engine === 'snowflake') {
    const read = columns.map((n, i) => fromText(`column${i + 1}`, column(detail, n).type))
    if (read.some((r) => !r.startsWith('column'))) return `INSERT INTO ${qualified(detail.schema, detail.name, engine)} (${columns.map((n) => quoteIdent(n, engine)).join(', ')})\nSELECT ${read.join(', ')} FROM VALUES\n${values.join(',\n')}`
  }
  return numbered(columns, detail, engine, `INSERT INTO ${qualified(detail.schema, detail.name, engine)} (${columns.map((n) => quoteIdent(n, engine)).join(', ')})${given && engine === 'postgres' ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES\n${values.join(',\n')}`)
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
