import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `bring-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const button = (name: string | RegExp) => panel().getByRole('button', { name, exact: typeof name === 'string' })
const cells = async (): Promise<string[]> => (await panel().locator('.grid-row').all()).reduce(async (all, row) => [...(await all), (await row.getByRole('gridcell').allInnerTexts()).join('|')], Promise.resolve([] as string[]))
const run = async (sql: string): Promise<void> => {
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await editor.fill(sql)
  await button('Run').click()
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-bring-'))
  await copyFile(join(import.meta.dirname, '../../npm/check.duckdb'), join(folder, 'shop.duckdb'))
  const beaver = join(folder, 'home/.local/share/DBeaverData/workspace6/General/.dbeaver')
  await mkdir(beaver, { recursive: true })
  await writeFile(join(beaver, 'data-sources.json'), JSON.stringify({
    folders: {},
    connections: {
      a: { provider: 'mysql', driver: 'mysql8', name: 'Orders', configuration: { host: 'db.internal', port: '3307', database: 'shop', type: 'prod' } },
      b: { provider: 'duckdb', driver: 'duckdb_jdbc', name: 'Shop', configuration: { database: join(folder, 'shop.duckdb'), url: `jdbc:duckdb:${join(folder, 'shop.duckdb')}`, type: 'dev' } },
      c: { provider: 'generic', driver: 'apache_hive2', name: 'Hive', configuration: { host: 'h', url: 'jdbc:hive2://h' } },
    },
  }))
  await mkdir(join(beaver, '../Scripts/Monthly'), { recursive: true })
  await writeFile(join(beaver, '../Scripts/Monthly/Pets by kind.sql'), 'SELECT kind, count(*) FROM pets GROUP BY kind')
  await writeFile(join(folder, 'pg_service.conf'), '[reports]\nhost=pg.internal\nport=5433\ndbname=reports\nuser=asha\npassword=not-taken\n')
  app = await _electron.launch({
    args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])],
    env: { ...(process.env as Record<string, string>), HOME: join(folder, 'home'), XAUTHORITY: process.env['XAUTHORITY'] ?? join(homedir(), '.Xauthority'), XDG_DATA_HOME: '', XDG_CONFIG_HOME: '', PGSERVICEFILE: '', DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' },
  })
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

// The usual places are other ones on Mac and Windows.
it.runIf(process.platform === 'linux')('brings connections over from other programs', async () => {
  await shot('start')
  await page.getByRole('main').getByRole('button', { name: /^Bring over connections/ }).click()
  const d = page.getByRole('dialog', { name: 'Bring over connections' })
  await d.getByText('DBeaver').waitFor()
  await d.getByText(/Left out.*Hive/).waitFor()
  await d.getByLabel('User for Orders').fill('ravi')
  await app.evaluate(({ dialog: o }, path) => { o.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [path] })) as never }, join(folder, 'pg_service.conf'))
  await d.getByRole('button', { name: 'Choose a file' }).click()
  await d.getByText('asha@pg.internal:5433/reports').waitFor()
  await shot('dialog')
  // The scripts of DBeaver come along as saved queries.
  await d.getByText('1 script, as saved queries').waitFor()
  await d.getByText('Monthly / Pets by kind').waitFor()
  await d.getByRole('button', { name: 'Add 3 connections and 1 query' }).click()
  await d.waitFor({ state: 'detached' })
  await page.getByText('Added 3 connections and 1 saved query. Passwords are asked for when you connect.').waitFor()
  for (const name of ['Orders', 'Shop', 'reports']) await page.getByRole('treeitem', { name: new RegExp(`^${name}`) }).waitFor()
  const saved = await readFile(join(folder, 'data/connections.json'), 'utf8')
  expect(saved).toContain('ravi')
  expect(saved).not.toContain('not-taken')
  await page.getByRole('treeitem', { name: /^Shop/ }).click()
  await page.getByRole('treeitem', { name: /^pets/ }).waitFor()
  expect(await readFile(join(folder, 'data/queries.json'), 'utf8')).toContain('DBeaver / Monthly / Pets by kind')
})

it.runIf(process.platform === 'linux')('makes a pivot table of a result', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await run(`SELECT * FROM (VALUES (1, 'Pune', 'paid', DATE '2026-01-05', 0.10), (2, 'Pune', 'new', DATE '2026-02-05', 0.20), (3, 'Lagos', 'paid', DATE '2026-02-07', 5.00), (4, 'Pune', 'paid', DATE '2026-02-09', 0.20)) t(id, city, status, placed, total)`)
  await button('Pivot').click()
  await expect.poll(cells).toEqual(['Lagos|NULL|5.00|5.00', 'Pune|0.20|0.30|0.50', 'Total|0.20|5.30|5.50'])
  await shot('pivot')
  await panel().getByLabel('Columns').selectOption({ label: 'placed' })
  await panel().getByLabel('Show').selectOption({ label: 'Number of rows' })
  await expect.poll(cells).toEqual(['Lagos|NULL|1|1', 'Pune|1|2|3', 'Total|1|3|4'])
  const path = join(folder, 'pivot.xlsx')
  await app.evaluate(({ dialog: d }, filePath) => { d.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath })) as never }, path)
  await button('Save as Excel').click()
  await expect.poll(() => readFile(path).then((b) => b.length, () => 0)).toBeGreaterThan(500)
  await button('Pivot').click()
  await panel().getByRole('button', { name: 'Value' }).waitFor()
  await run("SELECT 'k' || (i % 3) AS k, i AS n FROM range(2500) r(i)")
  await button('Pivot').click()
  await panel().getByText('Made from the 1,000 rows shown.').waitFor()
  await button('Read up to 100,000 rows').click()
  await expect.poll(async () => (await cells()).at(-1)).toBe('Total|3123750')
  await button('Pivot').click()
})

it.runIf(process.platform === 'linux')('puts back what a statement changed', async () => {
  const count = async (): Promise<string[]> => { await run('SELECT count(*), min(name) FROM pets'); await panel().getByRole('gridcell').first().waitFor(); return cells() }
  const before = await count()
  await run("DELETE FROM pets WHERE name <> 'Nobody'")
  const back = page.getByRole('dialog', { name: 'Undo this change to pets?' })
  await button('Undo this change').click()
  await back.getByText(/INSERT INTO/).waitFor()
  await shot('undo')
  await back.getByRole('button', { name: 'Undo the change' }).click()
  await panel().getByText('Put back', { exact: true }).waitFor()
  await shot('undone')
  expect(await count()).toEqual(before)
  // With RETURNING there are rows to look at as well.
  await run("UPDATE pets SET name = 'Zed' WHERE name <> 'Nobody' RETURNING name")
  await button('Undo this change').click()
  await back.getByRole('button', { name: 'Undo the change' }).click()
  await panel().getByText('Put back', { exact: true }).waitFor()
  expect(await count()).toEqual(before)
})

it.runIf(process.platform === 'linux')('marks what is different from an earlier run', async () => {
  await run(`SELECT * FROM (VALUES (1, 'Pune', 0.1), (3, 'Lagos', 5), (9, 'Oslo', 2)) t(id, city, total)`)
  await panel().getByRole('gridcell', { name: 'Oslo' }).waitFor()
  await run(`SELECT * FROM (VALUES (1, 'Pune', 0.1), (3, 'Lagos', 7.5), (4, 'Quito', 1)) t(id, city, total)`)
  await panel().getByRole('gridcell', { name: 'Quito' }).waitFor()
  await button('Compare').click()
  await shot('compare-menu')
  await page.getByRole('menuitemradio').first().click()
  await panel().getByText('1 different, 1 new, 1 gone, 1 the same').waitFor()
  await expect.poll(cells).toEqual(['3|Lagos|5.0 → 7.5', '4|Quito|1.0', '9|Oslo|2.0'])
  await shot('compare')
  await panel().getByLabel('Also show rows that are the same').check()
  await expect.poll(async () => (await cells()).length).toBe(4)
  await button('Stop comparing').click()
  await panel().getByRole('gridcell', { name: 'Quito' }).waitFor()
  expect(problems).toEqual([])
})
