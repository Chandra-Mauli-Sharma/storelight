import { FIRESTORE_HOST, firestoreOptions, writeFirestoreOptions } from './firestore'
import { databricksOptions, warehouseId, writeDatabricksOptions } from './databricks'
import { SPANNER_HOST, spannerOptions, writeSpannerOptions } from './spanner'
import { BIGQUERY_HOST, bigqueryOptions, writeBigqueryOptions } from './bigquery'
import { mssqlOptions, signInOf, writeMssqlOptions } from './mssql'
import { snowflakeHost, snowflakeOptions, writeSnowflakeOptions } from './snowflake'
import { isCosmos } from './cosmos'
import { regionOf, writeDynamoOptions } from './dynamo'
import { athenaHost, checkAthena, writeAthena } from './athena'
import { cleanMotherDuck, motherDuckToken } from './motherduck'
import { cleanRemote, tokenIn } from './remoteSqlite'
import type { ConnectionProfile, Engine, TlsMode } from './types'

export const PORTS: Record<Engine, number> = { mysql: 3306, postgres: 5432, sqlite: 1, mssql: 1433, mongodb: 27017, redis: 6379, clickhouse: 8123, duckdb: 1, elastic: 9200, cassandra: 9042, dynamo: 8000, oracle: 1521, bigquery: 443, snowflake: 443, trino: 8080, influx: 8086, couch: 5984, qdrant: 6333, kafka: 9092, neo4j: 7474, firestore: 443, spanner: 443, redshift: 5439, databricks: 443, hana: 30015, db2: 50000, cosmos: 443 }

export interface ParsedUrl {
  engine: Engine
  host: string
  port: number
  /** Left out when the URL does not say, so that what the form already holds can stay. */
  user?: string
  password?: string
  database: string
  /** The path of a SQLite file. */
  file?: string
  /** MongoDB only. */
  srv?: boolean
  options?: string
  tls: Partial<ConnectionProfile['tls']>
}

const HOST = String.raw`(\[[0-9a-f:.%]+\]|[^\s:/?#@,[\]]+)(?::(\d+))?`
const TAIL = String.raw`(?:/([^?#@]*))?(?:\?((?:[^=&#]+=[^&#]*(?:&|$))*))?$`
const STANDARD = new RegExp(`^(?:([^:@/?#]*)(?::([^@/?#]*))?@)?${HOST}${TAIL}`, 'i')
// Passwords are often pasted without escaping @, /, ? or #. Then the last @ is the one before the host.
const UNESCAPED = new RegExp(`^([^:]*)(?::(.*))?@${HOST}${TAIL}`, 'i')

const TLS_MODES: Record<string, TlsMode> = {
  disable: 'disable', disabled: 'disable', allow: 'prefer', prefer: 'prefer', preferred: 'prefer', require: 'require', required: 'require',
  verify_ca: 'verify', verify_full: 'verify', verify_identity: 'verify',
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text // A % that was never meant as an escape.
  }
}

function tlsMode(options: Map<string, string>): TlsMode | undefined {
  const named = options.get('sslmode') ?? options.get('ssl-mode') ?? options.get('ssl_mode')
  if (named) return TLS_MODES[named.toLowerCase().replaceAll('-', '_')]
  const flag = (options.get('usessl') ?? options.get('ssl') ?? options.get('tls'))?.toLowerCase()
  if (flag === undefined) return undefined
  if (['false', '0', 'no'].includes(flag)) return 'disable'
  if (['true', '1', 'yes'].includes(flag)) return 'require'
  return undefined
}

function sqlServerTls(encrypt: string | undefined, trust: string | undefined): TlsMode | undefined {
  if (encrypt === undefined) return undefined
  if (/^(?:false|no|optional|disable)$/i.test(encrypt)) return 'prefer'
  return /^(?:true|yes|1)$/i.test(trust ?? '') ? 'require' : 'verify'
}

/** Reads name=value pairs. A value with a semicolon is in quotes or braces, with its own closing sign doubled. */
function pairs(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const m of text.matchAll(/\s*([^=;]+?)\s*=\s*(?:"((?:[^"]|"")*)"|'((?:[^']|'')*)'|\{((?:[^}]|\}\})*)\}|([^;]*))\s*(?:;|$)/g)) {
    const value = m[2]?.replaceAll('""', '"') ?? m[3]?.replaceAll("''", "'") ?? m[4]?.replaceAll('}}', '}') ?? m[5]!.trim()
    out.set(m[1]!.toLowerCase().replaceAll(' ', ''), value)
  }
  return out
}

