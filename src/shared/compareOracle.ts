/** How the tables of two Oracle schemas differ, and the SQL that makes the second like the first. */
import type { ColumnShape, PartShape, SchemaShape, TableDiff, TableShape } from './compare'
import { literal, qualified, quoteIdent } from './sql'

const q = (name: string): string => quoteIdent(name, 'oracle')
const LABEL = { primary: 'Primary key', index: 'Index', foreign: 'Foreign key', constraint: 'Constraint' }
const label = (p: PartShape): string => (p.kind === 'primary' ? LABEL.primary : p.auto ? `${LABEL[p.kind]} ${p.sql}` : `${LABEL[p.kind]} ${p.name}`)
/** What the server named by itself is known by what it says. */
const id = (p: PartShape): string => (p.kind === 'primary' ? 'primary' : p.auto ? `${p.kind}//${p.sql}` : `${p.kind}/${p.name}`)
const meaning = (p: PartShape): string => `${p.kind === 'primary' && !p.auto ? p.name : ''} ${p.options ?? ''}${p.sql}`

export function oracleDiff(source: SchemaShape, target: SchemaShape): TableDiff[] {
  const schema = target.schema!
  const at = (name: string): string => qualified(schema, name, 'oracle')
  const wordsOf = (p: PartShape): string => (p.local ? `${p.local[0]}${q(schema)}.${p.local[1]}` : p.sql)
  const add = (table: string, p: PartShape): string => p.kind === 'index'
    ? `CREATE ${p.options ?? ''}INDEX ${at(p.name)} ON ${at(table)} ${p.sql}`
    : `ALTER TABLE ${at(table)} ADD ${p.auto ? '' : `CONSTRAINT ${q(p.name)} `}${wordsOf(p)}`
  const drop = (table: string, p: PartShape): string => (p.kind === 'index' ? `DROP INDEX ${at(p.name)}` : `ALTER TABLE ${at(table)} DROP CONSTRAINT ${q(p.name)}`)
  const comment = (table: string, value: string, column?: string): string => `COMMENT ON ${column === undefined ? 'TABLE' : 'COLUMN'} ${at(table)}${column === undefined ? '' : `.${q(column)}`} IS ${value ? literal(value, 'text', 'oracle') : "''"}`
  const fromSequence = (c: ColumnShape, notes: string[]): void => { if (/\bNEXTVAL\b/i.test(c.ora!.default)) notes.push(`Column ${c.name} takes its default from a sequence, which must exist`) }
  const targets = new Map(target.tables.map((t) => [t.name, t]))
  const sources = new Set(source.tables.map((t) => t.name))
  const out: TableDiff[] = []

  const create = (want: TableShape): void => {
    const notes = want.partition ? [`It is ${want.partition}, and is made as an ordinary table`] : []
    for (const c of want.columns) fromSequence(c, notes)
    const inner = [...want.columns.map((c) => `${q(c.name)} ${c.sql}`), ...want.parts.filter((p) => p.kind === 'primary' || p.kind === 'constraint').map((p) => `${p.auto ? '' : `CONSTRAINT ${q(p.name)} `}${p.sql}`)]
    out.push({
      name: want.name, kind: 'table', status: 'missing', loses: false, first: [], notes,
      main: [
        `CREATE TABLE ${at(want.name)} (\n  ${inner.join(',\n  ')}\n)`, ...want.parts.filter((p) => p.kind === 'index').map((p) => add(want.name, p)),
        ...(want.options ? [comment(want.name, want.options)] : []), ...want.columns.filter((c) => c.ora!.comment).map((c) => comment(want.name, c.ora!.comment, c.name)),
      ],
      last: want.parts.filter((p) => p.kind === 'foreign').map((p) => add(want.name, p)),
    })
  }

  for (const want of source.tables) {
    const have = targets.get(want.name)
    if (!have) { create(want); continue }
    const table = at(want.name)
    const notes: string[] = []
    const main: string[] = []
    let loses = false
    const wanted = new Set(want.columns.map((c) => c.name))
    const now = new Map(have.columns.map((c) => [c.name, c]))
    const extra = have.columns.filter((c) => !wanted.has(c.name))
    // The new ones come first, because a table cannot be without columns.
    const removed = extra.map((c) => `ALTER TABLE ${table} DROP COLUMN ${q(c.name)} CASCADE CONSTRAINTS`)
    for (const c of extra) { notes.push(`Column ${c.name} is extra`); loses = true }
    for (const c of want.columns) {
      const old = now.get(c.name)
      const fresh = `ALTER TABLE ${table} ADD (${q(c.name)} ${c.sql})`
      if (!old) {
        notes.push(`Column ${c.name} is missing`)
        fromSequence(c, notes)
        main.push(fresh, ...(c.ora!.comment ? [comment(want.name, c.ora!.comment, c.name)] : []))
        continue
      }
      const [a, b] = [old.ora!, c.ora!]
      if (old.sql !== c.sql) {
        notes.push(`Column ${c.name} is ${old.sql}, not ${c.sql}`)
        if (a.computed && b.computed) main.push(`ALTER TABLE ${table} MODIFY (${q(c.name)} ${c.sql})`)
        else if (a.computed) main.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.name)}`, fresh)
        else if (b.computed) notes.push(`Column ${c.name} should be computed, which is left for you to change`)
        else {
          if (a.identity && !b.identity) main.push(`ALTER TABLE ${table} MODIFY (${q(c.name)} DROP IDENTITY)`)
          else if (!a.identity && b.identity) notes.push(`Column ${c.name} should number itself, which Oracle only allows for a new column`)
          const changes = [
            a.type !== b.type && b.type, a.identity && b.identity && a.identity !== b.identity && `GENERATED ${b.identity} AS IDENTITY`,
            a.default !== b.default && !b.identity && (b.default || 'DEFAULT NULL'), a.notNull !== b.notNull && !(a.identity && !b.identity && !b.notNull) && (b.notNull ? 'NOT NULL' : 'NULL'),
          ].filter(Boolean)
          if (changes.length) main.push(`ALTER TABLE ${table} MODIFY (${q(c.name)} ${changes.join(' ')})`)
          if (a.default !== b.default) fromSequence(c, notes)
        }
      }
      if (a.comment !== b.comment) { notes.push(`The comment on ${c.name} differs`); main.push(comment(want.name, b.comment, c.name)) }
    }
    if (want.options !== have.options) { notes.push('The comment on the table differs'); main.push(comment(want.name, want.options)) }
    if (want.partition !== have.partition) notes.push(`It is ${have.partition || 'an ordinary table'}, not ${want.partition || 'an ordinary table'}, which is left for you to change`)
    const there = new Map(have.parts.map((p) => [id(p), p]))
    const parts = new Map(want.parts.map((p) => [id(p), p]))
    const gone: PartShape[] = []
    const made: PartShape[] = []
    for (const [key, p] of parts) {
      const old = there.get(key)
      if (old && meaning(old) === meaning(p)) continue
      notes.push(`${label(p)} ${old ? 'differs' : 'is missing'}`)
      if (old) gone.push(old)
      made.push(p)
    }
    for (const [key, p] of there) if (!parts.has(key)) { notes.push(`${label(p)} is extra`); gone.push(p) }
    if (!notes.length) continue
    out.push({
      name: want.name, kind: 'table', status: 'different', notes, loses,
      first: gone.filter((p) => p.kind === 'foreign').map((p) => drop(want.name, p)),
      main: [...gone.filter((p) => p.kind !== 'foreign').map((p) => drop(want.name, p)), ...main, ...removed, ...made.filter((p) => p.kind !== 'foreign').map((p) => add(want.name, p))],
      last: made.filter((p) => p.kind === 'foreign').map((p) => add(want.name, p)),
    })
  }
  for (const have of target.tables) {
    if (!sources.has(have.name)) out.push({ name: have.name, kind: 'table', status: 'extra', notes: [], loses: true, first: [], main: [`DROP TABLE ${at(have.name)} CASCADE CONSTRAINTS`], last: [] })
  }
  return out
}
