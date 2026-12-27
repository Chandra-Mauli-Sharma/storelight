/** Finds which columns hold something about people, who can read them, and everything about one person. */
import { personalColumns, type PersonalKind, type PersonalNames } from '../shared/personal'
import type { PeopleColumn, PeopleReader, PeopleReport, PersonFound, PersonTable } from '../shared/people'
import type { SqlEngine } from '../shared/rows'
import { literal, qualified, quoteIdent } from '../shared/sql'
import { isClipped, isFile, type Cell, type TableDetail } from '../shared/types'
import type { DbSession } from './driver'
import { DbError, toErrorInfo } from './errors'
import { conditionsFor, linkByName } from './subset'

const SAMPLE = 60
const TABLES = 1000
const MOST = 10_000
type Reads = (table: string, column: string) => number[]

const text = (cell: Cell | undefined): string => (cell === null || cell === undefined ? '' : isClipped(cell) ? cell.preview : cell)
const ask = async (session: DbSession, sql: string): Promise<string[][]> => ((await session.execute(sql, { maxRows: 200_000 }))[0]?.rows ?? []).map((r) => r.map(text))
const first = (engine: SqlEngine, columns: string, from: string, n: number): string =>
  engine === 'mssql' ? `SELECT TOP ${n} ${columns} FROM ${from}` : `SELECT ${columns} FROM ${from}${engine === 'oracle' ? ` FETCH FIRST ${n} ROWS ONLY` : ` LIMIT ${n}`}`

export async function findPeople(session: DbSession, engine: SqlEngine, schema: string, names: PersonalNames, signal: AbortSignal): Promise<PeopleReport> {
  const tables = (await session.listObjects(schema)).filter((o) => o.kind === 'table' || o.kind === 'view' || o.kind === 'materialized view').slice(0, TABLES)
  const found: Omit<PeopleColumn, 'readers'>[] = []
  const skipped: PeopleReport['skipped'] = []
  for (const { name } of tables) {
    signal.throwIfAborted()
    try {
      const { columns } = await session.describeTable(schema, name)
      let rows: Cell[][] = []
      // Without the right to read rows, the names of columns still tell a lot.
      try { rows = (await session.execute(first(engine, columns.map((c) => quoteIdent(c.name, engine)).join(', '), qualified(schema, name, engine), SAMPLE), { maxRows: SAMPLE }))[0]!.rows } catch (error) {
        if (!session.alive) throw error
        skipped.push({ table: name, reason: toErrorInfo(error).message })
      }
      personalColumns(columns, rows, names, name).forEach((kind, i) => { if (kind) found.push({ table: name, column: columns[i]!.name, type: columns[i]!.type, kind }) })
    } catch (error) {
      if (!session.alive) throw error
      skipped.push({ table: name, reason: toErrorInfo(error).message })
    }
  }
  const { readers, reads, note } = found.length ? await whoReads(session, engine, schema) : { readers: [], reads: () => [], note: undefined }
  const columns = found.map((c): PeopleColumn => ({ ...c, readers: reads(c.table, c.column) }))
  const used = [...new Set(columns.flatMap((c) => c.readers))].toSorted((a, b) => Number(readers[a]!.all ?? false) - Number(readers[b]!.all ?? false) || readers[a]!.name.localeCompare(readers[b]!.name))
  return { columns: columns.map((c) => ({ ...c, readers: used.flatMap((r, i) => (c.readers.includes(r) ? [i] : [])) })), readers: used.map((r) => readers[r]!), tables: tables.length, skipped, ...(note ? { note } : {}) }
}

/** Adds up rights by account: `true` for all, otherwise by table and column. */
class Rights {
  readonly readers: PeopleReader[] = []
  private readonly may = new Map<number, { all: boolean; tables: Set<string>; columns: Set<string> }>()
  private readonly known = new Map<string, number>()
  of(name: string, more: Omit<PeopleReader, 'name'> = {}): number {
    let i = this.known.get(name)
    if (i === undefined) { i = this.readers.push({ name }) - 1; this.known.set(name, i); this.may.set(i, { all: false, tables: new Set(), columns: new Set() }) }
    Object.assign(this.readers[i]!, more)
    return i
  }
  give(i: number, table?: string, column?: string): void {
    const m = this.may.get(i)!
    if (table === undefined) m.all = true
    else if (!column) m.tables.add(table)
    else m.columns.add(JSON.stringify([table, column]))
  }
  readonly reads: Reads = (table, column) => [...this.may].flatMap(([i, m]) => (m.all || m.tables.has(table) || m.columns.has(JSON.stringify([table, column])) ? [i] : []))
}
const HIDDEN = 'The server shows this account only a part of the rights, so more accounts than these may read them.'

