/** Scripts for the things in a database that are written in SQL: views, functions, procedures and triggers. */
import { freeDelimiter, literal, qualified, quoteIdent, tokenize } from './sql'
import type { DbObject, Engine, ObjectKind } from './types'

export type WrittenKind = 'view' | 'function' | 'procedure' | 'trigger' | 'event'
type Named = Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>

/** Has rows that can be read. */
export const isRelation = (kind: ObjectKind): boolean => kind === 'table' || kind === 'view' || kind === 'materialized view'

export function dropSql(engine: Engine, schema: string, object: Named): string {
  const name = object.kind === 'trigger' && engine === 'postgres' ? quoteIdent(object.name, engine) : qualified(schema, object.name, engine)
  const routine = object.kind === 'function' || object.kind === 'procedure'
  const rest = engine !== 'postgres' ? '' : object.kind === 'trigger' ? ` ON ${qualified(schema, object.table ?? '', engine)}` : routine ? `(${object.signature ?? ''})` : ''
  return `DROP ${object.kind.toUpperCase()} ${name}${rest}`
}

function delimited(sql: string): string {
  const end = freeDelimiter(sql)
  return `DELIMITER ${end}\n${sql.trim()}${end}\nDELIMITER ;\n`
}

/** A script that replaces an object with an edited version of itself. */
export function editScript(engine: Engine, schema: string, object: Named, definition: string): string {
  const sql = definition.trim().replace(/;$/, '')
  if (engine === 'mysql') {
    if (object.kind === 'view') return `${sql.replace(/^CREATE\b/i, 'CREATE OR REPLACE')};\n`
    return `-- MySQL cannot replace a ${object.kind} in one step. If the new version has a mistake,\n-- the old one is already gone, so correct it here and run everything again.\nUSE ${quoteIdent(schema, engine)};\n${dropSql(engine, schema, object).replace(/^(DROP \w+)/, '$1 IF EXISTS')};\n\n${delimited(sql)}`
  }
  if (engine === 'postgres' && /^CREATE OR REPLACE\b/i.test(sql)) return `${sql};\n`
  // Both of these undo the whole script when a part of it fails.
  const note = object.kind === 'materialized view' ? '-- Its indexes and rights go with it, so add them again below.\n' : ''
  return `${note}BEGIN;\n\n${dropSql(engine, schema, object)};\n\n${sql};\n\nCOMMIT;\n`
}

export function newScript(engine: Engine, schema: string, kind: WrittenKind): string {
  const name = (n: string): string => qualified(schema, n, engine)
  if (kind === 'view') return `CREATE VIEW ${name('new_view')} AS\nSELECT *\nFROM some_table\nWHERE some_column > 0;\n`
  if (engine === 'mysql') {
    if (kind === 'trigger') return delimited(`CREATE TRIGGER ${name('new_trigger')} BEFORE INSERT ON some_table FOR EACH ROW\nBEGIN\n  SET NEW.some_column = TRIM(NEW.some_column);\nEND`)
    if (kind === 'event') return `-- Events only run while SHOW VARIABLES LIKE 'event_scheduler' says ON.\n${delimited(`CREATE EVENT ${name('new_event')} ON SCHEDULE EVERY 1 DAY\nDO BEGIN\n  DELETE FROM some_table WHERE some_column < NOW() - INTERVAL 90 DAY;\nEND`)}`
    if (kind === 'function') return delimited(`CREATE FUNCTION ${name('new_function')}(amount DECIMAL(10,2)) RETURNS DECIMAL(10,2)\nDETERMINISTIC\nBEGIN\n  RETURN amount * 2;\nEND`)
    return delimited(`CREATE PROCEDURE ${name('new_procedure')}(IN some_id BIGINT)\nBEGIN\n  SELECT * FROM some_table WHERE id = some_id;\nEND`)
  }
  if (engine === 'sqlite') return `CREATE TRIGGER ${name('new_trigger')} AFTER INSERT ON some_table\nBEGIN\n  UPDATE some_table SET some_column = trim(NEW.some_column) WHERE rowid = NEW.rowid;\nEND;\n`
  if (kind === 'trigger') {
    return `CREATE FUNCTION ${name('new_trigger_function')}() RETURNS trigger LANGUAGE plpgsql AS $$\nBEGIN\n  NEW.some_column := trim(NEW.some_column);\n  RETURN NEW;\nEND\n$$;\n\nCREATE TRIGGER new_trigger BEFORE INSERT ON ${name('some_table')}\nFOR EACH ROW EXECUTE FUNCTION ${name('new_trigger_function')}();\n`
  }
  if (kind === 'function') return `CREATE FUNCTION ${name('new_function')}(amount numeric) RETURNS numeric LANGUAGE plpgsql AS $$\nBEGIN\n  RETURN amount * 2;\nEND\n$$;\n`
  return `CREATE PROCEDURE ${name('new_procedure')}(some_id bigint) LANGUAGE plpgsql AS $$\nBEGIN\n  UPDATE some_table SET some_column = 0 WHERE id = some_id;\nEND\n$$;\n`
}

