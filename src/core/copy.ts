import { compareSchemas, parseMysqlTable, type SchemaShape, type TableDiff } from '../shared/compare'
import { carryName, carryView, convertKeys, convertTable, convertValue } from '../shared/convert'
import { addKeySql, createTableSql, draftFrom } from '../shared/ddl'
import { isRelation } from '../shared/routines'
import { chunkRows, insertSql, rowValues, type SqlEngine } from '../shared/rows'
import { literal, qualified, quoteIdent } from '../shared/sql'
import { standInRows, type PersonalNames } from '../shared/personal'
import { textLimit } from '../shared/testData'
import { hasSchemas, isFile, type Cell, type CopyRequest, type CopyResult, type TableDetail } from '../shared/types'
import type { DbSession } from './driver'
import { DbError, toErrorInfo } from './errors'
import { conditionsFor, pickSubset, type Picked } from './subset'
import { readShape } from './shape'
import type { Workspace } from './workspace'

interface StandIns { key: string; names: PersonalNames }

export interface Place {
  workspace: Workspace
  database: string
  schema: string
}

/** The same place reached through the same settings, whatever the connection is called. */
function same(a: Place, b: Place): boolean {
  const [p, q] = [a.workspace.profile, b.workspace.profile]
  if (p.engine !== q.engine) return false
  if (isFile(p.engine)) return p.file === q.file && a.schema === b.schema
  return p.host === q.host && p.proxy?.host === q.proxy?.host && p.port === q.port && (!p.ssh.enabled ? !q.ssh.enabled : q.ssh.enabled && p.ssh.host === q.ssh.host && p.ssh.port === q.ssh.port)
    && (!hasSchemas(p.engine) || (a.database || p.database) === (b.database || q.database)) && a.schema === b.schema
}

/**
 * Copies tables one after the other. All rows are read as they were at one moment, unless a table
 * fails, which can start a new moment. Such a table leaves nothing behind, and the others stay.
 */
