/** Compares the views, routines and triggers of two databases. */
import type { SchemaShape, TableDiff } from './compare'
import { dropSql, editScript } from './routines'
import { quoteIdent, tokenize, type Token } from './sql'
import { inCapitals, type Engine, type ServerInfo } from './types'

export type CodeKind = 'view' | 'materialized view' | 'function' | 'procedure' | 'package' | 'trigger'
export interface CodeShape {
  kind: CodeKind
  name: string
  /** The types of the arguments, for PostgreSQL. */
  signature?: string
  /** What a trigger belongs to. */
  table?: string
  /** The statement that makes it, cut wherever it names its own schema. Null when the account may not read it. */
  parts: string[] | null
  /** When this differs, the server cannot replace it, so it is dropped first. */
  form: string
  /** The columns of a PostgreSQL view. It can only be replaced when these stay, with new ones at the end. */
  columns?: string[]
  /** What it uses in the same schema, as made by `codeId`. Tables are in it too. */
  needs: string[]
  /** MySQL reads some routines differently, because of the mode that they were made with. */
  mode?: string
  /** DuckDB: a macro that stands for a table. */
  rows?: true
}

export const engineOf = (flavor: ServerInfo['flavor']): Engine => (flavor === 'DuckDB' ? 'duckdb' : flavor === 'Oracle' ? 'oracle' : flavor === 'PostgreSQL' ? 'postgres' : flavor === 'SQL Server' ? 'mssql' : 'mysql')
export const codeId = (c: { kind: string; name: string; signature?: string; table?: string }, engine: Engine): string =>
  `${/view/.test(c.kind) ? 'view' : c.kind}/${c.name}${c.signature === undefined ? '' : `(${c.signature})`}${engine === 'postgres' && c.table ? ` on ${c.table}` : ''}`

