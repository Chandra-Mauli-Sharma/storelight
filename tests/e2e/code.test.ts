import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: join(SHOTS, `code-${name}.png`) }) } }

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-code-'))
  const file = join(folder, 'shop.sqlite')
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers (id), total REAL);`)
  db.close()
  await mkdir(join(folder, 'data'))
  await writeFile(join(folder, 'data/connections.json'), JSON.stringify([{ profile: { id: 'c1', name: 'Shop', engine: 'sqlite', file, host: '', port: 1, user: '', database: '', environment: 'development', readOnly: false, tls: { mode: 'disable' }, ssh: { enabled: false, port: 22, auth: 'key' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0 }, secrets: {} }]))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  await page.getByRole('treeitem', { name: 'Shop', exact: true }).click()
})
afterAll(async () => {
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('shows a table as a TypeScript type, and as other code', async () => {
  await page.getByRole('treeitem', { name: /^orders/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy as code…' }).click()
  const d = page.getByRole('dialog', { name: 'orders as code' })
  await d.getByText('export interface Order').waitFor()
  await d.getByLabel('camelCase').check()
  await d.getByText('customerId: number').waitFor()
  await shot('typescript')
  await d.getByRole('tab', { name: 'Prisma' }).click()
  await d.getByText('@map("customer_id")').waitFor()
  await d.getByRole('tab', { name: 'Drizzle' }).click()
  await d.getByText("sqliteTable('orders'").waitFor()
  await app.evaluate(({ dialog: x }, path) => { x.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: path })) as never }, join(folder, 'schema.ts'))
  await d.getByRole('button', { name: 'Save as a file' }).click()
  await page.getByText('Saved', { exact: true }).waitFor()
  expect(await readFile(join(folder, 'schema.ts'), 'utf8')).toContain("import { integer, real, sqliteTable } from 'drizzle-orm/sqlite-core'")
  await d.getByRole('button', { name: 'Close' }).last().click()
  // The choice is still there the next time.
  await page.getByRole('treeitem', { name: /^customers/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy as code…' }).click()
  const next = page.getByRole('dialog', { name: 'customers as code' })
  await next.getByText("sqliteTable('customers'").waitFor()
  await next.getByRole('button', { name: 'Close' }).last().click()
})

it('gives a diagram as DBML', async () => {
  await page.getByRole('treeitem', { name: 'Shop', exact: true }).click({ button: 'right' })
  await shot('menu')
  await page.keyboard.press('Escape')
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.webContents.send('menu', 'go-to') })
  await page.getByRole('dialog', { name: 'Search' }).getByRole('combobox').or(page.getByRole('dialog', { name: 'Search' }).locator('input')).first().fill('diagram')
  await shot('search')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'As code…' }).click()
  const d = page.getByRole('dialog', { name: /as code$/ })
  await d.getByText('Ref: "orders"."customer_id" > "customers"."id"').waitFor()
  await shot('dbml')
  await d.getByRole('button', { name: 'Copy', exact: true }).click()
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain('Table "orders" {')
  expect(problems).toEqual([])
})
