import { createServer as createHttp } from 'node:http'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, Engine, ProxyConfig } from '../../src/shared/types'

/** What the proxies were asked for. */
const asked: string[] = []
const servers: Server[] = []
const listen = async (server: Server): Promise<number> => { servers.push(server); await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); return (server.address() as AddressInfo).port }
const join = (a: Socket, b: Socket): void => { a.on('error', () => b.destroy()); b.on('error', () => a.destroy()); a.pipe(b).pipe(a) }

/** Knows the name of the database server, which this computer does not. */
const reach = (host: string, port: number): Socket => connect({ host: host === 'db.internal' ? '127.0.0.1' : host, port })

const socks = (): Server => createServer((client) => {
  client.on('error', () => {})
  let held = Buffer.alloc(0)
  let step = 0
  const onData = (d: Buffer): void => {
    held = Buffer.concat([held, d])
    if (step === 0 && held.length >= 2 + held[1]!) {
      const user = held.subarray(2, 2 + held[1]!).includes(2)
      held = held.subarray(2 + held[1]!); step = user ? 1 : 9
      client.write(Buffer.from([5, user ? 2 : 255]))
    }
    if (step === 1 && held.length > 2) {
      const n = held[1]!; const m = held[2 + n]!
      if (held.length < 3 + n + m) return
      const good = held.subarray(2, 2 + n).toString() === 'asha' && held.subarray(3 + n, 3 + n + m).toString() === 'secret'
      held = held.subarray(3 + n + m); step = 2
      client.write(Buffer.from([1, good ? 0 : 1]))
    }
    if (step === 2 && held.length > 5) {
      const n = held[3] === 3 ? held[4]! + 1 : 4
      if (held.length < 6 + n) return
      const host = held[3] === 3 ? held.subarray(5, 4 + n).toString() : [...held.subarray(4, 8)].join('.')
      const port = held.readUInt16BE(4 + n)
      asked.push(`socks ${host}:${port}`)
      client.off('data', onData); client.pause()
      const to = reach(host, port)
      to.once('error', () => client.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])))
      // In small pieces, as a slow network does.
      to.once('connect', () => { client.write(Buffer.from([5, 0, 0])); setTimeout(() => { client.write(Buffer.from([3, 4, 97, 98, 99, 100, 1, 1])); join(client, to) }, 10) })
    }
  }
  client.on('data', onData)
})
const http = (): Server => createHttp().on('connect', (req, client: Socket) => {
  client.on('error', () => {})
  asked.push(`http ${req.url}`)
  if (req.headers['proxy-authorization'] !== `Basic ${Buffer.from('asha:secret').toString('base64')}`) return client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
  const [host, port] = req.url!.split(':')
  const to = reach(host!, Number(port))
  to.once('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
  to.once('connect', () => { client.write('HTTP/1.1 200 Connection established\r\nVia: test\r\n\r\n'); join(client, to) })
})

let ports: { socks5: number; http: number }
beforeAll(async () => { ports = { socks5: await listen(socks()), http: await listen(http()) } })
afterAll(() => { for (const s of servers) s.close() })

const PLACES = { mysql: [33061, 'root'], postgres: [54321, 'postgres'], mssql: [14331, 'sa'], mongodb: [27018, 'root'], redis: [63791, ''], clickhouse: [0, ''] } as const
const profileOf = (engine: keyof typeof PLACES, more: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'x', engine: engine as Engine, host: 'db.internal', port: PLACES[engine][0], user: PLACES[engine][1], database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
})
const proxy = (type: ProxyConfig['type'], more: Partial<ProxyConfig> = {}): ProxyConfig => ({ type, host: '127.0.0.1', port: ports[type], user: 'asha', ...more })
const PASSWORD: Record<string, string> = { mssql: 'Test-pw-1' }
async function using<T>(profile: ConnectionProfile, proxyPassword: string, work: (w: Workspace) => Promise<T>): Promise<T> {
  const w = new Workspace(profile, { password: PASSWORD[profile.engine] ?? 'testpw', proxyPassword })
  try { return await work(w) } finally { await w.close() }
}
const one = async (w: Workspace, sql: string) => { const [o] = (await w.run('t', sql, { database: '', maxRows: 10, manualCommit: false })).outcomes; if (o!.error) throw new Error(o!.error.message); return o!.results.at(-1)!.rows[0]?.[0] }

it.each([['mysql', 'socks5'], ['mysql', 'http'], ['postgres', 'socks5'], ['postgres', 'http'], ['mssql', 'socks5']] as const)('reaches %s through a %s proxy, which looks up the name', async (engine, type) => {
  asked.length = 0
  await using(profileOf(engine, { proxy: proxy(type) }), 'secret', async (w) => {
    expect(await one(w, 'SELECT 41 + 1')).toBe('42')
    // A large answer comes in many pieces.
    expect(String(await one(w, engine === 'mssql' ? "SELECT LEN(REPLICATE(CAST('x' AS varchar(max)), 200000))" : "SELECT LENGTH(REPEAT('x', 200000))"))).toBe('200000')
  })
  expect(asked[0]).toBe(`${type === 'http' ? 'http' : 'socks'} db.internal:${PLACES[engine][0]}`)
})

it('says what is wrong with a proxy', async () => {
  const fails = (more: Partial<ProxyConfig>, type: ProxyConfig['type'] = 'socks5', password = 'secret', port = 33061) => using(profileOf('mysql', { port, proxy: proxy(type, more) }), password, (w) => w.connect()).then(() => 'connected', (e: Error) => e.message)
  expect(await fails({}, 'socks5', 'wrong')).toMatch(/did not accept the user name or password/)
  expect(await fails({}, 'http', 'wrong')).toMatch(/did not accept the user name or password/)
  expect(await fails({ user: '' })).toMatch(/asks for a user name and password/)
  expect(await fails({ user: '' }, 'http')).toMatch(/asks for a user name and password/)
  expect(await fails({ port: 1 })).toMatch(/proxy at 127\.0\.0\.1:1 cannot be reached/)
  expect(await fails({}, 'socks5', 'secret', 2)).toMatch(/could not connect to db\.internal:2\. The server refused/)
  expect(await fails({}, 'http', 'secret', 2)).toMatch(/could not connect to db\.internal:2/)
  expect(await fails({ port: ports.http })).toMatch(/not a SOCKS5 proxy|closed the connection/)
})

it('runs the start-up SQL in every session', async () => {
  const at = { host: '127.0.0.1' }
  await using(profileOf('mysql', { ...at, startSql: "SET time_zone = '+05:30'; SET @who = 'asha; still';" }), '', async (w) => {
    expect(await one(w, 'SELECT @@session.time_zone')).toBe('+05:30')
    expect((await w.run('other', 'SELECT @who', { database: '', maxRows: 1, manualCommit: false })).outcomes[0]!.results[0]!.rows).toEqual([['asha; still']])
  })
  await using(profileOf('postgres', { ...at, startSql: 'SET search_path TO pg_catalog' }), '', async (w) => expect(await one(w, 'SHOW search_path')).toBe('pg_catalog'))
  await expect(using(profileOf('postgres', { ...at, startSql: 'SET nonsense TO 1' }), '', (w) => w.connect())).rejects.toThrow(/start-up SQL of this connection failed.*nonsense/)
  await expect(using(profileOf('mysql', { ...at, readOnly: true, startSql: 'CREATE DATABASE nope' }), '', (w) => w.connect())).rejects.toThrow(/start-up SQL.*read-only/i)
})
