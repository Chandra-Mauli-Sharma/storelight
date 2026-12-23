/** Writes a SQL Server database as a T-SQL script that builds it again. */
import { editScript } from '../shared/routines'
import { literal, qualified, quoteIdent } from '../shared/sql'
import type { ObjectKind } from '../shared/types'
import type { BackupSink } from './backup'
import type { DbSession } from './driver'
import { DbError } from './errors'
import { COLUMN_TYPE } from './mssql'

type Row = (string | null)[]
const q = (name: string): string => quoteIdent(name, 'mssql')
const MAX_INSERT = 1_000_000

/** Programs such as sqlcmd end a batch at a line that says GO, even inside text. */
function textValue(value: string): string {
  if (!/^\s*go\s*$/im.test(value) || !value.includes('\n')) return literal(value, 'text', 'mssql')
  return `CONVERT(nvarchar(max), 0x${Buffer.from(value, 'utf16le').toString('hex')})`
}

function valueSql(value: string | null, type: string, kind: string): string {
  if (value === null) return 'NULL'
  if (/^(?:geography|geometry|hierarchyid)$/.test(type)) return `CAST(${value} AS ${type})`
  // Without an exponent it would be read as a decimal first, which can hold fewer digits.
  if (/^(?:float|real)$/.test(type)) return /e/i.test(value) ? value : `${value}E0`
  if (kind === 'number' || kind === 'binary') return literal(value, kind, 'mssql')
  return textValue(value)
}

/** What a script like this cannot hold. A backup that only looks complete is worse than none. */
const MISSING = `SELECT TOP (1) what FROM (
  SELECT 'the memory-optimized table ' + name AS what FROM sys.tables WHERE is_memory_optimized = 1
  UNION ALL SELECT 'the table ' + name + ' with a history of its own' FROM sys.tables WHERE temporal_type <> 0
  UNION ALL SELECT 'the external table ' + name FROM sys.tables WHERE is_external = 1
  UNION ALL SELECT 'the partitioned table ' + OBJECT_NAME(object_id) FROM sys.partitions WHERE partition_number > 1 AND OBJECTPROPERTY(object_id, 'IsMSShipped') = 0
  UNION ALL SELECT 'the table type ' + name FROM sys.table_types WHERE is_user_defined = 1
  UNION ALL SELECT 'the assembly ' + name FROM sys.assemblies WHERE is_user_defined = 1
  UNION ALL SELECT 'the XML schema ' + name FROM sys.xml_schema_collections WHERE schema_id <> 4
  UNION ALL SELECT 'a full-text index on ' + OBJECT_NAME(object_id) FROM sys.fulltext_indexes
  UNION ALL SELECT 'the ' + LOWER(type_desc) COLLATE DATABASE_DEFAULT + ' index ' + name FROM sys.indexes WHERE type NOT IN (0, 1, 2, 5, 6) AND OBJECTPROPERTY(object_id, 'IsMSShipped') = 0
  UNION ALL SELECT 'the security policy ' + name FROM sys.security_policies WHERE is_enabled = 1
  UNION ALL SELECT 'a trigger on the whole database, ' + name FROM sys.triggers WHERE parent_class = 0
  UNION ALL SELECT 'the sql_variant column ' + c.name FROM sys.columns c JOIN sys.tables o ON o.object_id = c.object_id WHERE c.system_type_id = 98
  UNION ALL SELECT 'the masked column ' + c.name + ', whose values your account may not see' FROM sys.columns c JOIN sys.tables o ON o.object_id = c.object_id WHERE c.is_masked = 1 AND COALESCE(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'UNMASK'), 0) = 0
  UNION ALL SELECT 'the graph table ' + name FROM sys.tables WHERE is_node = 1 OR is_edge = 1
  UNION ALL SELECT 'the encrypted or sparse set column ' + c.name FROM sys.columns c JOIN sys.tables o ON o.object_id = c.object_id WHERE c.encryption_type IS NOT NULL OR c.is_column_set = 1
  UNION ALL SELECT 'the shared rule or default ' + name FROM sys.objects WHERE type IN ('R', 'D') AND parent_object_id = 0 AND is_ms_shipped = 0
) x`

