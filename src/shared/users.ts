/** Database users and what they may do, and the SQL that changes it. */
import { oracleWord } from './oracle'
import { literal, qualified, quoteIdent } from './sql'
import type { Engine, ServerInfo } from './types'

/** PostgreSQL users and MariaDB roles have no host. For SQL Server it is the database that a role or a user without a login lives in. */
export interface Account { name: string; host: string }
export interface DbUser extends Account {
  /** A role holds rights for others and does not sign in. */
  role: boolean
  /** MySQL locks an account. PostgreSQL takes its LOGIN away. */
  locked: boolean
  superuser: boolean
  createDb: boolean
  createRole: boolean
  memberOf: Account[]
  /** The server needs it, so it is only shown. */
  system: boolean
  /** SQL Server: the users that belong to a login, in every database that can be read. */
  users?: { database: string; name: string }[]
  /** SQL Server: signs in with Windows, a certificate or not at all, so it has no password here. */
  noPassword?: boolean
}
export interface UsersInfo {
  users: DbUser[]
  /** The account of this connection. */
  self: Account
  dialect: Dialect
}
export interface Dialect {
  engine: Engine
  flavor: ServerInfo['flavor']
  roles: boolean
  /** The server takes a backslash in text as it is. */
  literalBackslash: boolean
  /** The server takes _ and % in the database of a grant as they are, not as wildcards. */
  literalNames: boolean
  /** Rights that hold for the whole server. */
  serverRights: string[]
  /** SQL Server: the database whose users, roles and rights are shown. */
  database?: string
}
export type ScopeKind = 'server' | 'database' | 'schema' | 'table'
export interface Scope {
  kind: ScopeKind
  /** For MySQL as the server stores it, which can be a pattern. */
  database: string
  /** A schema or a table. */
  name: string
  /** For a PostgreSQL schema, `some` means that only part of its tables have it. */
  rights: Record<string, 'all' | 'some'>
  /** Rights that everyone on the server has. */
  everyone: string[]
  /** PostgreSQL: how many tables the schema has. */
  tables?: number
  /** PostgreSQL: rights on tables that the person connected here makes later. */
  future?: string[]
}
export interface UserRights {
  scopes: Scope[]
  /** Grants that can only be shown, such as those on single columns. */
  other: string[]
}
export interface UserDraft {
  name: string
  host: string
  role: boolean
  password: string
  locked: boolean
  superuser: boolean
  createDb: boolean
  createRole: boolean
  memberOf: Account[]
  scopes: Scope[]
  /** SQL Server: the name of the login's user in the database that is shown, or empty when it has none. */
  user?: string
  noPassword?: boolean
}

