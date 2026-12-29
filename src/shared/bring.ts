/**
 * Reads the connections that other database programs keep in files, so that they need not be typed again.
 * Passwords are never taken: some of those files hold them, and what is read here leaves them behind.
 */
import type { ConnectionProfile, Engine } from './types'
import { parseConnectionUrl, PORTS } from './url'

export type BroughtFrom = 'DBeaver' | 'TablePlus' | 'DataGrip' | 'MySQL Workbench' | 'pgAdmin' | 'PostgreSQL services' | 'MongoDB Compass'
/** A script that another program keeps as a file. */
export interface BroughtQuery { name: string; sql: string }
export interface BroughtConnection {
  profile: Omit<ConnectionProfile, 'id'>
  /** What the person has to look at after bringing it over. */
  note?: string
}
export interface Brought {
  from: BroughtFrom
  path: string
  connections: BroughtConnection[]
  /** Names of connections to databases that Storelight does not open. */
  skipped: string[]
  /** The scripts and consoles that lie beside the connections. */
  queries?: BroughtQuery[]
}

interface Found {
  name?: string | undefined
  engine?: Engine | undefined
  host?: string | undefined
  port?: unknown
  user?: string | undefined
  database?: string | undefined
  file?: string | undefined
  url?: string | undefined
  folder?: string | undefined
  readOnly?: boolean | undefined
  environment?: ConnectionProfile['environment'] | undefined
  tls?: Partial<ConnectionProfile['tls']> | undefined
  ssh?: Partial<ConnectionProfile['ssh']> | undefined
  note?: string | undefined
}

const portOf = (value: unknown, otherwise: number): number => {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : otherwise
}

/** Puts what was found into the form that Storelight keeps, or gives null when too little is known. */
function complete(found: Found): BroughtConnection | null {
  const parsed = found.url ? parseConnectionUrl(found.url) : null
  const engine = found.engine ?? parsed?.engine
  if (!engine) return null
  const agrees = parsed?.engine === engine ? parsed : null
  const file = found.file ?? agrees?.file
  const isFile = engine === 'sqlite' || engine === 'duckdb'
  const host = found.host || agrees?.host || ''
  if (isFile ? !file : !host) return null
  const tls = { mode: engine === 'dynamo' ? 'verify' as const : 'prefer' as const, caPath: '', certPath: '', keyPath: '', ...agrees?.tls, ...found.tls }
  const ssh = { enabled: false, host: '', port: 22, user: '', auth: 'key' as const, keyPath: '', ...found.ssh }
  if (!ssh.host) ssh.enabled = false
  return {
    profile: {
      name: (found.name ?? '').trim().slice(0, 200) || (isFile ? file!.split(/[\\/]/).at(-1)! : host), engine, host: isFile ? '' : host, port: isFile ? 1 : portOf(found.port, agrees?.port ?? PORTS[engine]),
      user: found.user || agrees?.user || '', database: found.database || agrees?.database || '', ...(found.folder ? { folder: found.folder.slice(0, 100) } : {}), ...(isFile ? { file: file! } : {}),
      ...(agrees?.srv ? { srv: true } : {}), ...(agrees?.options ? { options: agrees.options } : {}),
      environment: found.environment ?? 'development', readOnly: found.readOnly === true, tls, ssh: isFile ? { ...ssh, enabled: false } : ssh, connectTimeoutMs: 10_000, statementTimeoutMs: 0,
    },
    ...(found.note ? { note: found.note } : {}),
  }
}

function collect(from: BroughtFrom, path: string, all: Found[]): Brought {
  const out: Brought = { from, path, connections: [], skipped: [] }
  for (const one of all) {
    const made = complete(one)
    if (made) out.connections.push(made)
    else out.skipped.push(one.name?.trim() || 'No name')
  }
  return out
}

