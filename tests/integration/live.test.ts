import { afterAll, describe, expect, it, vi } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const at = (engine: Engine, port: number, user: string, database: string, more: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 2000, ...more,
})
function listenTo(ws: Workspace, database: string, channels: string[]) {
  const stop = new AbortController()
  const heard: [string, string][] = []
  let ready!: () => void
  const listening = new Promise<void>((resolve) => { ready = resolve })
  const done = ws.listen(database, channels, stop.signal, ready, (channel, text) => heard.push([channel, text]))
  done.catch(() => {})
  const either = Promise.race([listening, done])
  either.catch(() => {})
  return { heard, done, listening: either, stop: () => { stop.abort(); return done } }
}

describe.each([
  { name: 'Redis', profile: at('redis', 63791, '', 'db0'), password: '', send: (c: string, t: string) => `PUBLISH ${c} "${t}"`, wild: true },
  { name: 'Valkey', profile: at('redis', 63792, '', 'db0'), password: 'testpw', send: (c: string, t: string) => `PUBLISH ${c} "${t}"`, wild: true },
  { name: 'PostgreSQL', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw', send: (c: string, t: string) => `SELECT pg_notify('${c}', '${t}')`, wild: false },
])('listening on $name', ({ profile, password, send, wild }) => {
  const ws = new Workspace(profile, password ? { password } : {})
  afterAll(() => ws.close())
  const say = async (channel: string, text: string): Promise<void> => {
    const { outcomes } = await ws.run('t', send(channel, text), { database: profile.database, maxRows: 5, manualCommit: false })
    expect(outcomes[0]!.error).toBeUndefined()
  }
  it('hears what is sent to its channels, and stops', async () => {
    const live = listenTo(ws, profile.database, wild ? ['Live A', 'live:*'].map((c) => c.replace(' ', '')) : ['LiveA', 'live:b'])
    await live.listening
    await say('LiveA', 'häppy 🎉')
    await say('elsewhere', 'no')
    await say('live:b', '')
    await vi.waitFor(() => expect(live.heard).toEqual([['LiveA', 'häppy 🎉'], ['live:b', '']]))
    // Longer than the time limit of a statement, which is not for this.
    await new Promise((resolve) => setTimeout(resolve, 2300))
    await say('LiveA', 'later')
    await vi.waitFor(() => expect(live.heard.at(-1)).toEqual(['LiveA', 'later']))
    await live.stop()
    await say('LiveA', 'gone')
    expect(live.heard).toHaveLength(3)
  })
  it('says so when the connection is lost', async () => {
    const live = listenTo(ws, profile.database, ['ends'])
    await live.listening
    if (profile.engine === 'redis') for (const p of (await ws.processes('t')).filter((x) => /subscribe/i.test(x.sql))) await ws.stopProcess('t', p, 'connection')
    else await ws.run('t', `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = 'LISTEN "ends"'`, { database: profile.database, maxRows: 5, manualCommit: false })
    await expect(live.done).rejects.toThrow(/closed|terminat/)
  })
})

describe('listening on MongoDB', () => {
  const ws = new Workspace(at('mongodb', 27019, '', 'live_test'), {})
  const run = async (script: string): Promise<void> => { const { outcomes } = await ws.run('t', script, { database: 'live_test', maxRows: 5, manualCommit: false }); expect(outcomes.find((o) => o.error)?.error).toBeUndefined() }
  afterAll(async () => { await run('db.dropDatabase()').catch(() => {}); await ws.close() })
  it('hears each change to its collections', async () => {
    await run('db.a.insertOne({ _id: 0 })')
    const live = listenTo(ws, 'live_test', ['a'])
    await live.listening
    await run('db.a.insertOne({ _id: 1, city: "Pune", big: NumberLong("9007199254740993") })')
    await run('db.b.insertOne({ _id: 1 })')
    await run('db.a.updateOne({ _id: 1 }, { $set: { city: "Oslo" }, $unset: { big: 1 } })')
    await run('db.a.deleteOne({ _id: 1 })')
    await vi.waitFor(() => expect(live.heard).toHaveLength(3), { timeout: 5000 })
    expect(live.heard.map(([c]) => c)).toEqual(['a insert', 'a update', 'a delete'])
    expect(live.heard[0]![1]).toContain('9007199254740993')
    expect(JSON.parse(live.heard[1]![1])).toEqual({ _id: 1, changed: { city: 'Oslo' }, removed: ['big'] })
    await live.stop()
  })
  it('says what it needs on a server on its own', async () => {
    const alone = new Workspace(at('mongodb', 27018, 'root', 'shop'), { password: 'testpw' })
    await expect(listenTo(alone, 'shop', ['*']).done).rejects.toThrow(/replica set/)
    await alone.close()
  })
})
