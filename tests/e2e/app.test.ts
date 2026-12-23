import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'

const SHOTS = process.env['SHOTS']
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
let app: ElectronApplication
let page: Page
let folder: string
let db: Workspace
const problems: string[] = []

const profile: ConnectionProfile = {
  id: 'seed', name: 'seed', engine: 'mysql', host: '127.0.0.1', port: 33061, user: 'root', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' },
  connectTimeoutMs: 8000, statementTimeoutMs: 0,
}
const value = async (sql: string): Promise<unknown> => (await db.run('check', sql, { database: 'e2e', maxRows: 10, manualCommit: false })).outcomes[0]!.results[0]!.rows[0]![0]

async function launch(): Promise<void> {
  app = await _electron.launch({
    args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])],
    env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder },
  })
  page = await mainWindow(app)
  page.setDefaultTimeout(10_000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
}
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
async function type(sql: string): Promise<void> {
  await panel().locator('.cm-content').click()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText(sql)
}
const run = (): Promise<void> => page.keyboard.press(`${mod}+Enter`)
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
async function password(): Promise<void> {
  const d = dialog(/^Connect to/)
  await d.getByLabel(/^Password for/).fill('testpw')
  await d.getByLabel('Save in the keychain').uncheck()
  await d.getByRole('button', { name: 'Connect' }).click()
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-e2e-'))
  db = new Workspace(profile, { password: 'testpw' })
  const seeded = await db.run('seed', `
    DROP DATABASE IF EXISTS e2e; CREATE DATABASE e2e; USE e2e;
    CREATE TABLE customers (id int AUTO_INCREMENT PRIMARY KEY, name varchar(80) NOT NULL, email varchar(120), city varchar(60));
    CREATE TABLE orders (id bigint AUTO_INCREMENT PRIMARY KEY, customer_id int NOT NULL, status enum('new','paid','shipped') NOT NULL DEFAULT 'new', total decimal(10,2) NOT NULL, details json, placed_at datetime NOT NULL, KEY by_status (status), CONSTRAINT order_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE);
    INSERT INTO customers (name, email, city) VALUES ('Asha Rao', 'asha@example.com', 'Mumbai'), ('Ben Okafor', NULL, 'Lagos'), ('Mei Lin', 'mei@example.com', 'Taipei');
    INSERT INTO orders (customer_id, status, total, details, placed_at) WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 950) SELECT 1 + i % 3, ELT(1 + i % 3, 'new', 'paid', 'shipped'), i * 7.35, JSON_OBJECT('items', i % 5, 'gift', i % 2 = 0), '2026-01-01' + INTERVAL i HOUR FROM n;
    CREATE VIEW paid_orders AS SELECT * FROM orders WHERE status = 'paid';
    ANALYZE TABLE orders;`, { database: '', maxRows: 10, manualCommit: false })
  expect(seeded.outcomes.find((o) => o.error)?.error).toBeUndefined()
  await launch()
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await db?.close()
  await rm(folder, { recursive: true, force: true })
})

afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('shows the new name but keeps the one that saved data depends on', async () => {
  expect(await page.title()).toBe('Rowlight')
  expect(await app.evaluate(({ app: a }) => a.name)).toBe('DB Client')
})

it('locks the interface away from the system', async () => {
  expect(await page.evaluate(() => [typeof (globalThis as Record<string, unknown>)['require'], typeof (globalThis as Record<string, unknown>)['process']])).toEqual(['undefined', 'undefined'])
  expect(await page.evaluate(() => fetch('https://example.com').then(() => 'reached', () => 'blocked'))).toBe('blocked')
  expect(await page.evaluate(() => window.bridge.request('constructor' as never, []))).toMatchObject({ ok: false })
  problems.length = 0 // The blocked request above logs an expected error.
})