// ---- A small reader for the XML of these files, which have no mixed content.
export interface Node { tag: string; at: Record<string, string>; text: string; in: Node[] }
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
const plain = (text: string): string => text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex: string, number: string, name: string) => {
  const code = hex ? Number.parseInt(hex, 16) : number ? Number(number) : null
  return code === null ? (ENTITIES[name] ?? all) : code <= 0x10ffff ? String.fromCodePoint(code) : all
})
export function readXml(text: string): Node {
  const root: Node = { tag: '', at: {}, text: '', in: [] }
  const open = [root]
  for (const m of text.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g)) {
    const now = open.at(-1)!
    if (m[1] !== undefined) now.text += m[1]
    else if (m[6] !== undefined) now.text += plain(m[6])
    else if (m[2] !== undefined) {
      if (open.length === 1 || now.tag !== m[2]) throw new Error('This file is damaged.')
      open.pop()
    } else if (m[3] !== undefined) {
      const at: Record<string, string> = {}
      for (const a of (m[4] ?? '').matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) at[a[1]!] = plain(a[2] ?? a[3] ?? '')
      const node: Node = { tag: m[3], at, text: '', in: [] }
      now.in.push(node)
      if (!m[5]) open.push(node)
    }
  }
  if (open.length !== 1) throw new Error('This file is damaged.')
  return root
}
const every = (node: Node, tag: string): Node[] => node.in.flatMap((n) => [...(n.tag === tag ? [n] : []), ...every(n, tag)])
const child = (node: Node | undefined, tag: string): string | undefined => node?.in.find((n) => n.tag === tag)?.text.trim()

type Plist = string | number | boolean | Plist[] | { [key: string]: Plist }
function plistValue(node: Node): Plist {
  switch (node.tag) {
    case 'dict': {
      const out: Record<string, Plist> = {}
      for (let i = 0; i + 1 < node.in.length; i += 2) out[node.in[i]!.text] = plistValue(node.in[i + 1]!)
      return out
    }
    case 'array': return node.in.map(plistValue)
    case 'integer': case 'real': return Number(node.text)
    case 'true': return true
    case 'false': return false
    default: return node.text
  }
}
const plist = (text: string): Plist => plistValue(readXml(text).in.find((n) => n.tag === 'plist')!.in[0]!)

const word = (value: unknown): string | undefined => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined)
type Loose = Record<string, unknown>
const record = (value: unknown): Loose => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Loose) : {})
const FOR_KEY = 'Choose the SSH key'

// ---- DBeaver keeps one JSON file for each project.
const DBEAVER: [RegExp, Engine][] = [
  [/mysql|maria/, 'mysql'], [/clickhouse/, 'clickhouse'], [/bigquery/, 'bigquery'], [/snowflake/, 'snowflake'], [/trino/, 'trino'], [/duckdb/, 'duckdb'], [/redshift/, 'redshift'], [/databricks/, 'databricks'], [/\bhana|^sap_?hana|saphana/, 'hana'], [/\bdb2|^ibm_?db2/, 'db2'], [/postgre|timescale|cockroach/, 'postgres'], [/mssql|sqlserver|sql_server|azure/, 'mssql'], [/oracle/, 'oracle'],
  [/sqlite/, 'sqlite'], [/mongo/, 'mongodb'], [/redis|valkey/, 'redis'], [/elastic|opensearch/, 'elastic'], [/cassandra|scylla/, 'cassandra'], [/dynamo/, 'dynamo'], [/cosmos/, 'cosmos'], [/influx/, 'influx'], [/couch/, 'couch'], [/qdrant/, 'qdrant'], [/kafka/, 'kafka'], [/firestore/, 'firestore'], [/neo4j/, 'neo4j'],
]
const engineNamed = (...names: (string | undefined)[]): Engine | undefined => {
  for (const name of names) {
    const found = name && DBEAVER.find(([like]) => like.test(name.toLowerCase()))
    if (found) return found[1]
  }
  return undefined
}
function dbeaver(json: unknown): Found[] {
  return Object.values(record(record(json)['connections'])).map((raw): Found => {
    const c = record(raw)
    const at = record(c['configuration'])
    const engine = engineNamed(word(c['driver']), word(c['provider']))
    const file = engine === 'sqlite' || engine === 'duckdb'
    const tunnel = record(record(at['handlers'])['ssh_tunnel'])
    const settings = record(tunnel['properties'])
    const auth = word(settings['authType'])
    const through = tunnel['enabled'] === true
    const user = word(at['user'])
    return {
      name: word(c['name']), engine, host: file ? undefined : word(at['host']), port: at['port'], user, database: file ? undefined : word(at['database']), ...(file ? { file: word(at['database']) } : {}),
      url: word(at['url']), folder: word(c['folder']), readOnly: c['read-only'] === true, environment: at['type'] === 'prod' ? 'production' : at['type'] === 'test' ? 'staging' : 'development',
      ssh: { enabled: through, host: word(settings['host']) ?? '', port: portOf(settings['port'], 22), user: word(settings['username']) ?? word(tunnel['user']) ?? '', auth: auth === 'PUBLIC_KEY' ? 'key' : auth === 'AGENT' ? 'agent' : 'password', keyPath: word(settings['keyPath']) ?? '' },
      // Newer versions keep the user name with the password, in a file of its own.
      note: [!user && !file ? 'Enter the user' : '', through && !word(settings['username']) && !word(tunnel['user']) ? 'Enter the SSH user' : ''].filter(Boolean).join('. ') || undefined,
    }
  })
}

