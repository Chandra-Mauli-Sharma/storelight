/** Turns what a person edits in the table designer into the statements that make it so. */
import { quoteTopic } from './kafka'
import { canRebuild, rebuildSql } from './sqliteRebuild'
import { withoutBrackets } from './checks'
import { createCql } from './cassandra'
import { COSMOS_TYPES, createCosmos } from './cosmos'
import { createDynamo } from './dynamo'
import { couchPath } from './couch'
import { createQdrant } from './qdrant'
import { FIRE_TYPES } from './firestore'
import { createElastic } from './elastic'
import { oracleWord } from './oracle'
import { literal, qualified, quoteIdent } from './sql'
import { inCapitals, isStateless, type Engine, type TableDetail } from './types'

export interface ColumnDraft {
  id: string
  /** The name in the database now, or null for a new column. */
  from: string | null
  name: string
  type: string
  nullable: boolean
  /** A SQL expression, exactly as it goes after DEFAULT. Empty for no default. */
  default: string
  primaryKey: boolean
  autoIncrement: boolean
  comment: string
  /** MySQL attributes that have to be repeated when the column changes, or they are lost. */
  keep: { charset: string; onUpdate: string; invisible: boolean }
  /** Why only the name of this column can be changed here. */
  locked?: string
}
export interface IndexDraft {
  id: string
  from: string | null
  name: string
  columns: string[]
  unique: boolean
  constraint?: boolean
}
export interface KeyDraft {
  id: string
  from: string | null
  name: string
  columns: string[]
  refSchema: string
  refTable: string
  refColumns: string[]
  onDelete: string
}
export interface CheckDraft {
  id: string
  from: string | null
  name: string
  sql: string
  fixed?: string
}
export interface TableDraft {
  name: string
  columns: ColumnDraft[]
  indexes: IndexDraft[]
  keys: KeyDraft[]
  checks?: CheckDraft[]
  /** The primary key that it has now, in the order of its columns. */
  primary?: { name: string; columns: string[] }
  /** What SQLite keeps as the text of the table, its indexes and its triggers, when the table can be made again. */
  source?: string
}

/** DuckDB only refuses to break a link, and does nothing with the rows on the other side. */
export const referenceActions = (engine: Engine): string[] => engine === 'duckdb' ? ['NO ACTION'] : engine === 'spanner' ? ['NO ACTION', 'CASCADE'] : engine === 'redshift' || engine === 'databricks' ? ['NO ACTION'] : engine === 'hana' ? ['NO ACTION', 'CASCADE', 'SET NULL', 'SET DEFAULT'] : ['NO ACTION', ...(engine === 'mssql' || engine === 'oracle' ? [] : ['RESTRICT']), 'CASCADE', 'SET NULL']
export const COMMON_TYPES: Record<Engine, string[]> = {
  mysql: ['int', 'bigint', 'bigint unsigned', 'tinyint(1)', 'decimal(10,2)', 'double', 'varchar(255)', 'char(36)', 'text', 'longtext', 'date', 'datetime', 'timestamp', 'json', 'blob', "enum('a','b')"],
  postgres: ['integer', 'bigint', 'smallint', 'boolean', 'numeric(10,2)', 'double precision', 'text', 'varchar(255)', 'uuid', 'date', 'timestamp', 'timestamptz', 'jsonb', 'bytea', 'text[]'],
  mssql: ['int', 'bigint', 'smallint', 'tinyint', 'bit', 'decimal(10,2)', 'money', 'float', 'nvarchar(255)', 'nvarchar(max)', 'varchar(255)', 'uniqueidentifier', 'date', 'datetime2', 'datetimeoffset', 'varbinary(max)', 'rowversion'],
  sqlite: ['integer', 'text', 'real', 'numeric', 'blob', 'boolean', 'date', 'datetime', 'json'],
  duckdb: ['integer', 'bigint', 'hugeint', 'smallint', 'boolean', 'decimal(10,2)', 'double', 'varchar', 'uuid', 'date', 'time', 'timestamp', 'timestamptz', 'json', 'blob', 'varchar[]', 'struct(a integer, b varchar)', 'map(varchar, integer)', "enum('a', 'b')"],
  oracle: ['number', 'number(10)', 'number(19)', 'number(10,2)', 'varchar2(255 char)', 'nvarchar2(255)', 'char(1)', 'clob', 'date', 'timestamp(6)', 'timestamp(6) with time zone', 'interval day to second', 'binary_double', 'raw(16)', 'blob', 'json', 'boolean', 'xmltype'],
  db2: ['INTEGER', 'BIGINT', 'SMALLINT', 'DECIMAL(10,2)', 'DECFLOAT(34)', 'DOUBLE', 'BOOLEAN', 'VARCHAR(255)', 'VARCHAR(100 CODEUNITS32)', 'CHAR(10)', 'CLOB(1M)', 'DATE', 'TIME', 'TIMESTAMP', 'VARBINARY(16)', 'BLOB(1M)', 'XML'],
  hana: ['INTEGER', 'BIGINT', 'SMALLINT', 'DECIMAL(10,2)', 'DOUBLE', 'BOOLEAN', 'NVARCHAR(255)', 'NVARCHAR(5000)', 'NCLOB', 'DATE', 'TIME', 'SECONDDATE', 'TIMESTAMP', 'VARBINARY(16)', 'BLOB', 'ST_GEOMETRY(4326)', 'ST_POINT(4326)'],
  neo4j: ['string', 'integer', 'float', 'boolean', 'date', 'local datetime', 'zoned datetime', 'duration', 'point', 'list<string>'],
  kafka: ['text', 'number', 'boolean', 'json'],
  qdrant: ['string', 'integer', 'float', 'boolean', 'date', 'array', 'object', 'vector(768)'],
  couch: ['string', 'number', 'boolean', 'date', 'array', 'object'],
  firestore: FIRE_TYPES,
  influx: ['float', 'integer', 'boolean', 'string', 'tag', 'time'],
  trino: ['bigint', 'integer', 'varchar', 'varchar(255)', 'boolean', 'decimal(12,2)', 'double', 'real', 'date', 'timestamp(3)', 'timestamp(3) with time zone', 'time(3)', 'uuid', 'varbinary', 'json', 'array(varchar)', 'map(varchar, varchar)', 'row(name varchar, amount decimal(12,2))'],
  bigquery: ['INT64', 'STRING', 'NUMERIC', 'BIGNUMERIC', 'FLOAT64', 'BOOL', 'DATE', 'DATETIME', 'TIME', 'TIMESTAMP', 'BYTES', 'JSON', 'ARRAY<STRING>', 'STRUCT<name STRING, amount NUMERIC>', 'GEOGRAPHY', 'INTERVAL', 'RANGE<DATE>'],
  spanner: ['INT64', 'STRING(MAX)', 'STRING(255)', 'NUMERIC', 'FLOAT64', 'BOOL', 'DATE', 'TIMESTAMP', 'BYTES(MAX)', 'JSON', 'UUID', 'ARRAY<STRING(MAX)>', 'ARRAY<INT64>', 'FLOAT32', 'ARRAY<FLOAT32>(vector_length=>768)'],
  snowflake: ['NUMBER(38,0)', 'NUMBER(12,2)', 'VARCHAR', 'VARCHAR(255)', 'BOOLEAN', 'FLOAT', 'DATE', 'TIME', 'TIMESTAMP_NTZ', 'TIMESTAMP_TZ', 'TIMESTAMP_LTZ', 'VARIANT', 'OBJECT', 'ARRAY', 'BINARY', 'GEOGRAPHY', 'GEOMETRY', 'VECTOR(FLOAT, 256)'],
  databricks: ['bigint', 'int', 'string', 'decimal(12,2)', 'double', 'boolean', 'date', 'timestamp', 'timestamp_ntz', 'binary', 'varchar(255)', 'variant', 'array<string>', 'map<string,string>', 'struct<name:string,amount:decimal(12,2)>'],
  redshift: ['integer', 'bigint', 'smallint', 'numeric(12,2)', 'double precision', 'real', 'boolean', 'varchar(255)', 'varchar(max)', 'char(1)', 'date', 'timestamp', 'timestamptz', 'time', 'super', 'varbyte', 'geometry', 'geography'],
  mongodb: [],
  redis: [],
  cosmos: COSMOS_TYPES,
  dynamo: ['string', 'number', 'binary'],
  cassandra: ['uuid', 'timeuuid', 'text', 'int', 'bigint', 'smallint', 'boolean', 'decimal', 'double', 'float', 'varint', 'timestamp', 'date', 'time', 'duration', 'inet', 'blob', 'counter', 'list<text>', 'set<text>', 'map<text, text>', 'frozen<tuple<int, text>>', 'vector<float, 3>'],
  elastic: ['keyword', 'text', 'text, keyword', 'long', 'integer', 'double', 'scaled_float', 'boolean', 'date', 'date_nanos', 'ip', 'object', 'nested', 'geo_point', 'flattened', 'wildcard', 'completion'],
  clickhouse: ['UInt64', 'Int64', 'Int32', 'UInt8', 'Float64', 'Decimal(18, 2)', 'String', 'LowCardinality(String)', 'Bool', 'UUID', 'Date', 'Date32', 'DateTime', 'DateTime64(3)', 'Array(String)', 'Map(String, String)', 'JSON', "Enum8('a' = 1, 'b' = 2)", 'IPv4'],
}

