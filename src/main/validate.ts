import { DbError } from '../core/errors'
import { mongoOptions } from '../core/mongo'
import { databricksHost, databricksOptions, writeDatabricksOptions } from '../shared/databricks'
import { spannerOptions, writeSpannerOptions } from '../shared/spanner'
import { bigqueryOptions, isGoogle, writeBigqueryOptions } from '../shared/bigquery'
import { firestoreOptions, writeFirestoreOptions } from '../shared/firestore'
import { isSnowflake, snowflakeHost, snowflakeOptions, writeSnowflakeOptions } from '../shared/snowflake'
import { dynamoOptions, writeDynamoOptions } from '../shared/dynamo'
import { redisDatabase } from '../core/redis'
import { parseKeys } from '../shared/keys'
import { mssqlOptions, writeMssqlOptions } from '../shared/mssql'
import { athenaHost, athenaOf, checkAthena, isAthena, writeAthena } from '../shared/athena'
import { cleanMotherDuck, motherDuckOf } from '../shared/motherduck'
import { cleanRemote, remoteName, remoteOf } from '../shared/remoteSqlite'
import { isFile, isSql, isStateless, COLORS, LANGUAGES, type ConnectionProfile, type Secrets, type Settings } from '../shared/types'

const text = (value: unknown, max = 1000): string => {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new DbError('A connection setting is not valid text.')
  return value
}
const whole = (value: unknown, min: number, max: number, what: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new DbError(`${what} must be a whole number from ${min} to ${max}.`)
  }
  return value
}
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T => {
  if (!allowed.includes(value as T)) throw new DbError(`${String(value)} is not a valid setting.`)
  return value as T
}

