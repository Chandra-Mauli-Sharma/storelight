/** Reads the tables that are written as code. */
import { MOST_CODE_TABLES, type CodeTables } from '../shared/codeFrom'
import { literal } from '../shared/sql'
import type { ObjectKind, TableDetail } from '../shared/types'
import type { Workspace } from './workspace'

const KINDS: ObjectKind[] = ['table', 'view']

/** With `only`, just that one. Otherwise every table and view of the schema. */
export async function readCodeTables(workspace: Workspace, database: string, schema: string, only: string | null): Promise<CodeTables> {
  const names = only === null ? (await workspace.catalog(database, (s) => s.listObjects(schema))).filter((o) => KINDS.includes(o.kind)).map((o) => o.name) : [only]
  const tables: TableDetail[] = []
  for (const name of names.slice(0, MOST_CODE_TABLES)) tables.push(await workspace.describe(database, schema, name))
  const enums = new Map<string, string[]>()
  // MySQL says the values in the type of the column. PostgreSQL keeps them apart, and names them in it.
  if (workspace.profile.engine === 'postgres') {
    const own = literal(schema, 'text', 'postgres')
    const [set] = await workspace.catalog(database, (s) => s.execute(`SELECT t.typname, e.enumlabel FROM pg_catalog.pg_enum e JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = ${own} OR (n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_type x JOIN pg_catalog.pg_namespace y ON y.oid = x.typnamespace WHERE y.nspname = ${own} AND x.typname = t.typname))
      ORDER BY t.typname, e.enumsortorder`, { maxRows: 100_000 }))
    for (const [name, value] of (set?.rows ?? []) as [string, string][]) enums.set(name, [...(enums.get(name) ?? []), value])
  }
  return { tables, enums: [...enums].map(([name, values]) => ({ name, values })), more: Math.max(0, names.length - MOST_CODE_TABLES) }
}
