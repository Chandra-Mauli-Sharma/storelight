/** Work on whole ClickHouse databases: backups, their structure, and what belongs together. */
import type { SchemaShape } from '../shared/compare'
import { parseClickhouseTable, usedIn, withoutDatabase } from '../shared/compareClickhouse'
import { singularOf } from '../shared/codeFrom'
import type { Diagram } from '../shared/diagram'
import { literal, quoteIdent } from '../shared/sql'
import type { TestDataContext } from '../shared/testData'
import type { TableDetail } from '../shared/types'
import type { BackupSink } from './backup'
import type { ClickhouseSession } from './clickhouse'
import { DbError } from './errors'

const q = (name: string): string => quoteIdent(name, 'clickhouse')
const text = (value: string): string => literal(value, 'text', 'clickhouse')
const reader = (session: ClickhouseSession) => async (sql: string): Promise<(string | null)[][]> => (await session.execute(sql, { maxRows: 500_000 }))[0]!.rows as (string | null)[][]

interface Made { name: string; engine: string; kind: 'table' | 'view' | 'materialized view'; sql: string; uses: string[]; /** Where a materialized view puts its rows, or null when it holds them itself. */ to: string | null }
/** Everything in a database, what is used before what uses it. */
async function madeIn(session: ClickhouseSession, database: string): Promise<Made[]> {
  const rows = await reader(session)(`SELECT name, engine, create_table_query FROM system.tables WHERE database = ${text(database)} AND NOT is_temporary AND NOT startsWith(name, '.inner') ORDER BY name`)
  const own = new Set(rows.map((r) => r[0]!))
  const all = rows.map(([name, engine, create]): Made => {
    if (!create) throw new DbError(`Your account is not allowed to see how ${name} is made.`)
    // Who a view runs as is somebody of this server, so whoever makes it again takes that place.
    const sql = create.replace(/ DEFINER = (?:`(?:[^`\\]|\\.)*`|[^\s`]+) SQL SECURITY DEFINER/, '')
    const kind = engine === 'MaterializedView' ? 'materialized view' : /View$/.test(engine!) ? 'view' : 'table'
    const to = kind === 'materialized view' && / TO /.test(create.slice(0, create.indexOf('('))) ? '' : null
    // A dictionary of a table beside it says the database in words, which would lead back to the old one.
    const beside = engine === 'Dictionary' && / SOURCE\(CLICKHOUSE\(/.test(sql) && !/ HOST '/.test(sql) ? new RegExp(` ?\\bDB ${text(database).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}`) : null
    const table = beside?.test(sql) ? own.has(/\bTABLE '((?:[^'\\]|\\.)*)'/.exec(sql)?.[1] ?? '') : false
    if (table) return { name: name!, engine: engine!, kind, to: null, uses: [/\bTABLE '((?:[^'\\]|\\.)*)'/.exec(sql)![1]!], sql: withoutDatabase(sql.replace(beside!, ''), database, own) }
    return { name: name!, engine: engine!, kind, sql: withoutDatabase(sql, database, own), uses: usedIn(create, database, own).filter((n) => n !== name), to: to === null ? null : (usedIn(create, database, own).filter((n) => n !== name)[0] ?? '') }
  })
  const out: Made[] = []
  const seen = new Set<string>()
  const add = (m: Made): void => {
    if (seen.has(m.name)) return
    seen.add(m.name)
    for (const n of m.uses) { const other = all.find((x) => x.name === n); if (other) add(other) }
    out.push(m)
  }
  all.forEach(add)
  return out
}

