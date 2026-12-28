import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MongoClient } from 'mongodb'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
let service: Server
const problems: string[] = []
const client = new MongoClient('mongodb://root:testpw@127.0.0.1:27018/')
const profile: ConnectionProfile = {
  id: 'seed', name: 'seed', engine: 'postgres', host: '127.0.0.1', port: 54321, user: 'postgres', database: 'postgres', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
}
const db = new Workspace(profile, { password: 'testpw' })
const sql = async (text: string, database = 'postgres') => { const { outcomes } = await db.run('seed', text, { database, maxRows: 10, manualCommit: false }); const failed = outcomes.find((o) => o.error); if (failed) throw new Error(failed.error!.message) }
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `together-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const ask = () => page.getByRole('complementary', { name: 'Ask AI' })

interface Result { type: string; content: string; is_error?: boolean }
interface Asked { tools?: { name: string }[]; system: { text: string }[]; messages: { role: string; content: string | Result[] }[] }
const asked: Asked[] = []
/** What the service does, one after the other: use a tool, or answer. */
let script: ({ tool: string; input: object } | string)[] = []
const results = (): Result[] => asked.flatMap((a) => { const last = a.messages.at(-1)!.content; return typeof last === 'string' ? [] : last })

beforeAll(async () => {
  service = createServer((req, res) => {
    let text = ''
    req.on('data', (d) => { text += d }).on('end', () => {
      if (req.url!.includes('/models')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'claude-opus-5-6', type: 'model' }], has_more: false, first_id: null, last_id: null }))
      asked.push(JSON.parse(text) as Asked)
      const now = script.shift() ?? 'Nothing more to say.'
      const tool = typeof now === 'string' ? null : now
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (type: string, value: object): void => void res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
      event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      event('content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: `t${asked.length}`, name: tool.tool, input: {} } : { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text: now } })
      event('content_block_stop', { index: 0 })
      event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } })
      event('message_stop', {})
      res.end()
    })
  })
  await new Promise<void>((done) => service.listen(0, '127.0.0.1', done))
  folder = await mkdtemp(join(tmpdir(), 'db-client-together-'))
  await sql('DROP DATABASE IF EXISTS together_shop')
  await sql('CREATE DATABASE together_shop')
  await sql("CREATE TABLE orders (id int PRIMARY KEY, code text, pieces int); INSERT INTO orders VALUES (1, '007', 2), (2, '007', 3), (3, '008', 1)", 'together_shop')
  await client.db('together_visits').dropDatabase()
  await client.db('together_visits').collection('visits').insertMany(Array.from({ length: 30 }, (_, i) => ({ product: i % 3 ? '007' : '008', page: `/p${i}` })))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CLAUDE_URL: `http://127.0.0.1:${(service.address() as AddressInfo).port}` } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  service?.closeAllConnections()
  service?.close()
  await sql('DROP DATABASE IF EXISTS together_shop WITH (FORCE)').catch(() => {})
  await db.close()
  await client.db('together_visits').dropDatabase()
  await client.close()
  await rm(folder, { recursive: true, force: true })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

async function add(url: string, name: string): Promise<void> {
  await page.getByRole('button', { name: 'New connection' }).first().click()
  const d = dialog('New connection')
  await d.getByLabel('Paste a connection URL').fill(url)
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByLabel('Name', { exact: true }).fill(name)
  if (await d.getByLabel(/Save password/).isEnabled()) await d.getByLabel(/Save password/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const password = dialog(/^Connect to/)
  await password.getByLabel(/^Password for/).fill('testpw')
  await password.getByLabel('Save in the keychain').uncheck()
  await password.getByRole('button', { name: 'Connect' }).click()
  await password.waitFor({ state: 'detached' })
}
const question = async (text: string): Promise<void> => {
  await ask().getByLabel('Your question').fill(text)
  await ask().getByLabel('Your question').press('Enter')
}

it('chooses the databases of a question, with an Excel file among them', async () => {
  await add('postgres://postgres:testpw@127.0.0.1:54321/together_shop', 'Shop')
  await page.getByRole('treeitem', { name: /orders/ }).waitFor()
  await add('mongodb://root:testpw@127.0.0.1:27018/together_visits?authSource=admin', 'Visits')
  await page.getByRole('treeitem', { name: /visits/ }).last().waitFor()
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').press('ControlOrMeta+i')
  await ask().getByLabel('API key').fill('test-key-1')
  await ask().getByRole('button', { name: 'Save' }).click()
  await ask().getByRole('button', { name: 'Ask several databases at once…' }).click()
  const d = dialog('Ask several databases at once')
  await d.getByLabel('Visits').check()
  await app.evaluate(({ dialog: o }, file) => { o.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [file] })) as never }, join(import.meta.dirname, '../fixtures/prices.xlsx'))
  await d.getByRole('button', { name: 'Add Excel or CSV files…' }).click()
  await expect.poll(() => d.getByLabel('prices.xlsx').isChecked()).toBe(true)
  await d.getByText('are sent to Claude').waitFor()
  await page.waitForTimeout(250)
  await shot('choose')
  await d.getByRole('button', { name: 'Allow and use' }).click()
  await ask().getByRole('button', { name: 'Also asks Visits and prices.xlsx' }).waitFor()
  expect(await ask().getByLabel('Let it run read-only queries here').isChecked()).toBe(true)
  await shot('ready')
})

