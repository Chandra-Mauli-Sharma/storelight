import { isFile, type Engine } from '../shared/types'
import { accountSql, GRANT_OPTION, parseMysqlGrants, SEQUENCES, type Account, type DbUser, type Dialect, type Scope, type UserRights, type UsersInfo } from '../shared/users'
import { literal, quoteIdent } from '../shared/sql'
import type { DbSession } from './driver'
import { DbError } from './errors'

type Rows = (string | null)[][]
const reader = (session: DbSession) => async (sql: string): Promise<Rows> => {
  const [set] = await session.execute(sql, { maxRows: 100_000 })
  return (set?.rows ?? []) as Rows
}
/** Tables and columns that only some servers have. */
const maybe = (session: DbSession) => (sql: string): Promise<Rows | null> => reader(session)(sql).catch(() => {
  if (!session.alive) throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
  return null
})

export async function readUsers(session: DbSession, engine: Engine): Promise<UsersInfo> {
  if (isFile(engine)) throw new DbError('A database file has no users.')
  if (engine === 'mssql') return mssqlUsers(session)
  if (engine === 'oracle') return oracleUsers(session)
  if (engine === 'clickhouse') return clickhouseUsers(session)
  const read = reader(session)
  const { flavor } = await session.serverInfo()
  if (engine === 'postgres') {
    const members = await read('SELECT m.member::text, r.rolname FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.roleid ORDER BY r.rolname')
    const [self] = await read('SELECT current_user::text')
    const users = await read(
      `SELECT oid::text, rolname, rolcanlogin::text, rolsuper::text, rolcreatedb::text, rolcreaterole::text FROM pg_catalog.pg_roles ORDER BY rolname ~ '^pg_', rolname`,
    )
    return {
      self: { name: self![0]!, host: '' },
      dialect: { engine, flavor, roles: true, literalBackslash: false, literalNames: true, serverRights: [] },
      users: users.map(([oid, name, login, superuser, createDb, createRole]): DbUser => ({
        name: name!, host: '', role: login !== 'true', locked: false, superuser: superuser === 'true', createDb: createDb === 'true', createRole: createRole === 'true',
        memberOf: [...new Set(members.filter((m) => m[0] === oid).map((m) => m[1]!))].map((n) => ({ name: n, host: '' })), system: name!.startsWith('pg_'),
      })),
    }
  }

  const attempt = maybe(session)
  const maria = flavor === 'MariaDB'
  const users = maria
    ? await read(`SELECT User, Host, Super_priv, is_role, '' FROM mysql.user ORDER BY User, Host`)
    // MySQL does not mark roles. CREATE ROLE makes an account that is locked, expired and without a password.
    : await read(`SELECT User, Host, Super_priv, IF(account_locked = 'Y' AND password_expired = 'Y' AND authentication_string = '', 'Y', 'N'), account_locked FROM mysql.user ORDER BY User, Host`)
  const locked = new Set((maria ? await attempt(`SELECT CONCAT(User, '@', Host) FROM mysql.global_priv WHERE JSON_VALUE(Priv, '$.account_locked') = 1`) : null)?.map((r) => r[0]))
  const edges = await attempt(maria ? `SELECT User, Host, Role, '' FROM mysql.roles_mapping` : 'SELECT TO_USER, TO_HOST, FROM_USER, FROM_HOST FROM mysql.role_edges')
  const usedAsRole = new Set(edges?.map((e) => `${e[2]}@${e[3]}`))
  const [now] = await read('SELECT CURRENT_USER(), @@sql_mode')
  const at = now![0]!.lastIndexOf('@')
  const partial = await attempt('SELECT @@partial_revokes')
  const available = (await attempt('SHOW PRIVILEGES')) ?? []
  const dialect: Dialect = {
    engine, flavor, roles: edges !== null, literalBackslash: now![1]!.includes('NO_BACKSLASH_ESCAPES'), literalNames: partial?.[0]?.[0] === '1',
    serverRights: available.map((r) => r[0]!.toUpperCase()).filter((r) => !['PROXY', 'USAGE', 'GRANT OPTION'].includes(r)),
  }
  return {
    self: { name: now![0]!.slice(0, at), host: now![0]!.slice(at + 1) },
    dialect,
    users: users.map(([name, host, superuser, role, lock]): DbUser => {
      const isRole = role === 'Y' || (!maria && lock === 'Y' && usedAsRole.has(`${name}@${host}`))
      return {
        name: name!, host: host!, role: isRole, locked: !isRole && (lock === 'Y' || locked.has(`${name}@${host}`)), superuser: superuser === 'Y', createDb: false, createRole: false,
        memberOf: (edges ?? []).filter((e) => e[0] === name && e[1] === host).map((e) => ({ name: e[2]!, host: e[3]! })),
        system: /^(?:mysql\.(?:sys|session|infoschema)|mariadb\.sys)$/.test(name!) || (maria && name === 'PUBLIC' && !host),
      }
    }),
  }
}

