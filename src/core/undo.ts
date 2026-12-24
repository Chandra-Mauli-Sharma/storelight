/** Works out, while changes are saved, which changes would put the rows back as they were. */
import { keySql } from '../shared/rows'
import { qualified, quoteIdent } from '../shared/sql'
import { isClipped, type Engine, type ResultSet, type RowChange, type TableColumn, type TableDetail } from '../shared/types'
import type { DbSession } from './driver'

/** Every change is read before and after it is made, so very many of them would take too long. */
export const MAX_UNDO = 2000
const MAX_CHARS = 32 * 1024 * 1024
type Row = Record<string, string | null>

/** Columns that the server fills in and that cannot be given a value. */
const own = (c: TableColumn, engine: Engine): boolean => (c.generated && !c.autoIncrement) || (engine === 'mssql' && /^(?:timestamp|rowversion)$/i.test(c.type))

export class Undo {
  private readonly back: RowChange[] = []
  private readonly columns: TableColumn[]
  private old: Row | null = null
  private many: { key: Record<string, string>; row: Row | null }[] = []
  private size = 0
  private possible: boolean

  constructor(private readonly session: DbSession, private readonly detail: TableDetail, private readonly engine: Engine) {
    this.columns = detail.columns.filter((c) => !own(c, engine))
    this.possible = detail.rowKey.length > 0
  }

  /** The whole row, without shortened values. Null when there is not exactly one. */
  private async read(key: Record<string, string>): Promise<Row | null> {
    const rows: Row[] = []
    const names = this.columns.map((c) => c.name)
    const from = qualified(this.detail.schema, this.detail.name, this.engine)
    await this.session.stream(`SELECT ${names.map((n) => quoteIdent(n, this.engine)).join(', ')} FROM ${from} WHERE ${keySql(key, this.detail, this.engine, false).join(' AND ')}`, {
      columns: () => {},
      rows: async (batch) => {
        for (const cells of batch) rows.push(Object.fromEntries(names.map((n, i) => { const cell = cells[i] ?? null; return [n, isClipped(cell) ? cell.preview : cell] })))
      },
    }, new AbortController().signal)
    const row = rows.length === 1 ? rows[0]! : null
    for (const value of Object.values(row ?? {})) this.size += value?.length ?? 0
    if (this.size > MAX_CHARS) this.possible = false
    return row
  }

  async before(change: RowChange): Promise<void> {
    this.old = null
    if (!this.possible || change.type === 'insert') return
    this.old = await this.read(change.key)
  }

  /** The key columns of a new row that the server gives out. */
  private missing(change: RowChange): string[] {
    return change.type === 'insert' ? this.detail.rowKey.filter((k) => typeof change.values[k] !== 'string') : []
  }

  /** The insert, made to say which key the new row got. */
  withKey(change: RowChange, sql: string): string {
    const missing = this.possible ? this.missing(change) : []
    if (!missing.length) return sql
    if (this.engine === 'postgres' || this.engine === 'duckdb') return `${sql} RETURNING ${missing.map((n) => quoteIdent(n, this.engine)).join(', ')}`
    // It has to be asked in the same batch. A trigger could have changed @@IDENTITY.
    if (this.engine === 'mssql') return `${sql};\nSELECT SCOPE_IDENTITY()`
    return sql
  }

  private async newKey(change: RowChange & { type: 'insert' }, sets: ResultSet[]): Promise<Record<string, string> | null> {
    const missing = this.missing(change)
    let given: unknown[] = []
    if (missing.length && (this.engine === 'postgres' || this.engine === 'duckdb')) given = sets[0]?.rows[0] ?? []
    else if (missing.length && this.engine === 'oracle') given = (sets[0]?.rowid && (await this.session.keyAt?.(sets[0].rowid, this.detail, missing))) || []
    else if (missing.length) {
      if (missing.length > 1 || !this.detail.columns.some((c) => c.name === missing[0] && c.autoIncrement)) return null
      given = [this.engine === 'mssql' ? sets.at(-1)?.rows[0]?.[0] : sets[0]?.insertId]
    }
    const key: Record<string, string> = {}
    for (const name of this.detail.rowKey) {
      const value = missing.includes(name) ? given[missing.indexOf(name)] : change.values[name]
      if (typeof value !== 'string') return null
      key[name] = value
    }
    return key
  }

  async after(change: RowChange, sets: ResultSet[]): Promise<void> {
    if (!this.possible) return
    const { old } = this
    if (change.type === 'insert') {
      const key = await this.newKey(change, sets)
      if (key) this.back.push({ type: 'delete', key })
      else this.possible = false
    } else if (!old) this.possible = false
    else if (change.type === 'delete') this.back.push({ type: 'insert', values: old })
    else {
      const key = { ...change.key }
      for (const name of this.detail.rowKey) { const value = change.set[name]; if (typeof value === 'string') key[name] = value }
      const now = await this.read(key)
      if (!now) { this.possible = false; return }
      // Also what the server changed along with it, such as the time of the last update.
      const names = this.columns.map((c) => c.name).filter((n) => now[n] !== old[n])
      if (names.length) this.back.push({ type: 'update', key, set: Object.fromEntries(names.map((n) => [n, old[n]!])), before: Object.fromEntries(names.map((n) => [n, now[n]!])) })
    }
  }

  /** Reads the rows that one statement is about to change. */
  async beforeMany(keys: Record<string, string>[]): Promise<void> {
    this.many = []
    for (const key of keys) {
      if (!this.possible) return
      this.many.push({ key, row: await this.read(key) })
    }
  }

  /** Reads them again, to learn what the statement did to each. */
  async afterMany(verb: 'UPDATE' | 'DELETE', matched: number | null): Promise<void> {
    if (matched !== this.many.length) this.possible = false
    for (const { key, row } of this.many) {
      if (!this.possible) return
      this.old = row
      if (verb === 'UPDATE') await this.after({ type: 'update', key, set: {}, before: {} }, [])
      // A row that is still there was not in the table that the statement changed.
      else if (await this.read(key)) this.possible = false
      else await this.after({ type: 'delete', key, before: {} } as RowChange, [])
    }
  }

  /** The last change is taken back first. */
  changes(): RowChange[] | null {
    return this.possible && this.back.length ? this.back.toReversed() : null
  }
}
