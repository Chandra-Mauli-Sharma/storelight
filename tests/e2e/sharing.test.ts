import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
let shared: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `sharing-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const open = (name: string) => page.getByRole('button', { name, exact: true }).first().click()

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-sharing-'))
  shared = await mkdtemp(join(tmpdir(), 'team-'))
  const file = join(folder, 'shop.db')
  const lite = new DatabaseSync(file)
  lite.exec('CREATE TABLE sales (id INTEGER PRIMARY KEY, total int); INSERT INTO sales VALUES (1, 5), (2, 7)')
  lite.close()
  const put = (name: string, value: unknown): Promise<void> => writeFile(join(folder, name), JSON.stringify(value))
  await put('connections.json', [{ secrets: {}, profile: {
    id: 'lite', name: 'Shop', engine: 'sqlite', host: '', port: 1, user: '', database: '', file, environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
  } }])
  await put('queries.json', [{ id: 'q', name: 'Best sales', sql: 'SELECT max(total) FROM sales', connectionId: 'lite', database: 'main' }])
  await put('notebooks.json', [{ id: 'n', name: 'Month end', connectionId: 'lite', database: 'main', cells: [{ id: 'c', kind: 'query', text: 'SELECT count(*) FROM sales' }] }])
  await put('dashboards.json', [{ id: 'd', name: 'Today', every: null, cards: [{ id: 'k', title: 'All sales', connectionId: 'lite', database: 'main', sql: 'SELECT sum(total) FROM sales', show: 'number', width: 'half' }] }])
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(10_000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  await app.evaluate(({ dialog: d }, path) => { d.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] }) }, shared)
}, 40_000)
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await Promise.all([folder, shared].map((f) => rm(f, { recursive: true, force: true })))
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('shares queries, notebooks and dashboards as files in a folder', async () => {
  await open('Saved queries')
  const d = dialog('Saved queries')
  await d.getByRole('button', { name: 'Share Best sales' }).click()
  await shot('ask')
  await dialog('Share Best sales').getByRole('button', { name: 'Choose a folder' }).click()
  await expect.poll(() => d.getByRole('button', { name: 'Share Best sales' }).getAttribute('aria-pressed')).toBe('true')
  await d.getByText('Shared folder: team-').waitFor()
  await shot('queries')
  expect(await readFile(join(shared, 'queries', 'Best sales.sql'), 'utf8')).toBe('-- storelight: {"id":"q","name":"Best sales","connection":"Shop","engine":"sqlite","database":"main"}\nSELECT max(total) FROM sales\n')
  expect(JSON.parse(await readFile(join(folder, 'queries.json'), 'utf8'))).toEqual([])
  // Someone adds a query for a connection that is not here.
  await writeFile(join(shared, 'queries', 'Theirs.sql'), '-- storelight: {"id":"t","name":"Theirs","connection":"Billing"}\nSELECT 1\n')
  await page.keyboard.press('Escape')
  await open('Saved queries')
  await d.getByRole('heading', { name: 'Billing (not on this computer)' }).waitFor()
  await page.keyboard.press('Escape')
  for (const [list, name] of [['Notebooks', 'Month end'], ['Dashboards', 'Today']] as const) {
    await open(list)
    await dialog(list).getByRole('button', { name: `Share ${name}` }).click()
    await expect.poll(() => dialog(list).getByRole('button', { name: `Share ${name}` }).getAttribute('aria-pressed')).toBe('true')
    await shot(list.toLowerCase())
    await page.keyboard.press('Escape')
  }
  expect((await readdir(shared)).sort()).toEqual(['dashboards', 'notebooks', 'queries'])
})

it('asks before it replaces a newer query', async () => {
  await open('Saved queries')
  await dialog('Saved queries').getByRole('button', { name: /^Best sales/ }).click()
  const path = join(shared, 'queries', 'Best sales.sql')
  await writeFile(path, (await readFile(path, 'utf8')).replace('max', 'min'))
  await panel().locator('.cm-content').fill('SELECT avg(total) FROM sales')
  const save = async (): Promise<void> => {
    await panel().getByRole('button', { name: 'Save query' }).click()
    await dialog('Save this query').getByRole('button', { name: 'Save', exact: true }).click()
  }
  await save()
  await shot('newer')
  await dialog('Replace the newer Best sales?').getByRole('button', { name: 'Cancel' }).click()
  expect(await readFile(path, 'utf8')).toContain('min(total)')
  await save()
  await dialog('Replace the newer Best sales?').getByRole('button', { name: 'Replace' }).click()
  await expect.poll(() => readFile(path, 'utf8')).toContain('avg(total)')
  // The next save starts from this one, so there is nothing to ask.
  await page.getByText('Saved', { exact: true }).first().waitFor()
  await panel().locator('.cm-content').fill('SELECT avg(id) FROM sales')
  await save()
  await expect.poll(() => readFile(path, 'utf8')).toContain('avg(id)')
})

it('keeps both notebooks when two people change one', async () => {
  await open('Notebooks')
  await dialog('Notebooks').getByRole('button', { name: /^Month end/ }).click()
  const cell = panel().locator('.cm-content').first()
  const path = join(shared, 'notebooks', 'Month end.md')
  await cell.fill('SELECT 10')
  await expect.poll(() => readFile(path, 'utf8')).toContain('SELECT 10')
  await cell.fill('SELECT 11')
  await expect.poll(() => readFile(path, 'utf8')).toContain('SELECT 11')
  await writeFile(path, (await readFile(path, 'utf8')).replace('SELECT 11', 'SELECT 99'))
  await cell.fill('SELECT 12')
  await page.getByRole('tab', { name: /^Month end \(my copy\)/ }).waitFor()
  await shot('copy')
  expect(await readFile(path, 'utf8')).toContain('SELECT 99')
  await expect.poll(() => readFile(join(folder, 'notebooks.json'), 'utf8')).toContain('SELECT 12')
  await cell.fill('SELECT 13')
  await expect.poll(() => readFile(join(folder, 'notebooks.json'), 'utf8')).toContain('SELECT 13')
  expect(await readFile(path, 'utf8')).toContain('SELECT 99')
})

it('names the connection that a dashboard still needs, and stops sharing', async () => {
  const path = join(shared, 'dashboards', 'Today.json')
  await writeFile(path, (await readFile(path, 'utf8')).replace('"Shop"', '"Billing"'))
  await open('Dashboards')
  await dialog('Dashboards').getByRole('button', { name: /^Today/ }).click()
  await panel().getByText('Add a connection named “Billing”').waitFor()
  await shot('missing')
  await open('Dashboards')
  await dialog('Dashboards').getByRole('button', { name: 'Share Today' }).click()
  await dialog('Stop sharing Today?').getByRole('button', { name: 'Stop sharing' }).click()
  await expect.poll(() => readdir(join(shared, 'dashboards'))).toEqual([])
  await dialog('Dashboards').getByRole('button', { name: 'Stop', exact: true }).click()
  await dialog('Stop using the shared folder?').getByRole('button', { name: 'Stop' }).click()
  await dialog('Dashboards').getByText('Kept only on this computer').waitFor()
  await page.keyboard.press('Escape')
  await open('Notebooks')
  await dialog('Notebooks').getByRole('button', { name: /^Month end \(my copy\)/ }).waitFor()
  expect(await dialog('Notebooks').getByRole('button', { name: /^Share Month end/ }).count()).toBe(1)
  expect(await readdir(join(shared, 'notebooks'))).toEqual(['Month end.md'])
  await vi.waitFor(() => expect(problems).toEqual([]))
})