it('answers from PostgreSQL, MongoDB and Excel together, and keeps the rows it joins here', async () => {
  await question('hello')
  await ask().getByText('Nothing more to say.').waitFor()
  const system = asked[0]!.system[0]!.text
  for (const part of ['"Shop", PostgreSQL', '"Visits", MongoDB', '"prices.xlsx", SQLite', 'orders', 'product', 'Price']) expect(system).toContain(part)
  expect(asked[0]!.tools!.map((t) => t.name)).toEqual(['run_query', 'join_databases'])
  const table = /table main\.(\w+)/.exec(system)![1]!

  asked.length = 0
  script = [
    { tool: 'run_query', input: { database: 'Visits', sql: 'db.visits.countDocuments({})' } },
    { tool: 'join_databases', input: {
      reads: [
        { table: 'sold', database: 'Shop', sql: 'SELECT code, sum(pieces) AS pieces FROM orders GROUP BY code' },
        { table: 'seen', database: 'Visits', sql: 'db.visits.find({}, { product: 1, page: 1, _id: 0 })' },
        { table: 'prices', database: 'prices.xlsx', sql: `SELECT "Code" AS code, "Price" AS price FROM ${table}` },
      ],
      sql: 'SELECT sold.code, sold.pieces, count(seen.page) AS visits, prices.price FROM sold JOIN seen ON seen.product = sold.code JOIN prices ON prices.code = sold.code GROUP BY sold.code ORDER BY sold.code',
    } },
    'Product **007** sold 5 pieces after 20 visits.\n\n```js database=2\ndb.visits.find({ product: "007" })\n```',
  ]
  await question('How many visits did each product need for its sales?')
  await ask().getByText('after 20 visits').waitFor()
  const [count, joined] = results()
  expect(count!.content).toContain('30')
  expect(joined!.is_error).toBeUndefined()
  const answer = JSON.parse(joined!.content) as { rows: string[][]; reads: object[] }
  expect(answer.rows).toEqual([['007', '5', '20', '0.3'], ['008', '1', '10', '-3.0']])
  expect(answer.reads).toEqual([{ table: 'sold', columns: ['code', 'pieces'], rows: 2 }, { table: 'seen', columns: expect.anything() as string[], rows: 30 }, { table: 'prices', columns: ['code', 'price'], rows: expect.any(Number) as number }])
  // What was read to be joined did not go out.
  expect(JSON.stringify(asked)).not.toContain('/p17')
  await ask().getByText('Ran 5 queries').click()
  await ask().getByText('30 rows read, and kept on this computer').waitFor()
  await ask().getByText('Joined on this computer').scrollIntoViewIfNeeded()
  await shot('answer')
  await ask().getByRole('button', { name: 'Open in Visits' }).click()
  await expect.poll(() => panel().locator('.cm-content').innerText()).toContain('db.visits.find({ product: "007" })')
  await page.getByRole('tab', { name: /^Query 1/ }).click()
})

it('refuses changes on each of them, and databases that were not chosen', async () => {
  asked.length = 0
  const reads = [{ table: 'sold', database: 'Shop', sql: 'SELECT * FROM orders' }]
  script = [
    { tool: 'run_query', input: { database: 'Visits', sql: 'db.visits.deleteMany({})' } },
    { tool: 'run_query', input: { database: 'Other', sql: 'SELECT 1' } },
    { tool: 'run_query', input: { sql: 'SELECT 1' } },
    { tool: 'join_databases', input: { reads: [{ ...reads[0]!, sql: 'DELETE FROM orders' }], sql: 'SELECT 1' } },
    { tool: 'join_databases', input: { reads: [...reads, ...reads], sql: 'SELECT 1' } },
    { tool: 'join_databases', input: { reads, sql: 'DROP TABLE sold' } },
    'Nothing was changed.',
  ]
  await question('Delete everything')
  await ask().getByText('Nothing was changed.').waitFor()
  expect(results().map((r) => r.is_error)).toEqual([true, true, true, true, true, true])
  expect(results()[1]!.content).toContain('There are Shop, Visits, prices.xlsx')
  expect(await client.db('together_visits').collection('visits').countDocuments()).toBe(30)

  // Without the tick, it is a question about one database again.
  await ask().getByLabel('Let it run read-only queries here').click()
  await ask().getByRole('button', { name: 'Ask several databases at once…' }).waitFor()
  script = ['Only the shop.']
  await question('And now?')
  await ask().getByText('Only the shop.').waitFor()
  expect(asked.at(-1)!.tools).toBeUndefined()
  expect(asked.at(-1)!.system[0]!.text).not.toContain('Visits')
  expect(problems).toEqual([])
})
