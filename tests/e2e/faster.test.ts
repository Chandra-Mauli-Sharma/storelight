import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, Engine } from '../../src/shared/types'
import { mailServer, type Mailbox } from '../mailServer'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
let service: Server
/** What the stand-in for the AI service answers next, and what it was sent. */
let answer = ''
const asked: string[] = []
/** Answers that come before that one, such as the call of a tool. */
const first: object[] = []
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `faster-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const profile = (id: string, name: string, engine: Engine, more: Partial<ConnectionProfile>): ConnectionProfile => ({
  id, name, engine, host: '127.0.0.1', port: 54321, user: 'postgres', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0, ...more,
})
const ROWS = 300_000
const server = new Workspace(profile('seed', 'seed', 'postgres', {}), { password: 'testpw' })
const onServer = async (sql: string, database = ''): Promise<string | null> => {
  const { outcomes } = await server.run('t', sql, { database, maxRows: 5, manualCommit: false })
  const bad = outcomes.find((o) => o.error)
  if (bad) throw new Error(bad.error!.message)
  return outcomes.at(-1)!.results.at(-1)?.rows[0]?.[0] as string | null
}

let hooks: Server
let hooksAt = ''
let box: Mailbox
const hooked: string[] = []

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-faster-'))
  box = await mailServer()
  hooks = createServer((q, r) => { let all = ''; q.on('data', (d) => { all += d }).on('end', () => { hooked.push(all); r.end('ok') }) })
  await new Promise<void>((done) => hooks.listen(0, '127.0.0.1', done))
  hooksAt = `http://127.0.0.1:${(hooks.address() as AddressInfo).port}`
  service = createServer((req, res) => {
    let text = ''
    req.on('data', (d) => { text += d }).on('end', () => {
      asked.push((JSON.parse(text) as { messages: { content: string }[] }).messages.map((m) => m.content).join('\n'))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ choices: [{ delta: first.shift() ?? { content: answer }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise<void>((done) => service.listen(0, '127.0.0.1', done))
  const file = join(folder, 'shop.db')
  const lite = new DatabaseSync(file)
  lite.exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY, buyer int, total int); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS}) INSERT INTO sales SELECT i, i % 50000, i % 97 FROM n`)
  lite.close()
  await onServer('DROP DATABASE IF EXISTS faster', 'postgres')
  await onServer('CREATE DATABASE faster', 'postgres')
  await onServer(`CREATE TABLE sales (id int PRIMARY KEY, buyer int, total int); INSERT INTO sales SELECT i, i % 50000, i % 97 FROM generate_series(1, ${ROWS}) i; ANALYZE sales`, 'faster')
  await writeFile(join(folder, 'connections.json'), JSON.stringify([
    { profile: profile('lite', 'Lite', 'sqlite', { host: '', user: '', port: 1, file }), secrets: {} }, { profile: profile('pg', 'Postgres', 'postgres', { database: 'faster' }), secrets: {} },
  ]))
  await writeFile(join(folder, 'assistant.json'), JSON.stringify({ service: 'other', url: `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`, model: 'stand-in', explores: [] }))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_HOOKS: hooksAt, DB_CLIENT_HEALTH_MS: '400' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(10_000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
}, 40_000)
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  service?.close()
  hooks?.close()
  box?.close()
  await onServer('DROP DATABASE IF EXISTS faster WITH (FORCE)', 'postgres')
  await server.close()
  await rm(folder, { recursive: true, force: true })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

const write = async (sql: string): Promise<void> => {
  await panel().locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await panel().locator('.cm-content').fill(sql)
}
const say = (ideas: object[]): string => `\`\`\`json\n${JSON.stringify(ideas)}\n\`\`\``
const QUERY = 'SELECT id, total FROM sales WHERE buyer = 4242 ORDER BY id'

it.each([['Lite', 'main.sales'], ['Postgres', 'public.sales']])('times each idea on %s, and creates an index only when told', async (name, table) => {
  await page.getByRole('treeitem', { name: new RegExp(`^${name}`) }).click()
  if (name === 'Postgres') {
    await dialog(/^Connect to/).getByLabel(/^Password for/).fill('testpw')
    const save = dialog(/^Connect to/).getByRole('checkbox')
    if (await save.isChecked()) await save.uncheck()
    await dialog(/^Connect to/).getByRole('button', { name: 'Connect' }).click()
  }
  await expect.poll(() => page.getByRole('treeitem', { name: /^sales/ }).count()).toBe(name === 'Lite' ? 1 : 2)
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().getByLabel('Connection').selectOption({ label: name })
  await write(QUERY)
  await panel().getByRole('button', { name: 'Explain', exact: true }).click()
  await panel().getByRole('button', { name: 'Make it faster with AI' }).click()
  const d = dialog('Make it faster with AI')
  await d.getByText('An index is created only when you say so.').waitFor()
  await page.waitForTimeout(250)
  await shot(`${name}-start`)
  answer = say([
    { kind: 'index', title: 'Index the buyer', why: 'The server reads every sale to find those of one buyer.', table, columns: ['buyer'] },
    { kind: 'rewrite', title: 'Look up by key', why: 'It says the same in another way.', sql: `${QUERY.replace('ORDER BY', 'AND id > 0 ORDER BY')};` },
    { kind: 'rewrite', title: 'Leave some out', why: 'Wrong on purpose.', sql: 'SELECT id, total FROM sales WHERE buyer = 4242 AND id > 200000 ORDER BY id' },
    { kind: 'rewrite', title: 'Broken', why: 'Has a typo.', sql: 'SELECT id, totl FROM sales' },
    { kind: 'rewrite', title: 'Clean up', why: 'Not a read.', sql: 'DELETE FROM sales' },
  ])
  await d.getByRole('button', { name: 'Find faster ways' }).click()
  const idea = (title: string) => d.getByRole('listitem', { name: title })
  await idea('Broken').getByText(/totl/).last().waitFor()
  await idea('Look up by key').getByText('The same rows').waitFor()
  await idea('Leave some out').getByText('Other rows than before').waitFor()
  await expect.poll(() => d.getByRole('button', { name: 'Look again' }).count()).toBe(1)
  expect(await d.getByRole('listitem').count()).toBe(4)
  expect(asked.at(-1)).toContain('ms now')
  expect(asked.at(-1)).toContain('buyer = 4242')
  // The rows stay here.
  expect(asked.at(-1)).not.toContain('204242')
  await shot(`${name}-ideas`)
  await idea('Index the buyer').getByRole('button', { name: 'Create and time it' }).click()
  await dialog('Create this index?').getByText('This changes').waitFor()
  await shot(`${name}-confirm`)
  await dialog('Create this index?').getByRole('button', { name: 'Create it' }).click()
  await idea('Index the buyer').getByText(/times faster/).waitFor()
  await shot(`${name}-index`)
  if (name === 'Postgres') expect(await onServer("SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes WHERE tablename = 'sales'", 'faster')).toBe('sales_buyer_idx,sales_pkey')
  await idea('Index the buyer').getByRole('button', { name: 'Remove it again' }).click()
  await dialog('Run this statement?').getByRole('button', { name: 'Run it' }).click()
  await idea('Index the buyer').getByRole('button', { name: 'Create and time it' }).waitFor()
  if (name === 'Postgres') expect(await onServer("SELECT count(*) FROM pg_indexes WHERE tablename = 'sales'", 'faster')).toBe('1')
  // Nothing to improve is an answer too.
  answer = 'This query is as fast as it can be.'
  await d.getByRole('button', { name: 'Look again' }).click()
  await d.getByText(answer).waitFor()
  answer = say([{ kind: 'rewrite', title: 'Look up by key', why: '', sql: `${QUERY} LIMIT 100` }])
  await d.getByRole('button', { name: /^(?:Look again|Find faster ways)$/ }).click()
  await idea('Look up by key').getByText('The same rows').waitFor()
  await idea('Look up by key').getByRole('button', { name: 'Put in editor' }).click()
  await d.waitFor({ state: 'detached' })
  expect(await panel().locator('.cm-content').textContent()).toBe(`${QUERY} LIMIT 100`)
}, 60_000)

it('says what to do first after a check-up', async () => {
  await onServer('CREATE TABLE loose (a int); CREATE INDEX loose_a ON loose (a); CREATE INDEX loose_a2 ON loose (a)', 'faster')
  await page.getByRole('treeitem', { name: 'public', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Check up…' }).click()
  await panel().getByText('loose_a2 on a. loose_a on a does the same work.').waitFor()
  answer = 'Start with **loose**, because it has no key.\n\nThe index `loose_a2` can wait.'
  await panel().getByRole('button', { name: 'What to do first' }).click()
  const advice = panel().getByRole('region', { name: 'What to do first' })
  await advice.getByText('The index loose_a2 can wait.').waitFor()
  await shot('advice')
  expect(asked.at(-1)).toContain('"finding":"double","table":"loose"')
  expect(asked.at(-1)).not.toContain('DROP INDEX')
  await advice.getByRole('button', { name: 'Close the advice' }).click()
  await advice.waitFor({ state: 'detached' })
  await vi.waitFor(() => expect(problems).toEqual([]))
})

it('writes descriptions of tables, and opens them as comments', async () => {
  await page.getByRole('treeitem', { name: 'public', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Describe tables…' }).click()
  const about = panel().getByLabel('About sales')
  await about.waitFor()
  await panel().getByLabel('sales.buyer').fill('My own words')
  answer = say([{ table: 'sales', about: 'One row is one sale.', columns: { buyer: 'Who bought', total: 'Whole amount' } }, { table: 'loose', about: 'Only numbers.', columns: {} }])
  await panel().getByRole('button', { name: 'Write with AI' }).click()
  await expect.poll(() => about.inputValue()).toBe('One row is one sale.')
  expect(asked.at(-1)).toContain('Describe these tables')
  expect(await panel().getByLabel('sales.buyer').inputValue()).toBe('My own words')
  await panel().getByRole('button', { name: 'Write with AI' }).waitFor()
  await shot('describe')
  await panel().getByRole('button', { name: 'Save as comments…' }).click()
  await expect.poll(() => panel().locator('.cm-content').textContent()).toContain(`COMMENT ON COLUMN "public"."sales"."buyer" IS 'My own words'`)
  await vi.waitFor(() => expect(problems).toEqual([]))
})

it('shows which rows a risky statement would reach', async () => {
  await write('DELETE FROM loose')
  await panel().locator('.cm-content').click()
  await onServer('INSERT INTO loose VALUES (1), (2)', 'faster')
  await page.keyboard.press('ControlOrMeta+Enter')
  await dialog('Run this statement?').getByText('Deletes 2 rows.').waitFor()
  await shot('affects')
  await dialog('Run this statement?').getByRole('button', { name: 'Cancel' }).click()
  expect(await onServer('SELECT count(*) FROM loose', 'faster')).toBe('2')
})

it('runs a query on a schedule, saves its rows, and stays in the tray', async () => {
  await app.evaluate(({ dialog: d }, path) => { d.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as never }, folder)
  await write('SELECT 42 AS answer')
  await panel().locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+Enter')
  await panel().getByRole('button', { name: 'Run on a schedule' }).click()
  const form = dialog('Run on a schedule')
  await form.getByLabel('Name').fill('')
  await form.getByRole('button', { name: 'Save schedule' }).click()
  await form.getByText('Enter a name.').waitFor()
  await form.getByLabel('Name').fill('The answer')
  await form.getByRole('button', { name: 'Choose a folder…' }).click()
  await form.getByLabel('File type').selectOption('csv')
  await form.getByLabel('Keep one file').check()
  await form.getByRole('button', { name: 'Sat' }).click()
  await form.getByLabel('Notify me').selectOption('above')
  await form.getByLabel('Number to compare with').fill('40')
  // To a mailbox and a channel as well.
  await form.getByRole('button', { name: 'Slack, Teams or email…' }).click()
  const add = dialog('Add a place')
  await add.getByRole('button', { name: 'Save' }).click()
  await add.getByText('Enter a name.').waitFor()
  await add.getByLabel('Name', { exact: true }).fill('#sales')
  await add.getByLabel('Address of the webhook').fill('https://example.com/services/x')
  await add.getByRole('button', { name: 'Save' }).click()
  await add.getByText('starts with https://hooks.slack.com/services/.').waitFor()
  await shot('place-slack')
  await add.getByLabel('Address of the webhook').fill(`${hooksAt}/services/secret-part`)
  await add.getByRole('button', { name: 'Save' }).click()
  const places = dialog('Where alerts go')
  await places.getByRole('button', { name: 'Add a place' }).click()
  await add.getByRole('button', { name: 'Email' }).click()
  await add.getByLabel('Name', { exact: true }).fill('Finance')
  await add.getByLabel('To', { exact: true }).fill('asha@shop.test, omar@shop.test')
  await add.getByLabel('From').fill('storelight@shop.test')
  await add.getByLabel('Mail server').fill('127.0.0.1')
  await add.getByLabel('Port').fill(String(box.port))
  await add.getByLabel('User name').fill('storelight@shop.test')
  await add.getByLabel('Password').fill(box.password)
  await shot('place-email')
  await add.getByRole('button', { name: 'Save' }).click()
  await places.getByRole('listitem', { name: 'Finance' }).getByRole('button', { name: 'Send a test' }).click()
  await expect.poll(() => box.mails.length).toBe(1)
  expect(box.mails[0]!.text).toContain('This is a test.')
  await shot('places')
  await places.getByRole('button', { name: 'Done' }).click()
  expect(await form.getByLabel(/^#sales/).isChecked()).toBe(true)
  expect(await form.getByLabel(/^Finance/).isChecked()).toBe(true)
  await form.getByLabel('Send the file along with an email').check()
  await shot('schedule')
  await form.getByRole('button', { name: 'Save schedule' }).click()
  await form.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'Schedules' }).click()
  const list = dialog('Schedules')
  await list.getByText(/Monday to Saturday at 09:00, Postgres, saves CSV to .*, notifies when above 40/).waitFor()
  await list.getByRole('button', { name: 'Run The answer now' }).click()
  await list.getByText(/Ran today at .*, 1 row in/).waitFor()
  expect((await readFile(join(folder, 'The answer.csv'), 'utf8')).replaceAll('\r', '').trim()).toBe('answer\n42')
  await expect.poll(() => [hooked.length, box.mails.length]).toEqual([1, 2])
  expect(hooked[0]).toContain('42 is above 40, saved to The answer.csv')
  expect(box.mails[1]!.text).toContain('Subject: The answer')
  expect(box.mails[1]!.text).toMatch(/filename="?The answer\.csv/)
  // Neither the web address nor the password leaves the main process.
  const known = JSON.stringify(await page.evaluate(() => window.bridge.request('places', [])))
  expect(known).toContain('Finance')
  expect(known).not.toMatch(/secret-part|app-pass/)
  // An alert of a dashboard goes there too, also while somebody looks at it.
  await page.evaluate(async () => { const all = (await window.bridge.request('places', []) as { value: { id: string }[] }).value; await window.bridge.request('notify', ['Sales', '3 is below 5', 'board', true, all.map((p) => p.id)]) })
  await expect.poll(() => [hooked.length, box.mails.length]).toEqual([2, 3])
  await list.getByLabel(/Keep running in the/).click()
  await list.getByRole('button', { name: 'Pause The answer' }).click()
  await list.getByText('Paused.').waitFor()
  await shot('schedules')
  await list.getByRole('button', { name: 'Close', exact: true }).last().click()
  const seen = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()))
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  await expect.poll(seen).toEqual([false])
  await page.evaluate(() => window.bridge.request('getSettings', []).then((s) => window.bridge.request('saveSettings', [{ ...(s as { value: object }).value, keepRunning: false }])))
  await expect.poll(seen).toEqual([true])
  expect(problems).toEqual([])
})

it('keeps text, queries and results on one page', async () => {
  await page.getByRole('button', { name: 'Notebooks', exact: true }).click()
  await dialog('Notebooks').getByText('Write down what you look into').waitFor()
  await dialog('Notebooks').getByRole('button', { name: 'New notebook' }).click()
  await dialog('New notebook').getByLabel('Name').fill('Who buys')
  await dialog('New notebook').getByRole('button', { name: 'Create' }).click()
  await page.getByRole('tab', { name: /^Who buys/, selected: true }).waitFor()
  await panel().getByLabel('Connection').selectOption({ label: 'Lite' })

  answer = '# Buyers\n\nHow many sales there are:\n\n```sql\nSELECT count(*) AS n FROM sales\n```\n\nThe **largest** totals:\n\n```sql\nSELECT total, count(*) AS sales FROM sales GROUP BY total ORDER BY total LIMIT 5\n```'
  await panel().getByRole('button', { name: 'Write with AI' }).click()
  await dialog('Write with AI').getByRole('textbox').fill('Who buys most?')
  await dialog('Write with AI').getByRole('button', { name: 'Write' }).click()
  const cells = panel().locator('.cell')
  await vi.waitFor(async () => expect(await cells.count()).toBe(4), 10_000)
  expect(asked.at(-1)).toContain('Who buys most?')
  expect(await panel().locator('.cell-results').count()).toBe(0)

  await panel().getByRole('button', { name: 'Run all' }).click()
  await cells.nth(1).getByText('300000', { exact: true }).waitFor()
  await cells.nth(3).getByText(/^5 rows/).waitFor()
  await cells.nth(3).getByRole('button', { name: 'Show as a chart' }).click()
  await cells.nth(3).locator('svg').last().waitFor()
  await shot('notebook')

  // A failure stops the ones below it, and one key runs the query with the cursor.
  await cells.nth(1).locator('.cm-content').fill('SELECT nope FROM sales')
  await cells.nth(1).getByText('The query was changed after this run').waitFor()
  await page.keyboard.press('ControlOrMeta+Enter')
  await cells.nth(1).getByText(/no such column/).waitFor()
  answer = 'There is no such column.\n\n```sql\nSELECT max(total) AS most FROM sales\n```'
  await cells.nth(1).getByRole('button', { name: 'Fix with AI' }).click()
  await panel().locator('.ask').getByRole('button', { name: 'Run it' }).click()
  await cells.nth(1).getByText('96', { exact: true }).waitFor()
  expect(await cells.count()).toBe(4)
  await panel().getByRole('button', { name: 'Close the assistant' }).click()

  await cells.nth(0).getByRole('button', { name: 'Edit this text' }).click()
  await cells.nth(0).getByRole('textbox').fill('## Sales\n- every buyer')
  await page.keyboard.press('Escape')
  await cells.nth(0).getByRole('heading', { name: 'Sales' }).waitFor()
  await cells.nth(2).getByRole('button', { name: 'Options for this text' }).click()
  await page.getByRole('menuitem', { name: 'Remove' }).click()
  expect(await cells.count()).toBe(3)
  await page.getByRole('button', { name: 'Undo' }).click()
  expect(await cells.count()).toBe(4)
  await cells.nth(2).getByRole('button', { name: 'Options for this text' }).click()
  await page.getByRole('menuitem', { name: 'Move up' }).click()
  await cells.nth(1).getByText('largest').waitFor()
  await panel().getByRole('button', { name: 'Copy as Markdown' }).click()
  const copied = await vi.waitFor(async () => { const t = await app.evaluate(({ clipboard }) => clipboard.readText()); expect(t).toContain('# Who buys'); return t })
  expect(copied).toContain('| most |\n| ---: |\n| 96 |')

  // What was typed last is there after the tab was closed and opened again.
  await page.getByRole('button', { name: 'Close Who buys' }).click()
  await page.getByRole('button', { name: 'Notebooks', exact: true }).click()
  await shot('notebooks')
  await dialog('Notebooks').getByRole('button', { name: /^Who buys/ }).click()
  await cells.nth(1).getByText('largest').waitFor()
  expect(await cells.nth(2).locator('.cm-content').innerText()).toContain('max(total)')
  expect(await panel().locator('.cell-results').count()).toBe(0)
})

it('asks why a card looks the way it does', async () => {
  await page.getByRole('button', { name: 'Dashboards', exact: true }).click()
  await dialog('Dashboards').getByRole('button', { name: 'New dashboard' }).click()
  await dialog('New dashboard').getByLabel('Name').fill('Totals')
  await dialog('New dashboard').getByRole('button', { name: 'Create' }).click()
  await page.getByRole('tab', { name: /^Totals/, selected: true }).waitFor()
  answer = say([{ title: 'Sales by total', show: 'table', sql: 'SELECT total, count(*) AS sales FROM sales GROUP BY total ORDER BY total LIMIT 3' }])
  await panel().getByRole('button', { name: 'Write with AI' }).first().click()
  await dialog('Write cards with AI').getByLabel('Connection').selectOption({ label: 'Lite' })
  await dialog('Write cards with AI').getByLabel('What do you want to see?').fill('Totals')
  await dialog('Write cards with AI').getByRole('button', { name: 'Write cards' }).click()
  await dialog('Write cards with AI').getByRole('button', { name: 'Add 1 card' }).click()
  await panel().getByText('3093', { exact: true }).first().waitFor()

  answer = 'Totals repeat every 97 rows.'
  await panel().getByRole('button', { name: 'Options for Sales by total' }).click()
  await page.getByRole('menuitem', { name: 'Ask AI about this' }).click()
  await shot('why')
  await dialog('Ask AI about Sales by total').getByLabel('Question').fill('Why are these so even?')
  await dialog('Ask AI about Sales by total').getByRole('button', { name: 'Ask', exact: true }).click()
  await page.getByRole('tab', { name: /^Sales by total/, selected: true }).waitFor()
  await panel().getByText('Totals repeat every 97 rows.').waitFor()
  expect(asked.at(-1)).toContain('Why are these so even?')
  expect(asked.at(-1)).toContain('["1","3093"]')
  await shot('why-answer')
  await panel().getByRole('button', { name: 'Close the assistant' }).click()
})

it('teaches Ask AI your own words', async () => {
  await panel().getByRole('button', { name: 'Ask AI' }).click()
  const side = page.getByRole('complementary', { name: 'Ask AI' })
  await side.getByRole('button', { name: 'Teach it your own words…' }).click()
  const form = dialog('Your own words')
  await form.getByLabel('Word 1', { exact: true }).fill('Big sale')
  await form.getByRole('button', { name: 'Save' }).click()
  await form.getByRole('alert').getByText('Write what “Big sale” means.').waitFor()
  await form.getByLabel('Meaning 1').fill('A sale with a total over 90')
  await form.getByRole('button', { name: 'Add a word' }).click()
  await form.getByLabel('Word 2', { exact: true }).fill('Buyer')
  await form.getByLabel('Meaning 2').fill('sales.buyer, without 0')
  await shot('words')
  await form.getByRole('button', { name: 'Save' }).click()
  await side.getByRole('button', { name: 'Knows 2 of your own words' }).waitFor()
  answer = 'There are many.'
  await side.getByLabel('Your question').fill('How many big sales are there?')
  await side.getByRole('button', { name: 'Ask', exact: true }).click()
  await side.getByText('There are many.').waitFor()
  expect(asked.at(-1)).toContain('Big sale')
  expect(asked.at(-1)).toContain('A sale with a total over 90')
  await shot('words-known')
  // One is taken out again, and the other stays.
  await side.getByRole('button', { name: 'Knows 2 of your own words' }).click()
  await form.getByRole('button', { name: 'Remove Buyer' }).click()
  await form.getByRole('button', { name: 'Save' }).click()
  await side.getByRole('button', { name: 'Knows 1 of your own words' }).waitFor()
  await side.getByRole('button', { name: 'Close the assistant' }).click()
  expect(problems).toEqual([])
})

it('lets Ask AI use a tool of another MCP server, after a question', async () => {
  const server = join(import.meta.dirname, '../fixtures/tickets.mjs')
  await panel().getByRole('button', { name: 'Ask AI' }).click()
  const side = page.getByRole('complementary', { name: 'Ask AI' })
  await side.getByRole('button', { name: 'Connect other tools…' }).click()
  await page.getByRole('button', { name: 'Connect an MCP server' }).click()
  const form = dialog('Connect an MCP server')
  await form.getByLabel('Name').fill('Tickets')
  await form.getByLabel('Command or address').fill('no-such-command-here --x')
  await form.getByRole('button', { name: 'Connect', exact: true }).click()
  await form.getByText(/The command no-such-command-here was not found/).waitFor()
  await form.getByLabel('Command or address').fill(`node "${server}"`)
  await form.getByRole('button', { name: 'Connect', exact: true }).click()
  await dialog('Other tools for Ask AI').getByText('Tickets', { exact: true }).waitFor()
  await shot('tools')
  await dialog('Other tools for Ask AI').getByRole('button', { name: 'Close', exact: true }).last().click()
  await side.getByText('Also uses 1 other MCP server').waitFor()

  const call = (title: string): object => ({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'Tickets__add_ticket', arguments: JSON.stringify({ title }) } }] })
  const question = dialog('Ask AI wants to use add_ticket')
  const send = async (title: string): Promise<void> => {
    first.push(call(title))
    answer = `Done with ${title}.`
    await side.getByLabel('Your question').fill('Make a ticket')
    await side.getByRole('button', { name: 'Ask', exact: true }).click()
  }
  await send('one')
  await question.getByText('"title": "one"').waitFor()
  await question.getByRole('button', { name: 'Decline' }).click()
  await side.getByText('Done with one.').waitFor()
  expect(asked.at(-1)).toContain('did not allow this')
  await send('two')
  await question.getByLabel('Always allow add_ticket').check()
  await shot('tool-question')
  await question.getByRole('button', { name: 'Allow', exact: true }).click()
  await side.getByText('Done with two.').waitFor()
  expect(asked.at(-1)).toContain('Added two')
  await send('three')
  await side.getByText('Done with three.').waitFor()
  expect(asked.at(-1)).toContain('Added three')
  await side.getByText('Used a tool once').last().click()
  await shot('tool-used')
  expect(problems).toEqual([])
})

it('reviews a query before it runs, and changes what is wrong', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().getByLabel('Connection').selectOption({ label: 'Postgres' })
  await write('SELECT id FROM sales WHERE total = 5 AND buyer <> NULL LIMIT 10')
  // The likely mistake is marked while writing, and what is only good to know is not.
  await expect.poll(() => panel().locator('.cm-lintRange-warning').allTextContents()).toEqual(['<> NULL'])
  await panel().locator('.cm-lintRange-warning').hover()
  await page.locator('.cm-tooltip-lint').getByText('Nothing is ever <> NULL').waitFor()
  await shot('review-marked')
  await panel().getByRole('button', { name: 'Review', exact: true }).click()
  const d = dialog('Review')
  await d.getByText('because no index begins with total or buyer').waitFor()
  expect(await d.getByRole('listitem').evaluateAll((all) => all.map((x) => x.getAttribute('data-level')))).toEqual(['wrong', 'slow', 'note'])
  await page.waitForTimeout(250)
  await shot('review')
  await d.getByRole('button', { name: 'Change to IS NOT NULL' }).click()
  await expect.poll(() => d.getByRole('listitem').count()).toBe(2)
  expect(await panel().locator('.cm-content').innerText()).toContain('buyer IS NOT NULL LIMIT 10')
  answer = 'It is fine now.'
  await d.getByRole('button', { name: 'Ask AI for a review too' }).click()
  await panel().getByText('It is fine now.').waitFor()
  expect(asked.at(-1)).toContain('buyer IS NOT NULL LIMIT 10')
  await write('SELECT id FROM sales WHERE id = 5')
  await panel().getByRole('button', { name: 'Review', exact: true }).click()
  await d.getByText('Nothing stands out.').waitFor()
  await shot('review-fine')
  await d.getByRole('button', { name: 'Close' }).last().click()
  // The question before a change says what else is wrong with it.
  await write('UPDATE sales SET buyer = 1 AND total = 2 WHERE id = 5')
  await page.keyboard.press('ControlOrMeta+Enter')
  await dialog('Run this statement?').getByText('AND does not separate the new values').waitFor()
  await dialog('Run this statement?').getByRole('button', { name: 'Cancel' }).click()
  expect(problems).toEqual([])
})

it('times two queries in turns, and says which is faster', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().getByLabel('Connection', { exact: true }).selectOption({ label: 'Postgres' })
  await write('SELECT sum(total) AS s FROM sales;\nSELECT total AS s FROM sales WHERE id = 1')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByLabel('Search tables and actions').fill('speed test')
  await page.keyboard.press('Enter')
  const race = dialog('Speed test')
  expect(await race.getByLabel('Query A').inputValue()).toBe('SELECT sum(total) AS s FROM sales')
  await race.getByLabel('Query B').fill('DELETE FROM sales')
  await race.getByRole('button', { name: 'Start' }).click()
  await race.getByText('B has to be one query that only reads.').waitFor()
  await race.getByLabel('Query B').fill('SELECT total AS s FROM sales WHERE id = 1')
  await race.getByLabel('Rounds').selectOption('5')
  await race.getByRole('button', { name: 'Start' }).click()
  await race.getByText(/^B is [\d.,]+ times faster$/).waitFor()
  await race.getByText('They do not give the same rows.').waitFor()
  expect(await race.locator('.race-bars').first().getAttribute('aria-label')).toMatch(/^5 runs: /)
  await shot('race')
  expect(await race.locator('.race-bars i').first().evaluate((bar) => bar.getBoundingClientRect().width)).toBeGreaterThan(5)
  // The same question on two servers.
  await race.getByLabel('Query B').fill('SELECT sum(total) AS s FROM sales')
  await race.getByLabel('Connection of B').selectOption({ label: 'Lite' })
  await race.getByLabel('Rounds').selectOption('3')
  await race.getByRole('button', { name: 'Start' }).click()
  await race.getByText('Both give the same rows.').waitFor()
  await race.getByRole('button', { name: 'Close' }).last().click()
  // Another command of a query tab that is chosen in Search.
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByLabel('Search tables and actions').fill('translate the query')
  await page.keyboard.press('Enter')
  await dialog('Translate a query').getByRole('button', { name: 'Close' }).first().click()
  expect(problems).toEqual([])
})

it('draws tables and keys in the diagram, and makes them in the database', async () => {
  await onServer('DROP TABLE IF EXISTS loose', 'faster')
  await page.getByRole('treeitem', { name: 'public', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Show diagram' }).click()
  await panel().getByText('1 table, 0 foreign keys').waitFor()
  const card = (name: string) => panel().locator(`.table-card[data-table="${name}"]`)
  const table = async (name: string, column: string): Promise<void> => {
    await panel().getByRole('button', { name: 'Draw a table' }).click()
    const d = dialog('Draw a table')
    await d.getByLabel('Table name').fill('Sales')
    await d.getByText('There is already a table named Sales.').waitFor()
    await d.getByLabel('Table name').fill(name)
    await d.getByLabel('Name of column 2').fill(column)
    await d.getByRole('button', { name: 'Keep in the diagram' }).click()
    await card(name).waitFor()
  }
  const move = async (name: string, dx: number, dy: number): Promise<void> => {
    const box = (await card(name).locator('header').boundingBox())!
    await page.mouse.move(box.x + 40, box.y + 10)
    await page.mouse.down()
    await page.mouse.move(box.x + 40 + dx, box.y + 10 + dy, { steps: 4 })
    await page.mouse.up()
  }
  const pull = async (from: string, column: string, to: string): Promise<void> => {
    await card(from).hover()
    const [a, b] = [(await card(from).locator(`[data-column="${column}"] .pull`).boundingBox())!, (await card(to).locator('header').boundingBox())!]
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
    await page.mouse.down()
    await page.mouse.move(b.x + 60, b.y + 12, { steps: 6 })
    if (to === 'shops') await shot('draw-pulling')
    await page.mouse.up()
  }
  await move('sales', -330, -120)
  await table('visits', 'shop')
  await move('visits', 30, 190)
  await table('shops', 'city')
  await pull('visits', 'shop', 'shops')
  await pull('sales', 'buyer', 'shops')
  await panel().getByText('2 tables and 2 foreign keys').waitFor()
  expect(await card('visits').locator('[data-column="shop"]').innerText()).toContain('bigint')
  await shot('draw')
  // It is still there after the tab was closed, and a drawn key can be taken out.
  await page.getByRole('button', { name: 'Close public diagram' }).click()
  await page.getByRole('treeitem', { name: 'public', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Show diagram' }).click()
  await panel().getByRole('button', { name: 'Take out the foreign key from sales to shops' }).click()
  await panel().getByText('2 tables and 1 foreign key').first().waitFor()
  await card('shops').locator('header').dblclick()
  await dialog('Draw a table').getByLabel('Table name').fill('places')
  await dialog('Draw a table').getByRole('button', { name: 'Keep in the diagram' }).click()
  await panel().getByRole('button', { name: 'Create in the database…' }).click()
  await dialog('Create in public').getByText('REFERENCES').waitFor()
  await page.waitForTimeout(250)
  await shot('draw-sql')
  await dialog('Create in public').getByRole('button', { name: 'Create', exact: true }).click()
  await page.getByText('Made in the database').waitFor()
  await panel().getByText('3 tables, 1 foreign key').waitFor()
  await panel().getByText('not in the database yet').waitFor({ state: 'detached' })
  await page.getByRole('treeitem', { name: 'places', exact: true }).waitFor()
  expect(await onServer(`SELECT string_agg(conrelid::regclass || ' ' || confrelid::regclass, ',') FROM pg_constraint WHERE contype = 'f'`, 'faster')).toBe('visits places')
  expect(problems).toEqual([])
})

it('finds what made a number fall, with sums that it checks', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().getByLabel('Connection', { exact: true }).selectOption({ label: 'Postgres' })
  const half = `CASE WHEN id <= 150000 THEN '2026-01' ELSE '2026-02' END`
  const some = 'WHERE id <= 150000 OR buyer >= 25000 OR id % 10 = 0'
  await write(`SELECT ${half} AS month, count(*) AS sales FROM sales ${some} GROUP BY 1 ORDER BY 1`)
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByRole('gridcell', { name: '82500' }).waitFor()
  await panel().getByRole('button', { name: 'Why?' }).click()
  const why = dialog('Explain a change')
  await why.getByText('−67,500 (−45%)').waitFor()
  const split = (by: string, where = some): string => `SELECT ${by} AS part, count(*) FILTER (WHERE id <= 150000) AS before, count(*) FILTER (WHERE id > 150000) AS after FROM sales ${where} GROUP BY 1`
  answer = say([{ by: 'last digit', sql: split('(id / 10 % 2)::text') }, { by: 'kind of buyer', sql: split(`CASE WHEN buyer < 25000 THEN 'small' ELSE 'large' END`) }, { by: 'everything', sql: split(`'all'`, '') }, { by: 'nothing', sql: 'DELETE FROM sales' }, { by: 'mistake', sql: 'SELECT nothing FROM sales' }])
  await why.getByRole('button', { name: 'Explain', exact: true }).click()
  await why.getByText('Most of it comes from “small”: −67,500 of −67,500, or 100%.').waitFor()
  expect(asked.at(-1)).toContain('was 150000 for month "2026-01" and 82500 for month "2026-02"')
  expect(await why.getByRole('heading', { level: 3 }).allInnerTexts()).toEqual(['By kind of buyer', 'By last digit', 'By everything', 'By mistake'])
  await why.getByRole('region', { name: 'By everything' }).getByText('do not add up').waitFor()
  await shot('why-change')
  answer = 'Small buyers bought far less.'
  await why.getByRole('button', { name: 'Put it in words' }).click()
  await why.getByText('Small buyers bought far less.').waitFor()
  expect(asked.at(-1)).toContain('["small",75000,7500]')
  expect(asked.at(-1)).not.toContain('SELECT')
  await why.getByRole('button', { name: 'Close', exact: true }).click()
  // A card with one number has no two points, so the times are named in words.
  await page.getByRole('tab', { name: /^Totals/ }).click()
  await panel().getByRole('button', { name: 'Options for Sales by total' }).click()
  await page.getByRole('menuitem', { name: 'Explain a change' }).click()
  await dialog('Explain a change').getByLabel('Before').waitFor()
  await dialog('Explain a change').getByRole('button', { name: 'Close', exact: true }).click()
  expect(await onServer('SELECT count(*) FROM sales', 'faster')).toBe('300000')
  expect(problems).toEqual([])
})

it('brings the spellings of a value together, with help from AI, after a rehearsal', async () => {
  await onServer(`UPDATE places SET city = city; INSERT INTO places (city) SELECT unnest(ARRAY['Mumbai', 'Mumbai', 'mumbai ', 'Bombay', 'Pune', 'Poona', 'N/A', 'Goa'])`, 'faster')
  await page.getByRole('treeitem', { name: 'places', exact: true }).dblclick()
  await panel().getByRole('gridcell', { name: 'Bombay' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Clean up city…' }).click()
  const d = dialog('Clean up places')
  await d.getByText('7 different values. These mean the same:').waitFor()
  await d.getByRole('button', { name: 'Rehearse 1 row…' }).waitFor()
  // Goa is a wrong answer here, which the person takes out.
  answer = say([{ to: 'Mumbai', from: [1] }, { to: 'Pune', from: [5, 2] }, { to: null, from: [4] }])
  await d.getByLabel('What AI should know').fill('Use the names of today')
  await d.getByRole('button', { name: 'Find more with AI' }).click()
  await d.getByText('NULL, no value').waitFor()
  expect(asked.at(-1)).toContain('What the person wants: Use the names of today')
  expect(asked.at(-1)).toContain('1: "Bombay" (1)')
  await shot('clean')
  await d.getByRole('button', { name: 'Leave Goa as it is' }).click()
  await d.getByRole('button', { name: 'Rehearse 4 rows…' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Save exactly this' }).click()
  await expect.poll(() => onServer(`SELECT string_agg(coalesce(city, '?'), ',' ORDER BY id) FROM places`, 'faster')).toBe('Mumbai,Mumbai,Mumbai,Mumbai,Pune,Pune,?,Goa')
  await dialog('Saved').getByRole('button', { name: 'Close' }).last().click()
  expect(problems).toEqual([])
})

it('watches how a server does over time', async () => {
  await page.getByRole('treeitem', { name: 'Postgres', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Server activity' }).click()
  await panel().getByRole('button', { name: 'Over time' }).click()
  await panel().getByRole('button', { name: 'Start watching' }).click()
  await page.getByText('Postgres is looked at once a minute now').waitFor()
  await expect.poll(async () => { await panel().getByRole('button', { name: 'Slowest queries' }).click(); await panel().getByRole('button', { name: 'Over time' }).click(); await page.waitForTimeout(400); return panel().getByRole('region', { name: 'Queries in a second' }).count() }, { timeout: 10_000, interval: 600 }).toBe(1)
  await panel().getByText('It answered every time.').waitFor()
  await panel().getByRole('region', { name: 'Connections' }).getByText('of 100').waitFor()
  await page.waitForTimeout(3000)
  await panel().getByRole('button', { name: 'Slowest queries' }).click()
  await panel().getByRole('button', { name: 'Over time' }).click()
  await panel().getByRole('region', { name: 'Time to answer' }).waitFor()
  await shot('health')
  await panel().getByRole('button', { name: 'Stop watching' }).click()
  await dialog('Stop watching Postgres?').getByRole('button', { name: 'Stop and delete' }).click()
  await panel().getByRole('button', { name: 'Start watching' }).waitFor()
  expect(problems).toEqual([])
})