export async function readRights(session: DbSession, engine: Engine, account: Account, dialect: Dialect): Promise<UserRights> {
  if (engine === 'mssql') return mssqlRights(session, account, dialect)
  if (engine === 'oracle') return oracleRights(session, account)
  if (engine === 'clickhouse') return clickhouseRights(session, account)
  const read = reader(session)
  if (engine === 'mysql') {
    const lines = (await read(`SHOW GRANTS FOR ${accountSql(account, dialect)}`)).map((r) => r[0]!)
    const { scopes, other } = parseMysqlGrants(lines, account, dialect)
    return { scopes, other }
  }
  // An empty name reads what everyone has, for an account that is still to be made.
  const [found] = account.name ? await read(`SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname = ${literal(account.name, 'text', 'postgres')}`) : [['0']]
  if (!found) throw new DbError(`${account.name} no longer exists.`, { code: 'NOT_FOUND' })
  const id = `${found[0]}::oid`
  const fill = (scopes: Map<string, Scope>, rows: Rows): void => {
    for (const [name, right, everyone] of rows) {
      const scope = scopes.get(name!)
      if (everyone === 'true') scope?.everyone.push(right!)
      else if (scope) scope.rights[right!] = 'all'
    }
  }
  const databases = new Map((await read('SELECT datname FROM pg_catalog.pg_database WHERE NOT datistemplate ORDER BY datname')).map(([n]) => [n!, { kind: 'database', database: n!, name: '', rights: {}, everyone: [] } as Scope]))
  fill(databases, await read(
    `SELECT d.datname, a.privilege_type, (a.grantee = 0)::text FROM pg_catalog.pg_database d, LATERAL pg_catalog.aclexplode(coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))) a WHERE a.grantee IN (0, ${id})`,
  ))
  const own = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`
  const [here] = await read('SELECT current_database()::text')
  const schemas = new Map((await read(
    `SELECT n.nspname, (SELECT count(*) FROM pg_catalog.pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f'))::text FROM pg_catalog.pg_namespace n WHERE ${own} ORDER BY n.nspname <> 'public', n.nspname`,
  )).map(([n, tables]) => [n!, { kind: 'schema', database: here![0]!, name: n!, rights: {}, everyone: [], tables: Number(tables), future: [] } as Scope]))
  fill(schemas, await read(
    `SELECT n.nspname, a.privilege_type, (a.grantee = 0)::text FROM pg_catalog.pg_namespace n, LATERAL pg_catalog.aclexplode(coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a WHERE ${own} AND a.grantee IN (0, ${id})`,
  ))
  for (const [name, right, held, all] of await read(
    `SELECT n.nspname, CASE WHEN c.relkind = 'S' THEN '${SEQUENCES}' ELSE a.privilege_type END, count(DISTINCT c.oid)::text,
       (SELECT count(*) FROM pg_catalog.pg_class x WHERE x.relnamespace = n.oid AND CASE WHEN min(c.relkind::text) = 'S' THEN x.relkind = 'S' ELSE x.relkind IN ('r', 'p', 'v', 'm', 'f') END)::text
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
       LATERAL pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char", c.relowner))) a
     WHERE ${own} AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND a.grantee = ${id}
       AND (CASE WHEN c.relkind = 'S' THEN a.privilege_type = 'USAGE' ELSE a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER') END)
     GROUP BY n.oid, n.nspname, 2, c.relkind = 'S'`,
  )) schemas.get(name!)!.rights[right!] = held === all ? 'all' : 'some'
  for (const [name, right] of await read(
    `SELECT n.nspname, CASE WHEN d.defaclobjtype = 'S' THEN '${SEQUENCES}' ELSE a.privilege_type END
     FROM pg_catalog.pg_default_acl d JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace, LATERAL pg_catalog.aclexplode(d.defaclacl) a
     WHERE a.grantee = ${id} AND d.defaclrole = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user) AND ((d.defaclobjtype = 'r' AND a.privilege_type <> 'MAINTAIN') OR (d.defaclobjtype = 'S' AND a.privilege_type = 'USAGE'))`,
  )) schemas.get(name!)?.future?.push(right!)
  return { scopes: [...databases.values(), ...schemas.values()], other: [] }
}

