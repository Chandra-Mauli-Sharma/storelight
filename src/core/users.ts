import type { Engine } from '../shared/types'
import { accountSql, parseMysqlGrants, SEQUENCES, type Account, type DbUser, type Dialect, type Scope, type UserRights, type UsersInfo } from '../shared/users'
import { literal } from '../shared/sql'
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
  if (engine === 'mssql') throw new DbError('Users of SQL Server cannot be managed here yet.')
  if (engine === 'sqlite') throw new DbError('A SQLite file has no users.')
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