let next = 0
export const draftId = (): string => `draft-${++next}`
export const newColumn = (engine: Engine): ColumnDraft => ({
  id: draftId(), from: null, name: '', type: engine === 'clickhouse' ? 'String' : engine === 'bigquery' ? 'STRING' : engine === 'spanner' ? 'STRING(MAX)' : engine === 'snowflake' ? 'VARCHAR' : engine === 'mysql' ? 'varchar(255)' : engine === 'mssql' ? 'nvarchar(255)' : engine === 'duckdb' || engine === 'trino' ? 'varchar' : engine === 'dynamo' || engine === 'cosmos' || engine === 'influx' || engine === 'couch' || engine === 'qdrant' || engine === 'neo4j' || engine === 'firestore' ? 'string' : engine === 'kafka' ? 'text' : engine === 'oracle' ? 'varchar2(255 char)' : engine === 'redshift' ? 'varchar(255)' : engine === 'databricks' ? 'string' : engine === 'db2' ? 'VARCHAR(255)' : engine === 'hana' ? 'NVARCHAR(255)' : 'text', nullable: engine !== 'clickhouse', default: '', primaryKey: false, autoIncrement: false, comment: '',
  keep: { charset: '', onUpdate: '', invisible: false },
})
export const blankTable = (engine: Engine): TableDraft => ({
  name: '', indexes: [], keys: [],
  columns: [
    { ...newColumn(engine), name: 'id', type: { mysql: 'bigint unsigned', postgres: 'bigint', sqlite: 'integer', mssql: 'bigint', mongodb: 'objectId', redis: 'text', clickhouse: 'UInt64', duckdb: 'bigint', elastic: '_id', cassandra: 'uuid', dynamo: 'string', cosmos: 'string', oracle: 'number(19)', bigquery: 'INT64', spanner: 'INT64', redshift: 'bigint', databricks: 'bigint', hana: 'BIGINT', db2: 'BIGINT', snowflake: 'NUMBER(38,0)', trino: 'bigint', influx: 'tag', couch: 'string', qdrant: 'integer', kafka: 'text', neo4j: 'string', firestore: 'string' }[engine], nullable: false, primaryKey: engine !== 'bigquery' && engine !== 'trino', autoIncrement: engine !== 'clickhouse' && engine !== 'bigquery' && engine !== 'trino' },
    newColumn(engine),
  ],
})

/** Splits at spaces, but never inside quotes or brackets. */
function words(text: string): string[] {
  const out: string[] = []
  let word = ''
  let depth = 0
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote) {
      word += ch
      if (ch === '\\' && quote === "'") word += text[++i] ?? ''
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '`' || ch === '"') quote = ch
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (/\s/.test(ch) && depth === 0) {
      if (word) out.push(word)
      word = ''
    } else word += ch
  }
  if (word) out.push(word)
  return out
}

const ENDS_TYPE = /^(?:CHARACTER|COLLATE|GENERATED|AS|NOT|NULL|DEFAULT|ON|AUTO_INCREMENT|COMMENT|CHECK|INVISIBLE|SRID|COLUMN_FORMAT|STORAGE|COMPRESSED|REF_SYSTEM_ID|WITHOUT|\/\*!.*)$/i

/** Reads one column line of SHOW CREATE TABLE, which is the only complete description MySQL gives. */
export function parseMysqlColumn(definition: string): Omit<ColumnDraft, 'id' | 'from' | 'name' | 'primaryKey'> {
  const list = words(definition.replace(/\/\*!\d+\s+(INVISIBLE|SRID \d+)\s*\*\//g, '$1'))
  const out = { type: '', nullable: true, default: '', autoIncrement: false, comment: '', keep: { charset: '', onUpdate: '', invisible: false } }
  let i = 0
  const type: string[] = []
  while (i < list.length && !ENDS_TYPE.test(list[i]!)) type.push(list[i++]!)
  out.type = type.join(' ')
  let locked: string | undefined
  while (i < list.length) {
    const word = list[i]!.toUpperCase()
    if (word === 'CHARACTER' && list[i + 1]?.toUpperCase() === 'SET') {
      out.keep.charset += ` CHARACTER SET ${list[i + 2]}`
      i += 3
    } else if (word === 'COLLATE') {
      out.keep.charset += ` COLLATE ${list[i + 1]}`
      i += 2
    } else if (word === 'NOT' && list[i + 1]?.toUpperCase() === 'NULL') {
      out.nullable = false
      i += 2
    } else if (word === 'NULL') i++
    else if (word === 'DEFAULT') {
      out.default = list[i + 1] ?? ''
      i += 2
    } else if (word === 'ON' && list[i + 1]?.toUpperCase() === 'UPDATE') {
      out.keep.onUpdate = list[i + 2] ?? ''
      i += 3
    } else if (word === 'AUTO_INCREMENT') {
      out.autoIncrement = true
      i++
    } else if (word === 'INVISIBLE') {
      out.keep.invisible = true
      i++
    } else if (word === 'COMMENT') {
      const text = list[i + 1] ?? "''"
      out.comment = text.slice(1, -1).replace(/''|\\(.)/g, (_all, escaped: string | undefined) => (escaped === undefined ? "'" : ({ n: '\n', r: '\r', t: '\t', 0: '\0' }[escaped] ?? escaped)))
      i += 2
    } else {
      locked = word === 'GENERATED' || word === 'AS' ? 'It is computed from other columns.' : `It uses ${word}, which this designer would lose.`
      break
    }
  }
  // MySQL writes DEFAULT NULL out for every column that may be empty.
  if (out.default.toUpperCase() === 'NULL') out.default = ''
  return locked ? { ...out, locked } : out
}

export function draftFrom(detail: TableDetail, engine: Engine, createSql: string): TableDraft {
  const lines = new Map<string, string>()
  if (engine === 'mysql') {
    for (const line of createSql.split('\n')) {
      const found = /^\s+`((?:[^`]|``)+)` (.*?),?$/.exec(line)
      if (found) lines.set(found[1]!.replaceAll('``', '`'), found[2]!)
    }
  }
  const rebuilds = engine === 'sqlite' && detail.kind === 'table' && canRebuild(createSql)
  const primary = detail.indexes.find((i) => i.primary)
  const inKey = primary?.columns ?? detail.columns.filter((c) => c.primaryKey).map((c) => c.name)
  return {
    name: detail.name,
    ...(inKey.length ? { primary: { name: primary?.name ?? '', columns: inKey } } : {}),
    ...(rebuilds ? { source: createSql } : {}),
    columns: detail.columns.map((c): ColumnDraft => {
      const base = { id: draftId(), from: c.name, name: c.name, primaryKey: c.primaryKey }
      if (engine === 'mysql') {
        const line = lines.get(c.name)
        if (line) return { ...base, ...parseMysqlColumn(line) }
        return { ...newColumn(engine), ...base, type: c.type, nullable: c.nullable, locked: 'Its definition could not be read.' }
      }
      const column: ColumnDraft = {
        ...newColumn(engine), ...base, type: c.type, nullable: c.nullable, default: c.default ?? '', autoIncrement: c.autoIncrement, comment: c.comment,
      }
      if (engine === 'clickhouse') Object.assign(column, { type: withoutNull(c.type) })
      if (engine === 'sqlite' && !rebuilds) return { ...column, locked: 'SQLite cannot change a column once the table exists.' }
      return c.generated ? { ...column, locked: 'Its value is generated by the server.' } : column
    }),
    // ClickHouse has indexes of its own kinds, which are left alone here, and those shown for BigQuery and Snowflake are how the rows are sorted.
    indexes: detail.indexes.filter((i) => !i.primary && engine !== 'clickhouse' && !isStateless(engine)).map((i) => ({ id: draftId(), from: i.name, name: i.name, columns: i.columns, unique: i.unique, ...(i.constraint ? { constraint: true } : {}) })),
    keys: detail.foreignKeys.map((k) => ({
      id: draftId(), from: k.name, name: k.name, columns: k.columns, refSchema: k.refSchema, refTable: k.refTable, refColumns: k.refColumns, onDelete: k.onDelete,
    })),
    ...(detail.checks ? { checks: detail.checks.map((c) => ({ id: draftId(), from: c.name, name: c.name, sql: c.sql, ...(c.fixed ? { fixed: c.fixed } : {}) })) } : {}),
  }
}