/** Only some users may see the accounts of others. */
const asDba = <T>(work: Promise<T>): Promise<T> => work.catch((error: unknown) => {
  if (error instanceof DbError && (error.info.code === 'ORA-00942' || error.info.code === 'ORA-01031')) throw new DbError('This user may not see the accounts of the database.', { code: 'NOT_ALLOWED', hint: 'Connect as SYSTEM, or as a user with the role SELECT_CATALOG_ROLE.' })
  throw error
})

async function oracleUsers(session: DbSession): Promise<UsersInfo> {
  const read = reader(session)
  const users = await asDba(read(`SELECT username, CASE WHEN account_status LIKE '%LOCKED%' THEN 1 ELSE 0 END, DECODE(oracle_maintained, 'Y', 1, 0), CASE WHEN password_versions IS NULL THEN 1 ELSE 0 END FROM dba_users ORDER BY 3, 1`))
  const roles = await asDba(read(`SELECT role, DECODE(oracle_maintained, 'Y', 1, 0) FROM dba_roles ORDER BY 2, 1`))
  const members = await asDba(read('SELECT grantee, granted_role FROM dba_role_privs ORDER BY 2'))
  const [self] = await read(`SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') FROM DUAL`)
  const plain = { host: '', superuser: false, createDb: false, createRole: false }
  const memberOf = (name: string): Account[] => members.filter((m) => m[0] === name).map((m) => ({ name: m[1]!, host: '' }))
  return {
    self: { name: self![0]!, host: '' },
    dialect: { engine: 'oracle', flavor: 'Oracle', roles: true, literalBackslash: true, literalNames: true, serverRights: [] },
    users: [
      ...users.map(([name, locked, system, bare]): DbUser => {
        const own = memberOf(name!)
        return { ...plain, name: name!, role: false, locked: locked === '1', superuser: own.some((r) => r.name === 'DBA'), memberOf: own, system: system === '1', noPassword: bare === '1' }
      }),
      ...roles.map(([name, system]): DbUser => ({ ...plain, name: name!, role: true, locked: false, memberOf: memberOf(name!), system: system === '1' })),
    ].sort((a, b) => Number(a.system) - Number(b.system)),
  }
}

async function oracleRights(session: DbSession, account: Account): Promise<UserRights> {
  const read = reader(session)
  const server: Scope = { kind: 'server', database: '', name: '', rights: {}, everyone: [] }
  // Without this right, a new user could not even connect.
  if (!account.name) return { scopes: [{ ...server, rights: { 'CREATE SESSION': 'all' } }], other: [] }
  const who = literal(account.name, 'text', 'oracle')
  const scopes = new Map<string, Scope>([['', server]])
  const other: string[] = []
  for (const [right] of await asDba(read(`SELECT DISTINCT privilege FROM dba_sys_privs WHERE grantee = ${who} ORDER BY 1`))) server.rights[right!] = 'all'
  for (const [owner, name, right, type] of await asDba(read(`SELECT DISTINCT owner, table_name, privilege, type FROM dba_tab_privs WHERE grantee = ${who} ORDER BY 1, 2, 3`))) {
    if (!/^(?:TABLE|VIEW|MATERIALIZED VIEW)$/.test(type ?? '')) { other.push(`${right} on ${owner}.${name}`); continue }
    const key = JSON.stringify([owner, name])
    const scope = scopes.get(key) ?? { kind: 'table', database: owner!, name: name!, rights: {}, everyone: [] }
    scope.rights[right!] = 'all'
    scopes.set(key, scope)
  }
  for (const [owner, name, column, right] of await asDba(read(`SELECT owner, table_name, column_name, privilege FROM dba_col_privs WHERE grantee = ${who} ORDER BY 1, 2, 3, 4`))) other.push(`${right} on ${owner}.${name} (${column})`)
  return { scopes: [...scopes.values()], other }
}