// ---- MongoDB Compass keeps each connection in a file of its own. Newer versions keep the password in the keychain.
function compass(json: unknown): Found[] {
  const info = record(record(json)['connectionInfo'])
  const at = 'connectionOptions' in info ? info : record(json)
  const url = word(record(at['connectionOptions'])['connectionString'])
  return url ? [{ name: word(record(at['favorite'])['name']) ?? word(record(json)['name']), url, engine: 'mongodb' }] : []
}

// ---- TablePlus has a property list of all connections, and one of their groups.
function tablePlus(text: string, groupsText?: string): Found[] {
  const groups = new Map((groupsText ? plist(groupsText) as Loose[] : []).map((g) => [word(g['ID']), word(g['Name'])]))
  return (plist(text) as Loose[]).map((c): Found => {
    const engine = engineNamed(word(c['Driver']))
    const file = engine === 'sqlite' || engine === 'duckdb'
    const on = (key: string): boolean => c[key] === true || c[key] === 1 || c[key] === '1'
    const key = on('isUsePrivateKey')
    const path = word(c['ServerPrivateKeyName']) ?? ''
    const level = word(c['Enviroment'])
    return {
      name: word(c['ConnectionName']), engine, host: file ? undefined : word(c['DatabaseHost']) || '127.0.0.1', port: c['DatabasePort'], user: word(c['DatabaseUser']), database: file ? undefined : word(c['DatabaseName']),
      ...(file ? { file: word(c['DatabasePath']) } : {}), folder: groups.get(word(c['GroupID'])), environment: level === 'production' ? 'production' : level === 'staging' ? 'staging' : 'development',
      ssh: { enabled: on('isOverSSH'), host: word(c['ServerAddress']) ?? '', port: portOf(c['ServerPort'], 22), user: word(c['ServerUser']) ?? '', auth: key ? 'key' : 'password', keyPath: /[\\/]/.test(path) ? path : '' },
      note: on('isOverSSH') && key && !/[\\/]/.test(path) ? FOR_KEY : undefined,
    }
  })
}

// ---- DataGrip and the other programs of JetBrains keep names and users in two files side by side.
function jetBrains(text: string, localText?: string): Found[] {
  const local = new Map((localText ? every(readXml(localText), 'data-source') : []).map((n) => [n.at['uuid'], n]))
  return every(readXml(text), 'data-source').map((n): Found => {
    const own = local.get(n.at['uuid'])
    const url = child(n, 'jdbc-url')?.replace('$PROJECT_DIR$/', '')
    const engine = engineNamed(url?.split('://')[0], child(n, 'driver-ref'))
    const user = child(own, 'user-name') ?? child(n, 'user-name')
    const through = [n, own].some((x) => x?.in.some((y) => y.tag === 'ssh-properties' && /true/.test(child(y, 'enabled') ?? '')))
    return {
      name: n.at['name'], engine, url, user, readOnly: n.at['read-only'] === 'true' || child(n, 'read-only') === 'true', folder: n.at['group'],
      note: [!user && engine !== 'sqlite' && engine !== 'duckdb' ? 'Enter the user' : '', through ? 'Uses an SSH tunnel, which has to be set up again' : ''].filter(Boolean).join('. ') || undefined,
    }
  })
}

