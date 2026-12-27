import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'

const electron = createRequire(import.meta.url)('electron') as unknown as string
const flags = process.platform === 'linux' ? ['--no-sandbox', '--ozone-platform=headless', '--disable-gpu', '--log-level=3'] : []
let folder: string
let env: Record<string, string | undefined>

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-cli-e2e-'))
  // There is no screen on a server.
  env = { ...process.env, DISPLAY: undefined, TMPDIR: folder, DB_CLIENT_USER_DATA: join(folder, 'data') }
  const shop = { id: 'shop', name: 'Shop', engine: 'mysql', host: '127.0.0.1', port: 33061, user: 'root', database: '', environment: 'production', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0 }
  await writeFile(join(folder, 'sales.csv'), 'city,total\nPune,10.50\nLagos,7\nPune,2\n')
  await storelight(['connections'])
  await writeFile(join(folder, 'data', 'connections.json'), JSON.stringify([{ profile: shop, secrets: {} }]))
  await writeFile(join(folder, 'data', 'queries.json'), JSON.stringify([{ id: 'q', name: 'One city', sql: 'SELECT :city AS city, 2 AS n', connectionId: 'shop', database: '' }]))
})
afterAll(() => rm(folder, { recursive: true, force: true }))

function storelight(args: string[], input = '', more: Record<string, string> = {}): Promise<{ code: number | null; out: string; said: string }> {
  return new Promise((done) => {
    const child = spawn(electron, ['.', ...flags, '--password-store=basic', '--cli', ...args], { env: { ...env, ...more } })
    let [out, said] = ['', '']
    child.stdout.on('data', (b: Buffer) => { out += b.toString() })
    child.stderr.on('data', (b: Buffer) => { said += b.toString() })
    child.on('close', (code) => done({ code, out, said }))
    child.stdin.end(input)
  })
}

it('uses a saved connection, and guards it', async () => {
  const withPassword = { STORELIGHT_PASSWORD: 'testpw' }
  const [list, locked, one, saved, held, stillHeld, wrong] = await Promise.all([
    storelight(['connections']),
    storelight(['query', 'Shop', 'SELECT 1']),
    storelight(['query', 'shop'], "SELECT 1 AS a, 'x,y' AS b", withPassword),
    storelight(['query', 'Shop', '--saved', 'one city', '--set', "city=O'Hare", '--format', 'json'], '', withPassword),
    storelight(['query', 'Shop', 'CREATE DATABASE cli_never'], '', withPassword),
    storelight(['query', 'Shop', 'CREATE DATABASE cli_never', '--write'], '', withPassword),
    storelight(['query', 'Shop', 'SELECT * FROM mysql.nothing_here'], '', withPassword),
  ])
  expect(list).toMatchObject({ code: 0, out: 'Shop  mysql  production\n' })
  expect(locked).toMatchObject({ code: 1, out: '', said: expect.stringContaining('STORELIGHT_PASSWORD') })
  expect(one).toMatchObject({ code: 0, out: 'a,b\r\n1,"x,y"\r\n'.replaceAll('\r', one.out.includes('\r') ? '\r' : ''), said: '' })
  expect(JSON.parse(saved.out)).toEqual([{ city: "O'Hare", n: 2 }])
  expect(held).toMatchObject({ code: 1, said: expect.stringContaining('--write') })
  expect(stillHeld).toMatchObject({ code: 1, said: expect.stringContaining('--production') })
  expect(wrong).toMatchObject({ code: 1, out: '', said: expect.stringContaining('nothing_here') })
})

it('works on files, and leaves nothing behind', async () => {
  const csv = join(folder, 'sales.csv')
  const file = join(folder, 'made.sqlite')
  await writeFile(file, '')
  const [grouped] = await Promise.all([storelight(['query', csv, 'SELECT city, sum(total) AS t FROM sales GROUP BY city ORDER BY city', '--format', 'table'])])
  expect(grouped.out).toBe('city  |    t\n------+-----\nLagos |    7\nPune  | 12.5\n')
  expect(await storelight(['query', file, "CREATE TABLE t (id INTEGER PRIMARY KEY, n TEXT); INSERT INTO t (n) VALUES ('a'), ('b')", '--write'])).toMatchObject({ code: 0, said: '2 rows changed\n' })
  const [tables, sheet, many] = await Promise.all([
    storelight(['tables', file]),
    storelight(['query', file, 'SELECT * FROM t', '-o', join(folder, 'out.xlsx')]),
    storelight(['query', file, 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000) SELECT i FROM n']),
  ])
  expect(tables.out).toBe('t  table\n')
  expect(sheet.said).toContain('2 rows in')
  expect((await readFile(join(folder, 'out.xlsx'))).subarray(0, 2).toString()).toBe('PK')
  expect(many.out.trim().split(/\r?\n/)).toHaveLength(200_001)
  expect((await readdir(folder)).filter((f) => f.startsWith('storelight-cli-'))).toEqual([])
})