const asManager = <T>(work: Promise<T>): Promise<T> => work.catch((error: unknown) => {
  if (error instanceof DbError && error.info.code === 'ACCESS_DENIED') throw new DbError('This user may not see the accounts of the server.', { code: 'NOT_ALLOWED', hint: 'Connect as a user with access_management, or ask for GRANT ACCESS MANAGEMENT ON *.*.' })
  throw error
})

async function clickhouseUsers(session: DbSession): Promise<UsersInfo> {
  const read = reader(session)
  const users = await asManager(read('SELECT name, storage, toString(auth_type) FROM system.users ORDER BY name'))
  const roles = await asManager(read('SELECT name, storage FROM system.roles ORDER BY name'))
  const members = await asManager(read('SELECT ifNull(user_name, role_name), granted_role_name, isNull(user_name) FROM system.role_grants ORDER BY 2'))
  const [self] = await read('SELECT currentUser()')
  const plain = { host: '', locked: false, superuser: false, createDb: false, createRole: false }
  const memberOf = (name: string, role: boolean): Account[] => members.filter((m) => m[0] === name && (m[2] === '1') === role).map((m) => ({ name: m[1]!, host: '' }))
  // What is written in a file on the server cannot be changed from here.
  const fixed = (storage: string | null | undefined): boolean => /^(?:users_xml|ldap|config)/i.test(storage ?? '')
  return {
    self: { name: self![0]!, host: '' },
    dialect: { engine: 'clickhouse', flavor: 'ClickHouse', roles: true, literalBackslash: false, literalNames: true, serverRights: [] },
    users: [
      ...users.map(([name, storage, how]): DbUser => ({ ...plain, name: name!, role: false, memberOf: memberOf(name!, false), system: fixed(storage), noPassword: !/password/.test(how ?? '') })),
      ...roles.map(([name, storage]): DbUser => ({ ...plain, name: name!, role: true, memberOf: memberOf(name!, true), system: fixed(storage) })),
    ].sort((a, b) => Number(a.system) - Number(b.system)),
  }
}

async function clickhouseRights(session: DbSession, account: Account): Promise<UserRights> {
  const who = literal(account.name, 'text', 'clickhouse')
  const scopes = new Map<string, Scope>()
  const other: string[] = []
  for (const [right, database, table, column, partly, passes, object] of await asManager(reader(session)(
    `SELECT access_type, database, table, column, is_partial_revoke, grant_option, ${await hasObject(session) ? 'access_object' : "''"} FROM system.grants WHERE ifNull(user_name, role_name) = ${who} ORDER BY database, table, access_type`,
  ))) {
    if (column !== null || partly === '1' || object) {
      other.push(`${partly === '1' ? 'NOT ' : ''}${right}${column === null ? '' : ` (${column})`} on ${object || (database === null ? '*.*' : `${database}.${table ?? '*'}`)}`)
      continue
    }
    const key = JSON.stringify([database, table])
    const scope = scopes.get(key) ?? { kind: database === null ? 'server' : table === null ? 'database' : 'table', database: database ?? '', name: table ?? '', rights: {}, everyone: [] }
    scope.rights[right!] = 'all'
    if (passes === '1') scope.rights[GRANT_OPTION] = 'all'
    scopes.set(key, scope)
  }
  // The server takes some rights apart into many. All of them together are still the one that was given.
  const server = scopes.get(JSON.stringify([null, null]))
  if (server && !server.rights['ACCESS MANAGEMENT']) {
    const parts = (await reader(session)("SELECT privilege FROM system.privileges WHERE parent_group = 'ACCESS MANAGEMENT'")).map((r) => r[0]!)
    if (parts.length && parts.every((p) => server.rights[p])) {
      for (const p of parts) delete server.rights[p]
      server.rights['ACCESS MANAGEMENT'] = 'all'
    }
  }
  return { scopes: [...scopes.values()], other }
}
const hasObject = async (session: DbSession): Promise<boolean> => (await reader(session)("SELECT count() FROM system.columns WHERE database = 'system' AND table = 'grants' AND name = 'access_object'"))[0]?.[0] === '1'

