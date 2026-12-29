/** Database servers that run on this computer, by themselves or in a container. */
import type { ConnectionProfile, Engine } from './types'

export interface FoundServer {
  /** Names it when it is added. */
  key: string
  engine: Engine
  /** The name of the container, or of the kind of server. */
  name: string
  host: string
  port: number
  user: string
  database: string
  /** The image of the container that it runs in. */
  image?: string
  /** The container says what the password is, so it need not be typed. The password itself stays in the main process. */
  password?: true
  /** Why it cannot be opened. */
  closed?: string
  /** A connection to the same place. */
  known?: string
}
export interface Discovered {
  servers: FoundServer[]
  /** Docker, or a program like it, answered. */
  containers: boolean
}

/** What Docker says about a container, as far as it matters here. */
export interface Container {
  Id: string
  Name: string
  Config: { Image: string; Env?: string[] | null; Cmd?: string[] | null; Labels?: Record<string, string> | null }
  NetworkSettings: { Ports?: Record<string, { HostIp: string; HostPort: string }[] | null> | null }
}
interface Kind {
  engine: Engine
  image: RegExp
  /** A setting that only this kind has, for images with names of their own. */
  sign?: RegExp
  port: number
  read: (env: Map<string, string>, command: string[]) => { user?: string; password?: string; database?: string }
}