it('creates a connection from a URL, tests it, and connects', async () => {
  await shot('1-welcome')
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  const url = d.getByLabel('Paste a connection URL')
  const paste = async (text: string): Promise<void> => {
    await app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text)
    await url.press('ControlOrMeta+A')
    await url.press('ControlOrMeta+V')
  }
  await paste('https://example.com')
  await d.getByText(/not a MySQL, MariaDB, PostgreSQL or SQLite URL/).waitFor()
  expect(await d.getByRole('button', { name: 'Save and connect' }).isDisabled()).toBe(true)
  await paste('DATABASE_URL="mysql://root:testpw@127.0.0.1:33061/e2e"')
  await d.getByText('Filled in MySQL or MariaDB at 127.0.0.1, with its password.').waitFor()
  expect(await url.inputValue()).toBe('')
  await shot('2-url')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  expect(await d.getByLabel('Port', { exact: true }).inputValue()).toBe('33061')
  await d.getByRole('button', { name: 'Test' }).click()
  await d.getByText(/Connected to MySQL 8\.4.*encrypted/).waitFor()
  await shot('2-connection')
  await d.getByLabel('Save password in the keychain').uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await password()
  await page.getByRole('treeitem', { name: 'orders', exact: false }).first().waitFor()
  expect(await readFile(join(folder, 'connections.json'), 'utf8')).not.toContain('testpw')
})

it('browses, sorts, filters and pages', async () => {
  await page.getByRole('treeitem', { name: /^orders/ }).click()
  await panel().getByRole('gridcell', { name: '7.35', exact: true }).waitFor()
  await panel().getByText(/1 to 200/).waitFor()
  await shot('3-table')
  await panel().getByRole('button', { name: 'Next page' }).click()
  await panel().getByText(/201 to 400/).waitFor()
  await panel().getByRole('columnheader', { name: 'total' }).click()
  await panel().getByRole('columnheader', { name: 'total' }).click()
  await panel().getByRole('gridcell', { name: '6982.50' }).waitFor()
  await panel().getByRole('button', { name: 'Filter' }).click()
  await panel().getByLabel('Column').selectOption('status')
  await panel().getByLabel('Value', { exact: true }).fill('paid')
  await panel().getByLabel('SQL condition').fill('total > 6900')
  await panel().getByRole('button', { name: 'Apply' }).click()
  await panel().getByText(/^1 to [1-9]\b/).waitFor()
  await panel().getByRole('button', { name: 'Count exactly' }).click()
  await panel().getByText(/of \d+$/).waitFor()
  await panel().getByRole('button', { name: 'Clear' }).click()
  await panel().getByText(/1 to 200/).waitFor()
})

it('shows structure and definition', async () => {
  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByText('order_customer').first().waitFor()
  await shot('4-structure')
  await panel().getByRole('tab', { name: 'Definition' }).click()
  await panel().getByText(/CREATE TABLE `orders`/).waitFor()
})

it('edits, adds and deletes rows after a review', async () => {
  await page.getByRole('treeitem', { name: /^customers/ }).click()
  await panel().getByRole('gridcell', { name: 'Ben Okafor' }).dblclick()
  await panel().locator('.grid-input').fill("Ben O'Kafor \\ 😀")
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Add row' }).click()
  const added = panel().locator('.grid-row[data-state=new]')
  await added.getByRole('gridcell').nth(1).dblclick()
  await panel().locator('.grid-input').fill('Noor')
  await page.keyboard.press('Enter')
  await panel().getByRole('gridcell', { name: 'Mei Lin' }).click()
  await panel().getByRole('button', { name: 'Value' }).click()
  await panel().getByRole('button', { name: 'Delete row' }).click()
  await panel().getByText('3 unsaved').waitFor()
  await shot('5-editing')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  const review = dialog('Save 3 changes?')
  await review.getByText(/DELETE FROM `e2e`\.`customers` WHERE `id` = 3/).waitFor()
  await shot('6-review')
  await review.getByRole('button', { name: 'Save', exact: true }).click()
  await panel().getByRole('gridcell', { name: 'Noor' }).waitFor()
  expect(await value('SELECT GROUP_CONCAT(name ORDER BY id) FROM customers')).toBe("Asha Rao,Ben O'Kafor \\ 😀,Noor")
})

it('explains a conflict and keeps the edit', async () => {
  await panel().getByRole('gridcell', { name: 'Noor' }).dblclick()
  await panel().locator('.grid-input').fill('Nora')
  await page.keyboard.press('Enter')
  await value(`UPDATE customers SET name = 'Changed elsewhere' WHERE name = 'Noor'`).catch(() => {})
  await panel().getByRole('button', { name: 'Review and save' }).click()
  await dialog(/^Save 1/).getByRole('button', { name: 'Save', exact: true }).click()
  await dialog('Your changes were not saved').getByText(/changed or deleted by someone else/).waitFor()
  await page.keyboard.press('Escape')
  await panel().getByText('1 unsaved').waitFor()
  await panel().getByRole('button', { name: 'Discard' }).click()
})

