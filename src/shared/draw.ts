/** Tables and foreign keys that are drawn in the diagram first, and made in the database later, all at once. */
import { addKeySql, createTableSql, draftId, draftProblem, type ColumnDraft, type KeyDraft, type TableDraft } from './ddl'
import type { Diagram, DiagramKey } from './diagram'
import { oracleWord } from './oracle'
import { inCapitals, type Engine } from './types'

export interface Plan {
  tables: TableDraft[]
  /** Foreign keys of tables that are in the database already. */
  keys: { table: string; key: KeyDraft }[]
}
export interface End { table: string; /** Nothing for the table as a whole, which means its primary key. */ column?: string }
export const noPlan = (): Plan => ({ tables: [], keys: [] })
export const isPlanned = (plan: Plan): boolean => plan.tables.length + plan.keys.length > 0

const DRAWS = new Set<Engine>(['mysql', 'postgres', 'sqlite', 'mssql', 'oracle', 'duckdb', 'snowflake', 'hana', 'db2'])
export const canDraw = (engine: Engine | undefined): boolean => !!engine && DRAWS.has(engine)
/** These take foreign keys only together with a new table. */
const onlyNew = (engine: Engine): boolean => engine === 'sqlite' || engine === 'duckdb'

/** The name that the database will give it. */
export const nameIn = (engine: Engine, name: string): string => (inCapitals(engine) ? oracleWord(name.trim()) : name.trim())
const alike = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
const drawnAs = (plan: Plan, name: string, engine: Engine): TableDraft | undefined => plan.tables.find((t) => nameIn(engine, t.name) === name)

/** What the diagram shows: what is there, and what is drawn on top. The drawn keys come last. */
export function withPlan(diagram: Diagram, plan: Plan, engine: Engine): Diagram & { drawn: Set<string>; drawnKeys: string[] } {
  const own = plan.tables.flatMap((t) => t.keys.map((key) => ({ table: nameIn(engine, t.name), key, columns: key.columns.map((c) => nameIn(engine, c)) })))
  const all = [...own, ...plan.keys.map(({ table, key }) => ({ table, key, columns: key.columns }))]
  return {
    tables: [...diagram.tables, ...plan.tables.map((t) => ({
      name: nameIn(engine, t.name), columns: t.columns.filter((c) => c.name.trim()).map((c) => ({ name: nameIn(engine, c.name), type: c.type.trim(), primaryKey: c.primaryKey })),
    }))],
    keys: [...diagram.keys, ...all.map(({ table, key, columns }): DiagramKey => {
      const drawn = drawnAs(plan, nameIn(engine, key.refTable), engine)
      return { table, columns, refTable: drawn ? nameIn(engine, key.refTable) : key.refTable, refColumns: drawn ? key.refColumns.map((c) => nameIn(engine, c)) : key.refColumns }
    })],
    drawn: new Set(plan.tables.map((t) => nameIn(engine, t.name))),
    drawnKeys: all.map(({ key }) => key.id),
  }
}

/** Why a table cannot be drawn under this name, or null. */
export function nameTaken(diagram: Diagram, plan: Plan, engine: Engine, draft: TableDraft, before: TableDraft | null): string | null {
  const name = nameIn(engine, draft.name)
  const taken = [...diagram.tables.map((t) => t.name), ...plan.tables.filter((t) => t !== before).map((t) => nameIn(engine, t.name))]
  return name && taken.some((t) => alike(t, name)) ? `There is already a table named ${name}.` : null
}

