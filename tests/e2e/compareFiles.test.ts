import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `compare-files-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const seed = (file: string, sql: string): void => { const db = new DatabaseSync(join(folder, file)); db.exec(sql); db.close() }
const menu = async (connection: string, item: string) => {
  await page.getByRole('treeitem', { name: connection }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: item }).click()
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-compare-'))
  await mkdir(join(folder, 'data'))
  seed('new.sqlite', "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, seen TEXT); CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT UNIQUE); CREATE VIEW unseen AS SELECT * FROM notes WHERE seen IS NULL")
  seed('old.sqlite', "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'kept'); CREATE TABLE unused (id INT)")
  const file = (id: string, name: string, path: string) => ({ profile: {
    id, name, engine: 'sqlite', host: '', port: 1, user: '', database: '', file: join(folder, path), environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
    ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
  }, secrets: {} })
  for (const [name, sql] of [['new.duckdb', 'CREATE TABLE sales (id INTEGER, total BIGINT); CREATE VIEW big AS SELECT * FROM sales WHERE total > 10'], ['old.duckdb', 'CREATE TABLE sales (id INTEGER); INSERT INTO sales VALUES (7)']] as const) {
    const made = await DuckDBInstance.create(join(folder, name))
    const c = await made.connect()
    await c.run(sql)
    c.closeSync()
    made.closeSync()
  }
  const duck = (...args: Parameters<typeof file>) => { const f = file(...args); return { ...f, profile: { ...f.profile, engine: 'duckdb' } } }
  await writeFile(join(folder, 'data/connections.json'), JSON.stringify([duck('dn', 'New ducks', 'new.duckdb'), duck('do', 'Old ducks', 'old.duckdb'), file('new', 'Newer app', 'new.sqlite'), file('old', 'Older app', 'old.sqlite')]))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data') } })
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

it('compares two files and makes one like the other', async () => {
  await page.getByRole('treeitem', { name: /^Newer app/ }).dblclick()
  await menu('Newer app', 'Compare with…')
  await page.getByRole('tab', { name: /^Compare Newer app/ }).waitFor()
  await panel().getByText('Choose two files.').waitFor()
  await panel().getByLabel('Make this: connection').selectOption('Older app')
  await panel().getByRole('button', { name: 'Compare', exact: true }).click()
  await panel().getByText('4 differences, 0 tables the same').waitFor()
  await panel().getByText('Column seen is missing').waitFor()
  await shot('found')
  await panel().getByRole('button', { name: 'Write SQL for Older app, 3 chosen' }).click()
  await page.getByRole('tab', { name: /^Update Older app/ }).waitFor()
  await shot('script')
  await panel().getByRole('button', { name: 'Run all' }).click()
  const really = page.getByRole('dialog').getByRole('button', { name: /^Run/ })
  await Promise.race([really.click().catch(() => {}), panel().getByText(/foreign_key_check/).last().waitFor()])
  await shot('ran')
  await expect.poll(() => { const db = new DatabaseSync(join(folder, 'old.sqlite')); try { return db.prepare("SELECT group_concat(name, ' ') AS names, (SELECT body FROM notes) AS body FROM (SELECT name FROM sqlite_schema WHERE type <> 'index' ORDER BY name)").get() } finally { db.close() } }).toEqual({ names: 'notes tags unseen unused', body: 'kept' })
})

it('keeps the structure of a file, and shows later what changed', async () => {
  await page.getByRole('treeitem', { name: 'main', exact: true }).last().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Keep this structure…' }).click()
  await shot('keep')
  await page.getByRole('dialog').getByRole('button', { name: 'Keep' }).click()
  await page.getByText('Kept the structure', { exact: true }).waitFor()
  seed('old.sqlite', 'ALTER TABLE tags ADD COLUMN colour TEXT; DROP TABLE unused')
  await page.getByRole('treeitem', { name: 'main', exact: true }).last().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'See what changed…' }).click()
  await panel().getByText('2 changes, 1 table the same').waitFor()
  await panel().getByText('Column colour is new').waitFor()
  await shot('changed')
  const file = join(folder, 'changes.sql')
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath }) }, file)
  await panel().getByRole('button', { name: /^Save as a migration/ }).click()
  await expect.poll(() => readFile(file, 'utf8').catch(() => '')).toContain('ADD COLUMN "colour" TEXT')
})

it('compares two DuckDB files', async () => {
  await page.getByRole('treeitem', { name: /^New ducks/ }).dblclick()
  await page.getByRole('treeitem', { name: /sales/ }).first().waitFor()
  await page.getByRole('treeitem', { name: 'main', exact: true }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Compare with…' }).click()
  await panel().getByText('Choose two files.').waitFor()
  await panel().getByLabel('Make this: connection').selectOption('Old ducks')
  await panel().getByRole('button', { name: 'Compare', exact: true }).click()
  await panel().getByText('2 differences, 0 tables the same').waitFor()
  await shot('ducks')
  await panel().getByRole('button', { name: 'Write SQL for Old ducks, 2 chosen' }).click()
  await page.getByRole('tab', { name: /^Update Old ducks/ }).waitFor()
  await panel().getByRole('button', { name: 'Run all' }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Run/ }).click({ timeout: 2000 }).catch(() => {})
  await page.getByRole('tab', { name: /^Compare New ducks/ }).click()
  await panel().getByRole('button', { name: 'Compare', exact: true }).click()
  await panel().getByText('They are the same.').waitFor()
  expect(problems).toEqual([])
})