async function whoReads(session: DbSession, engine: SqlEngine, schema: string): Promise<{ readers: PeopleReader[]; reads: Reads; note?: string }> {
  const rights = new Rights()
  const done = (note?: string): { readers: PeopleReader[]; reads: Reads; note?: string } => ({ readers: rights.readers, reads: rights.reads, ...(note ? { note } : {}) })
  const at = literal(schema, 'text', engine)
  const optional = async (sql: string): Promise<string[][] | null> => { try { return await ask(session, sql) } catch (error) { if (!session.alive) throw error; return null } }
  if (isFile(engine)) return done('This is a file. Everyone who can open the file can read all of it.')
  if (engine === 'postgres') {
    // The server works out what comes through roles and through PUBLIC.
    const roles = await ask(session, "SELECT oid, rolname, rolsuper, rolcanlogin FROM pg_catalog.pg_roles WHERE rolname NOT LIKE 'pg\\_%' AND (rolcanlogin OR rolsuper)")
    for (const [, name, superuser] of roles) { const i = rights.of(name!, superuser === 't' || superuser === 'true' ? { all: true } : {}); if (rights.readers[i]!.all) rights.give(i) }
    const plain = roles.filter((r) => !rights.readers[rights.of(r[1]!)]!.all)
    if (plain.length) {
      for (const [name, table, column] of await ask(session, `SELECT r.rolname, c.relname, '' FROM pg_catalog.pg_roles r, pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE r.oid IN (${plain.map((r) => r[0]).join(', ')}) AND n.nspname = ${at} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND has_schema_privilege(r.oid, n.oid, 'USAGE') AND has_table_privilege(r.oid, c.oid, 'SELECT')
        UNION ALL SELECT r.rolname, c.relname, a.attname FROM pg_catalog.pg_roles r, pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND a.attacl IS NOT NULL
          WHERE r.oid IN (${plain.map((r) => r[0]).join(', ')}) AND n.nspname = ${at} AND has_schema_privilege(r.oid, n.oid, 'USAGE') AND NOT has_table_privilege(r.oid, c.oid, 'SELECT') AND has_column_privilege(r.oid, c.oid, a.attnum, 'SELECT')`)) rights.give(rights.of(name!), table!, column!)
    }
    return done()
  }
  if (engine === 'mysql') {
    const plain = (grantee: string): string => grantee.replace(/^'(.*)'@'(.*)'$/s, (_all, user: string, host: string) => (host === '%' || host === '' ? user : `${user}@${host}`))
    const roles = new Set((await optional("SELECT CONCAT('''', FROM_USER, '''@''', FROM_HOST, '''') FROM mysql.role_edges"))?.map((r) => r[0]!) ?? [])
    const add = (grantee: string, table?: string, column?: string): void => { const i = rights.of(plain(grantee), { ...(roles.has(grantee) ? { role: true as const } : {}), ...(table === undefined ? { all: true as const } : {}) }); rights.give(i, table, column) }
    // Column rights come with their table as well, which would say too much, so each is read at its own place.
    const like = `${at} LIKE TABLE_SCHEMA`
    const all = (await ask(session, "SELECT GRANTEE FROM information_schema.USER_PRIVILEGES WHERE PRIVILEGE_TYPE = 'SELECT'")).map((r) => r[0]!)
    const here = (await ask(session, `SELECT GRANTEE FROM information_schema.SCHEMA_PRIVILEGES WHERE PRIVILEGE_TYPE = 'SELECT' AND ${like}`)).map((r) => r[0]!)
    const tables = await ask(session, `SELECT GRANTEE, TABLE_NAME FROM information_schema.TABLE_PRIVILEGES WHERE PRIVILEGE_TYPE = 'SELECT' AND TABLE_SCHEMA = ${at}`)
    const columns = await ask(session, `SELECT GRANTEE, TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMN_PRIVILEGES WHERE PRIVILEGE_TYPE = 'SELECT' AND TABLE_SCHEMA = ${at}`)
    // Whoever has a role reads what the role reads.
    const edges = (await optional("SELECT CONCAT('''', FROM_USER, '''@''', FROM_HOST, ''''), CONCAT('''', TO_USER, '''@''', TO_HOST, '''') FROM mysql.role_edges")) ?? (await optional("SELECT CONCAT('''', Role, '''@'''''), CONCAT('''', User, '''@''', Host, '''') FROM mysql.roles_mapping")) ?? []
    const holders = (grantee: string, seen = new Set<string>()): Set<string> => { if (!seen.has(grantee)) { seen.add(grantee); for (const [from, to] of edges) if (from === grantee || (from!.endsWith("@''") && grantee === from!.replace(/''$/, "'%'"))) holders(to!, seen) } return seen }
    const names = [...new Set([...(await ask(session, `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${at}`))].map((r) => r[0]!))]
    for (const g of all) for (const h of holders(g)) add(h)
    for (const g of here) for (const h of holders(g)) for (const t of names) add(h, t)
    for (const [g, t] of tables) for (const h of holders(g!)) add(h, t!)
    for (const [g, t, c] of columns) for (const h of holders(g!)) add(h, t!, c!)
    const sees = (await optional('SELECT 1 FROM mysql.user LIMIT 1')) !== null
    return done(sees ? undefined : HIDDEN)
  }
  if (engine === 'mssql') {
    const people = await ask(session, "SELECT principal_id, name, type FROM sys.database_principals WHERE type IN ('S', 'U', 'G', 'E', 'X', 'R', 'A') AND name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') AND is_fixed_role = 0 AND name <> 'public'")
    const members = await ask(session, 'SELECT role_principal_id, member_principal_id FROM sys.database_role_members')
    const fixed = new Map((await ask(session, "SELECT principal_id, name FROM sys.database_principals WHERE is_fixed_role = 1 OR name = 'public'")).map((r) => [r[0]!, r[1]!]))
    const given = await ask(session, `SELECT p.grantee_principal_id, p.state, p.class, COALESCE(o.name, ''), COALESCE(c.name, '') FROM sys.database_permissions p LEFT JOIN sys.objects o ON p.class = 1 AND o.object_id = p.major_id LEFT JOIN sys.columns c ON p.class = 1 AND p.minor_id > 0 AND c.object_id = p.major_id AND c.column_id = p.minor_id
      WHERE p.permission_name IN ('SELECT', 'CONTROL') AND (p.class = 0 OR (p.class = 3 AND p.major_id = SCHEMA_ID(${at})) OR (p.class = 1 AND o.schema_id = SCHEMA_ID(${at})))`)
    const owner = (await ask(session, `SELECT principal_id FROM sys.schemas WHERE name = ${at}`))[0]?.[0]
    const objects = await ask(session, `SELECT o.name, c.name FROM sys.objects o JOIN sys.columns c ON c.object_id = o.object_id WHERE o.schema_id = SCHEMA_ID(${at}) AND o.type IN ('U', 'V')`)
    for (const [id, name, type] of people) {
      const groups = new Set([id!])
      for (const g of groups) for (const [role, member] of members) if (member === g) groups.add(role!)
      const built = [...groups].map((g) => fixed.get(g))
      const everyone = [...fixed].find(([, n]) => n === 'public')?.[0]
      if (everyone) groups.add(everyone)
      const who = { ...(type === 'R' || type === 'A' ? { role: true as const } : {}) }
      if (built.includes('db_owner') || name === 'dbo') { rights.give(rights.of(name!, { ...who, all: true })); continue }
      const mine = given.filter((g) => groups.has(g[0]!))
      const [no, yes] = [mine.filter((g) => g[1] === 'D'), mine.filter((g) => g[1] !== 'D' && g[1] !== 'R')]
      // A refusal wins over every other right.
      if (built.includes('db_denydatareader') || no.some((g) => g[2] !== '1')) continue
      const broad = built.includes('db_datareader') || yes.some((g) => g[2] !== '1') || (owner !== undefined && groups.has(owner))
      const covers = (list: string[][], table: string, column: string): boolean => list.some((g) => g[2] === '1' && g[3] === table && (!g[4] || g[4] === column))
      for (const [table, column] of objects) if ((broad || covers(yes, table!, column!)) && !covers(no, table!, column!)) rights.give(rights.of(name!, who), table!, column!)
    }
    for (const [name] of (await optional("SELECT m.name FROM sys.server_role_members r JOIN sys.server_principals s ON s.principal_id = r.role_principal_id JOIN sys.server_principals m ON m.principal_id = r.member_principal_id WHERE s.name = 'sysadmin' AND m.is_disabled = 0 AND m.name NOT LIKE 'NT SERVICE\\%' AND m.name NOT LIKE 'NT AUTHORITY\\%'")) ?? []) rights.give(rights.of(name!, { all: true }))
    return done(yes(await optional("SELECT HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION')")) ? undefined : HIDDEN)
  }
  // Oracle shows all rights only to those who may read its DBA views.
  rights.give(rights.of(schema, { all: true }))
  const own = await optional(`SELECT grantee, table_name FROM dba_tab_privs WHERE owner = ${at} AND privilege IN ('SELECT', 'READ')`)
  const given = own ?? (await ask(session, `SELECT grantee, table_name FROM all_tab_privs WHERE table_schema = ${at} AND privilege IN ('SELECT', 'READ')`))
  const edges = (await optional('SELECT granted_role, grantee FROM dba_role_privs')) ?? []
  const roles = new Set(edges.map((e) => e[0]!))
  const kept = new Set((await optional("SELECT username FROM all_users WHERE oracle_maintained = 'Y'"))?.map((r) => r[0]!) ?? [])
  const holders = (name: string, seen = new Set<string>()): Set<string> => { if (!seen.has(name)) { seen.add(name); for (const [role, to] of edges) if (role === name) holders(to!, seen) } return seen }
  const add = (name: string, table?: string): void => { if (!kept.has(name) && !(roles.has(name) && table === undefined)) rights.give(rights.of(name, { ...(roles.has(name) ? { role: true as const } : {}), ...(table === undefined ? { all: true as const } : {}) }), table) }
  for (const [g, t] of given) for (const h of holders(g!)) add(h, t!)
  for (const [g] of (await optional("SELECT grantee FROM dba_sys_privs WHERE privilege IN ('SELECT ANY TABLE', 'READ ANY TABLE')")) ?? []) for (const h of holders(g!)) add(h)
  return done(own ? undefined : HIDDEN)
}
const yes = (rows: string[][] | null): boolean => rows?.[0]?.[0] === '1'

