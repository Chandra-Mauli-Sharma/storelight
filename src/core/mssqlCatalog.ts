/** Reads columns and indexes of SQL Server tables, with all that is needed to make them again. */
import { quoteIdent } from '../shared/sql'
import { COLUMN_TYPE } from './mssql'

export type Row = (string | null)[]
const q = (name: string): string => quoteIdent(name, 'mssql')

/**
 * Per column: table id, name, type, nullable, computed, identity start, step and last value,
 * collation when it is not the one of the database, row guid, and the name of the built-in type.
 */
export const columnsSql = (where = '1 = 1'): string => `SELECT c.object_id, c.name, ${COLUMN_TYPE}, c.is_nullable, m.definition + CASE WHEN m.is_persisted = 1 THEN ' PERSISTED' + CASE WHEN c.is_nullable = 0 THEN ' NOT NULL' ELSE '' END ELSE '' END,
    CAST(i.seed_value AS varchar(40)), CAST(i.increment_value AS varchar(40)), CAST(i.last_value AS varchar(40)), CASE WHEN c.collation_name <> CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)) THEN c.collation_name END, c.is_rowguidcol, COALESCE(b.name, t.name)
  FROM sys.columns c JOIN sys.tables o ON o.object_id = c.object_id JOIN sys.types t ON t.user_type_id = c.user_type_id LEFT JOIN sys.types b ON b.user_type_id = c.system_type_id
    LEFT JOIN sys.computed_columns m ON m.object_id = c.object_id AND m.column_id = c.column_id LEFT JOIN sys.identity_columns i ON i.object_id = c.object_id AND i.column_id = c.column_id
  WHERE ${where} ORDER BY c.object_id, c.column_id`

export const indexesSql = (where = '1 = 1'): string => `SELECT i.object_id, i.name, i.is_primary_key, i.is_unique_constraint, i.is_unique, i.type_desc, i.filter_definition, i.is_disabled, x.is_included_column, x.is_descending_key, c.name, i.type, i.ignore_dup_key, k.is_system_named
  FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id JOIN sys.index_columns x ON x.object_id = i.object_id AND x.index_id = i.index_id JOIN sys.columns c ON c.object_id = x.object_id AND c.column_id = x.column_id
    LEFT JOIN sys.key_constraints k ON k.parent_object_id = i.object_id AND k.unique_index_id = i.index_id
  WHERE i.type IN (1, 2, 5, 6) AND i.is_hypothetical = 0 AND o.is_ms_shipped = 0 AND o.type IN ('U', 'V') AND ${where} ORDER BY i.object_id, i.type, i.index_id, x.is_included_column, x.key_ordinal, x.index_column_id`

export interface MsIndex {
  name: string
  kind: 'primary' | 'unique' | 'index'
  /** The server made the name up, so it is another one in every database. */
  auto: boolean
  disabled: boolean
  /** The constraint without its name, or what comes before the table in CREATE INDEX. */
  head: string
  /** What comes after the table in CREATE INDEX. */
  tail: string
}

/** Takes the rows of `indexesSql` for one table. */
export function readIndexes(rows: Row[]): MsIndex[] {
  return [...Map.groupBy(rows, (r) => r[1]!)].map(([name, parts]) => {
    const [, , primary, constraint, unique, method, filter, disabled, , , , type, ignore, auto] = parts[0]!
    const keys = parts.filter((p) => p[8] === '0').map((p) => `${q(p[10]!)}${p[9] === '1' ? ' DESC' : ''}`)
    const included = parts.filter((p) => p[8] === '1').map((p) => q(p[10]!))
    const columnstore = type === '5' || type === '6'
    const options = ignore === '1' ? ' WITH (IGNORE_DUP_KEY = ON)' : ''
    const rest = { name, auto: auto === '1', disabled: disabled === '1' }
    if (primary === '1' || constraint === '1') return { ...rest, kind: primary === '1' ? 'primary' : 'unique', head: `${primary === '1' ? 'PRIMARY KEY' : 'UNIQUE'} ${method} (${keys.join(', ')})${options}`, tail: '' }
    const list = type === '5' ? '' : ` (${(columnstore ? included : keys).join(', ')})${included.length && !columnstore ? ` INCLUDE (${included.join(', ')})` : ''}`
    return { ...rest, kind: 'index', head: `CREATE ${unique === '1' ? 'UNIQUE ' : ''}${method} INDEX ${q(name)} ON `, tail: `${list}${filter ? ` WHERE ${filter}` : ''}${options}` }
  })
}