function mysqlColumn(c: ColumnDraft): string {
  let sql = `${c.type.trim()}${c.keep.charset}${c.nullable && !c.primaryKey ? ' NULL' : ' NOT NULL'}`
  if (c.default.trim()) sql += ` DEFAULT ${c.default.trim()}`
  if (c.keep.onUpdate) sql += ` ON UPDATE ${c.keep.onUpdate}`
  if (c.autoIncrement) sql += ' AUTO_INCREMENT'
  if (c.keep.invisible) sql += ' INVISIBLE'
  if (c.comment) sql += ` COMMENT ${commentText(c.comment)}`
  return sql
}
/** COMMENT takes only a plain string, so a backslash is doubled as the default server mode expects. */
const commentText = (text: string): string => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`

function postgresColumn(c: ColumnDraft): string {
  let sql = c.type.trim()
  if (c.autoIncrement) sql += ' GENERATED BY DEFAULT AS IDENTITY'
  else if (c.default.trim()) sql += ` DEFAULT ${c.default.trim()}`
  return c.nullable && !c.primaryKey ? sql : `${sql} NOT NULL`
}

/** Whether a value can be missing is a part of the type in ClickHouse. */
const withoutNull = (type: string): string => type.replace(/^(LowCardinality\()?Nullable\((.*)\)(\))?$/s, (_all, outer = '', inner: string, end = '') => (outer ? `${outer}${inner}${end}` : `${inner}${end}`))
function clickhouseType(c: ColumnDraft): string {
  const type = c.type.trim()
  if (!c.nullable || c.primaryKey || /Nullable\(/.test(type)) return type
  const low = /^LowCardinality\((.*)\)$/s.exec(type)
  return low ? `LowCardinality(Nullable(${low[1]}))` : `Nullable(${type})`
}
function clickhouseColumn(c: ColumnDraft): string {
  return `${clickhouseType(c)}${c.default.trim() ? ` DEFAULT ${c.default.trim()}` : ''}${c.comment ? ` COMMENT ${literal(c.comment, 'text', 'clickhouse')}` : ''}`
}

function bigqueryColumn(c: ColumnDraft): string {
  return `${c.type.trim()}${c.default.trim() ? ` DEFAULT ${c.default.trim()}` : ''}${c.nullable ? '' : ' NOT NULL'}${c.comment ? ` OPTIONS (description = ${literal(c.comment, 'text', 'bigquery')})` : ''}`
}

/** It has no IDENTITY for a column that is added later, and no comment here. */
function redshiftColumn(c: ColumnDraft): string {
  const value = c.default.trim()
  return `${c.type.trim()}${c.autoIncrement ? ' GENERATED BY DEFAULT AS IDENTITY(1,1)' : value ? ` DEFAULT ${value}` : ''}${c.nullable && !c.primaryKey ? '' : ' NOT NULL'}`
}

function hanaColumn(c: ColumnDraft): string {
  const value = c.autoIncrement ? ' GENERATED BY DEFAULT AS IDENTITY' : c.default.trim() ? ` DEFAULT ${c.default.trim()}` : ''
  return `${c.type.trim().replace(/^(ST_\w+)\(0\)$/i, '$1')}${value}${c.nullable && !c.primaryKey ? '' : ' NOT NULL'}`
}

function databricksColumn(c: ColumnDraft): string {
  const value = c.autoIncrement ? ' GENERATED BY DEFAULT AS IDENTITY' : c.default.trim() ? ` DEFAULT ${c.default.trim()}` : ''
  return `${c.type.trim()}${value}${c.nullable && !c.primaryKey ? '' : ' NOT NULL'}${c.comment ? ` COMMENT ${literal(c.comment, 'text', 'databricks')}` : ''}`
}
/** Defaults are something that a table has to be told it may have. */
const DELTA_DEFAULTS = "TBLPROPERTIES ('delta.feature.allowColumnDefaults' = 'supported')"

/** Numbers in a row would all go to the same server, so Spanner gives them out in an order without a pattern. */
function spannerColumn(c: ColumnDraft): string {
  const value = c.default.trim()
  return `${c.type.trim()}${c.nullable ? '' : ' NOT NULL'}${c.autoIncrement ? ' GENERATED BY DEFAULT AS IDENTITY (BIT_REVERSED_POSITIVE)' : value ? ` DEFAULT (${withoutBrackets(value, 'spanner')})` : ''}`
}

function snowflakeColumn(c: ColumnDraft): string {
  const value = c.autoIncrement ? ' AUTOINCREMENT START 1 INCREMENT 1' : c.default.trim() ? ` DEFAULT ${c.default.trim()}` : ''
  return `${c.type.trim()}${value}${c.nullable ? '' : ' NOT NULL'}${c.comment ? ` COMMENT ${literal(c.comment, 'text', 'snowflake')}` : ''}`
}

function trinoColumn(c: ColumnDraft): string {
  return `${c.type.trim()}${c.default.trim() ? ` DEFAULT ${c.default.trim()}` : ''}${c.nullable ? '' : ' NOT NULL'}${c.comment ? ` COMMENT ${literal(c.comment, 'text', 'trino')}` : ''}`
}

function mssqlColumn(c: ColumnDraft): string {
  const value = c.autoIncrement ? ' IDENTITY(1,1)' : c.default.trim() ? ` DEFAULT ${c.default.trim()}` : ''
  return `${c.type.trim()}${value}${c.nullable && !c.primaryKey ? ' NULL' : ' NOT NULL'}`
}

function oracleColumn(c: ColumnDraft): string {
  // Rows can still bring a number of their own, as they can on the other servers.
  const value = c.autoIncrement ? ' GENERATED BY DEFAULT ON NULL AS IDENTITY' : c.default.trim() ? ` DEFAULT ${c.default.trim()}` : ''
  return `${c.type.trim()}${value}${c.nullable && !c.primaryKey ? '' : ' NOT NULL'}`
}
/** New names in the form that needs no quotes later. Names that are there already stay as they are. */
function oracleNames(draft: TableDraft, before?: TableDraft): TableDraft {
  const name = before && draft.name.trim() === before.name ? before.name : oracleWord(draft.name.trim())
  const names = new Map(draft.columns.map((c) => [c.name.trim(), c.from === c.name.trim() ? c.from : oracleWord(c.name.trim())]))
  const all = (list: string[]): string[] => list.map((n) => names.get(n) ?? n)
  const own = <T extends IndexDraft | KeyDraft>(x: T): T => (x.from ? x : { ...x, name: oracleWord(x.name.trim()), columns: all(x.columns) })
  return {
    name, columns: draft.columns.map((c) => ({ ...c, name: names.get(c.name.trim())! })), indexes: draft.indexes.map(own),
    ...(draft.checks ? { checks: draft.checks.map((c) => (c.from === null ? { ...c, name: oracleWord(c.name.trim()) } : c)) } : {}),
    keys: draft.keys.map((k) => { const key = own(k); return !k.from && k.refTable === draft.name.trim() ? { ...key, refTable: name, refColumns: all(k.refColumns) } : key }),
  }
}
const oracleIndex = (schema: string, table: string, i: IndexDraft): string =>
  `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${qualified(schema, i.name.trim() || `${table}_${i.columns.join('_')}`.slice(0, 120), 'oracle')} ON ${qualified(schema, table, 'oracle')} (${list(i.columns, 'oracle')})`

/** SQL Server keeps a comment as a property with this name. */
function mssqlComment(schema: string, table: string, column: string, text: string, had: boolean): string {
  const place = [['SCHEMA', schema], ['TABLE', table], ['COLUMN', column]].map(([kind, name]) => `N'${kind}', ${literal(name!, 'text', 'mssql')}`).join(', ')
  const value = text ? `, ${literal(text, 'text', 'mssql', true)}` : ''
  return `EXEC sys.${text ? (had ? 'sp_updateextendedproperty' : 'sp_addextendedproperty') : 'sp_dropextendedproperty'} N'MS_Description'${value}, ${place}`
}

/** A default is a constraint of its own, whose name is usually made up by the server. */
function dropDefault(table: string, column: string): string {
  const id = `OBJECT_ID(${literal(table, 'text', 'mssql')})`
  return `DECLARE @sql nvarchar(max) = (SELECT N'ALTER TABLE ' + ${literal(table, 'text', 'mssql')} + N' DROP CONSTRAINT ' + QUOTENAME(name)
  FROM sys.default_constraints WHERE parent_object_id = ${id} AND COL_NAME(parent_object_id, parent_column_id) = ${literal(column, 'text', 'mssql')});
