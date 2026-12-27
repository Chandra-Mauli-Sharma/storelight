import net from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { Before } from '../../src/core/before'
import { Workspace } from '../../src/core/workspace'
import { parseProfile } from '../../src/main/validate'
import { canBeOpen, type BeforeCommand, type ConnectionProfile } from '../../src/shared/types'

let folder: string
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'before-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

const profile = (before: BeforeCommand, port = 33061): ConnectionProfile => parseProfile({
  id: 'x', name: 'x', engine: 'mysql', host: '127.0.0.1', port, user: 'root', database: '', environment: 'development', readOnly: false, before,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: {}, connectTimeoutMs: 5000, statementTimeoutMs: 0,
})
const free = (): Promise<number> => new Promise((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => done(port)) }) })
const lines = async (file: string): Promise<number> => (await readFile(file, 'utf8').catch(() => '')).split('\n').length - 1

it('takes the password from a command, once for all sessions', async () => {
  const count = join(folder, 'asked')
  const p = profile({ use: 'password', command: `echo x >> '${count}'; echo testpw` })
  expect(canBeOpen(p)).toBe(true)
  const workspace = new Workspace(p, { password: 'an old one' })
  try {
    await workspace.connect()
    const [a, b] = await Promise.all(['a', 'b'].map((tab) => workspace.run(tab, 'SELECT 1', { database: '', maxRows: 10, manualCommit: false })))
    expect([a!.outcomes[0]!.error, b!.outcomes[0]!.error]).toEqual([undefined, undefined])
    expect(await lines(count)).toBe(1)
  } finally { await workspace.close() }
})

it('runs a command first, and stays away when it fails', async () => {
  const made = join(folder, 'made')
  const good = new Workspace(profile({ use: 'once', command: `touch '${made}'` }), { password: 'testpw' })
  await good.connect()
  await good.close()
  await readFile(made)
  const bad = new Workspace(profile({ use: 'once', command: 'echo "no route to the office" >&2; exit 4' }), { password: 'testpw' })
  await expect(bad.connect()).rejects.toThrow('The command before connecting failed. It said: no route to the office')
  // It is tried again the next time.
  await expect(bad.connect()).rejects.toThrow('no route')
  await bad.close()
})

it('never repeats what was written in place of a password', async () => {
  const run = (command: string): Promise<unknown> => new Before({ use: 'password', command }, { host: '127.0.0.1', port: 1 }, 1500).run()
  await expect(run('echo secret-1; echo secret-2')).rejects.toThrow(/^The command for the password wrote more than one line\. It should write the password alone\.$/)
  await expect(run('true')).rejects.toThrow('wrote nothing')
  await expect(run('echo secret; exit 1')).rejects.toThrow(/^The command before connecting failed\.$/)
  await expect(run('sleep 30')).rejects.toThrow('did not end within')
})

it('keeps a tunnel going while connected, starts it again, and ends it', async () => {
  const port = await free()
  const pids = join(folder, 'pids')
  const script = join(folder, 'tunnel.cjs')
  await writeFile(script, `require('fs').appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');setTimeout(() => require('net').createServer((a) => { const b = require('net').connect(33061, '127.0.0.1'); a.pipe(b).pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()) }).listen(${port}, '127.0.0.1'), 300)`)
  const workspace = new Workspace(profile({ use: 'beside', command: `'${process.execPath}' '${script}'` }, port), { password: 'testpw' })
  const pid = async (): Promise<number> => Number((await readFile(pids, 'utf8')).trim().split('\n').at(-1))
  const alive = (id: number): boolean => { try { process.kill(id, 0); return true } catch { return false } }
  await workspace.connect()
  const first = await pid()
  process.kill(first)
  await vi.waitFor(async () => { await workspace.connect(); expect(await pid()).not.toBe(first) }, { timeout: 8000, interval: 200 })
  const second = await pid()
  expect(alive(second)).toBe(true)
  await workspace.close()
  await vi.waitFor(() => expect(alive(second)).toBe(false), 3000)
  const over = new Workspace(profile({ use: 'beside', command: 'echo "bad key" >&2' }, await free()), { password: 'testpw' })
  await expect(over.connect()).rejects.toThrow(/ended, but it should go on.*bad key/)
  await over.close()
}, 20_000)