/** Puts a new or changed table into the plan. Keys of other tables follow its new names. */
export function keepTable(plan: Plan, before: TableDraft | null, given: TableDraft, engine: Engine): Plan {
  const draft = { ...given, name: given.name.trim(), columns: given.columns.filter((c) => c.name.trim()).map((c) => ({ ...c, name: c.name.trim() })) }
  if (!before) return { ...plan, tables: [...plan.tables, draft] }
  const renamed = new Map(before.columns.map((c) => [nameIn(engine, c.name), draft.columns.find((d) => d.id === c.id)?.name]))
  const old = nameIn(engine, before.name)
  // A key loses its meaning when the column it points at is gone.
  const follow = (key: KeyDraft): KeyDraft[] => {
    if (nameIn(engine, key.refTable) !== old) return [key]
    const refColumns = key.refColumns.map((c) => renamed.get(nameIn(engine, c)) ?? draft.columns.find((d) => !before.columns.some((b) => b.id === d.id) && nameIn(engine, d.name) === nameIn(engine, c))?.name)
    return refColumns.every((c) => c !== undefined) ? [{ ...key, refTable: draft.name, refColumns }] : []
  }
  return {
    tables: plan.tables.map((t) => (t === before ? { ...draft, keys: draft.keys.flatMap(follow) } : { ...t, keys: t.keys.flatMap(follow) })),
    keys: plan.keys.flatMap(({ table, key }) => follow(key).map((k) => ({ table, key: k }))),
  }
}

/** Takes a drawn table out, with every key that points at it. */
export function dropTable(plan: Plan, name: string, engine: Engine): Plan {
  const stays = (key: KeyDraft): boolean => nameIn(engine, key.refTable) !== name
  return {
    tables: plan.tables.filter((t) => nameIn(engine, t.name) !== name).map((t) => ({ ...t, keys: t.keys.filter(stays) })),
    keys: plan.keys.filter((k) => stays(k.key)),
  }
}
export const dropKey = (plan: Plan, id: string): Plan => ({
  tables: plan.tables.map((t) => (t.keys.some((k) => k.id === id) ? { ...t, keys: t.keys.filter((k) => k.id !== id) } : t)),
  keys: plan.keys.filter((k) => k.key.id !== id),
})

/** Draws a foreign key from one column to another, or to the key of a table. Gives the reason when that cannot be. */
export function link(diagram: Diagram, plan: Plan, engine: Engine, schema: string, from: Required<End>, to: End): Plan | string {
  const shown = withPlan(diagram, plan, engine)
  const target = shown.tables.find((t) => t.name === to.table)
  const source = drawnAs(plan, from.table, engine)
  if (!target) return `There is no table named ${to.table}.`
  if (!source && onlyNew(engine)) return `${engine === 'sqlite' ? 'SQLite' : 'DuckDB'} takes a foreign key only when a table is created, and ${from.table} is there already.`
  const primary = target.columns.filter((c) => c.primaryKey).map((c) => c.name)
  if (!to.column && primary.length !== 1) return primary.length ? `The key of ${to.table} has several columns. Draw it in the table designer of ${from.table}.` : `${to.table} has no primary key to point at.`
  const column = to.column ?? primary[0]!
  if (from.table === to.table && from.column === column) return 'A column cannot point at itself.'
  const drawn = drawnAs(plan, to.table, engine)
  const alone = primary.length === 1 && primary[0] === column
  if (drawn && !alone && !drawn.indexes.some((i) => i.unique && i.columns.length === 1 && nameIn(engine, i.columns[0]!) === column)) return `Many rows of ${to.table} could have the same ${column}. Point at its key, or give ${column} a unique index first.`
  if (shown.keys.some((k) => k.table === from.table && k.refTable === to.table && k.columns.length === 1 && k.columns[0] === from.column && k.refColumns[0] === column)) return `${from.column} points at ${to.table} already.`
  const key: KeyDraft = { id: draftId(), from: null, name: '', columns: [from.column], refSchema: schema, refTable: to.table, refColumns: [column], onDelete: 'NO ACTION' }
  if (!source) return { ...plan, keys: [...plan.keys, { table: from.table, key }] }
  // Both sides need the same type, and a column that points at another is not numbered by itself.
  const type = target.columns.find((c) => c.name === column)!.type
  const own = (c: ColumnDraft): boolean => nameIn(engine, c.name) === from.column
  return { ...plan, tables: plan.tables.map((t) => (t === source ? { ...t, columns: t.columns.map((c) => (own(c) ? { ...c, type, autoIncrement: false } : c)), keys: [...t.keys, { ...key, columns: [t.columns.find(own)!.name] }] } : t)) }
}