EXEC (@sql)`
}

export const renameSql = (name: string, next: string, column = false): string => `EXEC sys.sp_rename ${literal(name, 'text', 'mssql')}, ${literal(next, 'text', 'mssql')}${column ? `, N'COLUMN'` : ''}`

/** DuckDB numbers rows with a sequence, which has to be made first. */
const sequenceName = (table: string, column: string): string => `${table}_${column}_seq`
const sequenceSql = (schema: string, table: string, c: ColumnDraft): string => `CREATE SEQUENCE IF NOT EXISTS ${qualified(schema, sequenceName(table, c.name.trim()), 'duckdb')}`
function duckdbColumn(schema: string, table: string, c: ColumnDraft): string {
  const value = c.autoIncrement ? `nextval(${literal(qualified(schema, sequenceName(table, c.name.trim()), 'duckdb'), 'text', 'duckdb')})` : c.default.trim()
  return `${c.type.trim()}${value ? ` DEFAULT ${value}` : ''}${c.nullable && !c.primaryKey ? '' : ' NOT NULL'}`
}

/** Anything but a plain value has to be in brackets. */
const sqliteDefault = (value: string): string => (/^(?:'(?:[^']|'')*'|[+-]?[\d.]+(?:e[+-]?\d+)?|x'[0-9a-f]*'|null|true|false|current_(?:time|date|timestamp)|\(.*\))$/is.test(value) ? value : `(${value})`)
/** `alone` is the one column of the primary key, which SQLite can number by itself. */
function sqliteColumn(c: ColumnDraft, alone = false): string {
  if (alone && c.autoIncrement) return 'integer PRIMARY KEY AUTOINCREMENT'
  return `${c.type.trim()}${c.nullable && !c.primaryKey ? '' : ' NOT NULL'}${c.default.trim() ? ` DEFAULT ${sqliteDefault(c.default.trim())}` : ''}`
}

const list = (names: string[], engine: Engine): string => names.map((n) => quoteIdent(n, engine)).join(', ')

function keySql(k: KeyDraft, engine: Engine): string {
  const name = k.name.trim() ? `CONSTRAINT ${quoteIdent(k.name.trim(), engine)} ` : ''
  return `${name}FOREIGN KEY (${list(k.columns, engine)}) REFERENCES ${engine === 'sqlite' ? quoteIdent(k.refTable, engine) : qualified(k.refSchema, k.refTable, engine)} (${list(k.refColumns, engine)})${k.onDelete && k.onDelete !== 'NO ACTION' ? ` ON DELETE ${k.onDelete}` : ''}`
}

const checkSql = (c: CheckDraft, engine: Engine): string => `${c.name.trim() ? `CONSTRAINT ${quoteIdent(c.name.trim(), engine)} ` : ''}CHECK (${withoutBrackets(c.sql, engine)})`
/** What is empty was only started. */
const written = (checks: CheckDraft[] | undefined): CheckDraft[] => (checks ?? []).filter((c) => c.sql.trim())

/** Adds one foreign key to a table that exists. Not for SQLite and DuckDB, which take keys only with a new table. */
export const addKeySql = (schema: string, table: string, key: KeyDraft, engine: Engine): string => `ALTER TABLE ${qualified(schema, table, engine)} ADD ${keySql(key, engine)}`

/** What is missing or contradictory, in words, or null when the draft can be saved. */
export function draftProblem(draft: TableDraft): string | null {
  if (!draft.name.trim()) return 'Give the table a name.'
  const columns = draft.columns.filter((c) => c.name.trim() || c.from)
  if (!columns.length) return 'Add at least one column.'
  const names = columns.map((c) => c.name.trim().toLowerCase())
  if (names.some((n) => !n)) return 'Every column needs a name.'
  const twice = names.find((n, i) => names.indexOf(n) !== i)
  if (twice) return `Two columns are named ${twice}.`
  if (columns.some((c) => !c.type.trim())) return 'Every column needs a type.'
  if (draft.indexes.some((i) => !i.columns.length)) return 'Choose at least one column for each index.'
  if (draft.checks?.some((c) => !c.sql.trim() && (c.name.trim() || c.from !== null))) return 'Write the condition of each rule, or remove it.'
  if (draft.keys.some((k) => !k.columns.length || !k.refTable || k.columns.length !== k.refColumns.length || k.refColumns.some((c) => !c))) return 'Choose both sides of each foreign key.'
  return null
}

export function createTableSql(schema: string, given: TableDraft, engine: Engine): string[] {
  const draft = inCapitals(engine) ? oracleNames(given) : given
  // A collection has no columns of its own.
  if (engine === 'mongodb') return [`db.createCollection(${JSON.stringify(draft.name.trim())})`]
  if (engine === 'elastic') return [createElastic(draft.name.trim(), draft.columns.flatMap((c) => (c.name.trim() ? [{ name: c.name.trim(), type: c.type }] : [])))]
  if (engine === 'couch') return [`PUT ${couchPath(draft.name.trim())}`]
  if (engine === 'kafka') return [`CREATE TOPIC ${quoteTopic(draft.name.trim())}`]
  if (engine === 'qdrant') return [createQdrant(draft.name.trim(), draft.columns.map((c) => ({ name: c.name.trim(), type: c.type })))]
  // A measurement is made by its first point, a label by its first node, and a collection of Firestore by its first document.
  if (engine === 'influx' || engine === 'neo4j' || engine === 'firestore') return []
  if (engine === 'redis') throw new Error('Redis has no tables. Add a key instead.')
  if (engine === 'cassandra') return [createCql(schema, draft.name.trim(), draft.columns.flatMap((c) => (c.name.trim() ? [{ name: c.name.trim(), type: c.type, primaryKey: c.primaryKey }] : [])))]
  // Each item brings its own fields. What tells them apart also says where they are kept.
  if (engine === 'cosmos') return [createCosmos({ name: draft.name.trim(), paths: draft.columns.filter((c) => c.primaryKey).slice(0, 3).map((c) => `/${c.name.trim()}`) })]
  if (engine === 'dynamo') return [createDynamo(draft.name.trim(), draft.columns.filter((c) => c.primaryKey).map((c) => ({ name: c.name.trim(), type: c.type })))]
  const table = qualified(schema, draft.name.trim(), engine)
  const columns = draft.columns.filter((c) => c.name.trim())
  const primary = columns.filter((c) => c.primaryKey).map((c) => c.name.trim())
  const numbered = engine === 'sqlite' && primary.length === 1 && columns.some((c) => c.primaryKey && c.autoIncrement)
  const lines = columns.map((c) => `  ${quoteIdent(c.name.trim(), engine)} ${{ mysql: mysqlColumn, postgres: postgresColumn, mssql: mssqlColumn, oracle: oracleColumn, clickhouse: clickhouseColumn, bigquery: bigqueryColumn, spanner: spannerColumn, redshift: redshiftColumn, databricks: databricksColumn, hana: hanaColumn, db2: hanaColumn, snowflake: snowflakeColumn, trino: trinoColumn, duckdb: () => duckdbColumn(schema, draft.name.trim(), c), sqlite: () => sqliteColumn(c, numbered && c.primaryKey) }[engine](c)}`)
  // Rows are stored in this order, which is what makes a search by it fast.
  if (engine === 'clickhouse') return [`CREATE TABLE ${table} (\n${lines.join(',\n')}\n)\nENGINE = MergeTree\nORDER BY ${primary.length > 1 ? `(${list(primary, engine)})` : primary.length ? list(primary, engine) : 'tuple()'}`]
  if (engine === 'trino') return [`CREATE TABLE ${table} (\n${lines.join(',\n')}\n)`]
  if (engine === 'bigquery') {
    if (primary.length) lines.push(`  PRIMARY KEY (${list(primary, engine)}) NOT ENFORCED`)
    return [`CREATE TABLE ${table} (\n${lines.join(',\n')}\n)`]
  }
  if (primary.length && !numbered && engine !== 'spanner') lines.push(`  PRIMARY KEY (${list(primary, engine)})`)
  if (engine === 'mysql') for (const i of draft.indexes) lines.push(`  ${i.unique ? 'UNIQUE ' : ''}INDEX ${i.name.trim() ? `${quoteIdent(i.name.trim(), engine)} ` : ''}(${list(i.columns, engine)})`)
  for (const k of draft.keys) lines.push(`  ${keySql(k, engine)}`)
  if (engine !== 'snowflake' && engine !== 'redshift' && engine !== 'databricks') for (const c of written(draft.checks)) lines.push(`  ${checkSql(c, engine)}`)
  const out = [...(engine === 'duckdb' ? columns.filter((c) => c.autoIncrement).map((c) => sequenceSql(schema, draft.name.trim(), c)) : []), `CREATE ${engine === 'hana' ? 'COLUMN ' : ''}TABLE ${table} (\n${lines.join(',\n')}\n)${engine === 'spanner' ? ` PRIMARY KEY (${list(primary, engine)})` : engine === 'databricks' && columns.some((c) => c.default.trim() && !c.autoIncrement) ? `\n${DELTA_DEFAULTS}` : ''}`]
  if (engine === 'spanner') for (const i of draft.indexes) out.push(spannerIndex(draft.name.trim(), i))
  if (engine === 'sqlite') for (const i of draft.indexes) out.push(sqliteIndex(schema, draft.name.trim(), i))
  if (engine === 'mssql') {
    for (const i of draft.indexes) out.push(mssqlIndex(table, draft.name.trim(), i))
    for (const c of columns) if (c.comment) out.push(mssqlComment(schema, draft.name.trim(), c.name.trim(), c.comment, false))
  }
  if (engine === 'redshift') for (const c of columns) if (c.comment) out.push(`COMMENT ON COLUMN ${table}.${quoteIdent(c.name.trim(), engine)} IS ${literal(c.comment, 'text', engine)}`)
  if (engine === 'postgres' || engine === 'duckdb' || engine === 'oracle' || engine === 'hana' || engine === 'db2') {
    for (const i of draft.indexes) out.push(engine === 'oracle' || engine === 'hana' || engine === 'db2' ? oracleIndex(schema, draft.name.trim(), i) : engine === 'duckdb' ? duckdbIndex(schema, draft.name.trim(), i) : postgresIndex(table, i))
    for (const c of columns) if (c.comment) out.push(`COMMENT ON COLUMN ${table}.${quoteIdent(c.name.trim(), engine)} IS ${literal(c.comment, 'text', engine)}`)
  }
  return out
}

/** An index lies in the schema of its table. */
const spannerIndex = (table: string, i: IndexDraft): string => {
  const dot = table.lastIndexOf('.') + 1
  return `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${quoteIdent(i.name.trim() || `${table}_${i.columns.join('_')}`.slice(0, 128), 'spanner').replace(/^/, i.name.trim() && dot ? `${quoteIdent(table.slice(0, dot - 1), 'spanner')}.` : '')} ON ${quoteIdent(table, 'spanner')} (${list(i.columns, 'spanner')})`
}

const postgresIndex = (table: string, i: IndexDraft): string =>
  `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${i.name.trim() ? `${quoteIdent(i.name.trim(), 'postgres')} ` : ''}ON ${table} (${list(i.columns, 'postgres')})`

const duckdbIndex = (schema: string, table: string, i: IndexDraft): string =>
  `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${quoteIdent(i.name.trim() || `${table}_${i.columns.join('_')}`, 'duckdb')} ON ${qualified(schema, table, 'duckdb')} (${list(i.columns, 'duckdb')})`

const mssqlIndex = (table: string, name: string, i: IndexDraft): string =>
  `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${quoteIdent(i.name.trim() || `${name}_${i.columns.join('_')}`.slice(0, 128), 'mssql')} ON ${table} (${list(i.columns, 'mssql')})`

/** SQLite wants a name for the index, and its schema on the index instead of the table. */
const sqliteIndex = (schema: string, table: string, i: IndexDraft): string =>
  `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${qualified(schema, i.name.trim() || `${table}_${i.columns.join('_')}`, 'sqlite')} ON ${quoteIdent(table, 'sqlite')} (${list(i.columns, 'sqlite')})`

const same = (a: ColumnDraft, b: ColumnDraft): boolean =>
  a.type.trim() === b.type.trim() && a.nullable === b.nullable && a.default.trim() === b.default.trim() && a.comment === b.comment && a.autoIncrement === b.autoIncrement

/** Whether the primary key of a table that exists can be changed. DuckDB can only give one to a table that has none. */
export const canChangePrimary = (engine: Engine, before: TableDraft): boolean =>
  ['mysql', 'postgres', 'mssql', 'oracle', 'snowflake', 'bigquery', 'redshift', 'databricks', 'hana', 'db2'].includes(engine) || (engine === 'duckdb' && !before.primary) || (engine === 'sqlite' && before.source !== undefined)

/** The columns of the primary key that `after` asks for, by their new names, or null when it stays. Columns that were in it keep their order, and new ones come last. */
export function newPrimary(before: TableDraft, after: TableDraft): string[] | null {
  const had = before.primary?.columns ?? before.columns.filter((c) => c.primaryKey).map((c) => c.from!)
  const wanted = after.columns.filter((c) => c.primaryKey && c.name.trim())
  if (had.length === wanted.length && wanted.every((c) => c.from !== null && had.includes(c.from))) return null
  const place = (c: ColumnDraft): number => { const at = c.from === null ? -1 : had.indexOf(c.from); return at < 0 ? had.length : at }
  return wanted.map((c, i) => ({ c, i })).sort((a, b) => place(a.c) - place(b.c) || a.i - b.i).map(({ c }) => c.name.trim())
}

/** The statements that turn `before` into `after`. Indexes and keys are added or dropped, never altered. */
export function alterTableSql(schema: string, before: TableDraft, given: TableDraft, engine: Engine): string[] {
  const after = inCapitals(engine) ? oracleNames(given, before) : given
  const table = qualified(schema, before.name, engine)
  const q = (name: string): string => quoteIdent(name.trim(), engine)
  const old = new Map(before.columns.map((c) => [c.from!, c]))
  const kept = after.columns.filter((c) => c.from !== null)
  const added = after.columns.filter((c) => c.from === null && c.name.trim())
  const dropped = before.columns.filter((c) => !kept.some((k) => k.from === c.from))
  const gone = <T extends { from: string | null }>(a: T[], b: T[]): string[] => a.filter((x) => !b.some((y) => y.from === x.from)).map((x) => x.from!)
  const goneKeys = gone(before.keys, after.keys)
  const goneIndexes = gone(before.indexes, after.indexes)
  const newIndexes = after.indexes.filter((i) => i.from === null)
  const newKeys = after.keys.filter((k) => k.from === null)
  const goneChecks = (before.checks ?? []).filter((c) => !c.fixed && !after.checks?.some((x) => x.id === c.id)).map((c) => c.from!)
  const newChecks = written(after.checks).filter((c) => c.from === null)
  const out: string[] = []
  const primary = canChangePrimary(engine, before) ? newPrimary(before, after) : null
  const oldPrimary = primary && before.primary ? before.primary.name : null
  /** A name that the server chose itself is left to it again. */
  const addPrimary = primary?.length ? `ADD ${oldPrimary && !/^(?:PRIMARY(?: KEY)?|_?SYS_.+|SQL\d+|PK__\w+)$/i.test(oldPrimary) && !['bigquery', 'mysql', 'sqlite'].includes(engine) ? `CONSTRAINT ${q(oldPrimary)} ` : ''}PRIMARY KEY (${list(primary, engine)})${engine === 'bigquery' ? ' NOT ENFORCED' : ''}` : null
  const dropPrimary = oldPrimary === null ? null : engine === 'postgres' || engine === 'mssql' || engine === 'redshift' ? `DROP CONSTRAINT ${q(oldPrimary)}` : 'DROP PRIMARY KEY'

  if (engine === 'mysql') {
    // It goes away with a column that is dropped. Otherwise it waits for the new one, which a column that is numbered needs.
    const early = dropped.some((c) => c.primaryKey)
    const drops = [
      ...goneChecks.map((n) => `DROP CONSTRAINT ${q(n)}`),
      ...goneKeys.map((n) => `DROP FOREIGN KEY ${q(n)}`),
      ...goneIndexes.map((n) => `DROP INDEX ${q(n)}`),
      ...(dropPrimary && early ? [dropPrimary] : []),
      ...dropped.map((c) => `DROP COLUMN ${q(c.from!)}`),
    ]
    // Older servers have no RENAME COLUMN, so it is only used where CHANGE would lose something.
    const renames = kept.filter((c) => c.name.trim() !== c.from).map((c) => (c.locked ? `RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}` : `CHANGE COLUMN ${q(c.from!)} ${q(c.name)} ${mysqlColumn(old.get(c.from!)!)}`))
    const rest = [
      ...(dropPrimary && !early ? [dropPrimary] : []),
      ...kept.flatMap((c) => {
        const was = old.get(c.from!)!
        if (same(was, c)) return []
        // The old character set may not fit the new type.
        const next = c.type.trim() === was.type.trim() ? c : { ...c, keep: { ...c.keep, charset: /char|text|enum|set/i.test(c.type) ? c.keep.charset : '', onUpdate: /timestamp|datetime/i.test(c.type) ? c.keep.onUpdate : '' } }
        return [`MODIFY COLUMN ${q(c.name)} ${mysqlColumn(next)}`]
      }),
      ...added.map((c) => `ADD COLUMN ${q(c.name)} ${mysqlColumn(c)}`),
      ...(addPrimary ? [addPrimary] : []),
      ...newIndexes.map((i) => `ADD ${i.unique ? 'UNIQUE ' : ''}INDEX ${i.name.trim() ? `${q(i.name)} ` : ''}(${list(i.columns, engine)})`),
      ...newKeys.map((k) => `ADD ${keySql(k, engine)}`),
      ...newChecks.map((c) => `ADD ${checkSql(c, engine)}`),
      ...(after.name.trim() !== before.name ? [`RENAME TO ${qualified(schema, after.name.trim(), engine)}`] : []),
    ]
    // As few statements as possible, because MySQL cannot undo the first of two. It refuses to
    // rename a column of a foreign key together with other changes, so those come first.
    for (const parts of renames.length ? [[...drops, ...renames], rest] : [[...drops, ...rest]]) {
      if (parts.length) out.push(`ALTER TABLE ${table}\n  ${parts.join(',\n  ')}`)
    }
    return out
  }

  if (engine === 'mssql') {
    for (const name of [...goneChecks, ...goneKeys]) out.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}`)
    for (const name of goneIndexes) out.push(before.indexes.find((i) => i.from === name)?.constraint ? `ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}` : `DROP INDEX ${q(name)} ON ${table}`)
    if (dropPrimary) out.push(`ALTER TABLE ${table} ${dropPrimary}`)
    for (const c of dropped) {
      if (c.default) out.push(dropDefault(table, c.from!))
      out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    }
    for (const c of kept) if (c.name.trim() !== c.from) out.push(renameSql(`${table}.${q(c.from!)}`, c.name.trim(), true))
    for (const c of kept) {
      const was = old.get(c.from!)!
      const typed = c.type.trim() !== was.type.trim() || c.nullable !== was.nullable
      const valued = c.default.trim() !== was.default.trim()
      // The type of a column cannot change while it has a default.
      if (was.default && (typed || valued)) out.push(dropDefault(table, c.name.trim()))
      if (typed) out.push(`ALTER TABLE ${table} ALTER COLUMN ${q(c.name)} ${c.type.trim()}${c.nullable ? ' NULL' : ' NOT NULL'}`)
      if (c.default.trim() && (typed || valued)) out.push(`ALTER TABLE ${table} ADD DEFAULT ${c.default.trim()} FOR ${q(c.name)}`)
      if (c.comment !== was.comment) out.push(mssqlComment(schema, before.name, c.name.trim(), c.comment, was.comment !== ''))
    }
    for (const c of added) {
      out.push(`ALTER TABLE ${table} ADD ${q(c.name)} ${mssqlColumn(c)}`)
      if (c.comment) out.push(mssqlComment(schema, before.name, c.name.trim(), c.comment, false))
    }
    if (addPrimary) out.push(`ALTER TABLE ${table} ${addPrimary}`)
    for (const i of newIndexes) out.push(mssqlIndex(table, before.name, i))
    for (const k of newKeys) out.push(`ALTER TABLE ${table} ADD ${keySql(k, engine)}`)
    for (const c of newChecks) out.push(`ALTER TABLE ${table} ADD ${checkSql(c, engine)}`)
    if (after.name.trim() !== before.name) out.push(renameSql(table, after.name.trim()))
    return out
  }

  if (engine === 'oracle') {
    for (const name of [...goneChecks, ...goneKeys]) out.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}`)
    for (const name of goneIndexes) out.push(before.indexes.find((i) => i.from === name)?.constraint ? `ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}` : `DROP INDEX ${qualified(schema, name, engine)}`)
    if (dropPrimary) out.push(`ALTER TABLE ${table} ${dropPrimary}`)
    for (const c of dropped) out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      const parts = [
        ...(c.type.trim() !== was.type.trim() ? [c.type.trim()] : []),
        ...(c.default.trim() !== was.default.trim() ? [`DEFAULT ${c.default.trim() || 'NULL'}`] : []),
        // It refuses to be told what is so already.
        ...(c.nullable !== was.nullable ? [c.nullable ? 'NULL' : 'NOT NULL'] : []),
      ]
      if (parts.length) out.push(`ALTER TABLE ${table} MODIFY (${q(c.name)} ${parts.join(' ')})`)
      if (c.comment !== was.comment) out.push(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${literal(c.comment, 'text', engine, true)}`)
    }
    for (const c of added) {
      out.push(`ALTER TABLE ${table} ADD (${q(c.name)} ${oracleColumn(c)})`)
      if (c.comment) out.push(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${literal(c.comment, 'text', engine, true)}`)
    }
    if (addPrimary) out.push(`ALTER TABLE ${table} ${addPrimary}`)
    for (const i of newIndexes) out.push(oracleIndex(schema, before.name, i))
    for (const k of newKeys) out.push(`ALTER TABLE ${table} ADD ${keySql(k, engine)}`)
    for (const c of newChecks) out.push(`ALTER TABLE ${table} ADD ${checkSql(c, engine)}`)
    if (after.name !== before.name) out.push(`ALTER TABLE ${table} RENAME TO ${q(after.name)}`)
    return out
  }

  if (engine === 'db2') {
    for (const name of [...goneChecks, ...goneKeys]) out.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}`)
    for (const name of goneIndexes) out.push(before.indexes.find((i) => i.from === name)?.constraint ? `ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}` : `DROP INDEX ${qualified(schema, name, engine)}`)
    if (dropPrimary) out.push(`ALTER TABLE ${table} ${dropPrimary}`)
    // A table with keys or checks cannot get another name, so that comes before the new ones.
    if (after.name !== before.name) out.push(`RENAME TABLE ${table} TO ${q(after.name)}`)
    const now = qualified(schema, after.name, engine)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${now} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    // After most of these the table cannot be written to until it is stored anew. So they go together, and that comes once.
    const deep = dropped.map((c) => `DROP COLUMN ${q(c.from!)}`)
    // One column can only be named once in a statement.
    const nulls: string[] = []
    let anew = deep.length > 0
    for (const c of kept) {
      const was = old.get(c.from!)!
      if (c.type.trim() !== was.type.trim()) {
        deep.push(`ALTER COLUMN ${q(c.name)} SET DATA TYPE ${c.type.trim()}`)
        const [wide, narrow] = [c.type, was.type].map((t) => Number(/^VARCHAR\((\d+)\)$/i.exec(t.trim())?.[1] ?? NaN))
        if (!(wide! >= narrow!)) anew = true
      }
      if (c.nullable !== was.nullable) { nulls.push(`ALTER COLUMN ${q(c.name)} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`); anew = true }
    }
    for (const together of [deep, nulls]) if (together.length) out.push(`ALTER TABLE ${now}\n  ${together.join('\n  ')}`)
    if (anew) out.push(`CALL SYSPROC.ADMIN_CMD(${literal(`REORG TABLE ${now}`, 'text', engine)})`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      if (c.default.trim() !== was.default.trim() && !c.autoIncrement) out.push(`ALTER TABLE ${now} ALTER COLUMN ${q(c.name)} ${c.default.trim() ? `SET DEFAULT ${c.default.trim()}` : 'DROP DEFAULT'}`)
      if (c.comment !== was.comment) out.push(`COMMENT ON COLUMN ${now}.${q(c.name)} IS ${literal(c.comment, 'text', engine)}`)
    }
    for (const c of added) {
      out.push(`ALTER TABLE ${now} ADD COLUMN ${q(c.name)} ${hanaColumn({ ...c, primaryKey: false })}`)
      if (c.comment) out.push(`COMMENT ON COLUMN ${now}.${q(c.name)} IS ${literal(c.comment, 'text', engine)}`)
    }
    if (addPrimary) out.push(`ALTER TABLE ${now} ${addPrimary}`)
    for (const i of newIndexes) out.push(oracleIndex(schema, after.name, i))
    for (const k of newKeys) out.push(`ALTER TABLE ${now} ADD ${keySql(k, engine)}`)
    for (const c of newChecks) out.push(`ALTER TABLE ${now} ADD ${checkSql(c, engine)}`)
    return out
  }

  if (engine === 'hana') {
    for (const name of [...goneChecks, ...goneKeys]) out.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}`)
    for (const name of goneIndexes) out.push(before.indexes.find((i) => i.from === name)?.constraint ? `ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}` : `DROP INDEX ${qualified(schema, name, engine)}`)
    if (dropPrimary) out.push(`ALTER TABLE ${table} ${dropPrimary}`)
    if (dropped.length) out.push(`ALTER TABLE ${table} DROP (${dropped.map((c) => q(c.from!)).join(', ')})`)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`RENAME COLUMN ${table}.${q(c.from!)} TO ${q(c.name)}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      // The whole column is said again. A default that is left out would stay.
      if (c.type.trim() !== was.type.trim() || c.nullable !== was.nullable || c.default.trim() !== was.default.trim()) out.push(`ALTER TABLE ${table} ALTER (${q(c.name)} ${c.type.trim()}${c.autoIncrement || (!c.default.trim() && !was.default.trim()) ? '' : ` DEFAULT ${c.default.trim() || 'NULL'}`}${c.nullable ? ' NULL' : ' NOT NULL'})`)
      if (c.comment !== was.comment) out.push(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${literal(c.comment, 'text', engine)}`)
    }
    for (const c of added) {
      out.push(`ALTER TABLE ${table} ADD (${q(c.name)} ${hanaColumn({ ...c, primaryKey: false })})`)
      if (c.comment) out.push(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${literal(c.comment, 'text', engine)}`)
    }
    if (addPrimary) out.push(`ALTER TABLE ${table} ${addPrimary}`)
    for (const i of newIndexes) out.push(oracleIndex(schema, before.name, i))
    for (const k of newKeys) out.push(`ALTER TABLE ${table} ADD ${keySql(k, engine)}`)
    for (const c of newChecks) out.push(`ALTER TABLE ${table} ADD ${checkSql(c, engine)}`)
    if (after.name !== before.name) out.push(`RENAME TABLE ${table} TO ${q(after.name)}`)
    return out
  }

  if (engine === 'clickhouse') {
    for (const c of dropped) out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      if (clickhouseType(c) !== clickhouseType(was) || (c.default.trim() && c.default.trim() !== was.default.trim())) out.push(`ALTER TABLE ${table} MODIFY COLUMN ${q(c.name)} ${clickhouseType(c)}${c.default.trim() ? ` DEFAULT ${c.default.trim()}` : ''}`)
      if (was.default.trim() && !c.default.trim()) out.push(`ALTER TABLE ${table} MODIFY COLUMN ${q(c.name)} REMOVE DEFAULT`)
      if (c.comment !== was.comment) out.push(`ALTER TABLE ${table} COMMENT COLUMN ${q(c.name)} ${literal(c.comment, 'text', engine)}`)
    }
    for (const c of added) out.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${clickhouseColumn(c)}`)
    if (after.name.trim() !== before.name) out.push(`RENAME TABLE ${table} TO ${qualified(schema, after.name.trim(), engine)}`)
    return out
  }

  if (engine === 'snowflake') {
    if (dropPrimary) out.push(`ALTER TABLE ${table} ${dropPrimary}`)
    for (const c of dropped) out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      const column = `ALTER TABLE ${table} ALTER COLUMN ${q(c.name)}`
      if (c.type.trim() !== was.type.trim()) out.push(`${column} SET DATA TYPE ${c.type.trim()}`)
      // The only default that a column can be given later is another sequence.
      if (c.default.trim() !== was.default.trim()) out.push(c.default.trim() ? `${column} SET DEFAULT ${c.default.trim()}` : `${column} DROP DEFAULT`)
      if (c.nullable !== was.nullable) out.push(`${column} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`)
      if (c.comment !== was.comment) out.push(`${column} COMMENT ${literal(c.comment, 'text', engine)}`)
    }
    for (const c of added) out.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${snowflakeColumn(c)}`)
    if (addPrimary) out.push(`ALTER TABLE ${table} ${addPrimary}`)
    if (after.name.trim() !== before.name) out.push(`ALTER TABLE ${table} RENAME TO ${qualified(schema, after.name.trim(), engine)}`)
    return out
  }

  if (engine === 'trino') {
    for (const c of dropped) out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      const column = `ALTER TABLE ${table} ALTER COLUMN ${q(c.name)}`
      if (c.type.trim() !== was.type.trim()) out.push(`${column} SET DATA TYPE ${c.type.trim()}`)
      if (c.default.trim() !== was.default.trim()) out.push(c.default.trim() ? `${column} SET DEFAULT ${c.default.trim()}` : `${column} DROP DEFAULT`)
      // It can be told that a value may be missing, but not the other way round.
      if (c.nullable && !was.nullable) out.push(`${column} DROP NOT NULL`)
      if (c.comment !== was.comment) out.push(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${literal(c.comment, 'text', engine)}`)
    }
    for (const c of added) out.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${trinoColumn(c)}`)
    if (after.name.trim() !== before.name) out.push(`ALTER TABLE ${table} RENAME TO ${qualified(schema, after.name.trim(), engine)}`)
    return out
  }

  if (engine === 'bigquery') {
    if (dropPrimary) out.push(`ALTER TABLE ${table} ${dropPrimary}`)
    for (const c of dropped) out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      const column = `ALTER TABLE ${table} ALTER COLUMN ${q(c.name)}`
      if (c.type.trim() !== was.type.trim()) out.push(`${column} SET DATA TYPE ${c.type.trim()}`)
      if (c.default.trim() !== was.default.trim()) out.push(c.default.trim() ? `${column} SET DEFAULT ${c.default.trim()}` : `${column} DROP DEFAULT`)
      // It can be told that a value may be missing, but not the other way round.
      if (c.nullable && !was.nullable) out.push(`${column} DROP NOT NULL`)
      if (c.comment !== was.comment) out.push(`${column} SET OPTIONS (description = ${literal(c.comment, 'text', engine)})`)
    }
    for (const c of added) out.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${bigqueryColumn({ ...c, nullable: true, default: '' })}`)
    // A column that is added later starts empty, and only then takes a default.
    for (const c of added) if (c.default.trim()) out.push(`ALTER TABLE ${table} ALTER COLUMN ${q(c.name)} SET DEFAULT ${c.default.trim()}`)
    if (addPrimary) out.push(`ALTER TABLE ${table} ${addPrimary}`)
    if (after.name.trim() !== before.name) out.push(`ALTER TABLE ${table} RENAME TO ${q(after.name)}`)
    return out
  }

  if (engine === 'spanner') {
    const dot = before.name.lastIndexOf('.') + 1
    for (const n of goneKeys) out.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(n)}`)
    for (const n of goneChecks) out.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(n)}`)
    for (const n of goneIndexes) out.push(`DROP INDEX ${dot ? `${q(before.name.slice(0, dot - 1))}.` : ''}${q(n)}`)
    for (const c of dropped) out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      const column = `ALTER TABLE ${table} ALTER COLUMN ${q(c.name)}`
      // The whole column is said again, so a default that is left out would be lost.
      if (c.type.trim() !== was.type.trim() || c.nullable !== was.nullable) out.push(`${column} ${spannerColumn(c)}`)
      else if (c.default.trim() !== was.default.trim()) out.push(c.default.trim() ? `${column} SET DEFAULT (${withoutBrackets(c.default.trim(), engine)})` : `${column} DROP DEFAULT`)
    }
    for (const c of added) out.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${spannerColumn(c)}`)
    for (const i of newIndexes) out.push(spannerIndex(before.name, i))
    for (const k of newKeys) out.push(`ALTER TABLE ${table} ADD ${keySql(k, engine)}`)
    for (const c of newChecks) out.push(`ALTER TABLE ${table} ADD ${checkSql(c, engine)}`)
    if (after.name.trim() !== before.name) out.push(`ALTER TABLE ${table} RENAME TO ${q(after.name)}`)
    return out
  }

  if (engine === 'databricks') {
    for (const n of goneKeys) out.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(n)}`)
    if (dropPrimary) out.push(`ALTER TABLE ${table} ${dropPrimary}`)
    // Files keep the first name of a column, so the table has to know which name stands for which.
    if (dropped.length || kept.some((c) => c.name.trim() !== c.from)) out.push(`ALTER TABLE ${table} SET TBLPROPERTIES ('delta.columnMapping.mode' = 'name')`)
    for (const c of dropped) out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    if ([...kept.filter((c) => c.default.trim() !== old.get(c.from!)!.default.trim()), ...added].some((c) => c.default.trim())) out.push(`ALTER TABLE ${table} SET ${DELTA_DEFAULTS}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      const column = `ALTER TABLE ${table} ALTER COLUMN ${q(c.name)}`
      if (c.type.trim() !== was.type.trim()) out.push(`${column} TYPE ${c.type.trim()}`)
      if (c.default.trim() !== was.default.trim()) out.push(c.default.trim() ? `${column} SET DEFAULT ${c.default.trim()}` : `${column} DROP DEFAULT`)
      if (c.nullable !== was.nullable) out.push(`${column} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`)
      if (c.comment !== was.comment) out.push(`${column} COMMENT ${literal(c.comment, 'text', engine)}`)
    }
    // A column that is added later starts empty, and only then takes a default.
    for (const c of added) out.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${databricksColumn({ ...c, nullable: true, primaryKey: false, autoIncrement: false, default: '' })}`, ...(c.default.trim() ? [`ALTER TABLE ${table} ALTER COLUMN ${q(c.name)} SET DEFAULT ${c.default.trim()}`] : []))
    if (addPrimary) out.push(`ALTER TABLE ${table} ${addPrimary}`)
    for (const k of newKeys) out.push(`ALTER TABLE ${table} ADD ${keySql(k, engine)}`)
    if (after.name.trim() !== before.name) out.push(`ALTER TABLE ${table} RENAME TO ${qualified(schema, after.name.trim(), engine)}`)
    return out
  }

  if (engine === 'redshift') {
    for (const n of goneKeys) out.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(n)}`)
    if (dropPrimary) out.push(`ALTER TABLE ${table} ${dropPrimary}`)
    for (const c of dropped) out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      const column = `ALTER TABLE ${table} ALTER COLUMN ${q(c.name)}`
      // Only the length of a varchar can be changed. The server says so itself for everything else.
      if (c.type.trim() !== was.type.trim()) out.push(`${column} TYPE ${c.type.trim()}`)
      if (c.default.trim() !== was.default.trim()) out.push(c.default.trim() ? `${column} SET DEFAULT ${c.default.trim()}` : `${column} DROP DEFAULT`)
      if (c.nullable !== was.nullable) out.push(`${column} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`)
      if (c.comment !== was.comment) out.push(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${literal(c.comment, 'text', engine)}`)
    }
    for (const c of added) out.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${redshiftColumn({ ...c, autoIncrement: false, primaryKey: false })}`, ...(c.comment ? [`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${literal(c.comment, 'text', engine)}`] : []))
    if (addPrimary) out.push(`ALTER TABLE ${table} ${addPrimary}`)
    for (const k of newKeys) out.push(`ALTER TABLE ${table} ADD ${keySql(k, engine)}`)
    if (after.name.trim() !== before.name) out.push(`ALTER TABLE ${table} RENAME TO ${q(after.name)}`)
    return out
  }

  if (engine === 'duckdb') {
    const changes: string[] = []
    for (const c of dropped) changes.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
    for (const c of kept) if (c.name.trim() !== c.from) changes.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
    for (const c of kept) {
      const was = old.get(c.from!)!
      const column = `ALTER TABLE ${table} ALTER COLUMN ${q(c.name)}`
      if (c.type.trim() !== was.type.trim()) changes.push(`${column} TYPE ${c.type.trim()}`)
      if (c.default.trim() !== was.default.trim()) changes.push(c.default.trim() ? `${column} SET DEFAULT ${c.default.trim()}` : `${column} DROP DEFAULT`)
      if (c.nullable !== was.nullable) changes.push(`${column} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`)
    }
    const renamed = after.name.trim() !== before.name
    // A new column cannot be NOT NULL from the start.
    for (const c of added) {
      if (c.autoIncrement) changes.push(sequenceSql(schema, before.name, c))
      changes.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${duckdbColumn(schema, before.name, { ...c, nullable: true, primaryKey: false })}`)
      if (!c.nullable) changes.push(`ALTER TABLE ${table} ALTER COLUMN ${q(c.name)} SET NOT NULL`)
    }
    if (addPrimary) changes.push(`ALTER TABLE ${table} ${addPrimary}`)
    // DuckDB changes no column while the table has indexes, so those are made again afterwards.
    const names = new Map(kept.map((c) => [c.from!, c.name.trim()]))
    const again = changes.length || renamed ? before.indexes.filter((i) => !i.constraint && !goneIndexes.includes(i.from!) && i.columns.every((c) => names.has(c))) : []
    for (const name of goneIndexes) out.push(before.indexes.find((i) => i.from === name)?.constraint ? `ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}` : `DROP INDEX ${qualified(schema, name, engine)}`)
    for (const i of again) out.push(`DROP INDEX ${qualified(schema, i.from!, engine)}`)
    out.push(...changes)
    if (renamed) out.push(`ALTER TABLE ${table} RENAME TO ${q(after.name)}`)
    const now = after.name.trim()
    for (const i of again) out.push(duckdbIndex(schema, now, { ...i, columns: i.columns.map((c) => names.get(c)!) }))
    for (const i of newIndexes) out.push(duckdbIndex(schema, now, i))
    for (const c of [...kept, ...added]) if (c.comment !== (c.from === null ? '' : old.get(c.from)!.comment)) out.push(`COMMENT ON COLUMN ${qualified(schema, now, engine)}.${q(c.name)} IS ${c.comment ? literal(c.comment, 'text', engine) : 'NULL'}`)
    // DuckDB says itself that it cannot add or drop a foreign key of a table that exists.
    for (const name of goneKeys) out.push(`ALTER TABLE ${qualified(schema, now, engine)} DROP CONSTRAINT ${q(name)}`)
    for (const k of newKeys) out.push(`ALTER TABLE ${qualified(schema, now, engine)} ADD ${keySql(k, engine)}`)
    return out
  }

  if (engine === 'sqlite' && before.source !== undefined) {
    const changed = kept.filter((c) => { const was = old.get(c.from!)!; return c.type.trim() !== was.type.trim() || c.nullable !== was.nullable || c.default.trim() !== was.default.trim() || (primary && !c.nullable && c.primaryKey !== was.primaryKey) }).map((now) => ({ was: old.get(now.from!)!, now }))
    if (changed.length || primary || goneKeys.length || newKeys.length) {
      // Columns get their new names after this.
      const nameNow = (name: string): string => after.columns.find((c) => c.name.trim() === name)?.from ?? name
      const now = after.columns.filter((c) => c.name.trim())
      out.push(...rebuildSql(before, {
        changed, primary: primary?.map(nameNow) ?? null, goneKeys: before.keys.filter((k) => goneKeys.includes(k.from!)),
        added: [...now.filter((c) => c.from === null).map((c) => `${q(c.name)} ${sqliteColumn(c)}`), ...newKeys.map((k) => keySql({ ...k, columns: k.columns.map(nameNow) }, engine))],
      }, sqliteDefault))
      goneKeys.length = 0
      newKeys.length = 0
      added.length = 0
    }
  }
  for (const name of [...goneChecks, ...goneKeys]) out.push(`ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}`)
  for (const name of goneIndexes) {
    const constraint = before.indexes.find((i) => i.from === name)?.constraint
    out.push(constraint ? `ALTER TABLE ${table} DROP CONSTRAINT ${q(name)}` : `DROP INDEX ${qualified(schema, name, engine)}`)
  }
  if (dropPrimary && engine === 'postgres') out.push(`ALTER TABLE ${table} ${dropPrimary}`)
  for (const c of dropped) out.push(`ALTER TABLE ${table} DROP COLUMN ${q(c.from!)}`)
  for (const c of kept) if (c.name.trim() !== c.from) out.push(`ALTER TABLE ${table} RENAME COLUMN ${q(c.from!)} TO ${q(c.name)}`)
  if (engine !== 'sqlite') for (const c of kept) {
    const was = old.get(c.from!)!
    const column = `ALTER TABLE ${table} ALTER COLUMN ${q(c.name)}`
    if (c.type.trim() !== was.type.trim()) out.push(`${column} TYPE ${c.type.trim()} USING ${q(c.name)}::${c.type.trim()}`)
    if (c.default.trim() !== was.default.trim()) out.push(c.default.trim() ? `${column} SET DEFAULT ${c.default.trim()}` : `${column} DROP DEFAULT`)
    if (c.nullable !== was.nullable) out.push(`${column} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`)
    if (c.comment !== was.comment) out.push(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${c.comment ? literal(c.comment, 'text', engine) : 'NULL'}`)
  }
  for (const c of added) {
    out.push(`ALTER TABLE ${table} ADD COLUMN ${q(c.name)} ${engine === 'sqlite' ? sqliteColumn(c) : postgresColumn(c)}`)
    if (c.comment && engine === 'postgres') out.push(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${literal(c.comment, 'text', engine)}`)
  }
  if (addPrimary && engine === 'postgres') out.push(`ALTER TABLE ${table} ${addPrimary}`)
  for (const i of newIndexes) out.push(engine === 'sqlite' ? sqliteIndex(schema, before.name, i) : postgresIndex(table, i))
  for (const k of newKeys) out.push(`ALTER TABLE ${table} ADD ${keySql(k, engine)}`)
  for (const c of newChecks) out.push(`ALTER TABLE ${table} ADD ${checkSql(c, engine)}`)
  if (after.name.trim() !== before.name) out.push(`ALTER TABLE ${table} RENAME TO ${q(after.name)}`)
  return out
}
