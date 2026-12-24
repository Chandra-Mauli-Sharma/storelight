import { auth, Client } from 'cassandra-driver'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
let app: ElectronApplication
let page: Page
let folder: string
let client: Client
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `cassandra-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const read = async (sql: string): Promise<unknown[][]> => ((await client.execute(sql)).rows ?? []).map((r) => r.values())
const menuOn = async (name: string | RegExp): Promise<string[]> => {
  await page.getByRole('treeitem', { name }).click({ button: 'right' })
  return page.getByRole('menuitem').allInnerTexts()
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-cassandra-'))
  client = new Client({ contactPoints: ['127.0.0.1:19042'], localDataCenter: 'datacenter1', authProvider: new auth.PlainTextAuthProvider('cassandra', 'cassandra') })
  await read('DROP KEYSPACE IF EXISTS e2e_shop')
  await read("CREATE KEYSPACE e2e_shop WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}")
  await read('CREATE TABLE e2e_shop.orders (customer text, number int, status text, total decimal, tags set<text>, placed timestamp, PRIMARY KEY (customer, number)) WITH CLUSTERING ORDER BY (number DESC)')
  await read('CREATE INDEX by_status ON e2e_shop.orders (status)')
  await Promise.all(Array.from({ length: 640 }, (_, i) => read(`INSERT INTO e2e_shop.orders (customer, number, status, total, tags, placed) VALUES ('${['Asha Rao', 'Ben Okafor', 'Mei Lin'][i % 3]}', ${1001 + i}, '${['paid', 'new', 'shipped', 'paid'][i % 4]}', ${12.5 + (i * 37) % 400}, {'${['web', 'app'][i % 2]}'${i % 5 ? '' : ", 'gift'"}}, '2026-01-0${1 + (i % 9)} 10:00:00+0000')`)))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
}, 60_000)
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await read('DROP KEYSPACE IF EXISTS e2e_shop')
  await client.shutdown()
  await rm(folder, { recursive: true, force: true })
}, 30_000)
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('connects with a pasted URL', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByLabel('Paste a connection URL').fill('cassandra://cassandra:cassandra@127.0.0.1:19042/e2e_shop')
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByText('Filled in Cassandra at 127.0.0.1').waitFor()
  await d.getByLabel('Name').fill('Orders')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to Cassandra 5/).waitFor()
  await shot('connect')
  if (await d.getByLabel(/Save password/).isEnabled()) await d.getByLabel(/Save password/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const ask = dialog(/^Connect to/)
  await ask.getByLabel(/^Password for/).fill('cassandra')
  await ask.getByLabel('Save in the keychain').uncheck()
  await ask.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: /^orders/ }).waitFor()
})

it('browses, filters and edits rows', async () => {
  await page.getByRole('treeitem', { name: /^orders/ }).click()
  await panel().getByRole('gridcell', { name: 'Asha Rao', exact: true }).or(panel().getByRole('gridcell', { name: 'Ben Okafor', exact: true })).or(panel().getByRole('gridcell', { name: 'Mei Lin', exact: true })).first().waitFor()
  await shot('table')
  await panel().getByRole('button', { name: 'Filter' }).click()
  expect(await panel().getByLabel('Condition', { exact: true }).locator('option').allInnerTexts()).not.toContain('is null')
  await panel().getByLabel('SQL condition').fill("customer = 'Asha Rao' AND total > 300")
  await panel().getByRole('button', { name: 'Apply' }).click()
  const [[count]] = await read("SELECT count(*) FROM e2e_shop.orders WHERE customer = 'Asha Rao' AND total > 300 ALLOW FILTERING") as [[unknown]]
  await panel().getByText(`1 to ${String(count)} of ${String(count)}`, { exact: true }).waitFor()
  await panel().getByRole('columnheader', { name: /^number/ }).click()
  await panel().getByRole('gridcell', { name: '1010', exact: true }).first().waitFor()
  const cell = panel().getByRole('gridcell', { name: 'paid', exact: true }).first()
  await cell.dblclick()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('returned')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  const review = dialog('Save 1 change?')
  await review.getByText(/IF "status" = 'paid'/).waitFor()
  await review.getByText(/because Cassandra has no transactions/).waitFor()
  await shot('review')
  await review.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await read("SELECT count(*) FROM e2e_shop.orders WHERE status = 'returned'"))[0]![0]!.toString()).toBe('1')
  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByRole('cell', { name: 'number (descending)' }).waitFor()
  await shot('structure')
})

it('runs queries, with hints while typing', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.type('SELECT * FROM ord')
  await page.getByRole('option', { name: /^orders table/ }).waitFor()
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await page.keyboard.type(' WHERE stat')
  await page.getByRole('option', { name: /^status/ }).waitFor()
  await shot('hints')
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await page.keyboard.type(" = 'returned'")
  expect((await editor.innerText()).trim()).toBe("SELECT * FROM orders WHERE status = 'returned'")
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByRole('gridcell', { name: 'returned', exact: true }).waitFor()
  for (const name of ['Explain', 'Format', 'Build']) expect(await panel().getByRole('button', { name, exact: true }).count()).toBe(0)
  await editor.click()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('// What did each customer spend?\nSELECT customer, count(*) AS orders, sum(total) AS spent\nFROM orders\nGROUP BY customer;')
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByRole('columnheader', { name: /spent/ }).waitFor()
  await shot('query')
  await editor.click()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText("SELECT * FROM orders WHERE total = 1")
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByText(/This looks through the whole table/).waitFor()
  await shot('hint')
  await editor.click()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('TRUNCATE orders')
  await page.keyboard.press(`${mod}+Enter`)
  await dialog('Run this statement?').getByText('It permanently empties a table.').waitFor()
  await dialog('Run this statement?').getByRole('button', { name: 'Cancel' }).click()
})

it('makes a table from a file and drops it, and offers only what works', async () => {
  const file = join(folder, 'products.csv')
  await writeFile(file, 'sku,price,tags\nA1,12.5,"[""new"",""red""]"\nA2,3,\n')
  await app.evaluate(({ dialog: d }, path) => { d.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] }) }, file)
  expect((await menuOn('e2e_shop')).join()).not.toMatch(/Back up|Compare|diagram|New view|Find a value|Copy tables/)
  await shot('menu')
  await page.getByRole('menuitem', { name: 'New table from a file…' }).click()
  const d = dialog('Import products.csv into a new table')
  await d.getByText(/A row whose key is already there is written over/).waitFor()
  await shot('import')
  await d.getByRole('button', { name: 'Import', exact: true }).click()
  await panel().getByRole('gridcell', { name: '["new","red"]' }).waitFor()
  expect(await menuOn(/^products/)).not.toContain('Rename…')
  await page.getByRole('menuitem', { name: 'Drop…' }).click()
  const drop = dialog('Drop products?')
  await drop.getByRole('textbox').fill('products')
  await drop.getByRole('button', { name: 'Drop table' }).click()
  await expect.poll(async () => (await read("SELECT table_name FROM system_schema.tables WHERE keyspace_name = 'e2e_shop'")).flat(), { timeout: 8000 }).toEqual(['orders'])
  await menuOn('e2e_shop')
  await page.getByRole('menuitem', { name: 'New table…' }).click()
  await panel().locator('.cm-content').getByText(/CLUSTERING ORDER BY/).waitFor()
  await page.keyboard.press(`${mod}+Enter`)
  await expect.poll(async () => (await read("SELECT table_name FROM system_schema.tables WHERE keyspace_name = 'e2e_shop'")).flat(), { timeout: 8000 }).toEqual(['new_table', 'orders'])
})

it('logs no errors in the interface', () => expect(problems).toEqual([]))