/** Everything that makes the plan real. A table comes after the ones it points at. */
export function planSql(plan: Plan, engine: Engine, schema: string): string[] {
  const real = (key: KeyDraft): KeyDraft => {
    const drawn = drawnAs(plan, nameIn(engine, key.refTable), engine)
    return drawn ? { ...key, refTable: nameIn(engine, key.refTable), refColumns: key.refColumns.map((c) => nameIn(engine, c)) } : key
  }
  const out: string[] = []
  const later: string[] = []
  const made = new Set<string>()
  const waiting = [...plan.tables]
  while (waiting.length) {
    const open = (t: TableDraft): KeyDraft[] => t.keys.filter((k) => {
      const to = nameIn(engine, k.refTable)
      return to !== nameIn(engine, t.name) && !made.has(to) && drawnAs(plan, to, engine)
    })
    const ready = waiting.findIndex((t) => !open(t).length)
    const [t] = waiting.splice(Math.max(0, ready), 1)
    // Tables that point at each other get those keys at the end. SQLite does not look at the other table until rows come.
    const missing = engine === 'sqlite' ? [] : open(t!)
    const name = nameIn(engine, t!.name)
    out.push(...createTableSql(schema, { ...t!, keys: t!.keys.filter((k) => !missing.includes(k)).map(real) }, engine))
    later.push(...missing.map((k) => addKeySql(schema, name, { ...real(k), columns: k.columns.map((c) => nameIn(engine, c)) }, engine)))
    made.add(name)
  }
  return [...out, ...later, ...plan.keys.map(({ table, key }) => addKeySql(schema, table, real(key), engine))]
}

/** What stops the plan from being made, in words, or null. */
export function planProblem(diagram: Diagram, plan: Plan, engine: Engine): string | null {
  for (const t of plan.tables) {
    const problem = draftProblem(t) ?? nameTaken(diagram, plan, engine, t, t)
    if (problem) return `${t.name || 'A table'}: ${problem}`
  }
  if (engine === 'duckdb') {
    const reaches = (from: string, to: string, seen = new Set<string>()): boolean => !seen.has(from) && !!seen.add(from)
      && (drawnAs(plan, from, engine)?.keys ?? []).some((k) => k.refTable !== from && (k.refTable === to || reaches(k.refTable, to, seen)))
    const round = plan.tables.find((t) => reaches(t.name, t.name))
    if (round) return `${round.name}: DuckDB cannot have tables that point at each other.`
  }
  return null
}

/** Leaves out what has been made by now, also when only a part of it was. */
export function settle(plan: Plan, diagram: Diagram, engine: Engine): Plan {
  const there = new Set(diagram.tables.map((t) => t.name))
  const done = (table: string, key: KeyDraft): boolean => diagram.keys.some((k) => k.table === table && k.refTable === nameIn(engine, key.refTable) && String(k.columns) === String(key.columns.map((c) => nameIn(engine, c))))
  const made = plan.tables.filter((t) => there.has(nameIn(engine, t.name)))
  // A key that was to be added at the end is still wanted when its table was made without it.
  const left = made.flatMap((t) => {
    const table = nameIn(engine, t.name)
    return onlyNew(engine) ? [] : t.keys.filter((k) => !done(table, k)).map((k) => ({ table, key: { ...k, columns: k.columns.map((c) => nameIn(engine, c)) } }))
  })
  return { tables: plan.tables.filter((t) => !made.includes(t)), keys: [...left, ...plan.keys.filter((k) => there.has(k.table) && !diagram.keys.some((d) => d.table === k.table && d.refTable === k.key.refTable && String(d.columns) === String(k.key.columns)))] }
}

/** A plan that was kept from an earlier start gets ids that no new one has. */
export function revive(text: string | null): Plan {
  try {
    const { tables, keys } = JSON.parse(text ?? '') as Plan
    const fresh = <T extends { id: string }>(x: T): T => ({ ...x, id: draftId() })
    return { tables: tables.map((t) => ({ ...t, columns: t.columns.map(fresh), indexes: t.indexes.map(fresh), keys: t.keys.map(fresh) })), keys: keys.map((k) => ({ ...k, key: fresh(k.key) })) }
  } catch {
    return noPlan()
  }
}