it('runs queries and shows several results, errors and stops', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await type(`SELECT c.name, COUNT(*) AS orders, SUM(o.total) AS spent, MAX(o.placed_at) AS latest\nFROM orders o\nJOIN customers c ON c.id = o.customer_id\nGROUP BY c.name\nORDER BY spent DESC;\n\nSELECT * FROM customers;`)
  await page.keyboard.press(`${mod}+Shift+Enter`)
  await panel().getByRole('tab', { name: /^1\. 2 rows/ }).click()
  await panel().getByRole('columnheader', { name: 'spent' }).waitFor()
  await shot('7-query')
  await type('SELECT 1; SELEC 2; SELECT 3')
  await page.keyboard.press(`${mod}+Shift+Enter`)
  await panel().getByText(/error in your SQL syntax/).waitFor()
  await panel().getByText('1 not run').waitFor()
  await shot('8-error')
  await type('SELECT SLEEP(30)')
  await run()
  await panel().getByRole('button', { name: 'Stop' }).click()
  await panel().getByText(/Stopped/).first().waitFor({ timeout: 8000 })
})

it('completes table names', async () => {
  await type('')
  await page.keyboard.type('select * from cust', { delay: 15 })
  await page.locator('.cm-tooltip-autocomplete').getByText('customers').first().waitFor()
  await page.keyboard.press('Escape')
})

it('holds a manual transaction until it is committed', async () => {
  await panel().getByLabel('Commit manually').check()
  await type(`UPDATE customers SET city = 'Pune' WHERE id = 1`)
  await run()
  await panel().getByText('Transaction open').waitFor()
  expect(await value('SELECT city FROM customers WHERE id = 1')).toBe('Mumbai')
  await panel().getByRole('button', { name: 'Commit', exact: true }).click()
  await panel().getByText('Transaction open').waitFor({ state: 'detached' })
  expect(await value('SELECT city FROM customers WHERE id = 1')).toBe('Pune')
  await panel().getByLabel('Commit manually').uncheck()
})

it('asks before a statement that changes every row', async () => {
  await type('DELETE FROM customers')
  await run()
  await dialog('Run this statement?').getByText(/deletes every row/).waitFor()
  await page.keyboard.press('Escape')
  expect(await value('SELECT COUNT(*) FROM customers')).toBe('3')
})

it('follows keys in both directions and filters from the menu', async () => {
  await page.getByRole('treeitem', { name: /^orders/ }).click()
  await panel().getByRole('tab', { name: 'Data' }).click()
  await panel().getByRole('button', { name: 'Refresh' }).click()
  // Customer 3 and their orders were deleted earlier.
  const cell = panel().locator('.grid-row').first().getByRole('gridcell').nth(1)
  await expect.poll(() => cell.textContent()).not.toBe('3')
  await cell.hover()
  await cell.getByRole('button', { name: 'Open the row this points to' }).click()
  await page.getByRole('tab', { name: /^customers \(\d\)/, selected: true }).waitFor()
  await panel().getByText('1 to 1', { exact: false }).waitFor()
  await panel().getByRole('gridcell', { name: /Asha|Ben/ }).click({ button: 'right' })
  await shot('15-row-menu')
  await page.getByRole('menuitem', { name: 'Show orders with this customer_id' }).click()
  await page.getByRole('tab', { name: /^orders \(\d\)/, selected: true }).waitFor()
  await panel().getByRole('button', { name: 'Count exactly' }).click()
  await panel().getByText(/of 31\d$/).waitFor()
  await panel().getByRole('gridcell', { name: 'paid', exact: true }).or(panel().getByRole('gridcell', { name: 'shipped', exact: true })).or(panel().getByRole('gridcell', { name: 'new', exact: true })).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Leave out this value' }).click()
  await panel().getByText('No rows').waitFor()
})