async function mssqlUsers(session: DbSession): Promise<UsersInfo> {
  const read = reader(session)
  const { databases, database } = await session.serverInfo()
  const [self] = await read('SELECT SUSER_SNAME()')
  // Certificates and server roles are left out, because nobody signs in with them.
  const logins = await read(
    `SELECT p.name, CONVERT(varchar(200), p.sid, 1), p.is_disabled, p.type, CASE WHEN p.name LIKE '##%' OR p.name LIKE 'NT SERVICE\\%' OR p.name LIKE 'NT AUTHORITY\\%' THEN 1 ELSE 0 END,
       COALESCE((SELECT MAX(CASE WHEN r.name = 'sysadmin' THEN 1 ELSE 0 END) FROM sys.server_role_members m JOIN sys.server_principals r ON r.principal_id = m.role_principal_id WHERE m.member_principal_id = p.principal_id), 0),
       COALESCE((SELECT MAX(CASE WHEN r.name = 'dbcreator' THEN 1 ELSE 0 END) FROM sys.server_role_members m JOIN sys.server_principals r ON r.principal_id = m.role_principal_id WHERE m.member_principal_id = p.principal_id), 0)
     FROM sys.server_principals p WHERE p.type IN ('S', 'U', 'G', 'E', 'X') ORDER BY 5, p.name`,
  )
  // One database that cannot be read must not hide the others.
  const users: { database: string; name: string; sid: string }[] = []
  for (const name of databases) {
    const rows = await maybe(session)(`SELECT name, CONVERT(varchar(200), sid, 1) FROM ${quoteIdent(name, 'mssql')}.sys.database_principals WHERE type IN ('S', 'U', 'G', 'E', 'X') AND sid IS NOT NULL`)
    for (const [user, sid] of rows ?? []) users.push({ database: name, name: user!, sid: sid! })
  }
  const principals = await read(
    `SELECT name, type, CONVERT(varchar(200), sid, 1), authentication_type, CASE WHEN is_fixed_role = 1 THEN 1 ELSE 0 END, principal_id FROM sys.database_principals
     WHERE type IN ('R', 'S', 'U', 'G', 'E', 'X') AND name NOT IN ('public', 'dbo', 'guest', 'sys', 'INFORMATION_SCHEMA') ORDER BY is_fixed_role, type DESC, name`,
  )
  const members = await read('SELECT m.member_principal_id, r.name, u.name FROM sys.database_role_members m JOIN sys.database_principals r ON r.principal_id = m.role_principal_id JOIN sys.database_principals u ON u.principal_id = m.member_principal_id')
  const memberOf = (user: string | undefined): Account[] => members.filter((m) => m[2] === user).map((m) => ({ name: m[1]!, host: database }))
  const plain = { superuser: false, createDb: false, createRole: false }
  const sids = new Set(logins.map((l) => l[1]))
  return {
    self: { name: self![0]!, host: '' },
    dialect: { engine: 'mssql', flavor: 'SQL Server', roles: true, literalBackslash: true, literalNames: true, serverRights: [], database },
    users: [
      ...logins.map(([name, sid, disabled, type, system, admin, creator]): DbUser => {
        const own = users.filter((u) => u.sid === sid).map(({ database: where, name: user }) => ({ database: where, name: user }))
        return {
          name: name!, host: '', role: false, locked: disabled === '1', superuser: admin === '1', createDb: creator === '1', createRole: false, system: system === '1',
          memberOf: memberOf(own.find((u) => u.database === database)?.name), users: own, noPassword: type!.trim() !== 'S',
        }
      }),
      ...principals.filter((p) => p[1]!.trim() === 'R' || !sids.has(p[2]!)).map(([name, type, , authentication, fixed]): DbUser => ({
        ...plain, name: name!, host: database, role: type!.trim() === 'R', locked: false, memberOf: memberOf(name!), system: fixed === '1', noPassword: authentication !== '2',
      })),
    ],
  }
}

