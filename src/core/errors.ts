import type { DbErrorInfo, Engine } from '../shared/types'
import { PORTS } from '../shared/url'

export class DbError extends Error {
  readonly info: DbErrorInfo
  constructor(message: string, info: Omit<DbErrorInfo, 'message'> = {}) {
    super(message)
    this.name = 'DbError'
    this.info = { message, ...info }
  }
}

/** Some rows of a request were saved and others were not, because each is on its own. */
export class PartlySaved extends DbError {
  constructor(message: string, info: Omit<DbErrorInfo, 'message'>, readonly saved: number) { super(message, info) }
}

const FRIENDLY: Record<string, string> = {
  ECONNREFUSED: 'The server refused the connection. Check the host and port, and that the database is running.',
  ENOTFOUND: 'That host name could not be found. Check the spelling, or connect to your VPN first.',
  ETIMEDOUT: 'The server did not answer in time. It may be behind a VPN or a firewall.',
  EHOSTUNREACH: 'The host cannot be reached from this network.',
  ECONNRESET: 'The server closed the connection.',
}

const NAMES: Partial<Record<Engine, string>> = { mysql: 'MySQL', postgres: 'PostgreSQL', mssql: 'SQL Server', mongodb: 'MongoDB', redis: 'Redis', clickhouse: 'ClickHouse', elastic: 'Elasticsearch', cassandra: 'Cassandra', dynamo: 'DynamoDB', cosmos: 'Azure Cosmos DB', oracle: 'Oracle', hana: 'SAP HANA', db2: 'Db2', trino: 'Trino', influx: 'InfluxDB', couch: 'CouchDB', qdrant: 'Qdrant', kafka: 'Kafka', neo4j: 'Neo4j' }
/** What the drivers say about an answer that is not in the language of their server. */
const OTHER_LANGUAGE = /^HPE_|^ERR_SSL_WRONG_VERSION_NUMBER$|error establishing an SSL connection|unable to process incoming packet|received invalid response|^Parse Error: |^Input must be at least \d+ bytes|^The server sent no greeting/i
const WRONG_SIGN_IN = new Set(['28P01', 'ER_ACCESS_DENIED_ERROR', 'ELOGIN'])
const NO_ANSWER = new Set(['ETIMEDOUT', 'ECONNRESET'])

/** Puts a failure to connect in words that say what to look at. What the server or its driver said stays below it. */
export function whyNotConnected(error: unknown, engine: Engine, port: number): unknown {
  const name = NAMES[engine]
  const { message, ...info } = toErrorInfo(error)
  const code = info.code ?? (message === 'timeout expired' ? 'ETIMEDOUT' : undefined)
  if (!name) return error
  if (code !== undefined && WRONG_SIGN_IN.has(code)) return new DbError(`The server did not accept this user and password. It says: ${message}`, { ...info, code })
  if (/^SASL: .*client password must be/.test(message)) return new DbError('The server wants a password, and none was given.', { ...info, code: '28P01' })
  const usual = PORTS[engine]
  const other = (Object.keys(NAMES) as Engine[]).find((e) => e !== engine && PORTS[e] === port && port !== usual)
  const hint = `${other ? `Port ${port} is usually ${NAMES[other]}. ` : ''}${port === usual ? '' : `The usual port of ${name} is ${usual}.`}`.trim()
  if (OTHER_LANGUAGE.test(info.code ?? '') || OTHER_LANGUAGE.test(message)) return new DbError([`What answers on port ${port} does not speak like ${name}, or does not take an encrypted connection.`, hint].filter(Boolean).join(' '), { ...info, detail: message })
  if (code !== undefined && NO_ANSWER.has(code) && (other || message === 'timeout expired')) return new DbError([FRIENDLY[code], other ? hint : ''].filter(Boolean).join(' '), { ...info, code })
  return error
}

export function toErrorInfo(error: unknown): DbErrorInfo {
  if (error instanceof DbError) return error.info
  if (error instanceof AggregateError && error.errors.length > 0) return toErrorInfo(error.errors[0])
  if (!(error instanceof Error)) return { message: String(error) }
  const e = error as Error & { code?: unknown; detail?: unknown; hint?: unknown; position?: unknown; sqlMessage?: unknown }
  const code = typeof e.code === 'string' ? e.code : undefined
  const info: DbErrorInfo = {
    message: (code && FRIENDLY[code]) || (typeof e.sqlMessage === 'string' && e.sqlMessage) || e.message || 'Unknown error',
  }
  if (code) info.code = code
  if (typeof e.detail === 'string') info.detail = e.detail
  if (typeof e.hint === 'string') info.hint = e.hint
  // PostgreSQL counts characters from 1.
  const position = Number(e.position)
  if (e.position !== undefined && Number.isInteger(position) && position > 0) info.position = position - 1
  return info
}