const NAMES_ONE: ReadonlySet<PersonalKind> = new Set(['email', 'phone', 'id', 'account', 'user', 'card', 'name', 'other'])

/** Everything about one person: rows that hold the value in a personal column, and rows of other tables that point at those. */
export async function findPerson(session: DbSession, engine: SqlEngine, schema: string, value: string, personal: Pick<PeopleColumn, 'table' | 'column' | 'kind'>[], signal: AbortSignal): Promise<PersonFound> {
  const wanted = value.trim()
  if (!wanted) throw new DbError('Enter an email address, a phone number or another value that belongs to one person.')
  const tables = (await session.listObjects(schema)).filter((o) => o.kind === 'table').map((o) => o.name)
  const details = new Map<string, TableDetail>()
  const describe = async (table: string): Promise<TableDetail> => { const d = details.get(table) ?? await session.describeTable(schema, table); details.set(table, d); return d }
  const notes: string[] = []
  const found = new Map<string, { rows: Map<string, (string | null)[]>; conditions: string[]; by?: string; guessed?: true }>()
  let total = 0
  const read = async (table: string, condition: string, more: { by?: string; guessed?: true }): Promise<Record<string, string | null>[]> => {
    signal.throwIfAborted()
    const { columns, rowKey } = await describe(table)
    const [set] = await session.execute(`SELECT ${columns.map((c) => quoteIdent(c.name, engine)).join(', ')} FROM ${qualified(schema, table, engine)} WHERE ${condition}`, { maxRows: MOST + 1 })
    const one = found.get(table) ?? { rows: new Map<string, (string | null)[]>(), conditions: [] as string[], ...more }
    const fresh: Record<string, string | null>[] = []
    for (const cells of set!.rows) {
      const row = cells.map((c) => (c !== null && isClipped(c) ? `${c.preview}… (${c.bytes} bytes)` : c))
      const at = rowKey.length ? JSON.stringify(rowKey.map((k) => row[columns.findIndex((c) => c.name === k)])) : JSON.stringify(row)
      if (one.rows.has(at)) continue
      one.rows.set(at, row)
      fresh.push(Object.fromEntries(columns.map((c, i) => [c.name, row[i]!])))
    }
    if (!fresh.length) return fresh
    one.conditions.push(condition)
    found.set(table, one)
    total += fresh.length
    if (total > MOST) throw new DbError(`More than ${MOST.toLocaleString('en-US')} rows belong to this value, so it does not name one person.`)
    return fresh
  }
  const queue: { table: string; rows: Record<string, string | null>[] }[] = []
  for (const { table, column, kind } of personal) {
    if (!NAMES_ONE.has(kind) || !tables.includes(table)) continue
    const c = (await describe(table)).columns.find((x) => x.name === column)
    if (!c || (c.kind === 'number' && !/^-?\d+(?:\.\d+)?$/.test(wanted)) || !['text', 'number'].includes(c.kind)) continue
    const name = quoteIdent(column, engine)
    const as = literal(wanted, c.kind, engine)
    const rows = await read(table, c.kind === 'text' && (engine === 'postgres' || engine === 'oracle' || isFile(engine)) ? `LOWER(${name}) = LOWER(${as})` : `${name} = ${as}`, { by: column })
    if (rows.length) queue.push({ table, rows })
  }
  const names: Record<string, string[]> = queue.length ? await session.columnNames(schema) : {}
  while (queue.length) {
    const { table, rows } = queue.shift()!
    const here = await describe(table)
    for (const other of tables) {
      const byKey = here.referencedBy.some((r) => r.table === other && r.schema === schema)
      const byName = here.rowKey.length === 1 && other !== table ? names[other]?.filter((c) => linkByName(c, [table])) ?? [] : []
      if (!byKey && !byName.length) continue
      const there = await describe(other)
      const links = there.foreignKeys.filter((k) => k.refTable === table && k.refSchema === schema).map((k) => ({ columns: k.columns, to: k.refColumns, guessed: false }))
      const kindOf = (d: TableDetail, c: string): string | undefined => d.columns.find((x) => x.name === c)?.kind
      for (const c of byName) if (!there.foreignKeys.some((k) => k.columns.includes(c)) && kindOf(there, c) === kindOf(here, here.rowKey[0]!)) links.push({ columns: [c], to: here.rowKey, guessed: true })
      for (const link of links) {
        const keys = [...new Map(rows.map((r) => link.to.map((c) => r[c] ?? null)).filter((k) => k.every((v) => v !== null)).map((k) => [JSON.stringify(k), k])).values()]
        const fresh: Record<string, string | null>[] = []
        if (keys.length) for (const condition of conditionsFor({ columns: link.columns, keys }, there, engine)) fresh.push(...(await read(other, condition, link.guessed ? { guessed: true } : {})))
        if (fresh.length) queue.push({ table: other, rows: fresh })
      }
    }
  }

  // Rows that point at others have to go first.
  const order: string[] = []
  const visit = async (table: string, above: string[]): Promise<void> => {
    if (order.includes(table) || above.includes(table)) return
    for (const other of found.keys()) if (other !== table && ((await describe(other)).foreignKeys.some((k) => k.refTable === table) || (names[other] ?? []).some((c) => linkByName(c, [table])))) await visit(other, [...above, table])
    order.push(table)
  }
  for (const table of found.keys()) await visit(table, [])
  /** Exactly the rows that were found, by key where there is one. */
  const conditions = async (table: string): Promise<string[]> => {
    const { rows, conditions: own } = found.get(table)!
    const d = await describe(table)
    return d.rowKey.length ? conditionsFor({ columns: d.rowKey, keys: [...rows.values()].map((r) => d.rowKey.map((k) => r[d.columns.findIndex((c) => c.name === k)] ?? null)) }, d, engine) : own
  }
  const remove: string[] = []
  const blank: string[] = []
  for (const table of order) {
    const d = await describe(table)
    const at = qualified(schema, table, engine)
    const all = await conditions(table)
    for (const c of all) remove.push(`DELETE FROM ${at} WHERE ${c};`)
    const sets = personal.filter((p) => p.table === table).flatMap((p) => {
      const c = d.columns.find((x) => x.name === p.column)!
      if (c.generated || d.rowKey.includes(c.name)) return []
      const name = quoteIdent(c.name, engine)
      if (c.nullable) return [`${name} = NULL`]
      if (c.kind !== 'text') { notes.push(`${table}.${c.name} must have a value, so it stays when personal data is emptied.`); return [] }
      // It may have to be different in every row.
      const key = d.rowKey.length === 1 ? quoteIdent(d.rowKey[0]!, engine) : ''
      return [`${name} = ${!key ? "'removed'" : engine === 'mysql' || engine === 'mssql' ? `CONCAT('removed-', ${key})` : `'removed-' || ${key}`}`]
    })
    if (sets.length) for (const c of all) blank.push(`UPDATE ${at} SET ${sets.join(', ')} WHERE ${c};`)
  }
  return {
    tables: order.toReversed().map((name): PersonTable => { const { rows, by, guessed } = found.get(name)!; return { name, columns: details.get(name)!.columns.map((c) => c.name), rows: [...rows.values()], ...(by ? { by } : {}), ...(guessed ? { guessed } : {}) } }),
    remove: remove.join('\n'), blank: blank.join('\n'), notes,
  }
}