it('copies rows as Markdown and pastes cells from a spreadsheet', async () => {
  await page.getByRole('tab', { name: /^customers/ }).first().click()
  const read = () => app.evaluate(({ clipboard }) => clipboard.readText())
  await panel().getByRole('gridcell', { name: 'Asha Rao' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy as a Markdown table' }).click()
  await expect.poll(read).toBe('| name |\n| --- |\n| Asha Rao |')
  await app.evaluate(({ clipboard }) => clipboard.writeText('One\tone@example.com\tRome\r\nTwo\t\tOslo\r\n'))
  await panel().getByRole('button', { name: 'Add row' }).click()
  await panel().locator('.grid-row[data-state=new]').getByRole('gridcell').nth(1).click()
  await page.keyboard.press(`${mod}+V`)
  await panel().getByText('2 unsaved').waitFor()
  await panel().getByRole('gridcell', { name: 'Oslo' }).waitFor()
  await panel().getByRole('button', { name: 'Discard' }).click()
})

it('imports a CSV file and explains a bad one', async () => {
  const path = join(folder, 'people.csv')
  const pick = () => app.evaluate(({ dialog: d }, file) => { d.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [file] })) as never }, path)
  await pick()
  await writeFile(path, 'Name;City;Extra\nImported One;Kochi;x\n"Imported; Two";;y\n')
  await panel().getByRole('button', { name: 'Import CSV' }).click()
  const d = dialog('Import people.csv into customers')
  expect(await d.getByLabel('Column for City').inputValue()).toBe('city')
  expect(await d.getByLabel('Column for Extra').inputValue()).toBe('')
  await shot('16-import')
  await d.getByRole('button', { name: 'Import', exact: true }).click()
  await page.getByText('Imported 2 rows').waitFor()
  expect(await value("SELECT CONCAT_WS('|', name, IFNULL(city, 'NULL')) FROM customers WHERE name LIKE 'Imported;%'")).toBe('Imported; Two|NULL')
  await writeFile(path, 'id,name\n900,Fine\n1,Clash\n')
  await panel().getByRole('button', { name: 'Import CSV' }).click()
  await d.getByRole('button', { name: 'Import', exact: true }).click()
  await d.getByText(/Nothing was imported/).waitFor()
  await d.getByRole('button', { name: 'Cancel' }).click()
  expect(await value("SELECT COUNT(*) FROM customers WHERE id = 900")).toBe('0')
  await value("DELETE FROM customers WHERE name LIKE 'Imported%'").catch(() => {})
})

it('saves a query and opens it again', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await type('SELECT 42 AS answer')
  await panel().getByRole('button', { name: 'Save query' }).click()
  await dialog('Save this query').getByLabel('Name').fill('The answer')
  await dialog('Save this query').getByRole('button', { name: 'Save' }).click()
  await page.getByRole('tab', { name: /^The answer/ }).getByRole('button').click()
  await page.getByRole('button', { name: 'Saved queries' }).click()
  await shot('17-saved')
  await dialog('Saved queries').getByRole('button', { name: /^The answer/ }).click()
  await panel().getByText('answer').waitFor()
})

