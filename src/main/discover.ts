/** Looks for database servers on this computer only: it asks Docker, and says hello on the ports that databases use. */
import { request } from 'node:http'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { serverOf, type Container, type FoundServer } from '../shared/found'
import type { Engine } from '../shared/types'

const PATIENCE = 1500
/** Where Docker, OrbStack, Colima, Rancher and Podman listen. */
function sockets(home: string): string[] {
  if (process.platform === 'win32') return ['\\\\.\\pipe\\docker_engine', '\\\\.\\pipe\\dockerDesktopLinuxEngine', '\\\\.\\pipe\\podman-machine-default']
  const named = /^unix:\/\/(.+)$/.exec(process.env['DOCKER_HOST'] ?? '')?.[1]
  return [...(named ? [named] : []), '/var/run/docker.sock', join(home, '.docker/run/docker.sock'), join(home, '.orbstack/run/docker.sock'), join(home, '.colima/default/docker.sock'), join(home, '.rd/docker.sock'),
    join(process.env['XDG_RUNTIME_DIR'] ?? '/run', 'podman/podman.sock'), join(home, '.local/share/containers/podman/machine/podman.sock')]
}

const get = (to: { socketPath: string } | { host: string; port: number }, path: string): Promise<{ status: number; headers: Record<string, string>; body: string } | null> => new Promise((resolve) => {
  const call = request({ ...to, path, headers: { host: 'localhost' }, timeout: PATIENCE }, (answer) => {
    const parts: Buffer[] = []
    let size = 0
    answer.on('data', (part: Buffer) => { size += part.length; if (size > 8_000_000) call.destroy(); else parts.push(part) })
    answer.on('end', () => resolve({ status: answer.statusCode ?? 0, headers: Object.fromEntries(Object.entries(answer.headers).map(([k, v]) => [k, String(v)])), body: Buffer.concat(parts).toString('utf8') }))
    answer.on('error', () => resolve(null))
  })
  call.on('timeout', () => call.destroy())
  call.on('error', () => resolve(null))
  // A server that sends a little now and then would never time out.
  setTimeout(() => call.destroy(), PATIENCE * 3).unref()
  call.end()
})

async function containers(home: string): Promise<Container[] | null> {
  let reached = false
  const all = new Map<string, Container>()
  for (const socketPath of new Set(sockets(home))) {
    const list = await get({ socketPath }, '/containers/json')
    if (list?.status !== 200) continue
    reached = true
    try {
      const ids = (JSON.parse(list.body) as { Id: string }[]).map((c) => c.Id).filter((id) => /^[0-9a-f]+$/.test(id) && !all.has(id)).slice(0, 200)
      for (const answer of await Promise.all(ids.map((id) => get({ socketPath }, `/containers/${id}/json`)))) {
        if (answer?.status !== 200) continue
        const one = JSON.parse(answer.body) as Container
        all.set(one.Id, one)
      }
    } catch { /* Not Docker after all. */ }
  }
  return reached ? [...all.values()] : null
}