const first = (env: Map<string, string>, ...names: string[]): string | undefined => names.map((n) => env.get(n)).find((v) => v)
const KINDS: Kind[] = [
  { engine: 'postgres', image: /postg(?:res|is)|timescale|pgvector|citus|paradedb/, sign: /^POSTGRES(?:QL)?_PASSWORD=/, port: 5432, read: (e) => {
    const user = first(e, 'POSTGRES_USER', 'POSTGRESQL_USERNAME') ?? 'postgres'
    return { user, password: first(e, 'POSTGRES_PASSWORD', 'POSTGRESQL_PASSWORD'), database: first(e, 'POSTGRES_DB', 'POSTGRESQL_DATABASE') ?? user }
  } },
  { engine: 'mysql', image: /mysql|mariadb|percona/, sign: /^(?:MYSQL|MARIADB)_(?:ROOT_)?PASSWORD=/, port: 3306, read: (e) => {
    const database = first(e, 'MYSQL_DATABASE', 'MARIADB_DATABASE')
    const user = first(e, 'MYSQL_USER', 'MARIADB_USER')
    const own = first(e, 'MYSQL_PASSWORD', 'MARIADB_PASSWORD')
    return user && own ? { user, password: own, database } : { user: 'root', password: first(e, 'MYSQL_ROOT_PASSWORD', 'MARIADB_ROOT_PASSWORD'), database }
  } },
  { engine: 'mssql', image: /mssql|azure-sql-edge/, sign: /^(?:MSSQL_)?SA_PASSWORD=/, port: 1433, read: (e) => ({ user: 'sa', password: first(e, 'MSSQL_SA_PASSWORD', 'SA_PASSWORD') }) },
  { engine: 'mongodb', image: /mongo(?!-express|.*exporter)|ferretdb/, sign: /^MONGO_INITDB_/, port: 27017, read: (e) => ({ user: first(e, 'MONGO_INITDB_ROOT_USERNAME', 'MONGODB_ROOT_USER'), password: first(e, 'MONGO_INITDB_ROOT_PASSWORD', 'MONGODB_ROOT_PASSWORD') }) },
  { engine: 'redis', image: /redis(?!-?(?:insight|commander|exporter))|valkey|keydb|dragonfly/, port: 6379, read: (e, c) => {
    const words = c.flatMap((w) => w.split(/\s+/))
    const at = words.indexOf('--requirepass')
    return { password: (at >= 0 ? words[at + 1]?.replace(/^(["'])(.*)\1$/, '$2') : undefined) ?? first(e, 'REDIS_PASSWORD', 'VALKEY_PASSWORD') }
  } },
  { engine: 'clickhouse', image: /clickhouse(?!-keeper)/, sign: /^CLICKHOUSE_(?:USER|PASSWORD)=/, port: 8123, read: (e) => ({ user: first(e, 'CLICKHOUSE_USER') ?? 'default', password: first(e, 'CLICKHOUSE_PASSWORD'), database: first(e, 'CLICKHOUSE_DB') }) },
  { engine: 'elastic', image: /elasticsearch|opensearch(?!-dashboards)/, sign: /^(?:ELASTIC_PASSWORD|OPENSEARCH_INITIAL_ADMIN_PASSWORD)=/, port: 9200, read: (e) => {
    if (e.get('xpack.security.enabled') === 'false' || first(e, 'DISABLE_SECURITY_PLUGIN', 'plugins.security.disabled') === 'true') return {}
    const admin = first(e, 'OPENSEARCH_INITIAL_ADMIN_PASSWORD')
    return admin ? { user: 'admin', password: admin } : { user: 'elastic', password: first(e, 'ELASTIC_PASSWORD') }
  } },
  { engine: 'oracle', image: /oracle.*(?:free|xe|database)/, sign: /^(?:ORACLE_PWD|APP_USER_PASSWORD)=/, port: 1521, read: (e) => {
    const user = first(e, 'APP_USER')
    const service = first(e, 'ORACLE_DATABASE', 'ORACLE_PDB')?.split(',')[0]
    return { user: user ?? 'system', password: user ? first(e, 'APP_USER_PASSWORD') : first(e, 'ORACLE_PASSWORD', 'ORACLE_PWD'), database: service ?? 'FREEPDB1' }
  } },
  { engine: 'cassandra', image: /cassandra|scylla/, port: 9042, read: () => ({ user: 'cassandra' }) },
  { engine: 'dynamo', image: /dynamodb-local/, port: 8000, read: () => ({ user: 'local', password: 'local' }) },
  { engine: 'cosmos', image: /cosmos-emulator/, port: 8081, read: () => ({}) },
  { engine: 'db2', image: /(?:^|\/)db2(?:_community|express|:|$)/, port: 50000, read: (e) => ({ user: first(e, 'DB2INSTANCE') ?? 'db2inst1', password: first(e, 'DB2INST1_PASSWORD'), database: first(e, 'DBNAME') }) },
  { engine: 'hana', image: /hana(?:express|-express)/, port: 39041, read: () => ({ user: 'SYSTEM' }) },
  { engine: 'trino', image: /trino/, port: 8080, read: () => ({ user: 'storelight' }) },
  { engine: 'influx', image: /influxdb/, sign: /^(?:DOCKER_)?INFLUXDB_/, port: 8086, read: (e) => {
    const token = first(e, 'DOCKER_INFLUXDB_INIT_ADMIN_TOKEN')
    return token ? { password: token, database: first(e, 'DOCKER_INFLUXDB_INIT_BUCKET') } : { user: first(e, 'INFLUXDB_ADMIN_USER'), password: first(e, 'INFLUXDB_ADMIN_PASSWORD'), database: first(e, 'INFLUXDB_DB') }
  } },
  { engine: 'couch', image: /couchdb/, sign: /^COUCHDB_PASSWORD=/, port: 5984, read: (e) => ({ user: first(e, 'COUCHDB_USER'), password: first(e, 'COUCHDB_PASSWORD') }) },
  { engine: 'kafka', image: /kafka(?!-(?:ui|connect|exporter|rest))|redpanda(?!-?console)/, port: 9092, read: () => ({}) },
  { engine: 'qdrant', image: /qdrant/, sign: /^QDRANT__/, port: 6333, read: (e) => ({ password: first(e, 'QDRANT__SERVICE__API_KEY') }) },
  { engine: 'neo4j', image: /neo4j/, sign: /^NEO4J_AUTH=/, port: 7474, read: (e) => {
    const [user, ...rest] = (first(e, 'NEO4J_AUTH') ?? 'neo4j').split('/')
    return user === 'none' ? {} : { user, password: rest.join('/') || undefined }
  } },
]

/** Reads what a container says about itself. Null when it is no database that Storelight opens. */
export function serverOf(c: Container): { server: FoundServer; password?: string } | null {
  const settings = c.Config.Env ?? []
  // The last part, without the version: "acme/mysql-tools/web:1" is no MySQL.
  const image = c.Config.Image.replace(/@sha256:.*$/, '').replace(/:[^/:]*$/, '').toLowerCase()
  const ports = c.NetworkSettings.Ports ?? {}
  const inner = (k: Kind): number => (k.engine === 'influx' && !(`${k.port}/tcp` in ports) ? 8181 : k.port)
  const open = (k: Kind): boolean => `${inner(k)}/tcp` in ports
  // Tools for a database are often called like it, but do not listen where the database would.
  const kind = KINDS.find((k) => k.image.test(image) && open(k)) ?? KINDS.find((k) => k.sign && open(k) && settings.some((s) => k.sign!.test(s)))
  if (!kind) return null
  const env = new Map(settings.map((s) => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]))
  const { user = '', password, database = '' } = kind.read(env, c.Config.Cmd ?? [])
  const port = inner(kind)
  const at = ports[`${port}/tcp`]?.find((p) => !p.HostIp.includes(':')) ?? ports[`${port}/tcp`]?.[0]
  const host = !at || ['', '0.0.0.0', '::', '127.0.0.1'].includes(at.HostIp) ? '127.0.0.1' : at.HostIp
  const labels = c.Config.Labels ?? {}
  const [project, service] = [labels['com.docker.compose.project'], labels['com.docker.compose.service']]
  return {
    server: {
      key: c.Id, engine: kind.engine, name: project && service ? `${project} ${service}` : c.Name.replace(/^\//, ''), host, port: at ? Number(at.HostPort) : port, user, database, image: c.Config.Image,
      ...(password ? { password: true as const } : {}),
      ...(at ? {} : { closed: `Port ${port} is not open to this computer. Start the container with -p ${port}:${port}.` }),
    },
    ...(password ? { password } : {}),
  }
}

/** The connection that is made of it. */
export const profileOf = (s: FoundServer, id: string): ConnectionProfile => ({
  id, name: s.name, engine: s.engine, host: s.host, port: s.port, user: s.user, database: s.database, environment: 'development', readOnly: false,
  tls: { mode: ['clickhouse', 'elastic', 'cassandra', 'dynamo', 'trino', 'influx', 'couch', 'neo4j', 'firestore', 'qdrant', 'kafka', 'redis', 'mongodb'].includes(s.engine) ? 'disable' : 'prefer', caPath: '', certPath: '', keyPath: '' },
  ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0,
})
