import type { DbErrorInfo } from '../shared/types'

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