export async function backupMssql(session: DbSession, database: string, sink: BackupSink, signal: AbortSignal): Promise<number> {
  const rows = async (sql: string): Promise<Row[]> => {
    signal.throwIfAborted()
    const [set] = await session.execute(sql, { maxRows: 1_000_000 })
    if (set?.truncated || set?.rows.some((r) => r.some((c) => c !== null && typeof c !== 'string'))) throw new DbError('This database has too many objects to back up here.')
    return (set?.rows ?? []) as Row[]
  }
  /** Groups rows by the table in their first column. */
  const byTable = async (sql: string): Promise<(id: string) => Row[]> => {
    const all = Map.groupBy(await rows(sql), (r) => r[0]!)
    return (id) => all.get(id) ?? []
  }
  const w = (text: string): Promise<void> => sink.write(`${text}\n`)
  const batch = (text: string): Promise<void> => w(`${text}\nGO\n`)

  // Without this right the server does not list everything, and says nothing about it.
  const [sees] = await rows("SELECT COUNT(*) FROM fn_my_permissions(NULL, 'DATABASE') WHERE permission_name = 'VIEW DEFINITION'")
  if (sees?.[0] !== '1') throw new DbError('Your account may not see everything in this database, so a backup could be incomplete and nothing was saved. Ask for the VIEW DEFINITION right on the database.')
  const [unable] = await rows(MISSING)
  if (unable) throw new DbError(`This backup would leave out ${unable[0]}, so nothing was saved. Use SQL Server's own BACKUP DATABASE for this database.`)
  const [snapshot] = await rows('SELECT snapshot_isolation_state FROM sys.databases WHERE database_id = DB_ID()')
  if (snapshot?.[0] === '1') await rows('SET TRANSACTION ISOLATION LEVEL SNAPSHOT')
  await rows('BEGIN')

  await batch(`-- Rowlight backup of ${database.replace(/\s+/g, ' ')}, ${new Date().toISOString()}
-- Restore it into an empty database.
SET LANGUAGE us_english;
SET DATEFORMAT ymd;
SET ANSI_NULLS, QUOTED_IDENTIFIER, ANSI_PADDING, ANSI_WARNINGS, ARITHABORT, CONCAT_NULL_YIELDS_NULL ON;
SET NUMERIC_ROUNDABORT OFF;`)
  for (const [name] of await rows(`SELECT name FROM sys.schemas WHERE schema_id BETWEEN 5 AND 16383 ORDER BY name`)) await batch(`CREATE SCHEMA ${q(name!)}`)
  for (const [schema, name, type, nullable] of await rows(
    `SELECT SCHEMA_NAME(c.schema_id), c.name, ${COLUMN_TYPE}, c.is_nullable FROM sys.types c JOIN sys.types t ON t.user_type_id = c.system_type_id WHERE c.is_user_defined = 1 AND c.is_table_type = 0 AND c.is_assembly_type = 0`,
  )) await w(`CREATE TYPE ${qualified(schema!, name!, 'mssql')} FROM ${type}${nullable === '1' ? '' : ' NOT NULL'};`)
  // The value that comes next, or the first one when none was given out yet.
  for (const [schema, name, type, next, step, low, high, cycle] of await rows(
    `SELECT SCHEMA_NAME(s.schema_id), s.name, TYPE_NAME(s.system_type_id) + CASE WHEN TYPE_NAME(s.system_type_id) IN ('decimal', 'numeric') THEN '(' + CAST(s.precision AS varchar(9)) + ',0)' ELSE '' END,
       CAST(CASE WHEN s.last_used_value IS NULL THEN CAST(s.current_value AS decimal(38,0)) ELSE CAST(s.last_used_value AS decimal(38,0)) + CAST(s.increment AS decimal(38,0)) END AS varchar(40)),
       CAST(s.increment AS varchar(40)), CAST(s.minimum_value AS varchar(40)), CAST(s.maximum_value AS varchar(40)), s.is_cycling FROM sys.sequences s ORDER BY 1, 2`,
  )) {
    const within = BigInt(next!) >= BigInt(low!) && BigInt(next!) <= BigInt(high!) ? next! : BigInt(step!) > 0n ? low! : high!
    await w(`CREATE SEQUENCE ${qualified(schema!, name!, 'mssql')} AS ${type} START WITH ${within} INCREMENT BY ${step} MINVALUE ${low} MAXVALUE ${high}${cycle === '1' ? ' CYCLE' : ''};`)
  }
  for (const [schema, name, target] of await rows('SELECT SCHEMA_NAME(schema_id), name, base_object_name FROM sys.synonyms ORDER BY 1, 2')) await w(`CREATE SYNONYM ${qualified(schema!, name!, 'mssql')} FOR ${target};`)

  const columnsOf = await byTable(
    `SELECT c.object_id, c.name, ${COLUMN_TYPE}, c.is_nullable, m.definition + CASE WHEN m.is_persisted = 1 THEN ' PERSISTED' + CASE WHEN c.is_nullable = 0 THEN ' NOT NULL' ELSE '' END ELSE '' END,
       CAST(i.seed_value AS varchar(40)), CAST(i.increment_value AS varchar(40)), CAST(i.last_value AS varchar(40)), CASE WHEN c.collation_name <> CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)) THEN c.collation_name END, c.is_rowguidcol, COALESCE(b.name, t.name)
     FROM sys.columns c JOIN sys.tables o ON o.object_id = c.object_id JOIN sys.types t ON t.user_type_id = c.user_type_id LEFT JOIN sys.types b ON b.user_type_id = c.system_type_id
       LEFT JOIN sys.computed_columns m ON m.object_id = c.object_id AND m.column_id = c.column_id LEFT JOIN sys.identity_columns i ON i.object_id = c.object_id AND i.column_id = c.column_id
     ORDER BY c.object_id, c.column_id`,
  )
  const indexesOf = await byTable(
    `SELECT i.object_id, i.name, i.is_primary_key, i.is_unique_constraint, i.is_unique, i.type_desc, i.filter_definition, i.is_disabled, x.is_included_column, x.is_descending_key, c.name, i.type, i.ignore_dup_key
     FROM sys.indexes i JOIN sys.index_columns x ON x.object_id = i.object_id AND x.index_id = i.index_id JOIN sys.columns c ON c.object_id = x.object_id AND c.column_id = x.column_id
     WHERE i.type > 0 AND i.is_hypothetical = 0 AND OBJECTPROPERTY(i.object_id, 'IsMSShipped') = 0 ORDER BY i.object_id, i.type, i.index_id, x.is_included_column, x.key_ordinal, x.index_column_id`,
  )
  interface Index { constraint: string | null; sql: string; disabled: string | null }
  const indexes = (id: string, on: string): Index[] => [...Map.groupBy(indexesOf(id), (r) => r[1]!)].map(([name, parts]) => {
    const [, , primary, constraint, unique, method, filter, disabled, , , , type, ignore] = parts[0]!
    const keys = parts.filter((p) => p[8] === '0').map((p) => `${q(p[10]!)}${p[9] === '1' ? ' DESC' : ''}`)
    const included = parts.filter((p) => p[8] === '1').map((p) => q(p[10]!))
    const columnstore = type === '5' || type === '6'
    const options = ignore === '1' ? ' WITH (IGNORE_DUP_KEY = ON)' : ''
    if (primary === '1' || constraint === '1') return { constraint: `CONSTRAINT ${q(name)} ${primary === '1' ? 'PRIMARY KEY' : 'UNIQUE'} ${method} (${keys.join(', ')})${options}`, sql: '', disabled: null }
    const list = type === '5' ? '' : ` (${(columnstore ? included : keys).join(', ')})${included.length && !columnstore ? ` INCLUDE (${included.join(', ')})` : ''}`
    return { constraint: null, sql: `CREATE ${unique === '1' ? 'UNIQUE ' : ''}${method} INDEX ${q(name)} ON ${on}${list}${filter ? ` WHERE ${filter}` : ''}${options};`, disabled: disabled === '1' ? `ALTER INDEX ${q(name)} ON ${on} DISABLE;` : null }
  })

  const things = await rows(
    `SELECT o.object_id, SCHEMA_NAME(o.schema_id), o.name, RTRIM(o.type), m.definition, m.uses_ansi_nulls, m.uses_quoted_identifier, m.is_schema_bound, OBJECT_NAME(o.parent_object_id), g.is_disabled
     FROM sys.objects o LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id LEFT JOIN sys.triggers g ON g.object_id = o.object_id
     WHERE o.is_ms_shipped = 0 AND o.type IN ('U', 'V', 'FN', 'IF', 'TF', 'P', 'TR') ORDER BY CASE o.type WHEN 'U' THEN 0 WHEN 'V' THEN 2 ELSE 1 END, SCHEMA_NAME(o.schema_id), o.name`,
  )
  const kinds: Record<string, ObjectKind> = { V: 'view', FN: 'function', IF: 'function', TF: 'function', P: 'procedure', TR: 'trigger' }
  const byId = new Map(things.map((t) => [t[0]!, t]))
  const needs = new Map<string, string[]>()
  for (const [from, to] of await rows('SELECT DISTINCT referencing_id, referenced_id FROM sys.sql_expression_dependencies WHERE referenced_id IS NOT NULL AND referencing_id <> referenced_id AND referencing_class = 1 AND referenced_class = 1')) needs.set(from!, [...(needs.get(from!) ?? []), to!])
  for (const [from, to] of await rows('SELECT object_id, OBJECT_ID(base_object_name) FROM sys.synonyms WHERE OBJECT_ID(base_object_name) IS NOT NULL')) needs.set(from!, [to!])

  const writeModule = async (t: Row): Promise<void> => {
    const [id, schema, name, type, definition, ansi, quoted, , table, disabled] = t
    if (!definition) throw new DbError(`The definition of ${name} is encrypted or your account may not read it, so this backup would be incomplete. Nothing was saved.`)
    if (/^\s*go\s*$/im.test(definition)) throw new DbError(`${name} has a line that only says GO, which would cut the backup file in two there. Nothing was saved.`)
    const settings = ansi === '1' && quoted === '1' ? null : (on: boolean): string => `SET ANSI_NULLS ${on || ansi === '1' ? 'ON' : 'OFF'};\nSET QUOTED_IDENTIFIER ${on || quoted === '1' ? 'ON' : 'OFF'};`
    if (settings) await batch(settings(false))
    const made = qualified(schema!, name!, 'mssql')
    await batch(editScript('mssql', schema!, { name: name!, kind: kinds[type!]! }, definition).trimEnd())
    if (settings) await batch(settings(true))
    if (type === 'V') for (const i of indexes(id!, made)) await batch(i.sql)
    if (disabled === '1') await batch(`DISABLE TRIGGER ${made} ON ${qualified(schema!, table!, 'mssql')};`)
  }

  let total = 0
  const writeTable = async (id: string, schema: string, name: string): Promise<void> => {
    const table = qualified(schema, name, 'mssql')
    const columns = columnsOf(id)
    const lines = columns.map(([, column, type, nullable, computed, seed, step, , collation, guid]) => (computed
      ? `  ${q(column!)} AS ${computed}`
      : `  ${q(column!)} ${type}${collation ? ` COLLATE ${collation}` : ''}${seed ? ` IDENTITY(${seed},${step})` : ''}${guid === '1' ? ' ROWGUIDCOL' : ''} ${nullable === '1' ? 'NULL' : 'NOT NULL'}`))
    for (const i of indexes(id, table)) if (i.constraint) lines.push(`  ${i.constraint}`)
    await batch(`CREATE TABLE ${table} (\n${lines.join(',\n')}\n);`)
    const stored = columns.filter((c) => !c[4] && c[10] !== 'timestamp')
    const identity = columns.find((c) => c[5])
    let count = 0
    if (stored.length) {
      const detail = await session.describeTable(schema, name)
      const kindOf = new Map(detail.columns.map((c) => [c.name, c.kind]))
      const head = `INSERT INTO ${table} (${stored.map((c) => q(c[1]!)).join(', ')}) VALUES\n`
      let part: string[] = []
      let size = 0
      const flush = async (): Promise<void> => {
        if (part.length) await batch(`${identity ? `SET IDENTITY_INSERT ${table} ON;\n` : ''}${head}${part.join(',\n')};${identity ? `\nSET IDENTITY_INSERT ${table} OFF;` : ''}`)
        part = []
        size = 0
      }
      await session.stream(`SELECT ${stored.map((c) => q(c[1]!)).join(', ')} FROM ${table}`, {
        columns: () => {},
        rows: async (all) => {
          for (const row of all as Row[]) {
            const text = `(${row.map((v, i) => valueSql(v, stored[i]![10]!, kindOf.get(stored[i]![1]!) ?? 'text')).join(',')})`
            part.push(text)
            size += text.length
            if (part.length === 1000 || size > MAX_INSERT) await flush()
          }
          count += all.length
          total += all.length
          sink.progress(total, name)
        },
      }, signal)
      await flush()
    }
    const last = identity?.[7]
    // In a table that never had a row, the next number is the one given here, not the one after it.
    if (last) await batch(`DBCC CHECKIDENT (${literal(table, 'text', 'mssql')}, RESEED, ${count ? last : BigInt(last) + BigInt(identity[6]!)}) WITH NO_INFOMSGS;`)
  }

  const done = new Set<string>()
  const write = async (id: string): Promise<void> => {
    if (done.has(id)) return
    done.add(id)
    const thing = byId.get(id)
    if (!thing) for (const next of needs.get(id) ?? []) await write(next) // A synonym stands for something else.
    if (!thing || thing[3] === 'P' || thing[3] === 'TR') return
    // Only these are checked when they are made. The others may name what does not exist yet.
    if (['U', 'V', 'IF'].includes(thing[3]!) || thing[7] === '1') for (const next of needs.get(id) ?? []) await write(next)
    if (thing[3] === 'U') await writeTable(id, thing[1]!, thing[2]!)
    else await writeModule(thing)
  }
  for (const [id] of things) await write(id!)

  const table = 'QUOTENAME(OBJECT_SCHEMA_NAME(parent_object_id)) + \'.\' + QUOTENAME(OBJECT_NAME(parent_object_id))'
  for (const [on, name, definition, column] of await rows(`SELECT ${table}, name, definition, COL_NAME(parent_object_id, parent_column_id) FROM sys.default_constraints WHERE is_ms_shipped = 0 ORDER BY 1, 2`)) await w(`ALTER TABLE ${on} ADD CONSTRAINT ${q(name!)} DEFAULT ${definition} FOR ${q(column!)};`)
  const rule = async (on: string, name: string, body: string, trusted: boolean, disabled: boolean): Promise<void> => {
    await w(`ALTER TABLE ${on} WITH ${trusted ? 'CHECK' : 'NOCHECK'} ADD CONSTRAINT ${q(name)} ${body};${disabled ? `\nALTER TABLE ${on} NOCHECK CONSTRAINT ${q(name)};` : ''}`)
  }
  for (const [on, name, definition, untrusted, disabled] of await rows(`SELECT ${table}, name, definition, is_not_trusted, is_disabled FROM sys.check_constraints WHERE is_ms_shipped = 0 ORDER BY 1, 2`)) await rule(on!, name!, `CHECK ${definition}`, untrusted === '0', disabled === '1')
  for (const [id, schema, name, type] of things) {
    if (type !== 'U') continue
    for (const i of indexes(id!, qualified(schema!, name!, 'mssql'))) if (i.sql) await w(i.sql + (i.disabled ? `\n${i.disabled}` : ''))
  }
  const keys = await rows(
    `SELECT f.object_id, QUOTENAME(OBJECT_SCHEMA_NAME(f.parent_object_id)) + '.' + QUOTENAME(OBJECT_NAME(f.parent_object_id)), f.name, QUOTENAME(OBJECT_SCHEMA_NAME(f.referenced_object_id)) + '.' + QUOTENAME(OBJECT_NAME(f.referenced_object_id)),
       COL_NAME(k.parent_object_id, k.parent_column_id), COL_NAME(k.referenced_object_id, k.referenced_column_id), REPLACE(f.update_referential_action_desc, '_', ' '), REPLACE(f.delete_referential_action_desc, '_', ' '), f.is_not_trusted, f.is_disabled
     FROM sys.foreign_keys f JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id ORDER BY 2, f.name, k.constraint_column_id`,
  )
  for (const parts of Map.groupBy(keys, (k) => k[0]!).values()) {
    const [, on, name, target, , , update, remove, untrusted, disabled] = parts[0]!
    await rule(on!, name!, `FOREIGN KEY (${parts.map((p) => q(p[4]!)).join(', ')}) REFERENCES ${target} (${parts.map((p) => q(p[5]!)).join(', ')}) ON UPDATE ${update} ON DELETE ${remove}`, untrusted === '0', disabled === '1')
  }
  for (const [property, value, schema, name, column] of await rows(
    `SELECT x.name, CAST(x.value AS nvarchar(4000)), SCHEMA_NAME(o.schema_id), o.name, COL_NAME(x.major_id, NULLIF(x.minor_id, 0)) FROM sys.extended_properties x JOIN sys.tables o ON o.object_id = x.major_id WHERE x.class = 1 ORDER BY 3, 4, x.minor_id`,
  )) await w(`EXEC sys.sp_addextendedproperty ${literal(property!, 'text', 'mssql')}, ${textValue(value ?? '')}, N'SCHEMA', ${literal(schema!, 'text', 'mssql')}, N'TABLE', ${literal(name!, 'text', 'mssql')}${column ? `, N'COLUMN', ${literal(column, 'text', 'mssql')}` : ''};`)
  await batch('')
  // Last, so that filling the tables does not set triggers off.
  for (const kind of ['P', 'TR']) for (const t of things) if (t[3] === kind) await writeModule(t)
  await w('-- End of backup')
  await rows('ROLLBACK')
  return total
}