const DATA = ['SELECT', 'INSERT', 'UPDATE', 'DELETE']
const PG_TABLE = [...DATA, 'TRUNCATE', 'REFERENCES', 'TRIGGER']
/** Stands for USAGE and SELECT on every sequence, which adding rows to numbered tables needs. */
export const SEQUENCES = 'SEQUENCES'
const MY_TABLE = [...DATA, 'CREATE', 'ALTER', 'DROP', 'INDEX', 'REFERENCES', 'TRIGGER', 'CREATE VIEW', 'SHOW VIEW']
const MY_DATABASE = [...MY_TABLE, 'EXECUTE', 'CREATE ROUTINE', 'ALTER ROUTINE', 'EVENT', 'CREATE TEMPORARY TABLES', 'LOCK TABLES']
export const GRANT_OPTION = 'GRANT OPTION'
const MS_DATABASE = ['CONNECT', ...DATA, 'EXECUTE', 'REFERENCES', 'ALTER', 'CREATE TABLE', 'CREATE VIEW', 'CREATE PROCEDURE', 'CREATE FUNCTION', 'VIEW DEFINITION']
const MS_SCHEMA = [...DATA, 'EXECUTE', 'REFERENCES', 'ALTER', 'VIEW DEFINITION']
const ORA_SERVER = ['CREATE SESSION', 'CREATE TABLE', 'CREATE VIEW', 'CREATE MATERIALIZED VIEW', 'CREATE SEQUENCE', 'CREATE PROCEDURE', 'CREATE TRIGGER', 'CREATE TYPE', 'CREATE SYNONYM', 'CREATE JOB', 'UNLIMITED TABLESPACE', ...DATA.map((r) => `${r} ANY TABLE`), 'EXECUTE ANY PROCEDURE', 'CREATE USER', 'ALTER USER', 'DROP USER']
const CH_TABLE = ['SELECT', 'INSERT', 'ALTER', 'CREATE TABLE', 'DROP TABLE', 'TRUNCATE', 'OPTIMIZE']
const CH_DATABASE = [...CH_TABLE, 'CREATE VIEW', 'DROP VIEW', 'CREATE DICTIONARY', 'DROP DICTIONARY', 'dictGet', 'SHOW']
const CH_SERVER = [...CH_DATABASE, 'CREATE DATABASE', 'DROP DATABASE', 'CREATE TEMPORARY TABLE', 'KILL QUERY', 'BACKUP', 'SYSTEM', 'ACCESS MANAGEMENT', 'CLUSTER']
const ORA_TABLE = [...DATA, 'ALTER', 'INDEX', 'REFERENCES']

/** The name that a new account gets on the server. */
export const accountName = (name: string, d: Dialect): string => (d.engine === 'oracle' ? oracleWord(name) : name)

/** The rights that can be given at this level. */
export function rightsFor(kind: ScopeKind, d: Dialect): string[] {
  if (d.engine === 'postgres') return kind === 'database' ? ['CONNECT', 'CREATE', 'TEMPORARY'] : ['USAGE', 'CREATE', ...PG_TABLE, SEQUENCES]
  if (d.engine === 'mssql') return kind === 'database' ? MS_DATABASE : MS_SCHEMA
  if (d.engine === 'oracle') return kind === 'server' ? ORA_SERVER : ORA_TABLE
  if (d.engine === 'clickhouse') return kind === 'server' ? CH_SERVER : kind === 'database' ? CH_DATABASE : CH_TABLE
  if (kind === 'server') return [...new Set([...MY_DATABASE, ...d.serverRights])]
  return [...(kind === 'table' ? MY_TABLE : MY_DATABASE), ...(d.flavor === 'MariaDB' ? ['DELETE HISTORY'] : [])]
}

export type Preset = 'none' | 'read' | 'write' | 'all'
export function presetRights(preset: Preset, kind: ScopeKind, d: Dialect): string[] {
  if (preset === 'none') return []
  if (preset === 'all') return rightsFor(kind, d)
  if (d.engine === 'postgres') return preset === 'read' ? ['USAGE', 'SELECT'] : ['USAGE', ...DATA, SEQUENCES]
  if (d.engine === 'mssql') return [...(kind === 'database' ? ['CONNECT'] : []), ...(preset === 'read' ? ['SELECT'] : [...DATA, 'EXECUTE'])]
  if (d.engine === 'oracle') return kind === 'table' ? (preset === 'read' ? ['SELECT'] : DATA) : ['CREATE SESSION', ...(preset === 'read' ? ['SELECT'] : DATA).map((r) => `${r} ANY TABLE`)]
  // ClickHouse has no right to change rows as such, only two of the ways to alter a table.
  if (d.engine === 'clickhouse') return preset === 'read' ? ['SELECT', ...(kind === 'table' ? [] : ['dictGet'])] : ['SELECT', 'INSERT', 'ALTER UPDATE', 'ALTER DELETE', ...(kind === 'table' ? [] : ['dictGet'])]
  const view = kind === 'table' ? [] : ['SHOW VIEW']
  return preset === 'read' ? ['SELECT', ...view] : [...DATA, ...view, ...(kind === 'table' ? [] : ['EXECUTE'])]
}
export function presetOf(scope: Scope, d: Dialect): Preset | 'custom' {
  const held = Object.keys(scope.rights)
  if (Object.values(scope.rights).includes('some')) return 'custom'
  return (['none', 'read', 'write', 'all'] as const).find((p) => {
    const want = presetRights(p, scope.kind, d)
    return want.length === held.length && want.every((r) => scope.rights[r])
  }) ?? 'custom'
}
export const allOf = (rights: string[]): Scope['rights'] => Object.fromEntries(rights.map((r) => [r, 'all' as const]))

