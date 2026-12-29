/** Scripts for the things in a database that are written in SQL: views, functions, procedures and triggers. */
import { quoteTopic } from './kafka'
import { dropCosmos } from './cosmos'
import { dropDynamo } from './dynamo'
import { dropCypher } from './cypher'
import { couchPath } from './couch'
import { qdrantPath } from './qdrant'
import { dropElastic } from './elastic'
import { mongoCollection } from './mongo'
import { freeDelimiter, literal, qualified, quoteIdent, tokenize } from './sql'
import { isStateless, inCapitals, type DbObject, type Engine, type ObjectKind } from './types'

export type WrittenKind = 'view' | 'function' | 'procedure' | 'trigger' | 'event' | 'package'
type Named = Pick<DbObject, 'name' | 'kind' | 'signature' | 'table' | 'rows' | 'catalog'>

/** Has rows that can be read. */
/** The lines of some SQL that hold these words, in any case. */
export function codeLines(sql: string, words: string, whole: boolean): { line: number; text: string }[] {
  const escaped = words.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!escaped) return []
  const find = new RegExp(whole ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])` : escaped, 'iu')
  return sql.split('\n').flatMap((text, i) => {
    const at = text.search(find)
    if (at < 0) return []
    // A view can be one very long line.
    const from = text.length > 200 ? Math.max(0, at - 60) : 0
    return [{ line: i + 1, text: `${from > 0 ? '…' : ''}${text.slice(from, from + 200).trim()}` }]
  })
}

/** The name that a function or procedure is called by. */
const routineName = (engine: Engine, schema: string, object: Named): string => `${object.catalog ? `${quoteIdent(object.catalog, engine)}.` : ''}${qualified(schema, object.name, engine)}`

export const isRelation = (kind: ObjectKind): boolean => kind === 'table' || kind === 'view' || kind === 'materialized view'

export function dropSql(engine: Engine, schema: string, object: Named): string {
  if (engine === 'mongodb') return `${mongoCollection(object.name)}.drop()`
  if (engine === 'elastic') return dropElastic(object)
  if (engine === 'dynamo') return dropDynamo(object.name)
  if (engine === 'cosmos') return dropCosmos(object.name)
  if (engine === 'neo4j') return dropCypher(schema, object.name)
  if (engine === 'couch') return `DELETE ${couchPath(object.name)}`
  if (engine === 'kafka') return `DROP TOPIC ${quoteTopic(object.name)}`
  if (engine === 'qdrant') return `DELETE ${qdrantPath(object.name)}`
  if (engine === 'influx') return `DROP MEASUREMENT ${quoteIdent(object.name, engine)}`
  const name = object.kind === 'trigger' && engine === 'postgres' ? quoteIdent(object.name, engine) : routineName(engine, schema, object)
  const routine = object.kind === 'function' || object.kind === 'procedure'
  if (engine === 'clickhouse') return `DROP ${object.kind === 'table' ? 'TABLE' : 'VIEW'} ${name}`
  if (engine === 'bigquery' && object.rows) return `DROP TABLE FUNCTION ${name}`
  // A macro that stands for a table is of a kind of its own.
  if (engine === 'duckdb' && routine) return `DROP MACRO ${object.rows ? 'TABLE ' : ''}${name}`
  if (engine === 'duckdb' && object.kind === 'trigger') return `DROP TRIGGER ${quoteIdent(object.name, engine)} ON ${qualified(schema, object.table ?? '', engine)}`
  const rest = engine === 'cassandra' && routine ? `(${object.signature ?? ''})` : (engine === 'snowflake' || engine === 'trino' || engine === 'redshift') && routine ? `(${object.signature ?? ''})` : engine !== 'postgres' ? '' : object.kind === 'trigger' ? ` ON ${qualified(schema, object.table ?? '', engine)}` : routine ? `(${object.signature ?? ''})` : ''
  return `DROP ${object.kind.toUpperCase()} ${name}${rest}`
}

function delimited(sql: string): string {
  const end = freeDelimiter(sql)
  return `DELIMITER ${end}\n${sql.trim()}${end}\nDELIMITER ;\n`
}

/** Code that ends with a semicolon of its own, and a slash that says where it ends. */
const slashed = (sql: string): string => `${sql.trim().replace(/\n\/$/, '')}\n/\n`

/** A script that replaces an object with an edited version of itself. */
export function editScript(engine: Engine, schema: string, object: Named, definition: string): string {
  if (engine === 'oracle' && !object.kind.includes('view')) return slashed(definition)
  const sql = definition.trim().replace(/;$/, '')
  if (engine === 'mysql') {
    if (object.kind === 'view') return `${sql.replace(/^CREATE\b/i, 'CREATE OR REPLACE')};\n`
    return `-- MySQL cannot replace a ${object.kind} in one step. If the new version has a mistake,\n-- the old one is already gone, so correct it here and run everything again.\nUSE ${quoteIdent(schema, engine)};\n${dropSql(engine, schema, object).replace(/^(DROP \w+)/, '$1 IF EXISTS')};\n\n${delimited(sql)}`
  }
  if (engine === 'clickhouse') {
    if (object.kind === 'view') return `${sql.replace(/^CREATE\b/i, 'CREATE OR REPLACE')};\n`
    return `-- ClickHouse cannot undo the first of these when the second fails.\n-- Rows that arrive in between are missed, and a view that keeps its own rows loses them.\n${dropSql(engine, schema, object)};\n\n${sql};\n`
  }
  if (engine === 'mssql') return `${tsqlEdit(schema, object, sql)};\n`
  if (isStateless(engine)) return `${sql.replace(/^CREATE\b(?!\s+OR\b)/i, 'CREATE OR REPLACE')};\n`
  if (engine === 'duckdb' && object.kind === 'view') return `${sql.replace(/^CREATE\b(?!\s+OR\b)/i, 'CREATE OR REPLACE')};\n`
  // It keeps the old one when the new one has a mistake.
  if (engine === 'db2') return `${sql.replace(/^CREATE\b(?!\s+OR\b)/i, 'CREATE OR REPLACE')};\n`
  if (engine === 'hana') return `${sql.replace(/^CREATE\b(?!\s+OR\b)/i, 'CREATE OR REPLACE')};\n`
  if (engine === 'redshift' && object.kind === 'view') return `${sql.replace(/^CREATE\b(?!\s+OR\b)/i, 'CREATE OR REPLACE')};\n`
  if ((engine === 'postgres' || engine === 'redshift' || engine === 'duckdb' || engine === 'oracle') && /^CREATE OR REPLACE\b/i.test(sql)) return `${sql};\n`
  // Both of these undo the whole script when a part of it fails.
  const note = object.kind === 'materialized view' ? '-- Its indexes and rights go with it, so add them again below.\n' : ''
  if (engine === 'oracle') return `-- Oracle cannot undo the first of these when the second fails.\n${note}${dropSql(engine, schema, object)};\n\n${sql};\n`
  return `${note}BEGIN;\n\n${dropSql(engine, schema, object)};\n\n${sql};\n\nCOMMIT;\n`
}

/** The words that say what is made start at `at`, and its name comes after them. */
function tsqlEdit(schema: string, object: Named, sql: string): string {
  const tokens = tokenize(sql, 'mssql').filter((t) => t.kind !== 'comment')
  let at = tokens[1]?.text.toUpperCase() === 'OR' ? 3 : 1
  const kind = tokens[at]
  let last = tokens[++at]
  if (!kind || !last) return sql
  while (tokens[at + 1]?.text === '.') last = tokens[at += 2]
  // The text keeps the name that the object was made with, even when it was renamed since.
  return `${sql.slice(0, tokens[0]!.start)}CREATE OR ALTER ${sql.slice(kind.start, tokens[tokens.indexOf(kind) + 1]!.start)}${qualified(schema, object.name, 'mssql')}${sql.slice(last!.end)}`
}

export function newScript(engine: Engine, schema: string, kind: WrittenKind, database = ''): string {
  const name = (n: string): string => qualified(schema, n, engine)
  if (kind === 'view') return `CREATE VIEW ${name(inCapitals(engine) ? 'NEW_VIEW' : 'new_view')} AS\nSELECT *\nFROM some_table\nWHERE some_column > 0;\n`
  if (engine === 'mysql') {
    if (kind === 'trigger') return delimited(`CREATE TRIGGER ${name('new_trigger')} BEFORE INSERT ON some_table FOR EACH ROW\nBEGIN\n  SET NEW.some_column = TRIM(NEW.some_column);\nEND`)
    if (kind === 'event') return `-- Events only run while SHOW VARIABLES LIKE 'event_scheduler' says ON.\n${delimited(`CREATE EVENT ${name('new_event')} ON SCHEDULE EVERY 1 DAY\nDO BEGIN\n  DELETE FROM some_table WHERE some_column < NOW() - INTERVAL 90 DAY;\nEND`)}`
    if (kind === 'function') return delimited(`CREATE FUNCTION ${name('new_function')}(amount DECIMAL(10,2)) RETURNS DECIMAL(10,2)\nDETERMINISTIC\nBEGIN\n  RETURN amount * 2;\nEND`)
    return delimited(`CREATE PROCEDURE ${name('new_procedure')}(IN some_id BIGINT)\nBEGIN\n  SELECT * FROM some_table WHERE id = some_id;\nEND`)
  }
  if (engine === 'sqlite') return `CREATE TRIGGER ${name('new_trigger')} AFTER INSERT ON some_table\nBEGIN\n  UPDATE some_table SET some_column = trim(NEW.some_column) WHERE rowid = NEW.rowid;\nEND;\n`
  if (engine === 'duckdb') {
    if (kind === 'trigger') return `CREATE TRIGGER new_trigger AFTER INSERT ON ${name('some_table')} FOR EACH STATEMENT\nINSERT INTO ${name('some_log')} (happened_at) VALUES (now());\n`
    return `-- A macro gives a value, or rows when it says AS TABLE.\nCREATE MACRO ${name('new_macro')}(amount) AS amount * 2;\n\nCREATE MACRO ${name('new_table_macro')}(lowest) AS TABLE\nSELECT *\nFROM some_table\nWHERE some_column >= lowest;\n`
  }
  if (engine === 'oracle') {
    if (kind === 'trigger') return slashed(`CREATE OR REPLACE TRIGGER ${name('NEW_TRIGGER')} BEFORE INSERT ON some_table FOR EACH ROW\nBEGIN\n  :new.some_column := TRIM(:new.some_column);\nEND;`)
    if (kind === 'function') return slashed(`CREATE OR REPLACE FUNCTION ${name('NEW_FUNCTION')}(amount IN NUMBER) RETURN NUMBER IS\nBEGIN\n  RETURN amount * 2;\nEND;`)
    if (kind === 'package') return `${slashed(`CREATE OR REPLACE PACKAGE ${name('NEW_PACKAGE')} IS\n  FUNCTION twice(amount IN NUMBER) RETURN NUMBER;\nEND;`)}\n${slashed(`CREATE OR REPLACE PACKAGE BODY ${name('NEW_PACKAGE')} IS\n  FUNCTION twice(amount IN NUMBER) RETURN NUMBER IS\n  BEGIN\n    RETURN amount * 2;\n  END;\nEND;`)}`
    return slashed(`CREATE OR REPLACE PROCEDURE ${name('NEW_PROCEDURE')}(some_id IN NUMBER) IS\nBEGIN\n  UPDATE some_table SET some_column = 0 WHERE id = some_id;\nEND;`)
  }
  if (engine === 'mssql') {
    if (kind === 'trigger') return `CREATE TRIGGER ${name('new_trigger')} ON ${name('some_table')} AFTER INSERT AS\nBEGIN\n  SET NOCOUNT ON;\n  UPDATE t SET some_column = TRIM(t.some_column)\n  FROM ${name('some_table')} AS t JOIN inserted AS i ON i.id = t.id;\nEND\n`
    if (kind === 'function') return `CREATE FUNCTION ${name('new_function')}(@amount decimal(10,2)) RETURNS decimal(10,2) AS\nBEGIN\n  RETURN @amount * 2;\nEND\n`
    return `CREATE PROCEDURE ${name('new_procedure')} @some_id bigint AS\nBEGIN\n  SET NOCOUNT ON;\n  SELECT * FROM some_table WHERE id = @some_id;\nEND\n`
  }
  if (engine === 'trino') return `CREATE FUNCTION ${routineName(engine, schema, { name: 'new_function', kind, ...(database ? { catalog: database } : {}) })}(amount decimal(12,2))\nRETURNS decimal(22,2)\nRETURN amount * 2;\n`
  if (engine === 'snowflake') {
    if (kind === 'function') return `CREATE FUNCTION ${name('NEW_FUNCTION')}(amount NUMBER(12,2))\nRETURNS NUMBER(12,2)\nAS $$\n  amount * 2\n$$;\n`
    return `CREATE PROCEDURE ${name('NEW_PROCEDURE')}(some_id NUMBER)\nRETURNS VARCHAR\nLANGUAGE SQL\nAS $$\nBEGIN\n  UPDATE some_table SET some_column = 0 WHERE id = :some_id;\n  RETURN 'Done';\nEND\n$$;\n`
  }
  if (engine === 'db2') {
    if (kind === 'trigger') return `CREATE OR REPLACE TRIGGER ${name('NEW_TRIGGER')} AFTER INSERT ON ${name('SOME_TABLE')}\nREFERENCING NEW AS ADDED FOR EACH ROW\nBEGIN\n  INSERT INTO ${name('SOME_LOG')} (ID, HAPPENED_AT) VALUES (ADDED.ID, CURRENT TIMESTAMP);\nEND;\n`
    if (kind === 'function') return `CREATE OR REPLACE FUNCTION ${name('NEW_FUNCTION')} (AMOUNT DECIMAL(12,2))\nRETURNS DECIMAL(22,2)\nLANGUAGE SQL\nRETURN AMOUNT * 2;\n`
    return `CREATE OR REPLACE PROCEDURE ${name('NEW_PROCEDURE')} (IN SOME_ID INTEGER)\nLANGUAGE SQL\nBEGIN\n  UPDATE SOME_TABLE SET SOME_COLUMN = 0 WHERE ID = SOME_ID;\nEND;\n`
  }
  if (engine === 'hana') {
    if (kind === 'trigger') return `CREATE TRIGGER ${name('NEW_TRIGGER')} AFTER INSERT ON ${name('SOME_TABLE')}\nREFERENCING NEW ROW ADDED FOR EACH ROW\nBEGIN\n  INSERT INTO ${name('SOME_LOG')} (ID, HAPPENED_AT) VALUES (:ADDED.ID, CURRENT_TIMESTAMP);\nEND;\n`
    if (kind === 'function') return `CREATE FUNCTION ${name('NEW_FUNCTION')} (AMOUNT DECIMAL(12,2)) RETURNS RESULT DECIMAL(22,2)\nLANGUAGE SQLSCRIPT AS\nBEGIN\n  RESULT = :AMOUNT * 2;\nEND;\n`
    return `CREATE PROCEDURE ${name('NEW_PROCEDURE')} (IN SOME_ID INTEGER)\nLANGUAGE SQLSCRIPT AS\nBEGIN\n  UPDATE SOME_TABLE SET SOME_COLUMN = 0 WHERE ID = :SOME_ID;\nEND;\n`
  }
  if (engine === 'databricks') return `CREATE FUNCTION ${name('new_function')}(amount DECIMAL(12,2))\nRETURNS DECIMAL(22,2)\nRETURN amount * 2;\n`
  if (engine === 'redshift' && kind === 'function') return `CREATE FUNCTION ${name('new_function')}(numeric(12,2)) RETURNS numeric(22,2) IMMUTABLE AS $$\n  SELECT $1 * 2\n$$ LANGUAGE sql;\n`
  if (kind === 'trigger') {
    return `CREATE FUNCTION ${name('new_trigger_function')}() RETURNS trigger LANGUAGE plpgsql AS $$\nBEGIN\n  NEW.some_column := trim(NEW.some_column);\n  RETURN NEW;\nEND\n$$;\n\nCREATE TRIGGER new_trigger BEFORE INSERT ON ${name('some_table')}\nFOR EACH ROW EXECUTE FUNCTION ${name('new_trigger_function')}();\n`
  }
  if (kind === 'function') return `CREATE FUNCTION ${name('new_function')}(amount numeric) RETURNS numeric LANGUAGE plpgsql AS $$\nBEGIN\n  RETURN amount * 2;\nEND\n$$;\n`
  return `CREATE PROCEDURE ${name('new_procedure')}(some_id bigint) LANGUAGE plpgsql AS $$\nBEGIN\n  UPDATE some_table SET some_column = 0 WHERE id = some_id;\nEND\n$$;\n`
}

/** An argument that has no name starts with its type. */
const TYPE = /^(?:small|big)?int(?:eger)?\b|^(?:text|numeric|real|boolean|date|uuid|jsonb?|bytea|interval|"?char(?:acter)?\b|double precision|time(?:stamp)?\b|any\w*|record|name|oid|money|inet|cidr|xml|regclass|number|varchar|string|variant|object|array|map|float|double|decimal|(?:var)?binary|timestamp_\w+|geography|geometry|vector)/i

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
  if (engine === 'mssql') {
    const args = parts.map((p) => p.trim()).filter(Boolean).map((part) => {
      const [, name, type, out] = /^(@\S+)\s+(.*?)(\s+OUTPUT)?$/is.exec(part)!
      if (out) outs.push(`${name} ${type}`)
      return out ? `${name} = ${name} OUTPUT` : object.kind === 'procedure' ? `${name} = :${name!.slice(1)}` : `:${name!.slice(1)}`
    })
    const target = qualified(schema, object.name, engine)
    if (object.kind === 'function') return object.rows ? `SELECT * FROM ${target}(${args.join(', ')});\n` : `SELECT ${target}(${args.join(', ')}) AS result;\n`
    const names = outs.map((o) => o.split(' ')[0]!)
    return `${outs.length ? `DECLARE ${outs.join(', ')};\n` : ''}EXEC ${target}${args.length ? ` ${args.join(', ')}` : ''};\n${outs.length ? `SELECT ${names.map((n) => `${n} AS ${quoteIdent(n.slice(1), engine)}`).join(', ')};\n` : ''}`
  }
  if (engine === 'oracle') {
    const target = qualified(schema, object.name, engine)
    const all = parts.map((p) => /^(\S+)\s+((?:IN )?OUT )?(.*)$/s.exec(p.trim())).filter((p) => p !== null).map(([, name, out, type]) => ({ name: name!, out: out?.trim(), type: type! }))
    if (object.kind === 'function') return `SELECT ${target}${all.length ? `(${all.map((p) => `:${p.name}`).join(', ')})` : ''} AS RESULT FROM DUAL;\n`
    const back = all.filter((p) => p.out)
    const typed = (type: string): string => (type === 'REF CURSOR' ? 'SYS_REFCURSOR' : /^N?(?:VARCHAR2|CHAR)$|^RAW$/.test(type) ? `${type}(${type.endsWith('CHAR') ? 2000 : 4000})` : type)
    const lines = [
      ...(back.length ? ['DECLARE', ...back.map((p) => `  ${p.name} ${typed(p.type)}${p.out === 'IN OUT' ? ` := :${p.name}` : ''};`)] : []),
      'BEGIN', `  ${target}${all.length ? `(${all.map((p) => (p.out ? p.name : `:${p.name}`)).join(', ')})` : ''};`,
      ...back.map((p) => (p.type === 'REF CURSOR' ? `  DBMS_SQL.RETURN_RESULT(${p.name});` : `  DBMS_OUTPUT.PUT_LINE('${p.name}: ' || ${p.name});`)), 'END;',
    ]
    return slashed(lines.join('\n'))
  }
  const args = parts.map((p) => p.trim()).filter(Boolean).map((part, i): string => {
    const mode = /^(INOUT|IN|OUT|VARIADIC)\s+/i.exec(part)
    const rest = part.slice(mode?.[0].length ?? 0)
    const nameless = (engine === 'postgres' || engine === 'redshift' || engine === 'snowflake' || engine === 'trino') && (TYPE.test(rest) || !/\s/.test(rest))
    const named = nameless ? null : /^("(?:[^"]|"")+"|\S+)\s+(.*)$/s.exec(rest)
    const name = (named?.[1] ?? `arg${i + 1}`).replace(/[^\p{L}\p{N}_]/gu, '_').replace(/^(?=\d)/, '_')
    const way = mode?.[1]?.toUpperCase()
    if (engine === 'mysql' && (way === 'OUT' || way === 'INOUT')) { outs.push(name); return `@${name}` }
    if (engine === 'db2' && way === 'OUT') return '?'
    if (engine === 'hana' && way) return way === 'IN' ? `:${name}` : way === 'OUT' ? '?' : `:${name}`
    if (way === 'OUT') return 'NULL'
    return `${way === 'VARIADIC' ? 'VARIADIC ' : ''}:${name}${engine === 'postgres' ? `::${named?.[2] ?? rest}` : ''}`
  })
  const call = `${routineName(engine, schema, object)}(${args.join(', ')})`
  if (engine === 'db2' && object.kind === 'function') return object.rows ? `SELECT * FROM TABLE(${call}) AS T;\n` : `VALUES ${call};\n`
  if (engine === 'hana' && object.kind === 'function') return object.rows ? `SELECT * FROM ${call};\n` : `SELECT ${call} AS RESULT FROM DUMMY;\n`
  if (engine === 'databricks' && object.rows) return `SELECT * FROM ${call};\n`
  if (engine === 'snowflake' && object.rows) return `SELECT * FROM TABLE(${call});\n`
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
  if (engine === 'oracle' && top.some((w) => /^(?:MINUS|APPLY|PIVOT|UNPIVOT|MODEL|CONNECT|START|SAMPLE|PARTITION|MATCH_RECOGNIZE|RETURNING)$/.test(w))) return null
  // T-SQL needs nothing between two statements, and APPLY and PIVOT change the rows.
  if (engine === 'mssql' && (top.filter((w) => w === 'SELECT').length > 1 || top.some((w) => /^(?:APPLY|PIVOT|UNPIVOT)$/.test(w)))) return null
  if (from < 0 || tokens.slice(1, from).some((t) => t.kind === 'word' && t.text.toUpperCase() === 'SELECT')) return null
  let at = from + 1
  if (word(at) === 'ONLY') at++
  while (tokens[at + 1]?.text === '.') at += 2
  const name = tokens[at]
  if (!name || (name.kind !== 'word' && name.kind !== 'ident')) return null
  const end = tokens.findIndex((t, i) => i > at && t.depth === 0 && ['WHERE', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'FOR', 'WINDOW', 'LOCK', 'WITH', 'OPTION'].includes(word(i)))
  // What is left between the name and the next clause can only be another name for it.
  const alias = tokens.slice(at + 1, end < 0 ? undefined : end)
  if (alias.length > 2 || alias.some((t) => t.kind !== 'word' && t.kind !== 'ident') || (alias.length === 2 && alias[0]!.text.toUpperCase() !== 'AS')) return null
  if (name.kind === 'word') return inCapitals(engine) ? name.text.toUpperCase() : name.text
  const q = name.text[0] === '[' ? ']' : name.text[0]!
  return name.text.slice(1, -1).replaceAll(q + q, q)
}

export const triggerKey = (schema: string, table: string): string => `n.nspname = ${literal(schema, 'text', 'postgres')} AND c.relname = ${literal(table, 'text', 'postgres')}`