/** The two ways to write a SQL Server connection that are not URLs: for JDBC, and the settings that .NET and ODBC use. */
function sqlServerSettings(text: string): ParsedUrl | null {
  const bare = text.trim().replace(/^(?:export\s+)?\w+\s*=\s*(?=["'`]?(?:jdbc:sqlserver:|(?:server|data source|driver)\s*=))/i, '').replace(/^(["'`])(.*)\1;?$/, '$2').trim()
  const jdbc = /^jdbc:sqlserver:\/\/([^;]*)(?:;(.*))?$/i.exec(bare)
  const settings = pairs(jdbc ? (jdbc[2] ?? '') : bare)
  const pick = (...names: string[]): string | undefined => names.map((n) => settings.get(n)).find((v) => v)
  const server = jdbc ? jdbc[1] || pick('servername', 'server') : /^(?:driver|server|data source|address|addr)\s*=/i.test(bare) ? pick('server', 'datasource', 'address', 'addr') : undefined
  const found = server && /^(?:tcp:)?(\[[0-9a-f:.%]+\]|[^\\,:]+)(?:\\([^,:]*))?(?:[,:]\s*(\d+))?$/i.exec(server.trim())
  if (!found) return null
  const given = found[3] ?? pick('port', 'portnumber')
  // A port says more than the name of the instance.
  const instance = given ? '' : found[2] || pick('instancename', 'instance') || ''
  const port = Number(given ?? PORTS.mssql)
  if (port < 1 || port > 65535) return null
  const mode = sqlServerTls(pick('encrypt'), pick('trustservercertificate'))
  const host = found[1]!.replace(/^\[|\]$/g, '')
  const result: ParsedUrl = { engine: 'mssql', host: host === '.' || host === '(local)' ? 'localhost' : host, port, database: pick('database', 'databasename', 'initialcatalog') ?? '', tls: mode ? { mode } : {} }
  const signin = signInOf(pick('authentication'), pick('integratedsecurity', 'trusted_connection')) ?? (/^ntlm$/i.test(pick('authenticationscheme') ?? '') ? 'windows' : undefined)
  const options = writeMssqlOptions({ ...(signin ? { signin } : {}), instance })
  try { mssqlOptions(options) } catch { return null }
  if (options) result.options = options
  const user = pick('userid', 'user', 'uid', 'username')
  const password = pick('password', 'pwd')
  const domain = signin === 'windows' && user && !/[\\@]/.test(user) ? pick('domain', 'domainname') : undefined
  if (user) result.user = domain ? `${domain}\\${user}` : user
  if (password) result.password = password
  return result
}

/** The URL of a MongoDB server, of a replica set with several hosts, or of a name whose DNS records list them. */
function mongoUrl(url: string): ParsedUrl | null {
  const srv = /^mongodb\+srv:/i.test(url)
  const rest = url.replace(/^[^/]*\/\//, '')
  // The last @ comes before the hosts, unless the only one is among the options.
  const plain = /^(?:([^@/?]*)@)?([^@/?]+)(?:\/([^?@]*))?(?:\?(.*))?$/.exec(rest) ?? /^(.*)@([^@/?]+)(?:\/([^?]*))?(?:\?(.*))?$/.exec(rest)
  if (!plain) return null
  const [, account, hosts, database, query] = plain
  const list = hosts!.split(',').map((h) => /^(\[[0-9a-f:.%]+\]|[^\s:[\]]+)(?::(\d+))?$/i.exec(h.trim()))
  if (list.some((h) => !h || (h[2] !== undefined && (Number(h[2]) < 1 || Number(h[2]) > 65535)))) return null
  const options = new URLSearchParams(query ?? '')
  const tls: ParsedUrl['tls'] = {}
  const flag = options.get('tls') ?? options.get('ssl')
  if (flag !== null) tls.mode = /^true$/i.test(flag) ? 'verify' : 'disable'
  else if (srv) tls.mode = 'verify'
  if (['tlsInsecure', 'tlsAllowInvalidCertificates', 'tlsAllowInvalidHostnames'].some((o) => /^true$/i.test(options.get(o) ?? '')) && tls.mode === 'verify') tls.mode = 'require'
  const ca = options.get('tlsCAFile')
  const cert = options.get('tlsCertificateKeyFile')
  if (ca) tls.caPath = ca
  // One file holds both.
  if (cert) { tls.certPath = cert; tls.keyPath = cert }
  const name = decode(database ?? '')
  // The database in the URL is also where the user is looked up, unless the URL says otherwise.
  if (account && name && !options.has('authSource') && !srv) options.set('authSource', name)
  for (const key of [...options.keys()]) if (/^(?:tls|ssl|connectTimeoutMS$|socketTimeoutMS$|serverSelectionTimeoutMS$|maxPoolSize$|minPoolSize$|maxIdleTimeMS$|waitQueueTimeoutMS$|wtimeout|journal$|uuidRepresentation$|heartbeatFrequencyMS$)/i.test(key)) options.delete(key)
  const one = list.length === 1 ? list[0]! : null
  const result: ParsedUrl = {
    engine: 'mongodb', host: one ? one[1]!.replace(/^\[|\]$/g, '') : list.map((h) => h![0]).join(','), port: Number(one?.[2] ?? PORTS.mongodb), database: name, tls, srv, options: options.toString().replaceAll('%2C', ','),
  }
  const at = account?.indexOf(':') ?? -1
  if (account) {
    result.user = decode(at < 0 ? account : account.slice(0, at))
    if (at >= 0) result.password = decode(account.slice(at + 1))
  } else result.user = ''
  return result
}

/** The URL of a Redis or Valkey server. The part after the host is the number of a database, and two s mean TLS. */
function redisUrl(url: string): ParsedUrl | null {
  const safe = /^(?:rediss|valkeys):/i.test(url)
  const rest = url.replace(/^[^/]*\/\//, '')
  const found = /^(?:([^@]*)@)?(\[[0-9a-f:.%]+\]|[^\s:@/?[\]]+)(?::(\d+))?(?:\/([^?]*))?(?:\?(.*))?$/i.exec(rest) ?? /^(.*)@(\[[0-9a-f:.%]+\]|[^\s:@/?[\]]+)(?::(\d+))?(?:\/([^?]*))?(?:\?(.*))?$/i.exec(rest)
  if (!found) return null
  const [, account, host, port, path, query] = found
  const options = new URLSearchParams(query ?? '')
  const number = path || options.get('db') || ''
  if ((number && !/^\d+$/.test(number)) || (port && (Number(port) < 1 || Number(port) > 65535))) return null
  const at = account?.indexOf(':') ?? -1
  const user = account ? decode(at < 0 ? account : account.slice(0, at)) : ''
  const password = account && at >= 0 ? decode(account.slice(at + 1)) : undefined
  return {
    engine: 'redis', host: host!.replace(/^\[|\]$/g, ''), port: Number(port ?? PORTS.redis), database: number ? `db${Number(number)}` : '',
    // This user is the one that a password alone belongs to.
    user: user === 'default' ? '' : user, ...(password ? { password } : {}), tls: { mode: safe ? (/^(?:none|optional)$/i.test(options.get('ssl_cert_reqs') ?? '') ? 'require' : 'verify') : 'disable' },
  }
}

/**
 * The URL of a ClickHouse server. Its own program uses other ports than HTTP does, which is what is used here.
 * A plain web address is only taken when its port or its name shows what it is.
 */
function clickhouseUrl(url: string): ParsedUrl | null {
  const [, scheme, rest] = /^(?:jdbc:)?(?:(?:clickhouse|ch):)?([a-z+]+):\/\/(.+)$/i.exec(url) ?? []
  const parts = rest ? (STANDARD.exec(rest) ?? UNESCAPED.exec(rest)) : null
  if (!parts) return null
  const [, account, secret, host, given, path, query] = parts
  const options = new URLSearchParams(query ?? '')
  const flag = options.get('secure') ?? options.get('ssl') ?? options.get('protocol')
  const safe = /^(?:https|clickhouses|.*\+https)$/i.test(scheme!) || /^(?:true|1|https)$/i.test(flag ?? '') || given === '8443' || given === '9440' || /\.clickhouse\.cloud$/i.test(host!)
  const own = given === '9000' ? 8123 : given === '9440' ? 8443 : Number(given ?? (safe ? 8443 : 8123))
  if (own < 1 || own > 65535) return null
  const user = account ? decode(account) : options.get('user')
  const password = secret ? decode(secret) : options.get('password')
  return {
    engine: 'clickhouse', host: host!.replace(/^\[|\]$/g, ''), port: own, database: decode(path ?? '').replace(/\/$/, '') || (options.get('database') ?? ''), user: user || 'default', ...(password ? { password } : {}),
    tls: { mode: !safe ? 'prefer' : options.get('sslmode') === 'none' || /^(?:true|1)$/i.test(options.get('skip_verify') ?? '') ? 'require' : 'verify' },
  }
}

/** The address of an Elasticsearch or OpenSearch server. Those in the cloud answer at the port of the web. */
function elasticUrl(url: string): ParsedUrl | null {
  const [, scheme, rest] = /^([a-z+]+):\/\/(.+)$/i.exec(url) ?? []
  const parts = rest ? (STANDARD.exec(rest) ?? UNESCAPED.exec(rest)) : null
  if (!parts) return null
  const [, account, secret, host, given, , query] = parts
  const cloud = /\.(?:elastic-cloud\.com|elastic\.cloud|found\.io|amazonaws\.com|aiven\.io)$/i.test(host!) || /\.es\./i.test(host!)
  const options = tlsMode(new Map([...new URLSearchParams(query ?? '')].map(([k, v]) => [k.toLowerCase(), v])))
  const safe = /^(?:https|.*\+https|.*s)$/i.test(scheme!) && !/^(?:es|elastic|opensearch|elasticsearch)$/i.test(scheme!) || cloud || (options !== undefined && options !== 'disable')
  const port = Number(given ?? (cloud || /^https$/i.test(scheme!) ? 443 : 9200))
  if (port < 1 || port > 65535) return null
  const user = account ? decode(account) : ''
  return {
    engine: 'elastic', host: host!.replace(/^\[|\]$/g, ''), port, database: '', user, ...(secret ? { password: decode(secret) } : {}),
    tls: { mode: safe ? (options === 'require' ? 'require' : 'verify') : /^http$/i.test(scheme!) || options === 'disable' ? 'disable' : 'prefer' },
  }
}

/** AccountEndpoint=https://…:443/;AccountKey=…; as the Azure portal shows it, or only the address. */
function cosmosUrl(text: string): ParsedUrl | null {
  const settings = /AccountEndpoint\s*=/i.test(text) ? new Map(text.split(';').flatMap((p): [string, string][] => { const i = p.indexOf('='); return i > 0 ? [[p.slice(0, i).trim().toLowerCase(), p.slice(i + 1).trim()]] : [] })) : new Map([['accountendpoint', text]])
  const [, scheme, host, port] = /^(https?):\/\/(\[[^\]]+\]|[^:/?#]+)(?::(\d+))?/i.exec(settings.get('accountendpoint') ?? '') ?? []
  if (!host) return null
  const password = settings.get('accountkey')
  return { engine: 'cosmos', host: host.replace(/^\[|\]$/g, ''), port: Number(port ?? (scheme!.toLowerCase() === 'https' ? 443 : 80)), database: settings.get('database') ?? '', user: '', ...(password ? { password } : {}), tls: { mode: isCosmos(host) ? 'verify' : scheme!.toLowerCase() === 'https' ? 'require' : 'disable' } }
}

/** A region of AWS, or the address of DynamoDB on this computer. */
function dynamoUrl(url: string): ParsedUrl | null {
  const arn = /^arn:aws[\w-]*:dynamodb:([a-z\d-]+):/i.exec(url)?.[1]
  const rest = arn ?? url.replace(/^(\w+):\/\//, '')
  const parts = STANDARD.exec(rest) ?? UNESCAPED.exec(rest)
  if (!parts) return null
  const [, account, secret, host, given, , query] = parts
  const region = regionOf(host!)
  const asked = new URLSearchParams(query ?? '')
  const port = Number(given ?? PORTS.dynamo)
  if (port < 1 || port > 65535) return null
  return {
    engine: 'dynamo', host: region ?? host!.replace(/^\[|\]$/g, ''), port, database: '', user: account ? decode(account) : '', ...(secret ? { password: decode(secret) } : {}),
    options: writeDynamoOptions({ profile: asked.get('profile') ?? '', region: region ? '' : asked.get('region') ?? '' }), tls: { mode: region || /^https:/i.test(url) ? 'verify' : 'prefer' },
  }
}

/** neo4j://, bolt:// and those with +s, or the address in a browser. Storelight asks over the web, which has a port of its own. */
function neo4jUrl(url: string): ParsedUrl | null {
  const parts = /^(neo4j|bolt|https?)(\+s(?:sc)?)?:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^\s/?#:@]+)(?::(\d+))?(?:\/([^?#]*))?(?:\?([^#]*))?(?:#.*)?$/i.exec(url)
  if (!parts) return null
  const [, scheme, encrypted, user, secret, host, given, path, query] = parts
  const aura = /\.databases\.neo4j\.io$/i.test(host!)
  const secure = aura || Boolean(encrypted) || /^https$/i.test(scheme!)
  // The port of Bolt is of no use here.
  const own = /^http/i.test(scheme!) && given
  const port = Number(own || (aura ? 443 : secure ? 7473 : PORTS.neo4j))
  if (port < 1 || port > 65535) return null
  const database = new URLSearchParams(query ?? '').get('database') ?? (/^(?:browser|db)?\/?$/i.test(path ?? '') ? '' : /^db\/([^/]+)/i.exec(path!)?.[1] ?? (path!.includes('/') ? '' : path!))
  return { engine: 'neo4j', host: host!.replace(/^\[|\]$/g, ''), port, database: decode(database), user: user ? decode(user) : '', ...(secret ? { password: decode(secret) } : {}), tls: { mode: secure ? (/ssc/i.test(encrypted ?? '') ? 'require' : 'verify') : 'prefer' } }
}

/** qdrant://key@host:port, or the address in a browser when it has the usual port or is in the cloud of Qdrant. */
function qdrantUrl(url: string): ParsedUrl | null {
  const parts = /^(qdrants?(?:\+https?)?|https?):\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^\s/?#:@]+)(?::(\d+))?(?:\/[^?#]*)?(?:\?([^#]*))?(?:#.*)?$/i.exec(url)
  if (!parts) return null
  const [, scheme, first, second, host, given, query] = parts
  const cloud = /\.qdrant\.io$/i.test(host!)
  // The other port is for its libraries, which speak gRPC.
  const port = given === '6334' ? PORTS.qdrant : Number(given ?? (/https$/i.test(scheme!) && !cloud ? 443 : PORTS.qdrant))
  if (port < 1 || port > 65535) return null
  const key = second || first || new URLSearchParams(query ?? '').get('api_key') || new URLSearchParams(query ?? '').get('api-key')
  return { engine: 'qdrant', host: host!.replace(/^\[|\]$/g, ''), port, database: '', user: '', ...(key ? { password: decode(key) } : {}), tls: { mode: cloud || /^qdrants|https$/i.test(scheme!) ? 'verify' : 'prefer' } }
}

/** couchdb://user:password@host:port/database, or the address in a browser when it has the usual port. */
function couchUrl(url: string): ParsedUrl | null {
  const parts = /^(couchdbs?(?:\+https?)?|https?):\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^\s/?#:@]+)(?::(\d+))?(?:\/([^?#]*))?(?:\?[^#]*)?(?:#.*)?$/i.exec(url)
  if (!parts) return null
  const [, scheme, user, secret, host, given, path] = parts
  const secure = /^couchdbs|https$/i.test(scheme!)
  const port = Number(given ?? (secure ? (/https/i.test(scheme!) ? 443 : 6984) : PORTS.couch))
  if (port < 1 || port > 65535) return null
  const only = decode((path ?? '').split('/')[0]!)
  return { engine: 'couch', host: host!.replace(/^\[|\]$/g, ''), port, database: '', user: user ? decode(user) : '', ...(secret ? { password: decode(secret) } : {}), ...(only && !only.startsWith('_') ? { options: new URLSearchParams({ only }).toString() } : {}), tls: { mode: secure ? 'verify' : 'prefer' } }
}

/** kafka://user:password@host:port, or what stands in bootstrap.servers after it. The other servers are told by the first. */
function kafkaUrl(url: string): ParsedUrl | null {
  const parts = /^(kafkas?|sasl_ssl|sasl_plaintext|ssl|plaintext):\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^\s/?#:@,]+)(?::(\d+))?(?:,[^/?#]*)?\/?(?:[?#].*)?$/i.exec(url)
  if (!parts) return null
  const [, scheme, user, password, host, given] = parts
  const port = Number(given ?? PORTS.kafka)
  if (port < 1 || port > 65535) return null
  return { engine: 'kafka', host: host!.replace(/^\[|\]$/g, ''), port, database: '', user: user ? decode(user) : '', ...(password ? { password: decode(password) } : {}), tls: { mode: /^(?:kafkas|sasl_ssl|ssl)$/i.test(scheme!) ? 'verify' : 'prefer' } }
}

/** influxdb://user:password@host:port/database, and without a user the password is a token. */
function influxUrl(url: string): ParsedUrl | null {
  const parts = /^influx(?:db)?(?:\+(https?))?:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^\s/?#:@]+)(?::(\d+))?(?:\/([^/?#]*))?\/?(?:\?(.*))?$/i.exec(url)
  if (!parts) return null
  const [, web, user, secret, host, given, path, query] = parts
  const asked = new URLSearchParams(query ?? '')
  const secure = web?.toLowerCase() === 'https' || asked.get('ssl') === 'true' || /\.influxdata\.com$|\.influxdb\.io$/i.test(host!)
  const port = Number(given ?? (/\.influxdata\.com$|\.influxdb\.io$/i.test(host!) ? 443 : PORTS.influx))
  if (port < 1 || port > 65535) return null
  const password = secret ? decode(secret) : asked.get('token') ?? ''
  return { engine: 'influx', host: host!.replace(/^\[|\]$/g, ''), port, database: decode(path ?? '') || (asked.get('db') ?? asked.get('bucket') ?? ''), user: user ? decode(user) : '', ...(password ? { password } : {}), tls: { mode: secure ? 'verify' : 'prefer' } }
}

/** firestore://project/database, firestore://127.0.0.1:8080/project for the emulator, or the address of the data in Google's own pages. */
function firestoreUrl(url: string): ParsedUrl | null {
  const page = /^https:\/\/console\.firebase\.google\.com\/(?:u\/\d+\/)?project\/([^/?#]+)\/firestore(?:\/databases\/([^/?#]+))?/i.exec(url)
  const cloud = /^https:\/\/console\.cloud\.google\.com\/firestore(?:\/databases\/([^/?#]+))?[^#]*[?&]project=([^&#]+)/i.exec(url)
  const [, host, port, project, database, query] = page || cloud ? [] : /^firestore:\/\/(?:(\[[^\]]+\]|[^\s/?#:@]+):(\d+)\/)?([^/?#:@]*)(?:\/([^/?#]*))?\/?(?:\?(.*))?$/i.exec(url) ?? []
  const named = decode(page?.[1] ?? cloud?.[2] ?? project ?? '')
  const options = writeFirestoreOptions({ project: named, key: new URLSearchParams(query ?? '').get('key') ?? '' })
  try { firestoreOptions(options) } catch { return null }
  if (!options || (port && (Number(port) < 1 || Number(port) > 65535))) return null
  // Google's pages write the usual database as -default-.
  const chosen = decode(page?.[2] ?? cloud?.[1] ?? database ?? '').replace(/^-default-$/, '(default)')
  return { engine: 'firestore', host: host?.replace(/^\[|\]$/g, '') ?? FIRESTORE_HOST, port: port ? Number(port) : PORTS.firestore, database: chosen, user: '', options, tls: { mode: host ? 'disable' : 'verify' } }
}

/**
 * spanner://project/instance/database, and the names that Google's libraries use, which all have projects/…/instances/…/databases/… in them.
 * A host in them is that of the emulator, whose port for programs is 9010, and 9020 for the web.
 */
function spannerUrl(url: string): ParsedUrl | null {
  const [, host, project, instance, database, query] = /(?:\/\/([^/]*)\/)?projects\/([^/?;]+)\/instances\/([^/?;]+)(?:\/databases\/([^/?;]+))?\/?(?:[?;](.*))?$/i.exec(url) ?? [undefined, '', .../^spanner:\/\/([^/?]+)\/([^/?]+)(?:\/([^/?]+))?\/?(?:\?(.*))?$/i.exec(url)?.slice(1) ?? []]
  if (!project || !instance) return null
  const settings = new URLSearchParams((query ?? '').replaceAll(';', '&'))
  const options = writeSpannerOptions({ project: decode(project), instance: decode(instance), key: settings.get('credentials') ?? '' })
  try { spannerOptions(options) } catch { return null }
  const [, name, port] = /^(\[[^\]]+\]|[^:]*)(?::(\d+))?$/.exec(host ?? '') ?? []
  const test = Boolean(name) && !/googleapis\.com$/i.test(name!)
  const local = test || /^true$/i.test(settings.get('autoConfigEmulator') ?? '')
  return { engine: 'spanner', host: test ? name!.replace(/^\[|\]$/g, '') : local ? '127.0.0.1' : SPANNER_HOST, port: local ? (port && port !== '9010' ? Number(port) : 9020) : PORTS.spanner, database: decode(database ?? ''), user: '', options, tls: { mode: local ? 'disable' : 'verify' } }
}

/** The two usual ways to write a BigQuery connection: bigquery://project/dataset, and the one for JDBC. */
function bigqueryUrl(url: string): ParsedUrl | null {
  const jdbc = /^jdbc:bigquery:\/\/[^;]*;(.*)$/i.exec(url)
  const [, project, dataset, query] = jdbc ? [] : /^bigquery:\/\/([^/?#]*)(?:\/([^/?#]*))?\/?(?:\?(.*))?$/i.exec(url) ?? []
  const settings = jdbc ? pairs(jdbc[1]!) : new Map([...new URLSearchParams(query ?? '')].map(([k, v]) => [k.toLowerCase(), v]))
  if (!jdbc && project === undefined) return null
  const options = writeBigqueryOptions({ project: decode(project ?? '') || (settings.get('projectid') ?? ''), key: settings.get('credentials_path') ?? settings.get('oauthpvtkeypath') ?? '', location: settings.get('location') ?? '' })
  try { bigqueryOptions(options) } catch { return null }
  return { engine: 'bigquery', host: BIGQUERY_HOST, port: PORTS.bigquery, database: decode(dataset ?? '') || (settings.get('defaultdataset') ?? ''), user: '', options, tls: { mode: 'verify' } }
}

/** snowflake://user:token@account/database/schema?warehouse=…&role=…, and the one for JDBC, which has all of it after the ? */
function snowflakeUrl(url: string): ParsedUrl | null {
  const parts = /^(?:jdbc:)?snowflake:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?([^/?#:@]+)(?::(\d+))?(?:\/([^/?#]*))?(?:\/([^/?#]*))?\/?(?:\?(.*))?$/i.exec(url)
  if (!parts) return null
  const [, user, secret, account, given, database, schema, query] = parts
  const asked = new Map([...new URLSearchParams(query ?? '')].map(([k, v]) => [k.toLowerCase(), v]))
  const { host, account: named } = snowflakeHost(decode(account!))
  const password = secret ? decode(secret) : asked.get('password') ?? asked.get('token')
  const options = writeSnowflakeOptions({ key: asked.get('private_key_file') ?? asked.get('private_key_path') ?? '', warehouse: asked.get('warehouse') ?? '', role: asked.get('role') ?? '', schema: decode(schema ?? '') || (asked.get('schema') ?? ''), account: named ?? '' })
  try { snowflakeOptions(options) } catch { return null }
  return { engine: 'snowflake', host, port: Number(given ?? 443), database: decode(database ?? '') || (asked.get('db') ?? asked.get('database') ?? ''), user: user ? decode(user) : asked.get('user') ?? '', ...(password ? { password } : {}), options, tls: { mode: 'verify' } }
}

/** jdbc:sap://host:30015/?databaseName=HXE&user=…, and hana://user:password@host:39015/HXE as the libraries for Python and Node.js write it. */
function hanaUrl(url: string): ParsedUrl | null {
  const [, user, secret, host, port, path, query = ''] = /:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^/?#:;,]+)(?::(\d+))?(?:[;,][^/?]*)?(?:\/([^/?#]*))?\/?(?:\?(.*))?$/i.exec(url) ?? []
  if (!host) return null
  const asked = new Map([...new URLSearchParams(query)].map(([k, v]) => [k.toLowerCase(), v]))
  const id = user ? decode(user) : asked.get('user')
  const password = secret ? decode(secret) : asked.get('password')
  const cloud = /\.hanacloud\.ondemand\.com$/i.test(host)
  const safe = cloud || /^(?:true|1)$/i.test(asked.get('encrypt') ?? asked.get('usetls') ?? '')
  return {
    engine: 'hana', host: host.replace(/^\[|\]$/g, ''), port: Number(port ?? (cloud ? 443 : PORTS.hana)), database: asked.get('databasename') ?? (path ? decode(path) : ''), ...(id ? { user: id } : {}), ...(password ? { password } : {}),
    tls: safe ? { mode: /^(?:false|0)$/i.test(asked.get('validatecertificate') ?? asked.get('sslvalidatecertificate') ?? '') ? 'require' : 'verify' } : {},
  }
}

/** jdbc:db2://host:50000/SAMPLE:user=…;password=…; as the driver of Java takes it, db2://user:password@host/SAMPLE, and DATABASE=…;HOSTNAME=…;UID=… */
function db2Url(url: string): ParsedUrl | null {
  const settings = !url.includes('://')
  const [, user, secret, host, port, path, rest = ''] = settings ? [] : /:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^/?#:;,]+)(?::(\d+))?(?:\/([^/?#:;]*))?[:?/]?(.*)$/i.exec(url) ?? []
  const asked = new Map<string, string>()
  for (const part of (settings ? url : rest).split(/[;&]/)) { const at = part.indexOf('='); if (at > 0) asked.set(part.slice(0, at).trim().toLowerCase(), settings || url.startsWith('jdbc') ? part.slice(at + 1).trim() : decode(part.slice(at + 1))) }
  const address = host ?? asked.get('hostname')
  if (!address) return null
  const id = user ? decode(user) : asked.get('user') ?? asked.get('uid')
  const password = secret ? decode(secret) : asked.get('password') ?? asked.get('pwd')
  const safe = /^db2s:/i.test(url) || /^(?:true|ssl)$/i.test(asked.get('sslconnection') ?? asked.get('security') ?? asked.get('ssl') ?? '')
  return { engine: 'db2', host: address.replace(/^\[|\]$/g, ''), port: Number(port ?? asked.get('port') ?? (safe ? 50001 : PORTS.db2)), database: path ? decode(path) : asked.get('database') ?? asked.get('dbname') ?? '', ...(id ? { user: id } : {}), ...(password ? { password } : {}), tls: safe ? { mode: 'verify' } : {} }
}

/** jdbc:databricks://host:443/default;httpPath=/sql/1.0/warehouses/…;PWD=…, and databricks://token:…@host?http_path=…&catalog=…&schema=… */
function databricksUrl(url: string): ParsedUrl | null {
  const rest = url.replace(/^.*?:\/\//, '')
  const [, user, secret, host = '', port, path = ''] = /^(?:([^:@/?#;=]*)(?::([^@/?#;]*))?@)?([^/?#:;=]+)(?::(\d+))?(?:\/([^/?#;]*))?/.exec(rest) ?? []
  const asked = new Map([...new URLSearchParams(/\?([^#]*)$/.exec(rest)?.[1] ?? '')].map(([k, v]) => [k.toLowerCase(), v]))
  for (const part of rest.split(';').slice(1)) { const at = part.indexOf('='); if (at > 0) asked.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim()) }
  const one = (...names: string[]): string => names.map((n) => asked.get(n)).find((v) => v) ?? ''
  const id = one('oauth2clientid') || (user && user !== 'token' ? decode(user) : '')
  const password = (secret ? decode(secret) : '') || one('oauth2secret', 'pwd', 'password', 'auth_accesstoken', 'token')
  const schema = one('connschema', 'schema') || (path && path !== 'default' ? decode(path) : '')
  const options = writeDatabricksOptions({ warehouse: warehouseId(one('httppath', 'http_path')), schema })
  if (!host.includes('.') && host !== 'localhost') return null
  try { databricksOptions(options) } catch { return null }
  return { engine: 'databricks', host, port: Number(port ?? 443), database: one('conncatalog', 'catalog'), user: id, ...(password ? { password } : {}), options, tls: { mode: 'verify' } }
}

/** What the two drivers for Java and PyAthena take: jdbc:athena://Region=…;OutputLocation=…; and awsathena+rest://key:secret@athena.region.amazonaws.com/schema?s3_staging_dir=… */
function athenaUrl(url: string): ParsedUrl | null {
  const rest = url.replace(/^.*?:\/\//, '')
  const asked = new Map<string, string>()
  const [, user, secret, host = '', schema = '', query = ''] = /^(?:([^:@/?#;=]*)(?::([^@/?#;]*))?@)?([^/?#:;=]+)?(?::\d+)?(?:\/([^/?#;=]*))?\/?(?:\?([^#]*))?(?=;|$)/.exec(rest) ?? []
  for (const [k, v] of new URLSearchParams(query)) asked.set(k.toLowerCase(), v)
  for (const part of rest.split(';')) { const at = part.indexOf('='); if (at > 0 && /^\w+$/.test(part.slice(0, at).trim())) asked.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim()) }
  const one = (...names: string[]): string => names.map((n) => asked.get(n)).find((v) => v) ?? ''
  const key = user ? decode(user) : one('user', 'uid', 'accesskeyid')
  const password = secret ? decode(secret) : one('password', 'pwd', 'secretaccesskey')
  const options = { region: (one('region', 'awsregion', 'region_name') || /^athena\.([a-z\d-]+)\./i.exec(host)?.[1] || '').toLowerCase(), profile: one('profilename', 'profile_name'), workgroup: one('workgroup', 'work_group'), output: one('outputlocation', 's3outputlocation', 's3_staging_dir'), schema: decode(schema) || one('schema', 'database') }
  try { checkAthena(options) } catch { return null }
  return { engine: 'trino', host: athenaHost(options.region), port: 443, database: one('catalog', 'catalog_name'), user: key, ...(password ? { password } : {}), options: writeAthena(options), tls: { mode: 'verify' } }
}

/** trino://user:password@host:port/catalog/schema, and the one for JDBC, which has the user after the ? */
function trinoUrl(url: string): ParsedUrl | null {
  const parts = /^(?:jdbc:)?trino(?:\+\w+)?:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^\s/?#:@]+)(?::(\d+))?(?:\/([^/?#]*))?(?:\/([^/?#]*))?\/?(?:\?(.*))?$/i.exec(url)
  if (!parts) return null
  const [, user, secret, host, given, catalog, schema, query] = parts
  const asked = new Map([...new URLSearchParams(query ?? '')].map(([k, v]) => [k.toLowerCase(), v]))
  const password = secret ? decode(secret) : asked.get('password') ?? asked.get('accesstoken') ?? asked.get('access_token')
  const port = Number(given ?? (asked.get('ssl') === 'true' ? 443 : PORTS.trino))
  if (port < 1 || port > 65535) return null
  // A password only goes over an encrypted connection.
  const safe = asked.get('ssl') === 'true' || password !== undefined || port === 443 || port === 8443
  const place = decode(schema ?? '')
  return {
    engine: 'trino', host: host!.replace(/^\[|\]$/g, ''), port, database: decode(catalog ?? ''), user: user ? decode(user) : asked.get('user') ?? '', ...(password ? { password } : {}),
    options: place ? new URLSearchParams({ schema: place }).toString() : '', tls: { mode: !safe ? 'prefer' : /^(?:none|ca)$/i.test(asked.get('sslverification') ?? '') ? 'require' : 'verify' },
  }
}

/** The address of a Cassandra or ScyllaDB server. Drivers for Java also name the data centre, which one server does not need. */
function cassandraUrl(url: string): ParsedUrl | null {
  const rest = url.replace(/^[^/]*\/\//, '').replace(/,[^/?@]*(?=[/?]|$)/, '')
  const parts = STANDARD.exec(rest) ?? UNESCAPED.exec(rest)
  if (!parts) return null
  const [, account, secret, host, given, path, query] = parts
  const options = new Map([...new URLSearchParams(query ?? '')].map(([k, v]) => [k.toLowerCase(), v]))
  const amazon = /^cassandra\..*\.amazonaws\.com/i.test(host!)
  const port = Number(given ?? (amazon ? 9142 : PORTS.cassandra))
  if (port < 1 || port > 65535) return null
  const user = account ? decode(account) : options.get('user') ?? options.get('username')
  const password = secret ? decode(secret) : options.get('password')
  return {
    engine: 'cassandra', host: host!.replace(/^\[|\]$/g, ''), port, database: decode(path ?? '').replace(/\/$/, '') || (options.get('keyspace') ?? ''), user: user ?? '', ...(password ? { password } : {}),
    tls: { mode: tlsMode(options) ?? (amazon ? 'verify' : 'prefer') },
  }
}

/**
 * The address of an Oracle database: a URL, the way JDBC writes it, the short form of SQL*Plus, or the long one of tnsnames.ora.
 * A colon before the last part means a SID, and both are tried when connecting.
 */
function oracleUrl(text: string): ParsedUrl | null {
  const jdbc = /^jdbc:oracle:(?:thin|oci):(.*)$/is.exec(text)?.[1]
  const url = /^oracle(?:\+\w+)?:\/\/(.+)$/is.exec(text)?.[1]
  const rest = jdbc ?? url ?? text
  // A password may hold an @, but what comes after it cannot.
  const [, before = '', after = ''] = /^(?:(.*?)@)?(\(\s*DESCRIPTION.*)$/is.exec(rest) ?? /^(?:(.*)@)?([^@]*)$/s.exec(rest) ?? []
  const [, user = '', password = ''] = (url === undefined ? /^([^/]*)(?:\/(.*))?$/s : /^([^:]*)(?::(.*))?$/s).exec(before) ?? []
  const account = { user: url === undefined ? user : decode(user), ...(password ? { password: url === undefined ? password : decode(password) } : {}) }
  if (after.startsWith('(')) {
    const at = (name: string): string | undefined => new RegExp(`\\(\\s*${name}\\s*=\\s*([^()\\s]+)\\s*\\)`, 'i').exec(after)?.[1]
    const host = at('HOST')
    if (!host) return null
    const tls = /^tcps$/i.test(at('PROTOCOL') ?? '')
    return { engine: 'oracle', host, port: Number(at('PORT') ?? 1521), database: at('SERVICE_NAME') ?? at('SID') ?? '', ...account, tls: tls ? { mode: /^(?:no|off|false)$/i.test(at('SSL_SERVER_DN_MATCH') ?? '') ? 'require' : 'verify' } : {} }
  }
  const parts = /^(?:(tcps?):)?(?:\/\/)?(\[[0-9a-f:.%]+\]|[^\s:/?#,[\]]+)(?::(\d+))?(?:([/:])([^/:?#\s]*))?(?::\w+)?(?:\/\w*)?(?:\?(.*))?$/i.exec(after)
  if (!parts) return null
  const [, protocol, host, port, , service, query] = parts
  const options = new Map([...new URLSearchParams(query ?? '')].map(([k, v]) => [k.toLowerCase(), v]))
  const number = Number(port ?? 1521)
  if (number < 1 || number > 65535) return null
  const named = options.get('user')
  const secret = options.get('password')
  return {
    engine: 'oracle', host: host!.replace(/^\[|\]$/g, ''), port: number, database: decode(service ?? '') || (options.get('service_name') ?? options.get('sid') ?? ''), ...account, ...(named ? { user: named } : {}), ...(secret ? { password: secret } : {}),
    tls: protocol?.toLowerCase() === 'tcps' ? { mode: /^(?:no|off|false)$/i.test(options.get('ssl_server_dn_match') ?? '') ? 'require' : 'verify' } : {},
  }
}

/**
 * Reads a BigQuery, Firestore, Snowflake, Trino, Oracle, DynamoDB, Cassandra, DuckDB, Elasticsearch, OpenSearch, ClickHouse, Redis, MongoDB, MySQL, MariaDB, PostgreSQL, SQL Server or SQLite URL, or the path of a SQLite or DuckDB file, the way people copy them: from a .env line, with quotes,
 * as a JDBC URL, or with a driver name such as mysql+pymysql. Returns null when it is not one.
 */
export function parseConnectionUrl(text: string): ParsedUrl | null {
  const cosmos = /AccountEndpoint\s*=.*$/i.exec(text.trim())?.[0].replace(/["'`]$/, '')
  if (cosmos) return cosmosUrl(cosmos)
  if (/(?:^|;)\s*HOSTNAME\s*=/i.test(text) && !text.includes('://')) return db2Url(text.trim().replace(/^(["'`])(.*)\1;?$/, '$2'))
  const settings = sqlServerSettings(text)
  if (settings) return settings
  const bare = text.trim().replace(/^(?:export\s+)?\w+\s*=\s*/, '').replace(/^(["'`])(.*)\1;?$/, '$2').trim()
  if (/^(?:jdbc:oracle:(?:thin|oci):|oracle(?:\+\w+)?:\/\/)|^(?:[^\s@]+@)?\(\s*DESCRIPTION\s*=|^[^\s/@:]+\/[^\s]*@(?:\/\/)?[^\s/@:]+:\d+\/[\w.$#]+$/i.test(bare)) return oracleUrl(bare)
  if (/^(?:jdbc:)?(?:cloud)?spanner(?:\+\w+)?:|^projects\/[^/]+\/instances\//i.test(bare)) return spannerUrl(bare)
  if (/^(?:jdbc:)?bigquery:\/\//i.test(bare)) return bigqueryUrl(bare)
  if (/^(?:jdbc:)?databricks(?:\+\w+)?:\/\//i.test(bare)) return databricksUrl(bare)
  if (/^(?:jdbc:sap|hana(?:\+\w+)?|hdb):\/\//i.test(bare) || /^[\w.-]+\.hanacloud\.ondemand\.com(?::\d+)?$/i.test(bare)) return hanaUrl(bare.includes('://') ? bare : `hana://${bare}`)
  if (/^(?:jdbc:)?(?:db2s?|ibm_db(?:_sa)?)(?:\+\w+)?:\/\//i.test(bare)) return db2Url(bare)
  if (/^(?:jdbc:)?snowflake:\/\//i.test(bare)) return snowflakeUrl(bare)
  if (/^firestore:\/\/|^https:\/\/console\.(?:firebase|cloud)\.google\.com\/(?:[^?#]*\/)?firestore(?:[/?]|$)/i.test(bare)) return firestoreUrl(bare)
  if (/^(?:neo4j|bolt)(?:\+s(?:sc)?)?:\/\//i.test(bare) || /^https?:\/\/[^/]*(?::747[34](?:[/?]|$)|\.databases\.neo4j\.io(?:[:/?]|$))/i.test(bare)) return neo4jUrl(bare)
  if (/^couchdbs?(?:\+https?)?:\/\//i.test(bare) || /^https?:\/\/[^/]*:(?:5984|6984)(?:[/?]|$)/i.test(bare)) return couchUrl(bare)
  if (/^(?:kafkas?|sasl_ssl|sasl_plaintext|plaintext):\/\//i.test(bare)) return kafkaUrl(bare)
  if (/^qdrants?(?:\+https?)?:\/\//i.test(bare) || /^https?:\/\/[^/]*(?::633[34](?:[/?]|$)|\.qdrant\.io(?:[:/?]|$))/i.test(bare)) return qdrantUrl(bare)
  if (/^influx(?:db)?(?:\+https?)?:\/\//i.test(bare)) return influxUrl(bare)
  if (/^(?:jdbc:)?(?:aws)?athena(?:\+\w+)?:\/\//i.test(bare)) return athenaUrl(bare)
  if (/^(?:jdbc:)?trino(?:\+\w+)?:\/\//i.test(bare)) return trinoUrl(bare)
  if (/^mongodb(?:\+srv)?:\/\//i.test(bare)) return mongoUrl(bare)
  if (/^(?:jdbc:)?(?:clickhouses?|ch|clickhouse\+\w+)(?::https?)?:\/\//i.test(bare) || /^https?:\/\/[^/]*(?::(?:8123|8443)(?:[/?]|$)|\.clickhouse\.cloud(?:[:/?]|$))/i.test(bare)) return clickhouseUrl(bare)
  if (/^(?:jdbc:)?(?:cassandra|scylla(?:db)?|cql):\/\//i.test(bare)) return cassandraUrl(bare)
  if (/^https:\/\/[^/:?#]+\.documents\.azure\.(?:com|cn|us)(?:[:/?#]|$)/i.test(bare)) return cosmosUrl(bare)
  if (/^dynamo(?:db)?:\/\/|^arn:aws[\w-]*:dynamodb:|^(?:https?:\/\/)?dynamodb\.[a-z\d-]+\.amazonaws\.com/i.test(bare)) return dynamoUrl(bare)
  if (/^(?:elastic(?:search)?|opensearch|es)(?:\+https?|s)?:\/\//i.test(bare) || /^https?:\/\/[^/]*(?::(?:9200|9243)(?:[/?]|$)|\.es\.[^/]+|\.(?:elastic-cloud\.com|elastic\.cloud|found\.io)(?:[:/?]|$))/i.test(bare)) return elasticUrl(bare)
  if (/^(?:redis|valkey)s?:\/\//i.test(bare)) return redisUrl(bare)
  // A page of a Worker can be at any https address, so only those of Turso are read as a database.
  if (/^(?:libsql|d1):\/\//i.test(bare) || /^(?:https|wss):\/\/[^/?#]+\.turso\.io(?:[/?#]|$)/i.test(bare)) {
    try {
      const address = cleanRemote(bare)
      const token = tokenIn(bare)
      return { engine: 'sqlite', host: '', port: 1, database: '', file: address, ...(token ? { password: token } : {}), tls: {} }
    } catch { return null }
  }
  const mother = /^(?:jdbc:duckdb:|duckdb:(?:\/\/\/?)?)?((?:md|motherduck):.+)$/i.exec(bare)?.[1]
  if (mother) {
    const token = motherDuckToken(mother)
    try { return { engine: 'duckdb', host: '', port: 1, database: '', file: cleanMotherDuck(mother), ...(token ? { password: token } : {}), tls: {} } } catch { return null }
  }
  const file = /^(?:jdbc:)?sqlite3?:(?:\/\/(?=\/|~\/|[a-z]:)|(?!\/\/))((?:\/|~\/|[a-z]:[\\/])[^?#]*)/i.exec(bare)?.[1] ?? /^(?:\/|~\/|[a-z]:[\\/]).*\.(?:sqlite3?|db3?)$/i.exec(bare)?.[0]
  const duck = /^(?:jdbc:)?duckdb:(?:\/\/(?=\/|~\/|[a-z]:)|(?!\/\/))((?:\/|~\/|[a-z]:[\\/])[^?#]*)/i.exec(bare)?.[1] ?? /^(?:\/|~\/|[a-z]:[\\/]).*\.(?:duckdb|ddb)$/i.exec(bare)?.[0]
  // SQLAlchemy writes an absolute path with four slashes.
  const path = file ?? duck
  if (path) return { engine: file ? 'sqlite' : 'duckdb', host: '', port: 1, database: '', file: decode(path).replace(/^\/+/, '/').replace(/^\/([a-z]:)/i, '$1'), tls: {} }
  const found = /^(?:jdbc:)?(mysql|mysql2|mariadb|postgres|postgresql|redshift|mssql|sqlserver)(?:\+\w+)?:\/\/(.+)$/i.exec(bare)
  if (!found) return null
  const scheme = found[1]!.toLowerCase()
  // People also write the address of Redshift as one of PostgreSQL, whose drivers can reach it.
  const engine: Engine = scheme === 'redshift' || (scheme.startsWith('postgres') && /\.redshift(?:-serverless)?\.amazonaws\.com/i.test(bare)) ? 'redshift' : scheme.startsWith('postgres') ? 'postgres' : scheme.startsWith('m') && scheme !== 'mssql' ? 'mysql' : 'mssql'
  const parts = STANDARD.exec(found[2]!) ?? UNESCAPED.exec(found[2]!)
  if (!parts) return null
  const [, user, password, host, port, database, query] = parts
  const number = port ? Number(port) : PORTS[engine]
  if (number < 1 || number > 65535) return null

  const options = new Map((query ?? '').split('&').filter(Boolean).map((pair): [string, string] => {
    const at = pair.indexOf('=')
    return [decode(pair.slice(0, at)).toLowerCase(), decode(pair.slice(at + 1))]
  }))
  const tls: ParsedUrl['tls'] = {}
  const mode = engine === 'mssql' ? sqlServerTls(options.get('encrypt'), options.get('trustservercertificate')) : tlsMode(options)
  if (mode) tls.mode = mode
  for (const [option, field] of [['sslrootcert', 'caPath'], ['sslcert', 'certPath'], ['sslkey', 'keyPath']] as const) {
    const path = options.get(option)
    if (path && path !== 'system') tls[field] = path
  }

  const result: ParsedUrl = { engine, host: host!.replace(/^\[|\]$/g, ''), port: number, database: decode(database ?? '') || (engine === 'mssql' ? (options.get('database') ?? '') : ''), tls }
  const name = user ? decode(user) : options.get('user')
  const secret = password ? decode(password) : options.get('password')
  if (name) result.user = name
  if (secret) result.password = secret
  return result
}