it('creates a table, changes it, renames it and drops it', async () => {
  await page.getByRole('treeitem', { name: 'e2e', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'New table…' }).click()
  const d = dialog('New table in e2e')
  expect(await d.getByRole('button', { name: 'Create table' }).isDisabled()).toBe(true)
  await d.getByLabel('Table name').fill('reviews')
  await d.getByLabel('Name of column 2').fill('order_id')
  await d.getByLabel('Type of column 2').fill('bigint')
  await d.getByRole('button', { name: 'Add column' }).click()
  await d.getByLabel('Name of column 3').fill('stars')
  await d.getByLabel('Type of column 3').fill('int')
  await d.getByRole('button', { name: 'Add index' }).click()
  await d.getByLabel('Add a column to index 1').selectOption('stars')
  await d.getByRole('button', { name: 'Add foreign key' }).click()
  await d.getByLabel('Column of foreign key 1', { exact: true }).selectOption('order_id')
  await d.getByLabel('Table for foreign key 1').selectOption('orders')
  expect(await d.getByLabel('Target column of foreign key 1').inputValue()).toBe('id')
  await shot('17-designer')
  await d.getByRole('button', { name: 'Create table' }).click()
  await page.getByRole('tab', { name: /^reviews/, selected: true }).waitFor()
  await page.getByRole('treeitem', { name: /^reviews/ }).waitFor()

  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByRole('button', { name: 'Change structure' }).click()
  const change = dialog('Change reviews')
  await change.getByLabel('Name of column 3').fill('rating')
  await change.getByLabel('Default of column 3').fill('5')
  await change.getByRole('button', { name: 'Add column' }).click()
  await change.getByLabel('Name of column 4').fill('body')
  await change.getByText(/MODIFY COLUMN `rating` int NULL DEFAULT 5/).waitFor()
  await shot('18-change')
  await change.getByRole('button', { name: 'Save changes' }).click()
  await panel().getByRole('cell', { name: 'rating', exact: true }).first().waitFor()
  expect(await value("SELECT GROUP_CONCAT(column_name ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema = 'e2e' AND table_name = 'reviews'")).toBe('id,order_id,rating,body')

  await page.getByRole('treeitem', { name: /^reviews/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename…' }).click()
  await dialog('Rename reviews').getByLabel('New name').fill('feedback')
  await dialog('Rename reviews').getByRole('button', { name: 'Rename' }).click()
  await page.getByRole('tab', { name: /^feedback/, selected: true }).waitFor()
  await page.getByRole('treeitem', { name: /^feedback/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Drop…' }).click()
  const drop = dialog('Drop feedback?')
  expect(await drop.getByRole('button', { name: 'Drop table' }).isDisabled()).toBe(true)
  await drop.getByRole('textbox').fill('feedback')
  await drop.getByRole('button', { name: 'Drop table' }).click()
  await page.getByRole('treeitem', { name: /^feedback/ }).waitFor({ state: 'detached' })
  expect(await page.getByRole('tab', { name: /^feedback/ }).count()).toBe(0)
})

it('shows how a query runs', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await type('SELECT c.name, SUM(o.total) FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.total > 100 GROUP BY c.name')
  await panel().getByRole('button', { name: 'Explain' }).click()
  await panel().getByText('Estimated by the server. The query was not run.').waitFor()
  await panel().getByRole('button', { name: 'Run it and measure' }).click()
  await panel().getByText('Measured by running the query').waitFor()
  await panel().getByText(/^Table scan on/).first().waitFor()
  await shot('19-plan')
  await type("DELETE FROM orders WHERE status = 'nope'")
  await panel().getByRole('button', { name: 'Explain' }).click()
  await panel().getByText('Estimated by the server. The query was not run.').waitFor()
  expect(await panel().getByRole('button', { name: 'Run it and measure' }).count()).toBe(0)
})

it('asks for the values of a query', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await type('SELECT name FROM customers WHERE id = :id LIMIT :rows')
  await run()
  const d = dialog('Values for this query')
  expect(await d.getByLabel('Type of rows').inputValue()).toBe('number')
  await d.getByLabel(':rows').fill('5')
  await d.getByLabel(':id', { exact: true }).fill('2')
  await shot('22-params')
  await d.getByLabel(':id', { exact: true }).press('Enter')
  await panel().getByRole('gridcell', { name: /^Ben O/ }).waitFor()
  await run()
  expect(await d.getByLabel(':id', { exact: true }).inputValue()).toBe('2')
  await page.keyboard.press('Escape')
})

it('draws the tables of a database', async () => {
  await page.getByRole('treeitem', { name: 'e2e', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Show diagram' }).click()
  await panel().getByText('2 tables, 1 foreign key').waitFor()
  const card = panel().locator('.table-card', { hasText: 'orders' })
  await shot('23-diagram')
  const before = (await card.boundingBox())!
  await card.locator('header').hover()
  await page.mouse.down()
  await page.mouse.move(before.x + 160, before.y + 90, { steps: 4 })
  await page.mouse.up()
  expect(Math.abs((await card.boundingBox())!.x - before.x)).toBeGreaterThan(20)
  await panel().getByRole('button', { name: 'Copy as Mermaid' }).click()
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain('customers ||--o{ orders : "customer_id"')
  await card.locator('header').dblclick()
  await page.getByRole('tab', { name: /^orders/, selected: true }).waitFor()
})

it('shows what the server runs and stops it', async () => {
  const slow = db.run('slow', 'SELECT SLEEP(60) AS nap', { database: 'e2e', maxRows: 1, manualCommit: false })
  await page.getByRole('treeitem', { name: 'Shop', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Server activity' }).click()
  const row = panel().getByRole('row', { name: /SLEEP\(60\)/ })
  await row.click()
  await shot('25-activity')
  await panel().getByRole('button', { name: 'Stop query' }).click()
  await dialog('Stop this query?').getByRole('button', { name: 'Stop query' }).click()
  await slow
  await expect.poll(() => row.count()).toBe(0)
  await page.getByRole('button', { name: 'Close Shop activity' }).click()
})

it('compares two databases and writes the SQL', async () => {
  await db.run('seed', 'DROP DATABASE IF EXISTS e2e_old; CREATE DATABASE e2e_old; CREATE TABLE e2e_old.customers (id int AUTO_INCREMENT PRIMARY KEY, name varchar(40) NOT NULL, email varchar(120), fax varchar(20)); CREATE TABLE e2e_old.notes (id int PRIMARY KEY)', { database: '', maxRows: 1, manualCommit: false })
  await page.getByRole('button', { name: 'Refresh', exact: true }).first().click()
  await page.getByRole('treeitem', { name: 'e2e', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Compare with…' }).click()
  await panel().getByLabel('Make this: database').selectOption('e2e_old')
  await panel().getByRole('button', { name: 'Compare', exact: true }).click()
  await panel().getByText('3 differences, 0 tables the same').waitFor()
  await panel().getByText('Column fax is extra').waitFor()
  // Whatever would lose data has to be chosen.
  expect(await panel().getByRole('checkbox').evaluateAll((all) => all.map((c) => (c as HTMLInputElement).checked))).toEqual([false, true, false])
  await shot('26-compare')
  await panel().getByRole('button', { name: 'Write SQL for Shop, 1 chosen' }).click()
  await panel().locator('.cm-content', { hasText: 'CREATE TABLE `orders`' }).waitFor()
  expect(await panel().locator('.cm-content').textContent()).not.toMatch(/DROP/)
  await page.getByRole('button', { name: 'Close Update e2e_old' }).click()
  await page.getByRole('button', { name: 'Close Compare e2e' }).click()
  await db.run('seed', 'DROP DATABASE e2e_old', { database: '', maxRows: 1, manualCommit: false })
  await page.getByRole('button', { name: 'Refresh', exact: true }).first().click()
})

it('backs up a database and restores it into another', async () => {
  const path = join(folder, 'e2e.sql')
  await db.run('seed', 'DROP DATABASE IF EXISTS e2e_copy; CREATE DATABASE e2e_copy', { database: '', maxRows: 1, manualCommit: false })
  await app.evaluate(({ dialog: d }, p) => {
    d.showSaveDialog = (async () => ({ canceled: false, filePath: p })) as never
    d.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as never
  }, path)
  await page.getByRole('treeitem', { name: 'e2e', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Back up…' }).click()
  await dialog('Back up e2e').getByRole('button', { name: 'Choose where to save' }).click()
  await page.getByText('Backed up to e2e.sql').waitFor()
  expect(await readFile(path, 'utf8')).toMatch(/-- End of backup\n$/)

  await page.getByRole('button', { name: 'Refresh', exact: true }).first().click()
  await page.getByRole('treeitem', { name: 'e2e_copy', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Restore from a file…' }).click()
  const d = dialog('Restore into e2e_copy')
  await d.getByRole('button', { name: 'Choose file' }).click()
  await d.getByText('e2e.sql').waitFor()
  await shot('24-restore')
  await d.getByRole('button', { name: 'Restore', exact: true }).click()
  await page.getByText(/^Restored into e2e_copy/).waitFor()
  expect(await value('SELECT COUNT(*) FROM e2e_copy.orders')).toBe(await value('SELECT COUNT(*) FROM orders'))
  await db.run('seed', 'DROP DATABASE e2e_copy', { database: '', maxRows: 1, manualCommit: false })
  await page.getByRole('button', { name: 'Refresh', exact: true }).first().click()
})

it('exports a whole table to a file', async () => {
  const path = join(folder, 'orders.csv')
  await app.evaluate(({ dialog: d }, filePath) => { d.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath })) as never }, path)
  await page.getByRole('tab', { name: /^orders/ }).first().click()
  await panel().getByRole('tab', { name: 'Data' }).click()
  await panel().getByRole('button', { name: 'Export' }).click()
  await page.getByRole('menuitem', { name: 'CSV' }).click()
  // Deleting a customer earlier also removed their 317 orders.
  await page.getByText('Saved 633 rows to orders.csv').waitFor()
  const lines = (await readFile(path, 'utf8')).trim().split('\r\n')
  expect(lines).toHaveLength(634)
  expect(lines[0]).toBe('id,customer_id,status,total,details,placed_at')
})

it('makes production hard to change by accident', async () => {
  await page.getByRole('treeitem', { name: 'Shop', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Edit' }).click()
  const d = dialog('Edit connection')
  await d.getByLabel('Environment').selectOption('production')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await password()
  await page.getByRole('button', { name: 'New query' }).click()
  await type('TRUNCATE TABLE customers')
  await run()
  const warning = dialog('Run this on production?')
  await warning.waitFor()
  expect(await warning.getByRole('button', { name: 'Run it' }).isDisabled()).toBe(true)
  await shot('9-production')
  await page.keyboard.press('Escape')
  expect(await value('SELECT COUNT(*) FROM customers')).toBe('3')
})

it('keeps history and finds tables by name', async () => {
  await page.getByRole('button', { name: 'History' }).click()
  await dialog('History').getByText(/UPDATE customers SET city/).waitFor()
  await shot('10-history')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^Search/ }).click()
  await page.getByLabel('Search tables and actions').fill('cust')
  await page.waitForTimeout(250)
  await shot('12-palette')
  await page.keyboard.press('Enter')
  await page.getByRole('tab', { name: /^customers/, selected: true }).waitFor()
})

it('works with PostgreSQL in the dark theme', async () => {
  await page.getByRole('button', { name: 'Settings' }).click()
  await dialog('Settings').getByLabel('Appearance').selectOption('dark')
  await dialog('Settings').getByRole('button', { name: 'Save' }).click()
  await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByLabel(/^Host/).fill('postgres://postgres:testpw@127.0.0.1:54321/shop')
  await d.getByLabel('Name', { exact: true }).fill('Analytics')
  await d.getByLabel('Save password in the keychain').uncheck()
  await d.getByLabel(/^Read-only/).check()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await password()
  await page.getByRole('treeitem', { name: 'public' }).waitFor()
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().getByLabel('Connection').selectOption({ label: 'Analytics' })
  await type(`SELECT g AS id, md5(g::text) AS token, g % 3 = 0 AS active, now() - g * interval '1 day' AS seen, jsonb_build_object('n', g) AS data FROM generate_series(1, 5000) g`)
  await run()
  await panel().getByText('Stopped at the row limit.', { exact: false }).waitFor()
  await shot('11-postgres-dark')
  await type('DELETE FROM items')
  await run()
  await panel().getByText(/read-only/).first().waitFor()
})

it('opens a SQLite file, edits it, and stops an endless query', async () => {
  const file = join(folder, 'notes.sqlite')
  await writeFile(file, '')
  await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await app.evaluate(({ clipboard }, value) => clipboard.writeText(value), `sqlite://${file}`)
  await d.getByLabel('Paste a connection URL').press('ControlOrMeta+V')
  await d.getByText(/^Filled in the SQLite file/).waitFor()
  expect(await d.getByLabel('Database file').inputValue()).toBe(file)
  expect(await d.getByLabel('Host').count()).toBe(0)
  await d.getByLabel('Name', { exact: true }).fill('Notes')
  await d.getByRole('button', { name: 'Test' }).click()
  await d.getByText(/The file opens with SQLite 3/).waitFor()
  await shot('20-sqlite-form')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: 'main', exact: true }).waitFor()

  await page.getByRole('button', { name: 'New query' }).click()
  await panel().getByLabel('Connection').selectOption({ label: 'Notes' })
  await type("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, stars INT); INSERT INTO notes (body, stars) VALUES ('First', 5), ('Second', 3)")
  await panel().getByRole('button', { name: 'Run all' }).click()
  await panel().getByText('2 rows changed').waitFor()
  await page.getByRole('treeitem', { name: /^notes/ }).click()
  await panel().getByRole('gridcell', { name: 'Second' }).dblclick()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('Edited')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: /^Review/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Save/ }).click()
  await panel().getByRole('gridcell', { name: 'Edited' }).waitFor()
  await shot('21-sqlite')

  await page.getByRole('button', { name: 'New query' }).click()
  await type('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n')
  await run()
  await panel().getByText(/^Running/).waitFor()
  await panel().getByRole('button', { name: 'Stop' }).click()
  await panel().getByText('Cancelled.').waitFor()
  await type('SELECT body FROM notes WHERE stars < 5')
  await run()
  await panel().getByRole('gridcell', { name: 'Edited' }).waitFor()
})

it('restores query text after a restart', async () => {
  await type('SELECT 1 AS remembered')
  await page.waitForTimeout(900)
  await app.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 })
  await app.close()
  await launch()
  await page.getByRole('tab', { name: /^Query/ }).last().click()
  await panel().getByText('remembered').waitFor()
})

it('logs no errors in the interface', () => expect(problems).toEqual([]))