export const sameAccount = (a: Account, b: Account): boolean => a.name === b.name && a.host === b.host
export const accountLabel = (a: Account): string => (a.host ? `${a.name || '(anyone)'}@${a.host}` : a.name)
/** What a stored MySQL database pattern looks like to a person. */
export const databaseLabel = (stored: string, d: Dialect): string => (d.engine === 'mysql' && !d.literalNames ? stored.replace(/\\([_%])/g, '$1') : stored)
export const storedDatabase = (name: string, d: Dialect): string => (d.engine === 'mysql' && !d.literalNames ? name.replace(/[_%]/g, '\\$&') : name)
export const scopeId = (s: Pick<Scope, 'kind' | 'database' | 'name'>): string => JSON.stringify([s.kind, s.database, s.name])

const GRANT = /^GRANT ([^]+?) ON (\*|`(?:[^`]|``)+`)\.(\*|`(?:[^`]|``)+`) TO /
const unquote = (name: string): string => (name === '*' ? '' : name.slice(1, -1).replaceAll('``', '`'))

/** Reads SHOW GRANTS. Whatever it does not understand is kept as text, without password hashes. */
export function parseMysqlGrants(lines: string[], account: Account, d: Dialect): UserRights & { memberOf: Account[] } {
  const scopes = new Map<string, Scope>()
  const other: string[] = []
  const memberOf: Account[] = []
  const owner = `\`${account.name.replaceAll('`', '``')}\``
  for (const raw of lines) {
    const line = raw.replace(/ IDENTIFIED (?:BY PASSWORD|VIA|WITH) [^]*?(?= REQUIRE | WITH |$)/, '')
    if (/^GRANT PROXY |^SET DEFAULT ROLE /.test(line)) continue
    // MariaDB also lists what the roles of an account may do.
    const to = / TO ((?:`(?:[^`]|``)*`))(?:@`(?:[^`]|``)*`)?(?: |$)/.exec(line)
    if (to && to[1] !== owner) continue
    const found = GRANT.exec(line)
    if (!found) {
      const roles = /^GRANT ((?:`(?:[^`]|``)+`(?:@`(?:[^`]|``)+`)?,?\s*)+) TO /.exec(line)
      if (roles) for (const m of roles[1]!.matchAll(/(`(?:[^`]|``)+`)(?:@(`(?:[^`]|``)+`))?/g)) memberOf.push({ name: unquote(m[1]!), host: m[2] ? unquote(m[2]) : '' })
      else other.push(line)
      continue
    }
    const database = unquote(found[2]!)
    // Tables are named exactly, only the database level uses patterns.
    const name = unquote(found[3]!)
    const kind: ScopeKind = !database ? 'server' : name ? 'table' : 'database'
    const scope = scopes.get(scopeId({ kind, database, name })) ?? { kind, database, name, rights: {}, everyone: [] }
    const add = (r: string): void => { scope.rights[r] = 'all' }
    for (const right of found[1]!.split(/,\s*(?![^(]*\))/)) {
      const word = right.trim().toUpperCase()
      if (word === 'USAGE') continue
      if (word === 'ALL PRIVILEGES') rightsFor(kind, d).forEach(add)
      else if (word.includes('(')) other.push(`${right.trim()} ON ${database}.${name}`)
      else add(word)
    }
    if (/ WITH GRANT OPTION$/.test(line)) add(GRANT_OPTION)
    if (Object.keys(scope.rights).length) scopes.set(scopeId(scope), scope)
  }
  return { scopes: [...scopes.values()], other, memberOf }
}