/** An argument that has no name starts with its type. */
const TYPE = /^(?:small|big)?int(?:eger)?\b|^(?:text|numeric|real|boolean|date|uuid|jsonb?|bytea|interval|"?char(?:acter)?\b|double precision|time(?:stamp)?\b|any\w*|record|name|oid|money|inet|cidr|xml|regclass)/i

/** Runs a routine. Each argument is written as :name, so the app asks for its value. */
export function callScript(engine: Engine, schema: string, object: Named): string {
  const signature = object.signature ?? ''
  const parts: string[] = []
  let from = 0
  for (const t of tokenize(signature, engine)) {
    if (t.text === ',' && t.depth === 0) { parts.push(signature.slice(from, t.start)); from = t.end }
  }
  parts.push(signature.slice(from))
  const outs: string[] = []
  const args = parts.map((p) => p.trim()).filter(Boolean).map((part, i): string => {
    const mode = /^(INOUT|IN|OUT|VARIADIC)\s+/i.exec(part)
    const rest = part.slice(mode?.[0].length ?? 0)
    const nameless = engine === 'postgres' && (TYPE.test(rest) || !/\s/.test(rest))
    const named = nameless ? null : /^("(?:[^"]|"")+"|\S+)\s+(.*)$/s.exec(rest)
    const name = (named?.[1] ?? `arg${i + 1}`).replace(/[^\p{L}\p{N}_]/gu, '_').replace(/^(?=\d)/, '_')
    const way = mode?.[1]?.toUpperCase()
    if (engine === 'mysql' && (way === 'OUT' || way === 'INOUT')) { outs.push(name); return `@${name}` }
    if (way === 'OUT') return 'NULL'
    return `${way === 'VARIADIC' ? 'VARIADIC ' : ''}:${name}${engine === 'postgres' ? `::${named?.[2] ?? rest}` : ''}`
  })
  const call = `${qualified(schema, object.name, engine)}(${args.join(', ')})`
  if (object.kind === 'function') return engine === 'postgres' ? `SELECT * FROM ${call};\n` : `SELECT ${call} AS result;\n`
  return `CALL ${call};\n${outs.length ? `SELECT ${outs.map((n) => `@${n} AS ${quoteIdent(n, engine)}`).join(', ')};\n` : ''}`
}

/**
 * The table that a query reads, when each row of its result is one row of that table. Anything
 * less certain, such as a join of a table with itself, gives null.
 */
export function singleTable(sql: string, engine: Engine): string | null {
  const tokens = tokenize(sql, engine).filter((t) => t.kind !== 'comment' && t.kind !== 'semicolon')
  if (tokens.some((t) => t.kind === 'hint')) return null
  const word = (i: number): string => (tokens[i]?.kind === 'word' ? tokens[i]!.text.toUpperCase() : '')
  if (word(0) !== 'SELECT') return null
  const top = tokens.map((t, i) => (t.depth === 0 ? word(i) : ''))
  if (top.some((w) => ['JOIN', 'UNION', 'INTERSECT', 'EXCEPT', 'GROUP', 'HAVING', 'DISTINCT', 'DISTINCTROW', 'INTO', 'STRAIGHT_JOIN'].includes(w))) return null
  const from = top.indexOf('FROM')
  if (from < 0 || tokens.slice(1, from).some((t) => t.kind === 'word' && t.text.toUpperCase() === 'SELECT')) return null
  let at = from + 1
  if (word(at) === 'ONLY') at++
  while (tokens[at + 1]?.text === '.') at += 2
  const name = tokens[at]
  if (!name || (name.kind !== 'word' && name.kind !== 'ident')) return null
  const end = tokens.findIndex((t, i) => i > at && t.depth === 0 && ['WHERE', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'FOR', 'WINDOW', 'LOCK'].includes(word(i)))
  // What is left between the name and the next clause can only be another name for it.
  const alias = tokens.slice(at + 1, end < 0 ? undefined : end)
  if (alias.length > 2 || alias.some((t) => t.kind !== 'word' && t.kind !== 'ident') || (alias.length === 2 && alias[0]!.text.toUpperCase() !== 'AS')) return null
  if (name.kind === 'word') return name.text
  const q = name.text[0] === '[' ? ']' : name.text[0]!
  return name.text.slice(1, -1).replaceAll(q + q, q)
}

export const triggerKey = (schema: string, table: string): string => `n.nspname = ${literal(schema, 'text', 'postgres')} AND c.relname = ${literal(table, 'text', 'postgres')}`