// ---- MySQL Workbench
function workbench(text: string): Found[] {
  return every(readXml(text), 'value').filter((n) => n.at['struct-name'] === 'db.mgmt.Connection').map((n): Found => {
    const settings = new Map(n.in.find((x) => x.at['key'] === 'parameterValues')?.in.map((x) => [x.at['key'], x.text]) ?? [])
    const driver = n.in.find((x) => x.at['key'] === 'driver')?.text ?? ''
    const [host = '', port] = (settings.get('sshHost') ?? '').split(':')
    const key = settings.get('sshKeyFile') ?? ''
    return {
      name: n.in.find((x) => x.at['key'] === 'name')?.text, engine: 'mysql', host: settings.get('hostName') || '127.0.0.1', port: settings.get('port'), user: settings.get('userName'), database: settings.get('schema'),
      tls: { mode: settings.get('useSSL') === '0' ? 'disable' : Number(settings.get('useSSL')) >= 3 ? 'verify' : settings.get('useSSL') === '2' ? 'require' : 'prefer', caPath: settings.get('sslCA') ?? '', certPath: settings.get('sslCert') ?? '', keyPath: settings.get('sslKey') ?? '' },
      ssh: { enabled: driver.endsWith('sshtun'), host, port: portOf(port, 22), user: settings.get('sshUserName') ?? '', auth: key ? 'key' : 'password', keyPath: key },
    }
  })
}

const PG_TLS: Record<string, ConnectionProfile['tls']['mode']> = { disable: 'disable', allow: 'prefer', prefer: 'prefer', require: 'require', 'verify-ca': 'verify', 'verify-full': 'verify' }

// ---- The file that pgAdmin writes with Export Servers
function pgAdmin(json: unknown): Found[] {
  return Object.values(record(record(json)['Servers'])).map((raw): Found => {
    const s = record(raw)
    const more = record(s['ConnectionParameters'])
    const through = s['UseSSHTunnel'] === 1 || s['UseSSHTunnel'] === true
    const key = word(s['TunnelIdentityFile']) ?? ''
    return {
      name: word(s['Name']), engine: 'postgres', host: word(s['Host']) ?? word(s['HostAddr']), port: s['Port'], user: word(s['Username']), database: word(s['MaintenanceDB']), folder: word(s['Group']) === 'Servers' ? undefined : word(s['Group']),
      tls: { mode: PG_TLS[word(s['SSLMode']) ?? word(more['sslmode']) ?? ''] ?? 'prefer' },
      ssh: { enabled: through, host: word(s['TunnelHost']) ?? '', port: portOf(s['TunnelPort'], 22), user: word(s['TunnelUsername']) ?? '', auth: key ? 'key' : 'password', keyPath: key },
    }
  })
}

// ---- The services that psql knows, in pg_service.conf
function services(text: string): Found[] {
  const out: (Found & { set: Map<string, string> })[] = []
  for (const line of text.split(/\r?\n/)) {
    const name = /^\s*\[(.+)\]\s*$/.exec(line)?.[1]
    if (name) out.push({ name, engine: 'postgres', set: new Map() })
    const pair = /^\s*([a-z_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (pair) out.at(-1)?.set.set(pair[1]!, pair[2]!)
  }
  return out.map(({ name, set }): Found => ({
    name, engine: 'postgres', host: set.get('host') || set.get('hostaddr') || '127.0.0.1', port: set.get('port'), user: set.get('user'), database: set.get('dbname'),
    tls: { mode: PG_TLS[set.get('sslmode') ?? ''] ?? 'prefer', caPath: set.get('sslrootcert')?.replace(/^system$/, '') ?? '', certPath: set.get('sslcert') ?? '', keyPath: set.get('sslkey') ?? '' },
  }))
}

/** Reads one file, telling from what is in it which program wrote it. `beside` is a second file that some of them have. */
export function readConnections(path: string, text: string, beside?: string): Brought | null {
  const start = text.trimStart()
  if (start.startsWith('{')) {
    let json: unknown
    try { json = JSON.parse(text) } catch { return null }
    if ('Servers' in record(json)) return collect('pgAdmin', path, pgAdmin(json))
    if ('connectionInfo' in record(json) || 'connectionOptions' in record(json)) return collect('MongoDB Compass', path, compass(json))
    return 'connections' in record(json) ? collect('DBeaver', path, dbeaver(json)) : null
  }
  if (start.startsWith('<')) {
    if (/<plist\b/.test(text)) return /<key>DatabaseHost<\/key>/.test(text) ? collect('TablePlus', path, tablePlus(text, beside)) : null
    if (/db\.mgmt\.Connection/.test(text)) return collect('MySQL Workbench', path, workbench(text))
    return /<data-source\b/.test(text) ? collect('DataGrip', path, jetBrains(text, beside)) : null
  }
  return /^\s*\[[^\]]+\]\s*$/m.test(text) && /^\s*(?:host|hostaddr|dbname|service|user|port)\s*=/m.test(text) ? collect('PostgreSQL services', path, services(text)) : null
}
