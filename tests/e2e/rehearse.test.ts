import { mkdtemp, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { createConnection } from 'mysql2/promise'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `rehearse-${name}.png`) }) }
const dialog = () => page.getByRole('dialog', { name: 'Rehearsal' })
const write = async (sql: string): Promise<void> => {
  await page.locator('.cm-content').click()
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+a`)
  await page.keyboard.insertText(sql)
}
const value = async (sql: string): Promise<unknown> => { const db = new DatabaseSync(join(folder, 'shop.sqlite')); try { return Object.values(db.prepare(sql).get()!)[0] } finally { db.close() } }

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-rehearse-'))
  const db = new DatabaseSync(join(folder, 'shop.sqlite'))
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, city TEXT); INSERT INTO customers VALUES (1, 'Asha', 'Pune'), (2, 'Ravi', 'Goa'), (3, 'Meera', 'Delhi');
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id) ON DELETE CASCADE, total REAL); INSERT INTO orders VALUES (1, 1, 100), (2, 1, 250), (3, 2, 80);
    CREATE TABLE history (id INTEGER PRIMARY KEY, what TEXT); CREATE TRIGGER moved AFTER UPDATE OF city ON customers BEGIN INSERT INTO history (what) VALUES (OLD.name || ' moved to ' || NEW.city); END`)
  db.close()
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByLabel('Paste a connection URL').fill(`sqlite://${join(folder, 'shop.sqlite')}`)
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await d.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'New query' }).click()
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('shows every row before and after, then saves exactly that', async () => {
  await write("UPDATE customers SET city = 'Mumbai' WHERE id = 1")
  await page.getByRole('button', { name: 'Rehearse', exact: true }).click()
  await dialog().getByRole('region', { name: 'customers' }).getByText('Mumbai').waitFor()
  await dialog().getByRole('region', { name: 'history' }).getByText('Asha moved to Mumbai').waitFor()
  await dialog().getByText('nothing is saved yet').waitFor()
  await shot('look')
  expect(await value('SELECT city FROM customers WHERE id = 1')).toBe('Pune')
  // Someone else moves her first.
  const db = new DatabaseSync(join(folder, 'shop.sqlite'))
  db.exec("UPDATE customers SET city = 'Nashik' WHERE id = 1")
  db.close()
  await dialog().getByRole('button', { name: 'Save exactly this' }).click()
  await dialog().getByText('Nothing was saved').waitFor()
  await dialog().getByRole('region', { name: 'customers' }).getByText('Nashik').waitFor()
  expect(await value('SELECT city FROM customers WHERE id = 1')).toBe('Nashik')
  await dialog().getByRole('button', { name: 'Save exactly this' }).click()
  const saved = page.getByRole('dialog', { name: 'Saved' })
  await saved.waitFor()
  expect(await value('SELECT city FROM customers WHERE id = 1')).toBe('Mumbai')
  await saved.getByRole('button', { name: 'Close' }).last().click()
})

it('is offered before a dangerous statement, and can be undone', async () => {
  await write('DELETE FROM customers')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByRole('dialog', { name: 'Run this statement?' }).getByRole('button', { name: 'Rehearse first' }).click()
  await dialog().getByRole('region', { name: 'orders' }).getByText('3 rows removed along with it').waitFor()
  await shot('cascade')
  await dialog().getByRole('button', { name: 'Save exactly this' }).click()
  const saved = page.getByRole('dialog', { name: 'Saved' })
  await saved.waitFor()
  expect(await value('SELECT count(*) FROM orders')).toBe(0)
  await saved.getByRole('button', { name: 'Undo this change' }).click()
  await page.getByText('Put back 6 rows').waitFor()
  expect(await value('SELECT count(*) FROM orders')).toBe(3)
  expect(await value('SELECT count(*) FROM customers')).toBe(3)
})

it('says why a statement cannot be rehearsed', async () => {
  await write('DROP TABLE orders')
  await page.getByRole('button', { name: 'Rehearse', exact: true }).click()
  await page.getByText('Only INSERT, UPDATE, DELETE and MERGE can be rehearsed.').waitFor()
  await write('UPDATE nowhere SET a = 1')
  await page.getByRole('button', { name: 'Rehearse', exact: true }).click()
  await shot('alert')
  await dialog().getByRole('alert').filter({ hasText: 'no such table' }).waitFor()
  await dialog().getByRole('button', { name: 'Cancel' }).click()
  expect(problems).toEqual([])
})


