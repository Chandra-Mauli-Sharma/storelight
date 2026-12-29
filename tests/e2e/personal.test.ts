import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `personal-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const cell = (row: number, col: number) => panel().locator('.grid-row').nth(row).getByRole('gridcell').nth(col)
const text = () => app.evaluate(({ clipboard }) => clipboard.readText())
const run = async (sql: string): Promise<void> => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').fill(sql)
  await page.keyboard.press('ControlOrMeta+Enter')
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-personal-'))
  const { DuckDBInstance } = await import('@duckdb/node-api')
  const db = await DuckDBInstance.create(join(folder, 'shop.duckdb'))
  const connection = await db.connect()
  await connection.run(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR, email VARCHAR UNIQUE, phone VARCHAR, dob DATE, city VARCHAR, salary INTEGER, extra JSON); INSERT INTO customers VALUES (1, 'Asha Rao', 'asha@shop.in', '+91 98765 43210', '1990-02-03', 'Pune', 900, '{"phone":"12345678","tier":"gold"}'), (2, 'Ben Okafor', 'ben@shop.in', '+234 801 234 5678', '1985-11-20', 'Lagos', 700, NULL), (3, NULL, NULL, NULL, NULL, 'Oslo', 800, '{"tier":"new"}')`)
  connection.closeSync()
  db.closeSync()
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  await app.evaluate(({ dialog: d }, file) => { d.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [file] })) as never }, join(folder, 'shop.duckdb'))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})


const toggle = async (): Promise<void> => {
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByLabel('Search tables and actions').fill('personal data')
  await page.keyboard.press('Enter')
}

it('covers personal data in a table, and lets nobody edit what is covered', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByLabel('Paste a connection URL').fill(`duckdb://${join(folder, 'shop.duckdb')}`)
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^customers/ }).click()
  await cell(0, 0).waitFor()
  expect(await cell(0, 2).textContent()).toBe('asha@shop.in')
  await toggle()
  await page.getByRole('button', { name: 'Personal data hidden' }).waitFor()
  await expect.poll(() => panel().locator('.grid-row').first().getByRole('gridcell').allTextContents()).toEqual(['1', 'A••• R•••', 'a•••@s•••', '•••••• 10', '1990-••-••', 'Pune', '900', '{"phone":"•••••• 78","tier":"gold"}'])
  expect(await cell(2, 1).textContent()).toBe('NULL')
  await shot('table')
  await cell(0, 2).dblclick()
  expect(await panel().locator('.grid-input').count()).toBe(0)
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(text).toBe('a•••@s•••')
  await cell(0, 5).dblclick()
  await page.keyboard.type('Delhi')
  await page.keyboard.press('Enter')
  await panel().getByText('1 unsaved').waitFor()
  await panel().getByRole('button', { name: 'Discard' }).click()
})

it('remembers a column that is marked by hand', async () => {
  await panel().getByRole('columnheader', { name: 'salary' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Personal data, hide it' }).click()
  await expect.poll(() => cell(0, 6).textContent()).toBe('••••••')
  await panel().getByRole('columnheader', { name: 'phone' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Not personal data, show it' }).click()
  await expect.poll(() => cell(0, 3).textContent()).toBe('+91 98765 43210')
})

it('covers a query and its chart, and writes made-up values to a file', async () => {
  await run('SELECT email AS contact, city, id FROM customers ORDER BY id')
  await expect.poll(() => cell(0, 0).textContent()).toBe('a•••@s•••')
  await panel().getByRole('button', { name: 'Chart' }).click()
  await panel().locator('.chart').first().waitFor()
  await shot('chart')
  expect(await panel().locator('.chart').first().textContent()).not.toContain('asha')
  await panel().getByRole('button', { name: 'Chart' }).click()
  const file = join(folder, 'out.csv')
  await app.evaluate(({ dialog: d }, filePath) => { d.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath })) as never }, file)
  await panel().getByRole('button', { name: 'Export' }).click()
  expect(await panel().getByLabel('Replace personal data').isChecked()).toBe(true)
  await shot('export')
  await panel().getByRole('menuitem', { name: 'CSV' }).click()
  await page.getByText(/^Saved 3 rows/).waitFor()
  const query = await readFile(file, 'utf8')
  expect(query).toMatch(/^\ufeff?contact,city,id\r?\n[a-z]{4}\.[a-z\d]+@example\.com,Pune,1/)
  await page.getByRole('tab', { name: /^customers/ }).click()
  await panel().getByRole('button', { name: 'Export' }).click()
  await panel().getByRole('menuitem', { name: 'CSV' }).click()
  await expect.poll(async () => (await readFile(file, 'utf8')).split(/\r?\n/).length).toBeGreaterThanOrEqual(4)
  await expect.poll(async () => (await readFile(file, 'utf8')).includes('dob')).toBe(true)
  const table = await readFile(file, 'utf8')
  // The same person has the same made-up address in both files.
  expect(table).toContain(/[a-z]{4}\.[a-z\d]+@example\.com/.exec(query)![0])
  for (const real of ['asha', 'Rao', '900']) expect(table).not.toContain(real)
})

it('shows everything again', async () => {
  await page.getByRole('button', { name: 'Personal data hidden' }).click()
  await expect.poll(() => cell(0, 2).textContent()).toBe('asha@shop.in')
  await panel().getByRole('button', { name: 'View', exact: true }).click()
  await page.getByText('Hide personal data', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  expect(problems).toEqual([])
})
