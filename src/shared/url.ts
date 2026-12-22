import type { ConnectionProfile, Engine, TlsMode } from './types'

export const PORTS: Record<Engine, number> = { mysql: 3306, postgres: 5432, sqlite: 1 }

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

/**
 * Reads a MySQL, MariaDB, PostgreSQL or SQLite URL, or the path of a SQLite file, the way people copy them: from a .env line, with quotes,
 * as a JDBC URL, or with a driver name such as mysql+pymysql. Returns null when it is not one.
 */
export function parseConnectionUrl(text: string): ParsedUrl | null {
  const bare = text.trim().replace(/^(?:export\s+)?\w+\s*=\s*/, '').replace(/^(["'`])(.*)\1;?$/, '$2').trim()
  const file = /^(?:jdbc:)?sqlite3?:(?:\/\/(?=\/|~\/|[a-z]:)|(?!\/\/))((?:\/|~\/|[a-z]:[\\/])[^?#]*)/i.exec(bare)?.[1] ?? /^(?:\/|~\/|[a-z]:[\\/]).*\.(?:sqlite3?|db3?)$/i.exec(bare)?.[0]
  // SQLAlchemy writes an absolute path with four slashes.
  if (file) return { engine: 'sqlite', host: '', port: PORTS.sqlite, database: '', file: decode(file).replace(/^\/+/, '/').replace(/^\/([a-z]:)/i, '$1'), tls: {} }
  const found = /^(?:jdbc:)?(mysql|mysql2|mariadb|postgres|postgresql)(?:\+\w+)?:\/\/(.+)$/i.exec(bare)
  if (!found) return null
  const engine: Engine = found[1]!.toLowerCase().startsWith('postgres') ? 'postgres' : 'mysql'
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
  const mode = tlsMode(options)
  if (mode) tls.mode = mode
  for (const [option, field] of [['sslrootcert', 'caPath'], ['sslcert', 'certPath'], ['sslkey', 'keyPath']] as const) {
    const path = options.get(option)
    if (path && path !== 'system') tls[field] = path
  }

  const result: ParsedUrl = { engine, host: host!.replace(/^\[|\]$/g, ''), port: number, database: decode(database ?? ''), tls }
  const name = user ? decode(user) : options.get('user')
  const secret = password ? decode(password) : options.get('password')
  if (name) result.user = name
  if (secret) result.password = secret
  return result
}
