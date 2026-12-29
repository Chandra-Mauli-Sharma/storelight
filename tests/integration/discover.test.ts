import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { discover, LOOK } from '../../src/main/discover'
import { profileOf } from '../../src/shared/found'

/** The ports of the test servers, in place of the usual ones. */
const PORTS: Record<string, number[]> = {
  mysql: [33061, 33062], postgres: [54321], mssql: [14331], mongodb: [27018], redis: [63791, 63792], clickhouse: [18123], elastic: [19200, 19201], oracle: [11521], cassandra: [19042], dynamo: [18000], trino: [18081],
  influx: [18086, 18087, 18088], couch: [15984], qdrant: [16333], neo4j: [17474], cosmos: [18181], kafka: [19092],
}
const inDocker = (await discover('/nowhere', [])).servers

it.skipIf(!inDocker.length)('finds the test servers in Docker, and opens each with what its container says', async () => {
  const { servers, containers, passwords } = await discover('/nowhere', [])
  expect(containers).toBe(true)
  const ours = servers.filter((s) => PORTS[s.engine]?.includes(s.port))
  expect(ours.length).toBeGreaterThan(5)
  for (const s of ours) {
    expect(JSON.stringify(s)).not.toContain(passwords.get(s.key) && passwords.get(s.key) !== 'local' ? passwords.get(s.key) : 'testpw')
    // Whether Cassandra wants a password is in a file, so the app asks for it then.
    const password = passwords.get(s.key) ?? (s.engine === 'cassandra' ? 'cassandra' : undefined)
    const space = new Workspace(profileOf(s, randomUUID()), password ? { password } : {})
    await expect(space.connect().then((i) => i.flavor), `${s.name} ${s.image}`).resolves.toMatch(/\w/)
    await space.close()
  }
}, 60_000)

it('knows a server by its answer, and not by its port alone', async () => {
  const look = LOOK.map((l) => ({ ...l, ports: PORTS[l.engine]! }))
  const { servers } = await discover('/nowhere', look)
  const running = new Set(servers.map((s) => s.port))
  for (const [engine, ports] of Object.entries(PORTS)) for (const port of ports) if (running.has(port)) expect(servers.find((s) => s.port === port)!.engine, String(port)).toBe(engine)
  expect(running.size).toBeGreaterThan(5)
  // Every kind but Oracle, which only its port speaks for, says no to a server of another kind.
  for (const l of LOOK) {
    if (l.engine === 'oracle') continue
    for (const port of [33061, 54321, 63791, 18123]) if (!PORTS[l.engine]!.includes(port)) expect(await l.is(port), `${l.engine} at ${port}`).toBe(false)
  }
}, 60_000)