it('finds personal data, and takes out everything about one person', async () => {
  const db = new DatabaseSync(join(folder, 'shop.sqlite'))
  db.exec("CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, email TEXT, plan TEXT); INSERT INTO members VALUES (1, 'Asha', 'asha@shop.in', 'gold'), (2, 'Ravi', 'ravi@shop.in', 'free'); CREATE TABLE visits (id INTEGER PRIMARY KEY, member_id INTEGER REFERENCES members (id), page TEXT); INSERT INTO visits VALUES (1, 1, 'home'), (2, 1, 'cart'), (3, 2, 'home')")
  db.close()
  await page.getByRole('treeitem', { name: /^main/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Personal data…' }).click()
  const tab = page.getByRole('main')
  await tab.getByRole('region', { name: 'members' }).getByRole('listitem', { name: 'email' }).getByText('Email address').waitFor()
  await tab.getByLabel('Email address, phone number or name').fill('ASHA@shop.in')
  await tab.getByRole('button', { name: 'Find', exact: true }).click()
  await tab.getByText('3 rows in 2 tables.').waitFor()
  await page.waitForTimeout(200)
  await shot('people')
  await tab.getByRole('button', { name: 'Remove the rows…' }).click()
  await dialog().getByRole('region', { name: 'visits' }).getByText('2 rows removed').waitFor()
  await dialog().getByRole('button', { name: 'Save exactly this' }).click()
  const saved = page.getByRole('dialog', { name: 'Saved' })
  await saved.waitFor()
  await saved.getByRole('button', { name: 'Close' }).last().click()
  expect(await value('SELECT count(*) FROM visits')).toBe(1)
  await tab.getByRole('button', { name: 'Find', exact: true }).click()
  await tab.getByText('Nothing is kept about ASHA@shop.in').waitFor()
  await tab.getByRole('button', { name: 'Keep these from AI tools' }).click()
  await page.getByRole('dialog', { name: /from AI tools/ }).getByRole('button', { name: 'Keep private' }).click()
  await page.getByText('AI tools cannot see them now').waitFor()
  expect(problems).toEqual([])
})

it('finds and replaces text, on the page or in the whole table', async () => {
  const db = new DatabaseSync(join(folder, 'shop.sqlite'))
  db.exec("CREATE TABLE places (id INTEGER PRIMARY KEY, name TEXT, note TEXT); INSERT INTO places VALUES (1, 'Old Bombay', 'near bombay'), (2, 'Goa', NULL), (3, 'Bombay', 'Bombay')")
  db.close()
  await page.getByRole('button', { name: 'Refresh' }).first().click()
  await page.getByRole('treeitem', { name: 'places' }).dblclick()
  const open = page.locator('.tab-panel:not([hidden])')
  const window = page.getByRole('dialog', { name: 'Find and replace in places' })
  await open.getByRole('gridcell', { name: 'Old Bombay' }).waitFor()
  await page.getByRole('button', { name: 'Replace', exact: true }).click()
  await window.getByRole('button', { name: 'Rehearse…' }).click()
  await window.getByText('Enter what to look for.').waitFor()
  await window.getByLabel('Find', { exact: true }).fill('Bombay')
  await window.getByLabel('Replace with').fill('Mumbai')
  await window.getByText('On this page, 3 values change:').waitFor()
  // This page: the values are edits that wait to be saved.
  await window.getByRole('button', { name: /^This page/ }).click()
  await window.getByLabel('Match capitals').uncheck()
  await window.getByText('On this page, 4 values change:').waitFor()
  await window.getByLabel('Only whole values').check()
  await window.getByText('On this page, 2 values change:').waitFor()
  await window.getByLabel('Only whole values').uncheck()
  await window.getByRole('combobox').selectOption('note')
  await shot('replace')
  await window.getByRole('button', { name: 'Replace on this page' }).click()
  await open.getByText('near Mumbai').waitFor()
  expect(await value('SELECT note FROM places WHERE id = 1')).toBe('near bombay')
  await open.getByRole('button', { name: 'Discard' }).click()
  // The whole table: through a rehearsal.
  await page.getByRole('button', { name: 'Replace', exact: true }).click()
  await window.getByLabel('Find', { exact: true }).fill('Bombay')
  await window.getByLabel('Replace with').fill('Mumbai')
  await window.getByRole('button', { name: 'Rehearse…' }).click()
  await dialog().getByRole('region', { name: 'places' }).getByText('Old Mumbai').waitFor()
  await dialog().getByRole('button', { name: 'Save exactly this' }).click()
  await page.getByRole('dialog', { name: 'Saved' }).getByRole('button', { name: 'Close' }).last().click()
  expect(await value("SELECT group_concat(name || '/' || ifnull(note, '-'), ', ') FROM places")).toBe('Old Mumbai/near bombay, Goa/-, Mumbai/Mumbai')
  await open.getByRole('gridcell', { name: 'Old Mumbai' }).waitFor()
  expect(problems).toEqual([])
})

it('rehearses in the database that the query is in, not in the one the connection opens', async () => {
  const mysql = await createConnection({ host: '127.0.0.1', port: 33061, user: 'root', password: 'testpw', multipleStatements: true })
  const priceIn = async (name: string): Promise<unknown> => ((await mysql.query(`SELECT price FROM ${name}.goods`))[0] as { price: number }[])[0]!.price
  try {
    await mysql.query('DROP DATABASE IF EXISTS rehearse_a; DROP DATABASE IF EXISTS rehearse_b; CREATE DATABASE rehearse_a; CREATE DATABASE rehearse_b')
    for (const [name, price] of [['rehearse_a', 5], ['rehearse_b', 7]]) await mysql.query(`CREATE TABLE ${name}.goods (id INT PRIMARY KEY, price INT); INSERT INTO ${name}.goods VALUES (1, ${price})`)
    await page.getByRole('button', { name: 'New connection' }).first().click()
    const d = page.getByRole('dialog', { name: 'New connection' })
    await d.getByLabel('Paste a connection URL').fill('mysql://root:testpw@127.0.0.1:33061/rehearse_a')
    await d.getByLabel('Paste a connection URL').press('Enter')
    await d.getByLabel('Name', { exact: true }).fill('Two')
    await d.getByLabel('Save password in the keychain').uncheck()
    await d.getByRole('button', { name: 'Save and connect' }).click()
    // A query for one database, written for the other: from the message after the switch, and from the menu.
    await page.getByRole('button', { name: 'New query' }).click()
    const open = page.locator('.tab-panel:not([hidden])')
    await open.getByLabel('Connection', { exact: true }).selectOption({ label: 'Two' })
    await open.locator('.cm-content').click()
    await page.keyboard.insertText("SELECT IF(total > 90, 'big', 'small') AS size, DATE_FORMAT(NOW(), '%Y') > '2000' AS later FROM `orders` ORDER BY id LIMIT 0, 2")
    await open.getByLabel('Connection', { exact: true }).selectOption({ label: 'Shop' })
    await page.getByRole('button', { name: 'Translate to SQLite' }).click()
    const translating = page.getByRole('dialog', { name: 'Translate a query' })
    await translating.getByRole('region', { name: 'Translation' }).getByText("CASE WHEN total > 90 THEN 'big' ELSE 'small' END").waitFor()
    await shot('translate')
    await translating.getByLabel(/^From MySQL to/).selectOption('mssql')
    await translating.getByRole('region', { name: 'Translation' }).getByText('FETCH NEXT 2 ROWS ONLY').waitFor()
    expect(await translating.getByRole('button', { name: 'Open in a new tab' }).isDisabled()).toBe(true)
    await translating.getByLabel(/^From MySQL to/).selectOption({ label: 'Shop, SQLite' })
    await translating.getByRole('button', { name: 'Open in a new tab' }).click()
    await open.getByRole('button', { name: 'Run', exact: true }).click()
    await open.getByRole('gridcell', { name: 'big' }).first().waitFor()
    await page.getByRole('treeitem', { name: 'Two' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'New query' }).click()
    await page.locator('.tab-panel:not([hidden])').getByLabel('Database', { exact: true }).selectOption('rehearse_b')
    await page.locator('.tab-panel:not([hidden]) .cm-content').click()
    await page.keyboard.insertText('UPDATE goods SET price = price + 100')
    await page.locator('.tab-panel:not([hidden])').getByRole('button', { name: 'Rehearse', exact: true }).click()
    await dialog().getByText('107').waitFor()
    await dialog().getByText('rehearse_b', { exact: true }).waitFor()
    await dialog().getByRole('button', { name: 'Save exactly this' }).click()
    await page.getByRole('dialog', { name: 'Saved' }).waitFor()
    expect([await priceIn('rehearse_a'), await priceIn('rehearse_b')]).toEqual([5, 107])
    await page.getByRole('button', { name: 'Undo this change' }).click()
    await page.getByRole('dialog', { name: 'Saved' }).waitFor({ state: 'detached' })
    expect([await priceIn('rehearse_a'), await priceIn('rehearse_b')]).toEqual([5, 7])
  } finally {
    await mysql.query('DROP DATABASE IF EXISTS rehearse_a; DROP DATABASE IF EXISTS rehearse_b')
    await mysql.end()
  }
})