/** Engines that hold their rows themselves. The others only point at rows elsewhere. */
const HOLDS = /MergeTree$|Log$|^Memory$|^Join$|^EmbeddedRocksDB$/
/** Values that would be damaged as text. */
const STATE = /^AggregateFunction\(/

/** Writes SQL that builds the database again. Returns how many rows it holds. */
export async function backupClickhouse(session: ClickhouseSession, database: string, { write, progress }: BackupSink, signal: AbortSignal): Promise<number> {
  const read = reader(session)
  const made = await madeIn(session, database)
  const [about] = await read("SELECT version(), (SELECT count() FROM system.settings WHERE name = 'session_timezone')")
  const zoned = about![1] !== '0'
  await write(`-- Storelight backup of the ClickHouse database ${database.replace(/\s+/g, ' ')}\n-- ${new Date().toISOString()}, from ClickHouse ${about![0]}\n`)
  if (made.some((m) => m.sql.includes('[HIDDEN]'))) await write('-- The server does not show some passwords. Where it says [HIDDEN], put them in before you restore this.\n')
  await write('\n')
  let total = 0
  const fill = async (m: Made): Promise<void> => {
    signal.throwIfAborted()
    const columns = (await read(`SELECT name, type FROM system.columns WHERE database = ${text(database)} AND table = ${text(m.name)} AND default_kind NOT IN ('MATERIALIZED', 'ALIAS', 'EPHEMERAL') ORDER BY position`)) as [string, string][]
    const from = `${q(database)}.${q(m.name)}`
    const words = columns.filter(([, type]) => /String/.test(type) && !STATE.test(type))
    const [size, ...raw] = (await read(`SELECT ${['count()', ...words.map(([name]) => `countIf(NOT isValidUTF8(toString(${q(name)})))`)].join(', ')} FROM ${from}`))[0]!
    const count = Number(size)
    if (!count) return
    const hidden = new Set(words.filter((_, i) => raw[i] !== '0').map(([name]) => name))
    const list = columns.map(([name]) => q(name)).join(', ')
    const damaged = columns.find(([name, type]) => hidden.has(name) && !/^(?:LowCardinality\()?(?:Nullable\()?(?:Fixed)?String/.test(type))
    if (damaged) throw new DbError(`${m.name}.${damaged[0]} holds bytes that are not text inside a list, which this file cannot hold. Use the BACKUP statement of ClickHouse for this database.`)
    const coded = columns.filter(([name, type]) => hidden.has(name) || STATE.test(type))
    const [bytes] = await read(`SELECT sum(data_uncompressed_bytes) FROM system.columns WHERE database = ${text(database)} AND table = ${text(m.name)}`)
    // About two megabytes for each statement.
    const batch = Math.max(1, Math.min(20_000, Math.floor(2_000_000 / Math.max(50, Number(bytes?.[0] ?? 0) / count))))
    const head = coded.length
      ? `INSERT INTO ${q(m.name)} (${list}) SELECT ${columns.map(([name, type]) => (STATE.test(type) ? `CAST(unhex(${q(name)}), ${text(type)})` : hidden.has(name) ? `unhex(${q(name)})` : q(name))).join(', ')} FROM values(${text(columns.map(([name, type]) => `${q(name)} ${coded.some(([c]) => c === name) ? (/Nullable/.test(type) ? 'Nullable(String)' : 'String') : type}`).join(', '))}, `
      : `INSERT INTO ${q(m.name)} (${list}) VALUES `
    const select = coded.length ? columns.map(([name]) => (coded.some(([c]) => c === name) ? `hex(${q(name)}) AS ${q(name)}` : q(name))).join(', ') : list
    if (zoned) await write("SET session_timezone = 'UTC';\n")
    let done = 0
    const start = 'INSERT INTO x '
    // Aliases must not be taken for the columns that they are made of.
    await session.raw(`SELECT ${select} FROM ${from} SETTINGS output_format_sql_insert_max_batch_size = ${batch}, output_format_sql_insert_table_name = 'x', output_format_sql_insert_include_column_names = 0, prefer_column_name_to_alias = 1${zoned ? ", session_timezone = 'UTC'" : ''} FORMAT SQLInsert`, async (lines) => {
      for (const line of lines) {
        if (!line) continue
        if (!line.startsWith(`${start}VALUES `)) throw new DbError(`The rows of ${m.name} could not be read: ${line.slice(0, 200)}`)
        const values = line.slice(start.length + 7).replace(/;$/, '')
        await write(`${head}${values}${coded.length ? ')' : ''};\n`)
        done = Math.min(count, done + batch)
        progress(total + done, m.name)
      }
    }, signal)
    total += count
    if (zoned) await write("SET session_timezone = '';\n")
  }
  for (const m of made.filter((x) => x.kind === 'table')) {
    await write(`${m.sql};\n`)
    if (HOLDS.test(m.engine)) await fill(m)
    await write('\n')
  }
  // A materialized view works on what comes in, so it is made when the rows are there.
  for (const m of made.filter((x) => x.kind !== 'table')) {
    await write(`${m.sql};\n`)
    if (m.kind === 'materialized view' && m.to === null) await fill(m)
  }
  await write('-- End of the backup\n')
  return total
}

export async function clickhouseShape(session: ClickhouseSession, schema: string): Promise<SchemaShape> {
  const made = await madeIn(session, schema)
  return {
    flavor: 'ClickHouse', enums: [], tables: made.filter((m) => m.kind === 'table').map((m) => parseClickhouseTable(m.name, m.sql)),
    code: made.flatMap((m) => (m.kind === 'table' ? [] : [{ kind: m.kind, name: m.name, parts: [m.sql], form: m.kind === 'materialized view' && m.to === null ? 'own' : '', needs: [] }])),
  }
}

const bare = (type: string): string => type.replace(/^LowCardinality\((.*)\)$/, '$1').replace(/^Nullable\((.*)\)$/, '$1')
/** ClickHouse has no foreign keys. A column such as customer_id says by its name where it belongs, and rows of a materialized view go from one table to another. */
export async function clickhouseDiagram(session: ClickhouseSession, schema: string): Promise<Diagram> {
  const made = await madeIn(session, schema)
  const rows = (await reader(session)(`SELECT table, name, type, is_in_primary_key FROM system.columns WHERE database = ${text(schema)} AND NOT startsWith(table, '.inner') ORDER BY table, position`)) as [string, string, string, string][]
  const tables = made.filter((m) => m.kind !== 'view').map((m) => ({ name: m.name, columns: rows.filter((r) => r[0] === m.name).map(([, name, type, key]) => ({ name, type, primaryKey: key === '1' })) })).sort((a, b) => a.name.localeCompare(b.name))
  const plain = (name: string): string => singularOf(name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase()).replace(/[^a-z\d]/g, '')
  const keys: Diagram['keys'] = []
  for (const t of tables) {
    for (const c of t.columns) {
      const [, owner] = /^(.+?)_?(?:id|Id|ID|key|Key|uuid)$/.exec(c.name) ?? []
      if (!owner) continue
      const at = tables.find((x) => plain(x.name) === plain(owner) || plain(x.name.replace(/^(?:dim|fact|stg|raw)_/, '')) === plain(owner))
      const to = at?.columns.find((x) => /^id$/i.test(x.name)) ?? at?.columns.find((x) => x.name === c.name)
      if (at && to && !(at === t && to === c) && bare(to.type) === bare(c.type)) keys.push({ table: t.name, columns: [c.name], refTable: at.name, refColumns: [to.name] })
    }
  }
  return { tables, keys }
}

/** Types as the makers of test data know them. */
export function clickhouseTestContext(detail: TableDetail, highest: Record<string, string>): TestDataContext {
  const enums: Record<string, string[]> = {}
  const columns = detail.columns.map((c) => {
    const type = bare(c.type)
    const [, sign, bits] = /^(U?)Int(\d+)$/.exec(type) ?? []
    const known = bits ? `${({ 8: 'tinyint', 16: 'smallint', 32: 'int' } as Record<string, string>)[bits] ?? 'bigint'}${sign ? ' unsigned' : ''}`
      : /^Enum/.test(type) ? 'enum' : /^DateTime/.test(type) ? 'datetime' : /^Date/.test(type) ? 'date' : type === 'UUID' ? 'uuid' : type === 'Bool' ? 'boolean' : /^FixedString/.test(type) ? type.replace('FixedString', 'char')
        : /^Decimal/.test(type) ? type.toLowerCase() : /^Float/.test(type) ? 'double' : type === 'String' ? 'text' : type
    if (known === 'enum') enums[c.name] = [...type.matchAll(/'((?:[^'\\]|\\.)*)' = /g)].map((m) => m[1]!.replace(/\\(.)/g, '$1'))
    // Every column has a value of its own when none is given, such as 0.
    return { ...c, type: known, kind: known === type && !/^(?:JSON|Map|Array|Tuple)/.test(type) ? 'other' as const : known === 'uuid' ? 'other' as const : /^(?:Array|Map|Tuple|JSON)/.test(type) ? 'other' as const : c.kind, default: c.default ?? '' }
  })
  return { detail: { ...detail, columns }, enums, links: [], taken: Object.keys(highest).map((name) => ({ columns: [name], rows: [] })), highest, json: [] }
}
/** The numbers that a new row goes on from, when a whole number is all that a table is sorted by. */
export async function clickhouseHighest(session: ClickhouseSession, detail: TableDetail): Promise<Record<string, string>> {
  const [only, more] = detail.pageOrder ?? []
  const column = detail.columns.find((c) => c.name === only)
  if (!column || more || !/^U?Int(?:32|64)$/.test(column.type)) return {}
  const [row] = await reader(session)(`SELECT max(${q(column.name)}) FROM ${q(detail.schema)}.${q(detail.name)}`)
  return { [column.name]: row?.[0] ?? '0' }
}
