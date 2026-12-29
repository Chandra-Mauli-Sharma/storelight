import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `duckdb-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const write = async (sql: string): Promise<void> => {
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await editor.fill(sql)
}
const run = () => panel().getByRole('button', { name: 'Run', exact: true }).click()
const saveTo = (path: string) => app.evaluate(({ dialog: d }, filePath) => { d.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath })) as never }, path)

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-duckdb-'))
  await copyFile(join(import.meta.dirname, '../../npm/check.duckdb'), join(folder, 'shop.duckdb'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('opens a DuckDB file and edits a row', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByLabel('Paste a connection URL').fill(`duckdb://${join(folder, 'shop.duckdb')}`)
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByText(/^Filled in the DuckDB file/).waitFor()
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/The file opens with DuckDB 2/).waitFor()
  await shot('form')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^pets/ }).click()
  await panel().getByRole('gridcell', { name: 'Rex' }).dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText('Milo')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: /^Review/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Save/ }).click()
  await panel().getByRole('gridcell', { name: 'Milo' }).waitFor()
  await shot('table')
})

it('runs queries, shows a plan and stops', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await write("CREATE TABLE sales AS SELECT i AS id, ['Pune', 'Lagos', 'Taipei'][i % 3 + 1] AS city, (i % 90)::DECIMAL(9,2) AS total, [i, i + 1] AS pair FROM range(300000) r(i)")
  await run()
  await page.getByRole('treeitem', { name: /^sales/ }).waitFor()
  await write('FROM sales SELECT city, count(*) AS orders, sum(total) AS total GROUP BY ALL ORDER BY city')
  await run()
  await panel().getByRole('gridcell', { name: 'Taipei' }).first().waitFor()
  await shot('query')
  await panel().getByRole('button', { name: 'Explain', exact: true }).click()
  await panel().getByText(/on sales/i).first().waitFor()
  await shot('plan')
  await write('SELECT citty FROM sales')
  await run()
  await panel().getByText(/"citty"/).first().waitFor()
  await shot('error')
  await write('SELECT count(*) FROM range(100000000000) a, range(1000) b')
  await run()
  await panel().getByText(/^Running/).waitFor()
  await panel().getByRole('button', { name: 'Stop' }).click()
  await panel().getByText('Cancelled.').waitFor()
})

it('creates and changes a table', async () => {
  await page.getByRole('treeitem', { name: 'main', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'New table…' }).click()
  const d = dialog('New table in main')
  await d.getByLabel('Table name').fill('reviews')
  await d.getByLabel('Name of column 2').fill('stars')
  await d.getByLabel('Type of column 2').fill('integer')
  await d.getByRole('button', { name: 'Add index' }).click()
  await d.getByLabel('Add a column to index 1').selectOption('stars')
  await shot('designer')
  await d.getByRole('button', { name: 'Create table' }).click()
  await page.getByRole('treeitem', { name: /^reviews/ }).waitFor()
  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByRole('button', { name: 'Change structure' }).click()
  const change = dialog('Change reviews')
  await change.getByLabel('Name of column 2').fill('rating')
  await change.getByLabel('Default of column 2').fill('5')
  await shot('change')
  await change.getByRole('button', { name: 'Save changes' }).click()
  await panel().getByRole('cell', { name: 'rating', exact: true }).first().waitFor()
  await shot('structure')
})

it('creates a new file, and backs one up', async () => {
  const made = join(folder, 'new.duckdb')
  await saveTo(made)
  await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'DuckDB', exact: true }).click()
  await d.getByRole('button', { name: 'Create new' }).click()
  await expect.poll(() => d.getByLabel('Database file').inputValue()).toBe(made)
  await d.getByRole('button', { name: 'Cancel' }).click()
  expect((await stat(made)).size).toBeGreaterThan(0)
  const copy = join(folder, 'copy.duckdb')
  await saveTo(copy)
  await page.getByRole('treeitem', { name: 'shop', exact: true }).click({ button: 'right' })
  await shot('menu')
  await page.getByRole('menuitem', { name: 'Back up…' }).click()
  await shot('backup')
  await page.getByRole('dialog').getByRole('button', { name: 'Choose where to save' }).click()
  await page.getByText('Backed up to copy.duckdb').waitFor()
  expect((await stat(copy)).size).toBeGreaterThan(0)
  expect(problems).toEqual([])
})