async function mssqlRights(session: DbSession, account: Account, dialect: Dialect): Promise<UserRights> {
  const read = reader(session)
  const text = (value: string): string => literal(value, 'text', 'mssql')
  const { database = '' } = dialect
  const [found] = !account.name ? [['0', '']] : account.host
    ? await read(`SELECT principal_id, name FROM sys.database_principals WHERE name = ${text(account.name)}`)
    : await read(`SELECT COALESCE(u.principal_id, 0), COALESCE(u.name, ''), l.principal_id FROM sys.server_principals l LEFT JOIN sys.database_principals u ON u.sid = l.sid WHERE l.name = ${text(account.name)}`)
  if (!found) throw new DbError(`${account.name} no longer exists.`, { code: 'NOT_FOUND' })
  const other: string[] = []
  if (found[2]) {
    for (const [name] of await read(`SELECT r.name FROM sys.server_role_members m JOIN sys.server_principals r ON r.principal_id = m.role_principal_id WHERE m.member_principal_id = ${found[2]} AND r.name NOT IN ('sysadmin', 'dbcreator')`)) other.push(`Member of the server role ${name}`)
    for (const [state, right, kind] of await read(`SELECT state_desc, permission_name, class_desc FROM sys.server_permissions WHERE grantee_principal_id = ${found[2]} AND NOT (type = 'COSQ' AND state = 'G')`)) other.push(`${state!.replaceAll('_', ' ')} ${right} on the ${kind!.toLowerCase()}`)
  }
  if (found[1] === 'dbo') return { scopes: [], other: [...other, `Is the owner of ${database}, so it may do everything there`] }
  const scopes = new Map<string, Scope>([['0/0', { kind: 'database', database, name: '', rights: {}, everyone: [] }]])
  for (const [id, name, tables] of await read(
    `SELECT s.schema_id, s.name, (SELECT COUNT(*) FROM sys.objects o WHERE o.schema_id = s.schema_id AND o.type IN ('U', 'V')) FROM sys.schemas s
     WHERE s.schema_id < 16384 AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') ORDER BY CASE WHEN s.name = 'dbo' THEN 0 ELSE 1 END, s.name`,
  )) scopes.set(`3/${id}`, { kind: 'schema', database, name: name!, rights: {}, everyone: [], tables: Number(tables) })
  for (const [who, kind, id, column, state, right, what] of await read(
    `SELECT grantee_principal_id, class, major_id, minor_id, state_desc, permission_name,
       COALESCE(CASE class WHEN 0 THEN DB_NAME() WHEN 1 THEN QUOTENAME(OBJECT_SCHEMA_NAME(major_id)) + '.' + QUOTENAME(OBJECT_NAME(major_id)) + COALESCE(' (' + QUOTENAME(COL_NAME(major_id, NULLIF(minor_id, 0))) + ')', '') WHEN 3 THEN 'schema ' + SCHEMA_NAME(major_id) END, LOWER(class_desc) + ' ' + CAST(major_id AS varchar(20)))
     FROM sys.database_permissions WHERE grantee_principal_id IN (0, ${found[0]}) AND NOT (grantee_principal_id = 0 AND class = 1) ORDER BY class, major_id, minor_id, permission_name`,
  )) {
    const scope = column === '0' && state === 'GRANT' ? scopes.get(`${kind}/${id}`) : undefined
    if (who === '0') scope?.everyone.push(right!)
    else if (scope) scope.rights[right!] = 'all'
    else other.push(`${state!.replaceAll('_', ' ')} ${right} on ${what}`)
  }
  return { scopes: [...scopes.values()], other }
}