/** Sends a few bytes and gives back the first ones that come. */
const greet = (port: number, hello: Buffer | null): Promise<Buffer | null> => new Promise((resolve) => {
  const socket = connect({ host: '127.0.0.1', port })
  const done = (answer: Buffer | null): void => { socket.destroy(); resolve(answer) }
  socket.setTimeout(PATIENCE, () => done(null))
  socket.on('connect', () => { if (hello) socket.write(hello) })
  socket.on('data', (part) => done(part as Buffer))
  socket.on('error', () => done(null))
  socket.on('close', () => resolve(null))
})
type Check = (port: number) => Promise<boolean>
const listens: Check = (port) => new Promise((resolve) => {
  const socket = connect({ host: '127.0.0.1', port })
  const done = (yes: boolean): void => { socket.destroy(); resolve(yes) }
  socket.setTimeout(PATIENCE, () => done(false))
  socket.on('connect', () => done(true))
  socket.on('error', () => done(false))
})
/** The first message of a SQL Server client. */
const PRELOGIN = Buffer.from('1201002f0000010000001a00060100200001020021000103002200040400260001ff00000000000000000000000000', 'hex')
const web = (path: string, is: (a: { status: number; headers: Record<string, string>; body: string }) => boolean): Check => async (port) => {
  const answer = await get({ host: '127.0.0.1', port }, path)
  return answer !== null && is(answer)
}
/** How each kind of server answers before anyone signs in, and the ports it is usually given. */
export const LOOK: { engine: Engine; name: string; ports: number[]; user?: string; is: Check }[] = [
  { engine: 'mysql', name: 'MySQL', ports: [3306, 3307, 3308], user: 'root', is: async (p) => { const a = await greet(p, null); return a !== null && a.length > 5 && (a[4] === 10 || (a[4] === 0xff && a[3] === 0)) } },
  { engine: 'postgres', name: 'PostgreSQL', ports: [5432, 5433, 5434], user: 'postgres', is: async (p) => { const a = await greet(p, Buffer.from('0000000804d2162f', 'hex')); return a?.length === 1 && 'SN'.includes(a.toString('latin1')) } },
  { engine: 'mssql', name: 'SQL Server', ports: [1433, 1434], user: 'sa', is: async (p) => (await greet(p, PRELOGIN))?.[0] === 4 },
  { engine: 'mongodb', name: 'MongoDB', ports: [27017, 27018, 27019], is: web('/', (a) => a.body.includes('MongoDB over HTTP')) },
  { engine: 'redis', name: 'Redis', ports: [6379, 6380], is: async (p) => /^(?:\+PONG|-NOAUTH|-DENIED)/.test((await greet(p, Buffer.from('PING\r\n')))?.toString('latin1') ?? '') },
  { engine: 'clickhouse', name: 'ClickHouse', ports: [8123], user: 'default', is: web('/ping', (a) => a.body.startsWith('Ok.')) },
  { engine: 'elastic', name: 'Elasticsearch', ports: [9200, 9201], is: web('/', (a) => 'x-elastic-product' in a.headers || a.body.includes('"cluster_name"') || (a.status === 401 && /security|OpenSearch/i.test(a.headers['www-authenticate'] ?? ''))) },
  // Oracle says nothing without the name of a service, so only its port speaks for it.
  { engine: 'oracle', name: 'Oracle', ports: [1521], user: 'system', is: listens },
  { engine: 'cassandra', name: 'Cassandra', ports: [9042], is: async (p) => { const a = await greet(p, Buffer.from('040000000500000000', 'hex')); return a !== null && (a[0]! & 0x80) !== 0 && a[4] === 6 } },
  { engine: 'dynamo', name: 'DynamoDB', ports: [8000], user: 'local', is: web('/', (a) => 'x-amzn-requestid' in a.headers) },
  { engine: 'cosmos', name: 'Azure Cosmos DB', ports: [8081], is: web('/', (a) => a.body.includes('"userConsistencyPolicy"')) },
  { engine: 'trino', name: 'Trino', ports: [8080], user: 'storelight', is: web('/v1/info', (a) => a.body.includes('"nodeVersion"')) },
  { engine: 'influx', name: 'InfluxDB', ports: [8086, 8181], is: web('/ping', (a) => 'x-influxdb-version' in a.headers || /"product_name"\s*:\s*"InfluxDB/.test(a.body)) },
  { engine: 'couch', name: 'CouchDB', ports: [5984], is: web('/', (a) => a.body.includes('"couchdb"')) },
  // It is asked which versions it knows, which needs no user.
  { engine: 'kafka', name: 'Kafka', ports: [9092, 19092, 29092], is: async (p) => { const a = await greet(p, Buffer.from('0000000e00120000000000070004' + '74657374', 'hex')); return a !== null && a.length >= 10 && a.readInt32BE(4) === 7 && a.readInt16BE(8) === 0 } },
  { engine: 'qdrant', name: 'Qdrant', ports: [6333], is: web('/', (a) => /"title"\s*:\s*"qdrant/.test(a.body)) },
  { engine: 'neo4j', name: 'Neo4j', ports: [7474], user: 'neo4j', is: web('/', (a) => a.body.includes('"neo4j_version"')) },
]

/** Every database server that runs here. The passwords that containers show are kept apart. */
export async function discover(home = homedir(), look = LOOK): Promise<{ servers: FoundServer[]; containers: boolean; passwords: Map<string, string> }> {
  const [inside, alone] = await Promise.all([
    containers(home),
    Promise.all(look.flatMap(({ is, ports, engine, name, user = '' }) => ports.map(async (port): Promise<FoundServer | null> =>
      (await is(port).catch(() => false)) ? { key: `here:${port}`, engine, name: port === ports[0] ? `${name} on this computer` : `${name} on port ${port}`, host: '127.0.0.1', port, user, database: engine === 'postgres' ? 'postgres' : '' } : null))),
  ])
  const found = (inside ?? []).flatMap((c) => { const one = serverOf(c); return one ? [one] : [] })
  const taken = new Set(found.filter((f) => !f.server.closed).map((f) => f.server.port))
  return {
    servers: [...found.map((f) => f.server).sort((a, b) => Number(!!a.closed) - Number(!!b.closed) || a.name.localeCompare(b.name)), ...alone.filter((s) => s !== null && !taken.has(s.port)) as FoundServer[]],
    containers: inside !== null,
    passwords: new Map(found.flatMap((f) => (f.password ? [[f.server.key, f.password]] : []))),
  }
}