const plainName = (text: string): string => {
  const q = text[0] === '[' ? ']' : text[0]!
  return /^["`[]/.test(text) ? text.slice(1, -1).replaceAll(q + q, q) : text
}

/** Cuts a statement wherever it names something of its own schema, so that it can be made in another one. */
export function cutSchema(sql: string, engine: Engine, schema: string, names: Set<string>): string[] {
  const parts = ['']
  const fold = (name: string): string => (engine === 'mssql' ? name.toLowerCase() : name)
  // A name without quotes means capitals there.
  const read = (t: Token): string => (inCapitals(engine) && t.kind === 'word' ? t.text.toUpperCase() : fold(plainName(t.text)))
  const known = new Set([...names].map(fold))
  const put = (text: string): void => { parts[parts.length - 1] += text }
  const walk = (text: string): void => {
    const tokens = tokenize(text, engine)
    let from = 0
    tokens.forEach((t, i) => {
      const body = engine === 'postgres' ? /^(\$\w*\$)([^]*)\1$/.exec(t.text) : null
      if (body) {
        put(text.slice(from, t.start) + body[1])
        walk(body[2]!)
        put(body[1]!)
        from = t.end
        return
      }
      const next = tokens[i + 2]
      if ((t.kind !== 'word' && t.kind !== 'ident') || tokens[i + 1]?.text !== '.' || tokens[i - 1]?.text === '.' || !next) return
      if (read(t) !== fold(schema) || !known.has(read(next))) return
      put(text.slice(from, t.start))
      parts.push('')
      from = next.start
    })
    put(text.slice(from))
  }
  walk(sql)
  return parts
}

const same = (parts: string[] | null): string | null => parts && parts.join('\0').replace(/\r\n?/g, '\n').replace(/[;\s]+$/, '')
const RANK: Record<CodeKind, number> = { function: 0, procedure: 1, package: 1, view: 2, 'materialized view': 2, trigger: 3 }

/** What others need comes first, and triggers come last. */
function inOrder(list: CodeShape[], engine: Engine): CodeShape[] {
  const byId = new Map(list.map((c) => [codeId(c, engine), c]))
  const out = new Set<CodeShape>()
  const seen = new Set<CodeShape>()
  const add = (c: CodeShape): void => {
    if (seen.has(c)) return
    seen.add(c)
    for (const id of c.needs) if (byId.has(id)) add(byId.get(id)!)
    out.add(c)
  }
  for (const c of [...list].sort((a, b) => RANK[a.kind] - RANK[b.kind])) add(c)
  return [...out]
}

export function compareCode(source: SchemaShape, target: SchemaShape, tables: TableDiff[]): TableDiff[] {
  if (!source.code || !target.code) return []
  const engine = engineOf(source.flavor)
  const schema = target.schema!
  const key = (c: CodeShape): string => { const id = codeId(c, engine); return target.caseless || engine === 'duckdb' || (engine === 'mysql' && c.kind !== 'view' && c.kind !== 'trigger') ? id.toLowerCase() : id }
  const wanted = new Map(source.code.map((c) => [key(c), c]))
  const there = new Map(target.code.map((c) => [key(c), c]))
  const drop = (c: CodeShape): string => dropSql(engine, schema, c)
  const create = (c: CodeShape): string => {
    const sql = c.parts!.join(`${quoteIdent(schema, engine)}.`)
    if (engine !== 'mysql') return engine === 'mssql' || (engine === 'oracle' && c.kind !== 'view') ? sql.trimEnd() : sql.trimEnd().replace(/;$/, '')
    if (c.kind === 'view') return sql.replace(/^CREATE\b/i, 'CREATE OR REPLACE')
    // Only the part after the notes for a person who edits it by hand.
    const script = editScript(engine, schema, c, sql).replace(/^(?:--[^\n]*\n)+USE [^\n]*\n/, '').trimEnd()
    return c.mode ? `SET sql_mode = '${c.mode}';\n${script}\nSET sql_mode = DEFAULT` : script
  }

  /** The PostgreSQL views that use this, those that nothing else uses first. */
  const ordered = inOrder(target.code, engine)
  const dependents = (id: string): CodeShape[] => {
    const hit = new Set([id])
    // The order puts whatever is used before what uses it, so one pass finds them all.
    const found = ordered.filter((c) => /view/.test(c.kind) && c.needs.some((n) => hit.has(n)) && hit.add(codeId(c, engine)))
    return found.reverse()
  }
  const remake = (d: TableDiff, id: string): void => {
    const views = dependents(id).filter((v) => v.parts)
    if (!views.length) return
    d.notes.push(`What uses it is made again: ${views.map((v) => v.name).reverse().join(', ')}. Rights given on that are lost`)
    d.drops = [...views.map(drop), ...(d.drops ?? [])]
    d.code = [...(d.code ?? []), ...[...views].reverse().map((v) => create(wanted.get(key(v))?.parts ? wanted.get(key(v))! : v))]
  }
  if (engine === 'postgres') for (const t of tables) if (t.kind === 'table' && t.status === 'different' && t.main.some((s) => / DROP COLUMN | ALTER COLUMN .* TYPE /.test(s))) remake(t, `table/${t.name}`)

  const text = tables.flatMap((t) => (t.kind === 'table' ? [...t.main, ...t.last] : [])).join('\n')
  const out: TableDiff[] = []
  const show = (c: CodeShape): string => codeId(c, engine).replace(/^[^/]*\//, '')
  for (const want of inOrder(source.code, engine)) {
    const have = there.get(key(want))
    if (have && have.kind === want.kind && want.parts && have.parts && same(want.parts) === same(have.parts)) continue
    const d: TableDiff = { name: show(want), kind: want.kind, status: have ? 'different' : 'missing', notes: [], loses: false, first: [], main: [], last: [] }
    out.push(d)
    if (!want.parts || (have && !have.parts)) {
      d.notes.push('Your account may not read its definition, so it was not compared')
      continue
    }
    const sql = create(want)
    if (engine === 'duckdb' && want.kind === 'function') d.notes.push('DuckDB does not say which arguments have a default, so check them in the SQL')
    // A table may need it for a default, a check or a computed column.
    if (engine !== 'mysql' && want.kind === 'function' && (text.includes(`${want.name}(`) || text.includes(`${quoteIdent(want.name, engine)}(`))) d.first = [sql]
    else d.code = [sql]
    if (!have) continue
    d.notes.push('Its definition differs')
    if (engine === 'mysql') continue
    if (have.form !== want.form || have.kind !== want.kind || have.columns?.some((c, i) => c !== want.columns?.[i])) {
      d.drops = [drop(have)]
      if (engine === 'duckdb') d.remade = create(have)
      if (engine !== 'duckdb') d.notes.push('The server cannot replace it, so it is dropped and made again. Rights given on it are lost')
      if (engine === 'postgres' && /view/.test(have.kind)) remake(d, codeId(have, engine))
    }
  }
  const going = new Set(tables.filter((t) => t.status === 'extra').map((t) => t.name))
  for (const have of inOrder(target.code.filter((c) => !wanted.has(key(c))), engine)) {
    if (have.kind === 'trigger' && going.has(have.table ?? '')) continue // It goes with its table.
    const routine = have.kind === 'function' || have.kind === 'procedure' || have.kind === 'package'
    out.push({
      name: show(have), kind: have.kind, status: 'extra', notes: [], loses: true, first: [], main: [], last: [],
      // Tables and views that are dropped too may still use a routine.
      ...(routine ? { after: [drop(have)] } : { drops: [drop(have)] }), ...(have.parts && (engine === 'postgres' || engine === 'duckdb') ? { remade: create(have) } : {}),
    })
  }
  return out
}