export async function copyTables(from: Place, to: Place, request: CopyRequest & { standIns?: StandIns }, signal: AbortSignal, progress: (table: string, rows: number) => void): Promise<CopyResult[]> {
  const { plan } = request
  if (!plan && to.workspace.profile.readOnly) throw new DbError('This connection is read-only.', { code: 'READ_ONLY' })
  if (same(from, to)) throw new DbError('Choose another place to copy to.')
  const [a, b] = [from.workspace.profile.engine, to.workspace.profile.engine]
  const pgSchema = b === 'postgres' ? `SET search_path TO ${quoteIdent(to.schema, 'postgres')}` : null

  const named = (table: string): string => carryName(table, a, b)
  const { subset } = request
  const picked = subset ? await from.workspace.apart(from.database, signal, async (source) => (await pickSubset(source, a as SqlEngine, from.schema, subset, signal)).picked) : null
  if (picked) request = { ...request, tables: [...picked.keys()] }

  /** The table that was just made and is not filled yet. */
  let unfinished = ''
  return to.workspace.apart(to.database, signal, async (target) => {
    const run = async (sql: string): Promise<void> => { if (!plan) await target.execute(sql, { maxRows: 0 }) }
    // Rows of SQLite come in any order, so its keys are looked at when all of them are in.
    if (b === 'sqlite') await run('PRAGMA foreign_keys = OFF')
    const there = new Set((await target.listObjects(to.schema)).filter((o) => isRelation(o.kind)).map((o) => o.name))
    const wanted = request.tables.filter((t) => !there.has(named(t)))

    // The same server on both sides can make an exact copy. Otherwise the types are translated.
    let exact: Map<string, TableDiff> | null = null
    const prepare = async (source: DbSession): Promise<void> => {
      if (isFile(a) || a === 'oracle' || !wanted.length || (await source.serverInfo()).flavor !== (await target.serverInfo()).flavor) return
      const shape = await readShape(source, a, from.schema)
      const goal = await readShape(target, b, to.schema)
      const chosen: SchemaShape = {
        ...shape,
        tables: shape.tables.filter((t) => wanted.includes(t.name)).map((t) => (a === 'postgres' ? { ...t, partition: '' } : t)),
      }
      const diffs = compareSchemas(chosen, goal).filter((d) => d.status === 'missing')
      exact = new Map(diffs.filter((d) => d.kind === 'table' && d.main.length).map((d) => [d.name, d]))
      if (pgSchema) await run(pgSchema)
      const types = diffs.filter((d) => d.kind === 'type' && chosen.tables.some((t) => t.columns.some((c) => c.pg!.type.includes(d.name))))
      for (const type of types) for (const sql of type.first) await run(sql)
    }
    if (pgSchema) await run(pgSchema)

    const begin = async (source: DbSession): Promise<void> => {
      if (a === 'postgres') await source.execute("SET TIME ZONE 'UTC'", { maxRows: 0 })
      if (!exact) await prepare(source)
      if (a === 'mssql') {
        // Not every database keeps old versions of rows. Without them, each table is read as it is when its turn comes.
        const [set] = await source.execute('SELECT snapshot_isolation_state FROM sys.databases WHERE database_id = DB_ID()', { maxRows: 1 })
        if (set!.rows[0]?.[0] === '1') await source.execute('SET TRANSACTION ISOLATION LEVEL SNAPSHOT', { maxRows: 0 })
      }
      await source.execute(a === 'sqlite' || a === 'mssql' ? 'BEGIN' : a === 'duckdb' ? 'BEGIN TRANSACTION READ ONLY' : a === 'oracle' ? 'START TRANSACTION READ ONLY' : a === 'mysql' ? 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', { maxRows: 0, ...(a === 'sqlite' ? { readOnly: true } : {}) })
    }
    const out: CopyResult[] = []
    const keys: { result: CopyResult; sql: string }[] = []
    const copyOne = async (source: DbSession, table: string): Promise<void> => {
      signal.throwIfAborted()
      const result: CopyResult = { table, status: 'copied', rows: 0, created: false, notes: [] }
      out.push(result)
      if (there.has(named(table)) && request.existing === 'skip') {
        result.status = 'skipped'
        result.notes.push('It is already there')
        return
      }
      try {
        const detail = await source.describeTable(from.schema, table)
        if (!there.has(named(table))) {
          let diff = exact?.get(table)
          let statements = diff?.main
          if (diff && a === 'mssql') {
            // It may use a type or function that is only here, or a name that is taken there.
            const problem = await run(statements![0]!).then(() => '', (error: unknown) => { if (!target.alive) throw error; return toErrorInfo(error).message })
            if (problem) {
              result.notes.push(`An exact copy was not possible. ${problem}`)
              diff = statements = undefined
            } else {
              result.created = true
              unfinished = named(table)
              statements = statements!.slice(1)
            }
          }
          if (diff) keys.push(...diff.last.map((sql) => ({ result, sql })))
          if (!statements) {
            const sql = a === 'mysql' ? await source.definition(from.schema, { name: table, kind: 'table' }) : ''
            // An index on the start of a value, or on its words, cannot be made elsewhere.
            const special = sql ? parseMysqlTable(table, sql).parts.filter((p) => p.kind === 'index' && (/^(?:FULLTEXT|SPATIAL)/.test(p.sql) || /`\(\d+\)/.test(p.sql))).map((p) => p.name)
              : a === 'mssql' ? detail.indexes.filter((i) => !/^(?:non)?clustered$/.test(i.method)).map((i) => i.name) : a === 'oracle' ? detail.indexes.filter((i) => !/^normal$/.test(i.method)).map((i) => i.name) : []
            const draft = draftFrom(detail, a, sql)
            // A column that points at a number which is given out by the server gets the same type as that one.
            const counted: string[] = []
            if (a !== b) for (const k of detail.foreignKeys) {
              if (k.columns.length !== 1 || !(request.tables.includes(k.refTable) || there.has(named(k.refTable)))) continue
              const parent = k.refTable === table ? detail : await source.describeTable(from.schema, k.refTable).catch(() => null)
              const column = parent?.columns.find((c) => c.name === k.refColumns[0])
              if (column?.autoIncrement && column.primaryKey && parent!.columns.filter((c) => c.primaryKey).length === 1) counted.push(k.columns[0]!)
            }
            const made = convertTable(detail, draft, a, b, special, counted)
            const carried = convertKeys(table, draft.keys, a, b, { from: from.schema, to: to.schema }, (t) => request.tables.includes(t) || there.has(named(t)))
            result.notes.push(...made.notes, ...carried.notes)
            if (b === 'sqlite') made.draft.keys = carried.keys
            else keys.push(...carried.keys.map((k) => ({ result, sql: addKeySql(to.schema, named(table), k, b) })))
            if (plan) result.types = made.draft.columns.flatMap((c, n) => { const old = draft.columns[n]!.type || detail.columns[n]!.type; return old.toLowerCase() === c.type.toLowerCase() ? [] : [`${c.name}: ${old} to ${c.type}`] })
            statements = createTableSql(to.schema, made.draft, b)
          }
          for (const sql of statements) {
            await run(sql)
            result.created = true
            unfinished = named(table)
          }
        }
        if (plan) { unfinished = ''; return }
        if (!request.structureOnly) {
          const goal = await target.describeTable(to.schema, named(table))
          result.rows = await copyRows(source, target, detail, goal, from, to, signal, (rows) => progress(table, rows), request.standIns, picked?.get(table))
          if (request.check && !request.standIns && !picked) {
            const found = await compareSides(source, target, detail, goal, a, b)
            result.differs = found.differs
            if (found.note) result.notes.push(found.note)
          }
        }
        unfinished = ''
      } catch (error) {
        signal.throwIfAborted()
        if (!target.alive) throw error
        const info = toErrorInfo(error)
        result.status = 'failed'
        result.rows = 0
        result.error = [info.message, info.detail].filter(Boolean).join(' ')
        if (result.created) await run(`DROP TABLE ${qualified(to.schema, named(table), b)}`).then(() => { result.created = false; unfinished = '' }, () => { unfinished = ''; result.notes.push('An empty table is left behind') })
      }
    }
    const waiting = [...request.tables]
    while (waiting.length) {
      await from.workspace.apart(from.database, signal, async (source) => {
        await begin(source)
        // A connection that was reading when a table failed cannot be used again.
        while (waiting.length && source.alive) await copyOne(source, waiting.shift()!)
      })
    }
    // Keys come last, so that the order of the tables does not matter.
    for (const { result, sql } of keys) {
      if (result.status !== 'copied' || plan) continue
      signal.throwIfAborted()
      await run(sql).catch((error: unknown) => {
        if (!target.alive) throw error
        const name = /CONSTRAINT [`"[]?(.+?)[`"\]]? FOREIGN/.exec(sql)?.[1] ?? ''
        result.notes.push(`Foreign key ${name} is left out. ${toErrorInfo(error).message}`)
      })
    }
    if (b === 'sqlite' && !plan) {
      const [broken] = await target.execute('PRAGMA foreign_key_check', { maxRows: 1000 })
      for (const result of out) {
        const rows = broken!.rows.filter((r) => r[0] === named(result.table)).length
        if (rows) result.notes.push(`${rows === 1000 ? 'Many' : rows} ${rows === 1 ? 'row points' : 'rows point'} at a row that is not there`)
      }
    }
    if (request.views) {
      await from.workspace.apart(from.database, signal, async (source) => {
        const views = (await source.listObjects(from.schema)).filter((o) => o.kind === 'view')
        let waiting = views.map((o) => ({ result: { table: o.name, kind: 'view', status: 'copied', rows: 0, created: false, notes: [] } as CopyResult, object: o }))
        out.push(...waiting.map((w) => w.result))
        // A view can read another one, so those that fail get another turn after the others.
        for (let turn = 0; waiting.length && turn <= views.length; turn++) {
          const failed: typeof waiting = []
          for (const { result, object } of waiting) {
            signal.throwIfAborted()
            if (there.has(named(object.name))) {
              result.status = 'skipped'
              if (!result.notes.length) result.notes.push('It is already there')
              continue
            }
            const definition = await source.definition(from.schema, object).catch(() => '')
            const sql = definition && carryView(object.name, definition, a, b, { from: from.schema, to: to.schema })
            if (plan) { if (a !== b) result.notes.push('Its query is tried as it is, and may have to be written again'); continue }
            const problem = !sql ? 'Its query could not be read.' : await run(sql).then(() => '', (error: unknown) => { if (!target.alive) throw error; return toErrorInfo(error).message })
            if (!problem) { result.status = 'copied'; result.created = true; delete result.error; delete result.sql; continue }
            result.status = 'failed'
            result.error = problem
            if (definition) result.sql = definition
            failed.push({ result, object })
          }
          if (failed.length === waiting.length) break
          waiting = failed
        }
      })
    }
    return out
  }).catch(async (error: unknown) => {
    const dropped = !unfinished || (await to.workspace.applySchema(to.database, [`DROP TABLE ${qualified(to.schema, unfinished, b)}`]).then(() => true, () => false))
    const left = dropped ? '' : ` ${unfinished} is left behind empty.`
    if (signal.aborted) throw new DbError(`Stopped. Tables that were finished stay.${left}`, { code: 'STOPPED' })
    const info = toErrorInfo(error)
    throw new DbError(`${info.message}${left}`, info)
  })
}

const ADDS: Partial<Record<string, (column: string) => string>> = {
  mysql: (c) => `SUM(${c} + 0E0)`, postgres: (c) => `SUM(CAST(${c} AS double precision))`, mssql: (c) => `SUM(CAST(${c} AS float))`, oracle: (c) => `SUM(${c})`, sqlite: (c) => `TOTAL(${c})`, duckdb: (c) => `SUM(CAST(${c} AS DOUBLE))`,
}

/**
 * Counts the rows and the values of each column on both sides, and adds up the numbers. Says what is not the same.
 * The source is read as it was when its rows were copied.
 */
export async function compareSides(source: DbSession, target: DbSession, detail: TableDetail, goal: TableDetail, a: SqlEngineName, b: SqlEngineName): Promise<{ differs: string[]; note: string }> {
  const pairs = detail.columns.flatMap((c) => {
    const match = goal.columns.find((g) => g.name === c.name) ?? goal.columns.find((g) => g.name.toLowerCase() === c.name.toLowerCase())
    return match && !computed(c) && !computed(match) ? [{ from: c, to: match }] : []
  })
  // Oracle keeps an empty text as no value, so it counts fewer of them.
  const loose = a !== b && (a === 'oracle' || b === 'oracle')
  const sums = ADDS[a] && ADDS[b] ? pairs.map((p) => p.from.kind === 'number' && (p.to.kind === 'number' || b === 'sqlite')) : pairs.map(() => false)
  const ask = async (session: DbSession, engine: SqlEngineName, table: TableDetail, side: 'from' | 'to', whole: boolean): Promise<(string | null)[]> => {
    const parts = whole ? pairs.map((p, n) => { const name = quoteIdent(p[side].name, engine); return sums[n] ? ADDS[engine]!(name) : `COUNT(${name})` }) : []
    const [set] = await session.execute(`SELECT ${['COUNT(*)', ...parts].join(', ')} FROM ${qualified(table.schema, table.name, engine)}`, { maxRows: 1 })
    return set!.rows[0] as (string | null)[]
  }
  const both = async (whole: boolean): Promise<[(string | null)[], (string | null)[]]> => [await ask(source, a, detail, 'from', whole), await ask(target, b, goal, 'to', whole)]
  // Some types cannot be counted or added up, and then only the rows are counted.
  let whole = true
  const [here, there] = await both(true).catch(async (error: unknown) => { if (!source.alive || !target.alive) throw error; whole = false; return both(false) })
  const out: string[] = []
  if (Number(here[0]) !== Number(there[0])) return { differs: [`${formatRows(Number(here[0]))} here and ${formatRows(Number(there[0]))} there`], note: '' }
  if (whole) pairs.forEach((p, n) => {
    const [x, y] = [Number(here[n + 1] ?? 0), Number(there[n + 1] ?? 0)]
    if (sums[n]) { if (Math.abs(x - y) > 1e-7 * Math.max(1, Math.abs(x), Math.abs(y))) out.push(`${p.from.name}: adds up to ${x} here and ${y} there`) }
    else if (x !== y && !(loose && p.from.kind === 'text')) out.push(`${p.from.name}: ${x} ${x === 1 ? 'value' : 'values'} here and ${y} there`)
  })
  return { differs: out, note: whole ? '' : 'Only the rows were counted, because a column of it cannot be' }
}
const formatRows = (n: number): string => `${n.toLocaleString('en-US')} ${n === 1 ? 'row' : 'rows'}`
type SqlEngineName = Workspace['profile']['engine']

/** PostgreSQL calls a number that it always gives out itself generated too, but it can be copied. */
const computed = (c: TableDetail['columns'][number]): boolean => c.generated && !c.autoIncrement

/** Copies every row in one transaction. */
async function copyRows(
  source: DbSession, target: DbSession, detail: TableDetail, goal: TableDetail, from: Place, to: Place, signal: AbortSignal, progress: (rows: number) => void, standIns?: StandIns, picked?: Picked,
): Promise<number> {
  const [a, b] = [from.workspace.profile.engine, to.workspace.profile.engine]
  const pairs = detail.columns.flatMap((c) => {
    const match = goal.columns.find((g) => g.name === c.name) ?? goal.columns.find((g) => g.name.toLowerCase() === c.name.toLowerCase())
    if (!match) {
      if (computed(c)) return []
      throw new DbError(`The table there has no column ${c.name}.`)
    }
    return computed(match) ? [] : [{ from: c, to: match }]
  })
  const names = pairs.map((p) => p.to.name)
  /** Values of these columns have to stay different, so a list of made-up names is not enough. */
  const alone = new Set([goal.rowKey, ...goal.indexes.filter((i) => i.unique).map((i) => i.columns), ...detail.indexes.filter((i) => i.unique).map((i) => i.columns)].flat())
  const swap = standIns ? standInRows(pairs.map((p) => p.from), standIns.key, standIns.names, detail.name, (c) => ({ number: pairs[c]!.to.kind === 'number', unique: alone.has(pairs[c]!.to.name), most: textLimit(pairs[c]!.to.type) })) : (rows: Cell[][]) => rows
  let done = 0
  // Cloudflare D1 saves each statement at once.
  const whole = b !== 'sqlite' || target.atomic !== false
  if (whole) await target.execute('BEGIN', { maxRows: 0 })
  try {
    for (const condition of picked ? conditionsFor(picked, detail, a as SqlEngine) : ['']) await source.stream(`SELECT ${pairs.map((p) => quoteIdent(p.from.name, a)).join(', ')} FROM ${qualified(detail.schema, detail.name, a)}${condition ? ` WHERE ${condition}` : ''}`, {
      columns: () => {},
      rows: async (rows) => {
        const plain = (swap(rows) as (string | null)[][]).map((row) => row.map((v, i) => convertValue(v, pairs[i]!.from, pairs[i]!.to, a, b)))
        for (const part of chunkRows(plain, b === 'oracle' ? 100 : undefined, target.longest)) {
          signal.throwIfAborted()
          try {
            const [set] = await target.execute(insertSql(names, part.map((r) => rowValues(r, names, goal, b)), goal, b, true), { maxRows: 0 })
            if (set!.affected !== part.length) throw new DbError('The server did not accept every row.')
          } catch (error) {
            signal.throwIfAborted()
            const { position: _position, message, ...info } = toErrorInfo(error)
            throw new DbError(message, { ...info, detail: `The problem is between rows ${done + 1} and ${done + part.length}.${whole || !done ? '' : ' The rows before them were copied already.'}` })
          }
          done += part.length
          progress(done)
        }
      },
    }, signal)
    const numbered = goal.columns.find((c) => c.autoIncrement)
    if (b === 'postgres' && numbered && done) {
      const name = quoteIdent(numbered.name, b)
      const table = qualified(goal.schema, goal.name, b)
      // New rows must go on after the highest number that was copied.
      await target.execute(
        `SELECT pg_catalog.setval(s, greatest((SELECT max(${name}) FROM ${table}), 1)) FROM pg_catalog.pg_get_serial_sequence(${literal(table, 'text', b)}, ${literal(numbered.name, 'text', b)}) AS s WHERE s IS NOT NULL`, { maxRows: 1 },
      )
    }
    if (whole) await target.execute('COMMIT', { maxRows: 0 })
    return done
  } catch (error) {
    if (whole && target.alive) await target.execute('ROLLBACK', { maxRows: 0 }).catch(() => target.close())
    throw error
  }
}