const MASK = '••••••'
function textSql(value: string, d: Dialect): string {
  // Oracle writes a password like a name, and has no way to write a quote inside it.
  if (d.engine === 'oracle') {
    if (/["\0]/.test(value)) throw new Error('Oracle does not take a double quote in a password.')
    return `"${value}"`
  }
  if (d.engine === 'postgres' || d.engine === 'mssql') return literal(value, 'text', d.engine)
  if (value.includes('\0')) throw new Error('This cannot contain a NUL character.')
  return `'${(d.literalBackslash ? value : value.replaceAll('\\', '\\\\')).replaceAll("'", "''")}'`
}
export const accountSql = (a: Account, d: Dialect): string => (d.engine === 'oracle' ? quoteIdent(a.name, 'oracle') : d.engine === 'postgres' || d.engine === 'mssql' || d.engine === 'clickhouse' ? quoteIdent(a.name, d.engine) : a.host ? `${textSql(a.name, d)}@${textSql(a.host, d)}` : quoteIdent(a.name, 'mysql'))

function scopeSql(before: Scope | undefined, after: Scope, account: string, d: Dialect): string[] {
  const had = before?.rights ?? {}
  // Giving a right that part of the tables have is a change. Leaving it at that is not.
  const add = Object.keys(after.rights).filter((r) => after.rights[r] === 'all' && had[r] !== 'all')
  const remove = Object.keys(had).filter((r) => !after.rights[r])
  const out: string[] = []
  if (d.engine === 'mysql') {
    const on = after.kind === 'server' ? '*.*' : `${quoteIdent(after.database, 'mysql')}.${after.kind === 'table' ? quoteIdent(after.name, 'mysql') : '*'}`
    if (remove.length) out.push(`REVOKE ${remove.join(', ')} ON ${on} FROM ${account}`)
    if (add.length) {
      const plain = add.filter((r) => r !== GRANT_OPTION)
      const all = plain.length > 1 && !Object.keys(had).length && rightsFor(after.kind, d).every((r) => plain.includes(r))
      out.push(`GRANT ${all ? 'ALL PRIVILEGES' : plain.join(', ') || 'USAGE'} ON ${on} TO ${account}${add.includes(GRANT_OPTION) ? ' WITH GRANT OPTION' : ''}`)
    }
    return out
  }
  if (d.engine === 'clickhouse') {
    const on = after.kind === 'server' ? '*.*' : `${quoteIdent(after.database, 'clickhouse')}.${after.kind === 'table' ? quoteIdent(after.name, 'clickhouse') : '*'}`
    const plain = (list: string[]): string[] => list.filter((r) => r !== GRANT_OPTION)
    const kept = plain(Object.keys(after.rights))
    if (plain(remove).length) out.push(`REVOKE ${plain(remove).join(', ')} ON ${on} FROM ${account}`)
    // Passing on belongs to each right, and not to the account.
    if (remove.includes(GRANT_OPTION) && kept.length) out.push(`REVOKE GRANT OPTION FOR ${kept.join(', ')} ON ${on} FROM ${account}`)
    const give = add.includes(GRANT_OPTION) ? kept : plain(add)
    if (give.length) out.push(`GRANT ${give.join(', ')} ON ${on} TO ${account}${after.rights[GRANT_OPTION] ? ' WITH GRANT OPTION' : ''}`)
    return out
  }
  if (d.engine === 'oracle') {
    const on = after.kind === 'table' ? ` ON ${qualified(after.database, after.name, 'oracle')}` : ''
    if (remove.length) out.push(`REVOKE ${remove.join(', ')}${on} FROM ${account}`)
    if (add.length) out.push(`GRANT ${add.join(', ')}${on} TO ${account}`)
    return out
  }
  if (d.engine === 'mssql') {
    const on = `ON ${after.kind === 'database' ? `DATABASE::${quoteIdent(after.database, 'mssql')}` : `SCHEMA::${quoteIdent(after.name, 'mssql')}`}`
    if (remove.length) out.push(`REVOKE ${remove.join(', ')} ${on} FROM ${account}`)
    if (add.length) out.push(`GRANT ${add.join(', ')} ${on} TO ${account}`)
    return out
  }
  if (after.kind === 'database') {
    const on = `ON DATABASE ${quoteIdent(after.database, 'postgres')}`
    if (remove.length) out.push(`REVOKE ${remove.join(', ')} ${on} FROM ${account}`)
    if (add.length) out.push(`GRANT ${add.join(', ')} ${on} TO ${account}`)
    return out
  }
  const schema = quoteIdent(after.name, 'postgres')
  const onTables = (list: string[]): string[] => list.filter((r) => PG_TABLE.includes(r))
  const onSchema = (list: string[]): string[] => list.filter((r) => r === 'USAGE' || r === 'CREATE')
  const each = (list: string[], verb: 'GRANT' | 'REVOKE'): void => {
    const who = `${verb === 'GRANT' ? 'TO' : 'FROM'} ${account}`
    if (onSchema(list).length) out.push(`${verb} ${onSchema(list).join(', ')} ON SCHEMA ${schema} ${who}`)
    if (onTables(list).length) out.push(`${verb} ${onTables(list).join(', ')} ON ALL TABLES IN SCHEMA ${schema} ${who}`)
    if (list.includes(SEQUENCES)) out.push(`${verb} USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} ${who}`)
  }
  each(remove, 'REVOKE')
  each(add, 'GRANT')
  const later = (list: string[], verb: 'GRANT' | 'REVOKE'): void => {
    const who = `${verb === 'GRANT' ? 'TO' : 'FROM'} ${account}`
    if (onTables(list).length) out.push(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} ${verb} ${onTables(list).join(', ')} ON TABLES ${who}`)
    if (list.includes(SEQUENCES)) out.push(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} ${verb} USAGE, SELECT ON SEQUENCES ${who}`)
  }
  const was = before?.future ?? []
  const will = after.future ?? []
  later(was.filter((r) => !will.includes(r)), 'REVOKE')
  later(will.filter((r) => !was.includes(r)), 'GRANT')
  return out
}

/** Rights on tables made later follow the ones chosen for the tables there are. */
export const futureRights = (rights: Scope['rights']): string[] => [...PG_TABLE, SEQUENCES].filter((r) => rights[r] === 'all')

export const draftOf = (user: DbUser, scopes: Scope[], d?: Dialect): UserDraft => ({
  ...(d?.engine === 'mssql' ? { user: user.host ? user.name : (user.users?.find((u) => u.database === d.database)?.name ?? ''), noPassword: user.noPassword ?? false } : {}),
  name: user.name, host: user.host, role: user.role, password: '', locked: user.locked, superuser: user.superuser, createDb: user.createDb, createRole: user.createRole, memberOf: user.memberOf, scopes,
})
export const blankUser = (d: Dialect, scopes: Scope[]): UserDraft => ({
  name: '', host: d.engine === 'mysql' ? '%' : '', role: false, password: '', locked: false, superuser: false, createDb: false, createRole: false, memberOf: [], scopes,
})

/** A login needs a user in a database before it can have rights there, and that user can always connect. */
export function withAccess(before: UserDraft | null, after: UserDraft, d: Dialect): UserDraft {
  if (d.engine !== 'mssql' || after.role || before?.user || after.host) return after
  if (!after.memberOf.length && !after.scopes.some((s) => Object.keys(s.rights).length)) return after
  return { ...after, user: after.user || after.name, scopes: after.scopes.map((s) => (s.kind === 'database' ? { ...s, rights: { CONNECT: 'all', ...s.rights } } : s)) }
}

function mssqlUserSql(before: UserDraft | null, draft: UserDraft, d: Dialect, mask: boolean): string[] {
  const out: string[] = []
  const after = withAccess(before, draft, d)
  const login = quoteIdent(after.name, 'mssql')
  const password = after.password ? (mask ? (d.engine === 'oracle' ? `"${MASK}"` : `'${MASK}'`) : textSql(after.password, d)) : ''
  if (!before) out.push(after.role ? `CREATE ROLE ${login}` : `CREATE LOGIN ${login} WITH PASSWORD = ${password}`)
  else if (password) out.push(`ALTER ${after.host ? 'USER' : 'LOGIN'} ${login} WITH PASSWORD = ${password}`)
  if ((before?.locked ?? false) !== after.locked) out.push(`ALTER LOGIN ${login} ${after.locked ? 'DISABLE' : 'ENABLE'}`)
  for (const [now, was, role] of [[after.superuser, before?.superuser, 'sysadmin'], [after.createDb, before?.createDb, 'dbcreator']] as const) {
    if (now !== (was ?? false)) out.push(`ALTER SERVER ROLE ${role} ${now ? 'ADD' : 'DROP'} MEMBER ${login}`)
  }
  const user = quoteIdent(after.role || after.host ? after.name : after.user || after.name, 'mssql')
  if (!after.role && !after.host && !before?.user && after.user) out.push(`CREATE USER ${user} FOR LOGIN ${login}`)
  const old = new Map((before?.scopes ?? []).map((s) => [scopeId(s), s]))
  for (const s of after.scopes) {
    // Making the user already lets it connect.
    const was = old.get(scopeId(s)) ?? { ...s, rights: {} }
    const made = !after.role && !before?.user && s.kind === 'database' && !after.host
    out.push(...scopeSql(made ? { ...was, rights: { ...was.rights, CONNECT: 'all' } } : was, made && after.user ? { ...s, rights: { ...s.rights, CONNECT: 'all' } } : made ? { ...s, rights: { CONNECT: 'all' } } : s, user, d))
  }
  const roles = before?.memberOf ?? []
  for (const r of roles) if (!after.memberOf.some((x) => sameAccount(x, r))) out.push(`ALTER ROLE ${quoteIdent(r.name, 'mssql')} DROP MEMBER ${user}`)
  for (const r of after.memberOf) if (!roles.some((x) => sameAccount(x, r))) out.push(`ALTER ROLE ${quoteIdent(r.name, 'mssql')} ADD MEMBER ${user}`)
  return out
}

/** The statements that turn `before` into `after`, or that create the account. `mask` hides the password, to show them. */
export function userSql(before: UserDraft | null, after: UserDraft, d: Dialect, mask = false): string[] {
  if (d.engine === 'mssql') return mssqlUserSql(before, after, d, mask)
  const out: string[] = []
  const postgres = d.engine === 'postgres'
  const host = after.role && d.flavor === 'MariaDB' ? '' : after.host
  const account = accountSql({ name: before ? after.name : accountName(after.name, d), host }, d)
  const password = after.password ? (mask ? (d.engine === 'oracle' ? `"${MASK}"` : `'${MASK}'`) : textSql(after.password, d)) : ''
  if (postgres) {
    const flag = (on: boolean, word: string): string => `${on ? '' : 'NO'}${word}`
    const can = (u: UserDraft): boolean => !u.role && !u.locked
    const options = [
      ...(!before || can(before) !== can(after) ? [flag(can(after), 'LOGIN')] : []),
      ...((before?.superuser ?? false) !== after.superuser ? [flag(after.superuser, 'SUPERUSER')] : []),
      ...((before?.createDb ?? false) !== after.createDb ? [flag(after.createDb, 'CREATEDB')] : []),
      ...((before?.createRole ?? false) !== after.createRole ? [flag(after.createRole, 'CREATEROLE')] : []),
      ...(password ? [`PASSWORD ${password}`] : []),
    ]
    if (options.length) out.push(`${before ? 'ALTER' : 'CREATE'} ROLE ${account} ${options.join(' ')}`)
  } else if (!before) {
    out.push(after.role ? `CREATE ROLE ${account}` : `CREATE USER ${account} IDENTIFIED BY ${password}`)
  } else {
    if (password) out.push(`ALTER USER ${account} IDENTIFIED BY ${password}`)
    if (before.locked !== after.locked) out.push(`ALTER USER ${account} ACCOUNT ${after.locked ? 'LOCK' : 'UNLOCK'}`)
  }
  const old = new Map((before?.scopes ?? []).map((s) => [scopeId(s), s]))
  for (const s of after.scopes) {
    out.push(...scopeSql(old.get(scopeId(s)), s, account, d))
    old.delete(scopeId(s))
  }
  for (const s of old.values()) out.push(...scopeSql(s, { ...s, rights: {}, future: [] }, account, d))
  const roles = before?.memberOf ?? []
  const left = roles.filter((r) => !after.memberOf.some((x) => sameAccount(x, r)))
  const joined = after.memberOf.filter((r) => !roles.some((x) => sameAccount(x, r)))
  for (const r of left) out.push(`REVOKE ${accountSql(r, d)} FROM ${account}`)
  for (const r of joined) out.push(`GRANT ${accountSql(r, d)} TO ${account}`)
  // Without this the rights of a role only count after SET ROLE.
  if (joined.length && !after.role && d.flavor === 'MySQL') out.push(`SET DEFAULT ROLE ALL TO ${account}`)
  if (joined.length && !after.role && d.flavor === 'MariaDB' && after.memberOf.length === 1) out.push(`SET DEFAULT ROLE ${accountSql(joined[0]!, d)} FOR ${account}`)
  return out
}

/**
 * PostgreSQL refuses to drop a role that still has rights, so those go first. SQL Server would leave
 * the users of a login behind in each database. `members` are those of a role, which must leave it.
 */
export function dropUserSql(user: DbUser, scopes: Scope[], d: Dialect, members: string[] = []): string[] {
  const account = accountSql(user, d)
  if (d.engine === 'mssql') {
    if (user.role) return [...members.map((m) => `ALTER ROLE ${account} DROP MEMBER ${quoteIdent(m, 'mssql')}`), `DROP ROLE ${account}`]
    if (user.host) return [`DROP USER ${account}`]
    return [...(user.users ?? []).filter((u) => u.name !== 'dbo').map((u) => `EXEC ${quoteIdent(u.database, 'mssql')}.sys.sp_executesql ${literal(`DROP USER ${quoteIdent(u.name, 'mssql')}`, 'text', 'mssql')}`), `DROP LOGIN ${account}`]
  }
  if (d.engine !== 'postgres') return [`DROP ${user.role ? 'ROLE' : 'USER'} ${account}`]
  return [...scopes.flatMap((s) => scopeSql(s, { ...s, rights: {}, future: [] }, account, d)), `DROP ROLE ${account}`]
}

export function userProblem(before: UserDraft | null, draft: UserDraft, users: DbUser[], d: Dialect): string | null {
  if (d.engine === 'oracle' && draft.password.includes('"')) return 'Oracle does not take a double quote in a password.'
  if (before) return null
  if (!draft.name.trim()) return 'Give the user a name.'
  if (d.engine === 'mysql' && !draft.role && !draft.host.trim()) return 'Say where the user can connect from. % means anywhere.'
  const account = { name: accountName(draft.name, d), host: draft.role && d.flavor === 'MariaDB' ? '' : draft.host }
  if (users.some((u) => sameAccount(u, account))) return `${accountLabel(account)} already exists.`
  if (!draft.role && !draft.password) return 'Set a password.'
  return null
}
