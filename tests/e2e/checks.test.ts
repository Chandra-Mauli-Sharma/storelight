import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `checks-${name}.png`) }) }
const dialog = () => page.getByRole('dialog', { name: 'Check the data of orders' })
const item = (name: string) => dialog().getByRole('listitem', { name, exact: true })
const openChecks = async (): Promise<void> => {
  await page.getByRole('treeitem', { name: /^orders/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Check the data…' }).click()
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-checks-'))
  const { DuckDBInstance } = await import('@duckdb/node-api')
  const db = await DuckDBInstance.create(join(folder, 'shop.duckdb'))
  const connection = await db.connect()
  await connection.run(`CREATE TABLE customers (id INTEGER PRIMARY KEY, email VARCHAR); INSERT INTO customers SELECT i, 'c' || i || '@shop.in' FROM range(1, 11) r(i);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, email VARCHAR, status VARCHAR, total DECIMAL(9,2)); INSERT INTO orders SELECT i, 1 + i % 10, 'o' || i || '@shop.in', CASE WHEN i % 3 = 0 THEN 'new' ELSE 'paid' END, i FROM range(1, 1101) r(i);
    CREATE SCHEMA small;
    CREATE VIEW paid AS SELECT c.email AS customer, o.total * 1.2 AS with_tax FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = 'paid';
    UPDATE orders SET email = NULL WHERE id IN (1050, 1051); UPDATE orders SET customer_id = 99 WHERE id = 1060`)
  connection.closeSync()
  db.closeSync()
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByLabel('Paste a connection URL').fill(`duckdb://${join(folder, 'shop.duckdb')}`)
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByRole('button', { name: 'Save and connect' }).click()
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('suggests checks from the first rows, and finds the rows further on that break them', async () => {
  await openChecks()
  await dialog().getByRole('button', { name: 'Suggest checks' }).click()
  await dialog().getByLabel('status is new or paid').waitFor()
  await shot('ideas')
  await dialog().getByRole('button', { name: /^Add \d+ checks$/ }).click()
  await item('customer_id exists in customers').getByText('1 row breaks it').waitFor()
  await item('email is filled in').getByText('2 rows break it').waitFor()
  await item('status is new or paid').getByText('Passes').waitFor()
  await shot('found')
})
it('takes a rule of one’s own, and says what is wrong with one', async () => {
  await dialog().getByRole('button', { name: 'Add a check' }).click()
  const form = dialog().getByRole('form', { name: 'Check' })
  await form.getByLabel('Column', { exact: true }).selectOption({ label: 'The table' })
  await form.getByLabel('Rule', { exact: true }).selectOption('rule')
  await form.getByLabel('Condition').fill('total > 0; DROP TABLE orders')
  await form.getByRole('button', { name: 'Save check' }).click()
  await form.getByText('Enter one condition').waitFor()
  await form.getByLabel('Condition').fill('totals > 0')
  await form.getByRole('button', { name: 'Save check' }).click()
  await item('totals > 0').getByText(/totals/).nth(1).waitFor()
  await dialog().getByRole('button', { name: 'Change totals > 0' }).click()
  await form.getByLabel('Condition').fill('total > 5')
  await shot('form')
  await form.getByRole('button', { name: 'Save check' }).click()
  await item('total > 5').getByText('5 rows break it').waitFor()
})
it('runs them on a schedule, which follows later changes, and says what is wrong', async () => {
  await dialog().getByRole('button', { name: 'Run on a schedule…' }).click()
  const d = page.getByRole('dialog', { name: 'Run on a schedule' })
  expect(await d.getByLabel('Name').inputValue()).toBe('Checks of orders')
  await d.getByRole('button', { name: 'Save schedule' }).click()
  await dialog().getByRole('button', { name: 'Remove total > 5' }).click()
  await item('total > 5').waitFor({ state: 'detached' })
  await expect.poll(async () => page.evaluate(async () => { const [s] = ((await window.bridge.request('schedules', [])) as { value: { id: string; sql: string }[] }).value; return s!.sql.includes('total > 5') })).toBe(false)
  const last = await page.evaluate(async () => { const [s] = ((await window.bridge.request('schedules', [])) as { value: { id: string }[] }).value; return window.bridge.request('runSchedule', [s!.id]) })
  expect(JSON.stringify(last)).toContain('Not true: email is filled in (2), customer_id exists in customers (1)')
})
it('keeps the checks, and shows the rows that break one', async () => {
  await dialog().getByRole('button', { name: 'Close' }).first().click()
  await openChecks()
  await dialog().getByRole('button', { name: 'Check now' }).click()
  await dialog().getByText(/^2 of \d checks fail$/).waitFor()
  await item('email is filled in').getByRole('button', { name: 'Show the rows' }).click()
  await page.locator('.tab-panel:not([hidden]) .cm-content').getByText('IS NULL').waitFor()
  await page.keyboard.press('ControlOrMeta+Enter')
  await page.locator('.tab-panel:not([hidden])').getByRole('gridcell', { name: '1050', exact: true }).waitFor()
  await shot('rows')
  expect(problems).toEqual([])
})

it('shows where a column of a result comes from, through a view', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  const panel = page.locator('.tab-panel:not([hidden])')
  await panel.locator('.cm-content').fill('SELECT customer, sum(with_tax) AS spent FROM paid GROUP BY customer')
  await page.keyboard.press('ControlOrMeta+Enter')
  await panel.getByRole('columnheader', { name: /^spent/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Where it comes from…' }).click()
  const d = page.getByRole('dialog', { name: 'Where spent comes from' })
  await d.getByText('sum(with_tax)').waitFor()
  await d.getByText('orders.total').waitFor()
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(SHOTS ?? folder, 'lineage-from.png') })
  await d.getByRole('button', { name: 'Close' }).last().click()
})
it('shows what uses a table or one of its columns, and opens it', async () => {
  await page.evaluate(async () => {
    const [profile] = ((await window.bridge.request('listProfiles', [])) as { value: { id: string }[] }).value
    await window.bridge.request('saveQuery', [{ id: 'q1', name: 'Newest orders', sql: 'SELECT id, status FROM orders ORDER BY id DESC', connectionId: profile!.id, database: 'shop' }])
  })
  await page.getByRole('treeitem', { name: /^orders/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Where it is used…' }).click()
  const d = page.getByRole('dialog', { name: 'orders: where it is used' })
  await d.getByRole('button', { name: 'paid' }).waitFor()
  await d.getByRole('button', { name: 'Newest orders' }).waitFor()
  await d.getByText('Checks of orders').waitFor()
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(SHOTS ?? folder, 'lineage-used.png') })
  await d.getByLabel('Column').selectOption('total')
  await expect.poll(() => d.getByRole('button', { name: 'Newest orders' }).count()).toBe(0)
  await d.getByRole('button', { name: 'paid' }).click()
  await page.locator('.tab-panel:not([hidden]) .cm-content').getByText(/VIEW/).first().waitFor()
})
it('copies some rows with what belongs to them, and says first what that will be', async () => {
  await page.getByRole('treeitem', { name: /^orders/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy some rows with what belongs to them…' }).click()
  const d = page.getByRole('dialog', { name: 'Copy a small piece of main' })
  await d.getByLabel('Rows', { exact: true }).fill('5')
  await d.getByLabel('Only rows where (optional)').fill('id < 1055')
  await d.getByRole('button', { name: 'See what will be copied' }).click()
  const plan = d.getByRole('status', { name: 'What will be copied' })
  await plan.getByText('5 rows, found by the name of a column').waitFor()
  expect(await plan.locator('div').count()).toBe(2)
  await d.getByLabel('To: connection').selectOption({ label: 'Shop' })
  await d.getByLabel('To: schema').selectOption('small')
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(SHOTS ?? folder, 'piece.png') })
  await d.getByRole('button', { name: 'Copy this piece' }).click()
  await d.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'New query' }).click()
  const panel = page.locator('.tab-panel:not([hidden])')
  await panel.locator('.cm-content').fill("SELECT count(*) || ' of ' || max(o.id) || ' with ' || count(c.id) || ', ' || count(*) FILTER (o.email LIKE '%@shop.in') AS found FROM small.orders o JOIN small.customers c ON c.id = o.customer_id")
  await page.keyboard.press('ControlOrMeta+Enter')
  await panel.getByRole('gridcell', { name: '5 of 1054 with 5, 0' }).waitFor()
  expect(problems).toEqual([])
})
