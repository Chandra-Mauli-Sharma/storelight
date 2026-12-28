/** SQLite that is reached over the web instead of as a file: Turso and other libSQL servers, and Cloudflare D1. */
export interface RemoteSqlite {
  kind: 'libsql' | 'd1'
  host: string
  port: number
  encrypted: boolean
  /** What comes before the paths of the server. */
  path: string
  /** Cloudflare D1 only. */
  account: string
  database: string
}

export const D1_HOST = 'api.cloudflare.com'
const ACCOUNT = /^[a-z\d_-]{1,64}$/i

/** The server that `file` stands for, or null when it is the path of a file. */
export function remoteOf(file: string | undefined): RemoteSqlite | null {
  const found = /^(libsql|https?|wss?|d1):\/\/(.+)$/i.exec(file?.trim() ?? '')
  if (!found) return null
  const scheme = found[1]!.toLowerCase()
  if (scheme === 'd1') {
    const [place = '', query] = found[2]!.split('?')
    const [account = '', database = ''] = place.split('/')
    if (!ACCOUNT.test(account) || !ACCOUNT.test(database)) return null
    const api = new URLSearchParams(query ?? '').get('api')
    const other = api ? remoteOf(api) : null
    return { host: D1_HOST, port: 443, encrypted: true, path: '', ...(other ? { host: other.host, port: other.port, encrypted: other.encrypted, path: other.path } : {}), kind: 'd1', account, database }
  }
  let url: URL
  // The libsql scheme is not one that URL knows, so it would keep the port as text.
  try { url = new URL(`https://${found[2]!}`) } catch { return null }
  const encrypted = !(scheme === 'http' || scheme === 'ws' || url.searchParams.get('tls') === '0')
  const port = /^[^/?#]*:(\d+)(?:[/?#]|$)/.exec(found[2]!)?.[1]
  return { kind: 'libsql', host: url.hostname.replace(/^\[|\]$/g, ''), port: port ? Number(port) : encrypted ? 443 : 80, encrypted, path: url.pathname.replace(/\/+$/, ''), account: '', database: '' }
}

/** The same address without a token or a user, because it is kept and shown. Throws words for the person when it is not one. */
export function cleanRemote(file: string): string {
  const remote = remoteOf(file)
  if (!remote) throw new Error(/^d1:/i.test(file) ? 'Enter the account ID and the database ID of Cloudflare D1.' : 'This is not the address of a libSQL server. It looks like libsql://shop-me.turso.io.')
  const host = remote.host.includes(':') ? `[${remote.host}]` : remote.host
  const http = `${remote.encrypted ? 'https' : 'http'}://${host}${remote.port === (remote.encrypted ? 443 : 80) ? '' : `:${remote.port}`}${remote.path}`
  if (remote.kind === 'd1') return `d1://${remote.account}/${remote.database}${remote.host === D1_HOST ? '' : `?${new URLSearchParams({ api: http })}`}`
  return remote.encrypted ? http.replace(/^https/, 'libsql') : http
}

/** The token that an address was copied with. */
export function tokenIn(file: string): string | undefined {
  return new URLSearchParams(file.split('?')[1]?.split('#')[0] ?? '').get('authToken') || undefined
}

export const serviceName = (remote: RemoteSqlite): string => (remote.kind === 'd1' ? 'Cloudflare D1' : /\.turso\.io$/i.test(remote.host) ? 'Turso' : 'libSQL')
/** A name for a connection that has none. */
export const remoteName = (remote: RemoteSqlite): string => (remote.kind === 'd1' ? `D1 ${remote.database.slice(0, 8)}` : remote.host.replace(/\.turso\.io$/i, '').replace(/\.aws-[a-z\d-]+$/i, ''))