export function parseProfile(raw: unknown): ConnectionProfile {
  const p = raw as ConnectionProfile
  if (typeof p !== 'object' || p === null) throw new DbError('The connection is not valid.')
  const profile: ConnectionProfile = {
    id: text(p.id, 100),
    name: text(p.name, 200).trim(),
    engine: oneOf(p.engine, ['mysql', 'postgres', 'sqlite', 'mssql', 'mongodb', 'redis', 'clickhouse', 'duckdb', 'elastic', 'cassandra', 'dynamo', 'cosmos', 'oracle', 'bigquery', 'snowflake', 'trino', 'influx', 'couch', 'neo4j', 'firestore', 'qdrant', 'kafka', 'spanner', 'redshift', 'databricks', 'hana', 'db2']),
    host: text(p.host).trim(),
    port: whole(p.port, 1, 65535, 'Port'),
    user: text(p.user),
    database: text(p.database).trim(),
    environment: oneOf(p.environment, ['development', 'staging', 'production']),
    readOnly: p.readOnly === true,
    tls: {
      mode: oneOf(p.tls?.mode, ['disable', 'prefer', 'require', 'verify']),
      caPath: text(p.tls?.caPath ?? ''),
      certPath: text(p.tls?.certPath ?? ''),
      keyPath: text(p.tls?.keyPath ?? ''),
    },
    ssh: {
      enabled: p.ssh?.enabled === true,
      host: text(p.ssh?.host ?? '').trim(),
      port: whole(p.ssh?.port ?? 22, 1, 65535, 'SSH port'),
      user: text(p.ssh?.user ?? ''),
      auth: oneOf(p.ssh?.auth ?? 'key', ['password', 'key', 'agent']),
      keyPath: text(p.ssh?.keyPath ?? ''),
    },
    connectTimeoutMs: whole(p.connectTimeoutMs, 1000, 120_000, 'Connection timeout'),
    statementTimeoutMs: whole(p.statementTimeoutMs, 0, 86_400_000, 'Statement timeout'),
  }
  const folder = text(p.folder ?? '', 100).trim()
  if (folder) profile.folder = folder
  if (p.ssh?.trustedFingerprint) profile.ssh.trustedFingerprint = text(p.ssh.trustedFingerprint, 200)
  const startSql = text(p.startSql ?? '', 10_000).trim()
  if (startSql && isSql(profile.engine) && !isStateless(profile.engine)) profile.startSql = startSql
  if (isFile(profile.engine)) {
    profile.file = text(p.file ?? '').trim()
    if (!profile.file) throw new DbError('Choose a database file.')
    if (profile.engine === 'sqlite' && /^(?:libsql|https?|wss?|d1):/i.test(profile.file)) {
      // A token in the address would be kept where anyone can read it.
      try { profile.file = cleanRemote(profile.file) } catch (error) { throw new DbError((error as Error).message) }
      profile.ssh.enabled = false
      // Each statement can reach a session of its own there.
      delete profile.startSql
      if (!profile.name) profile.name = remoteName(remoteOf(profile.file)!)
      return profile
    }
    if (profile.engine === 'duckdb' && motherDuckOf(profile.file) !== null) {
      try { profile.file = cleanMotherDuck(profile.file) } catch (error) { throw new DbError((error as Error).message) }
      profile.ssh.enabled = false
      if (!profile.name) profile.name = motherDuckOf(profile.file)!
      return profile
    }
    if (!/^(?:\/|~\/|[a-z]:[\\/])/i.test(profile.file)) throw new DbError('Give the full path of the file, starting with / or ~/.')
    profile.ssh.enabled = false
    if (!profile.name) profile.name = profile.file.split(/[\\/]/).at(-1)!
    return profile
  }
  const command = text(p.before?.command ?? '', 4000).trim()
  if (p.before && command) profile.before = { command, use: oneOf(p.before.use, ['password', 'once', 'beside']) }
  if (p.proxy) {
    const host = text(p.proxy.host).trim()
    if (!host) throw new DbError('Enter the host of the proxy.')
    profile.proxy = { type: oneOf(p.proxy.type, ['socks5', 'http']), host, port: whole(p.proxy.port, 1, 65535, 'Proxy port'), user: text(p.proxy.user) }
  }
  if (p.aws && (profile.engine === 'mysql' || profile.engine === 'postgres')) {
    try {
      const { profile: name = '', region = '' } = dynamoOptions(writeDynamoOptions({ profile: text(p.aws.profile), region: text(p.aws.region) }))
      profile.aws = { profile: name, region: region.toLowerCase() }
    } catch (error) { throw new DbError((error as Error).message) }
  }
  if (profile.engine === 'mongodb') {
    if (p.srv === true) profile.srv = true
    const options = text(p.options ?? '').trim().replace(/^\?/, '')
    if (options) profile.options = options
    mongoOptions(options)
  }
  if (profile.engine === 'mssql') {
    try {
      const options = mssqlOptions(text(p.options ?? ''))
      // People write a named instance behind the host.
      const [, host, instance] = /^([^\\]+)\\([^\\]+)$/.exec(profile.host) ?? []
      if (host && instance) profile.host = host
      profile.options = writeMssqlOptions({ ...options, ...(instance ? mssqlOptions(new URLSearchParams({ instance }).toString()) : {}) })
      if (options.signin === 'app' && !options.tenant) throw new Error('Enter the directory of the application.')
    } catch (error) { throw new DbError((error as Error).message) }
    if (!profile.options) delete profile.options
  }
  if (profile.engine === 'dynamo') {
    try { profile.options = writeDynamoOptions(dynamoOptions(text(p.options ?? ''))) } catch (error) { throw new DbError((error as Error).message) }
    if (!profile.options) delete profile.options
  }
  if (profile.engine === 'snowflake') {
    try {
      const { host, account } = snowflakeHost(profile.host)
      profile.host = host
      profile.options = writeSnowflakeOptions({ ...(account ? { account } : {}), ...snowflakeOptions(text(p.options ?? '')) })
    } catch (error) { throw new DbError((error as Error).message) }
    if (!profile.options) delete profile.options
    if (!profile.name && isSnowflake(profile.host)) profile.name = profile.host.replace(/\.snowflakecomputing.*$/i, '')
  }
  const athena = athenaOf({ engine: profile.engine, options: text(p.options ?? '') })
  if (athena) {
    try { profile.options = writeAthena(checkAthena(athena)) } catch (error) { throw new DbError((error as Error).message) }
    // Another address is only for testing. That of AWS follows the region, and always has a certificate.
    if (isAthena(profile.host)) Object.assign(profile, { host: athenaHost(athena.region), port: 443, tls: { mode: 'verify', caPath: '', certPath: '', keyPath: '' } })
    if (!profile.name || profile.name === athenaHost(athena.region)) profile.name = `Athena, ${athena.region}`
  } else if (profile.engine === 'trino') {
    const schema = new URLSearchParams(text(p.options ?? '')).get('schema')?.trim()
    if (schema) profile.options = new URLSearchParams({ schema }).toString()
  }
  if (profile.engine === 'bigquery') {
    try { profile.options = writeBigqueryOptions(bigqueryOptions(text(p.options ?? ''))) } catch (error) { throw new DbError((error as Error).message) }
    if (!profile.options) delete profile.options
    profile.user = ''
    if (!profile.name && isGoogle(profile.host)) profile.name = bigqueryOptions(profile.options ?? '').project ?? 'BigQuery'
  }
  if (profile.engine === 'firestore') {
    try { profile.options = writeFirestoreOptions(firestoreOptions(text(p.options ?? ''))) } catch (error) { throw new DbError((error as Error).message) }
    if (!profile.options) delete profile.options
    profile.user = ''
    if (!profile.name) profile.name = firestoreOptions(profile.options ?? '').project ?? 'Firestore'
  }
  if (profile.engine === 'databricks') {
    try { profile.options = writeDatabricksOptions(databricksOptions(text(p.options ?? ''))) } catch (error) { throw new DbError((error as Error).message) }
    if (!profile.options) delete profile.options
    profile.host = databricksHost(profile.host)
    if (profile.user === 'token') profile.user = ''
  }
  if (profile.engine === 'cosmos') {
    try {
      const { signin, tenant } = mssqlOptions(text(p.options ?? ''))
      if (signin === 'windows') throw new Error('Azure Cosmos DB takes a key or Microsoft Entra.')
      profile.options = writeMssqlOptions({ ...(signin ? { signin } : {}), ...(tenant ? { tenant } : {}) })
      if (signin !== 'browser' && signin !== 'app') profile.user = ''
    } catch (error) { throw new DbError((error as Error).message) }
    if (!profile.options) delete profile.options
    profile.host = profile.host.replace(/^https?:\/\//i, '').replace(/[/:].*$/, '')
  }
  if (profile.engine === 'spanner') {
    try { profile.options = writeSpannerOptions(spannerOptions(text(p.options ?? ''))) } catch (error) { throw new DbError((error as Error).message) }
    profile.user = ''
    const { instance } = spannerOptions(profile.options)
    if (!instance) throw new DbError('Enter the ID of the instance.')
    if (!profile.name) profile.name = instance
  }
  if (profile.engine === 'couch') {
    const only = new URLSearchParams(text(p.options ?? '')).get('only')?.trim()
    if (only) profile.options = new URLSearchParams({ only }).toString()
  }
  if (profile.engine === 'elastic' || profile.engine === 'dynamo' || profile.engine === 'couch' || profile.engine === 'qdrant' || profile.engine === 'kafka') profile.database = ''
  if (profile.engine === 'qdrant') profile.user = ''
  if (profile.engine === 'redis') profile.database = redisDatabase(profile.database)
  if (!profile.host) throw new DbError('Enter a host.')
  if (profile.ssh.enabled && !profile.ssh.host) throw new DbError('Enter an SSH host.')
  if (!profile.name) profile.name = profile.host
  return profile
}

export function parseSecrets(raw: unknown): Secrets {
  const out: Secrets = {}
  for (const name of ['password', 'sshPassword', 'sshPassphrase', 'proxyPassword'] as const) {
    const value = (raw as Secrets | null)?.[name]
    if (value !== undefined) out[name] = text(value, 10_000)
  }
  return out
}

export const DEFAULT_SETTINGS: Settings = { language: 'en', theme: 'system', color: 'teal', maxRows: 1000, pageSize: 200, fontSize: 13, wrapLines: true, compactRows: false, checkUpdates: true, keepRunning: false, keepUndo: true, checkNames: true, vim: false, veil: false, personal: { hide: [], show: [] }, personalKey: '', keys: {} }

const columnNames = (raw: unknown): string[] => (Array.isArray(raw) ? [...new Set(raw.filter((n): n is string => typeof n === 'string' && n.length <= 300).map((n) => n.toLowerCase()))].slice(0, 2000) : [])

export function parseSettings(raw: unknown): Settings {
  const s = { ...DEFAULT_SETTINGS, ...(raw as Partial<Settings>) }
  return {
    language: Object.hasOwn(LANGUAGES, s.language) ? s.language : 'en',
    theme: oneOf(s.theme, ['system', 'light', 'dark']),
    color: Object.hasOwn(COLORS, s.color) ? s.color : 'teal',
    maxRows: whole(s.maxRows, 1, 100_000, 'Row limit'),
    pageSize: whole(s.pageSize, 10, 5000, 'Page size'),
    fontSize: whole(s.fontSize, 10, 24, 'Font size'),
    compactRows: s.compactRows === true,
    wrapLines: s.wrapLines !== false,
    checkUpdates: s.checkUpdates !== false,
    keepRunning: s.keepRunning === true,
    keepUndo: s.keepUndo !== false,
    checkNames: s.checkNames !== false,
    vim: s.vim === true,
    veil: s.veil === true,
    personal: { hide: columnNames(s.personal?.hide), show: columnNames(s.personal?.show) },
    personalKey: typeof s.personalKey === 'string' ? s.personalKey.slice(0, 100) : '',
    keys: parseKeys(s.keys, process.platform === 'darwin'),
  }
}
