import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `migrations-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-migrations-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1' } })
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

const row = (name: string) => panel().getByRole('listitem', { name, exact: true })

it('runs the files of a folder and remembers them', async () => {
  const files = join(folder, 'migrations')
  await mkdir(files)
  await writeFile(join(files, '001_customers.sql'), 'CREATE TABLE customers (id integer PRIMARY KEY, name text NOT NULL);\n')
  await writeFile(join(files, '002_add_city.sql'), 'ALTER TABLE customers ADD city text;\n-- migrate:down\nALTER TABLE customers DROP COLUMN city;\n')
  await writeFile(join(files, '003_tidy.sql'), 'DROP TABLE nothing_here;\n')
  await writeFile(join(folder, 'shop.sqlite'), '')
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'SQLite' }).click()
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByLabel('Database file').fill(join(folder, 'shop.sqlite'))
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await d.waitFor({ state: 'hidden' })
  await page.getByRole('treeitem', { name: /^main/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Migrations…' }).click()
  await app.evaluate(({ dialog: box }, path) => { box.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] }) }, files)
  await panel().getByRole('button', { name: 'Choose the folder…' }).waitFor()
  await shot('empty')
  await panel().getByRole('button', { name: 'Choose the folder…' }).click()
  await panel().getByText('3 files waiting', { exact: true }).waitFor()
  await row('002_add_city.sql').getByRole('button', { name: 'add city' }).click()
  await shot('waiting')
  await row('002_add_city.sql').getByRole('button', { name: 'Run up to here…' }).click()
  const sure = dialog('Run 2 files?')
  await sure.getByText('CREATE TABLE customers').first().waitFor()
  await sure.getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByText('1 file waiting', { exact: true }).waitFor()
  await row('001_customers.sql').getByText('Done', { exact: true }).waitFor()
  await page.getByRole('treeitem', { name: /^customers/ }).waitFor()
})

it('shows what stands out, and where a file stopped', async () => {
  await row('003_tidy.sql').getByText('1 to look at').waitFor()
  await panel().getByRole('button', { name: 'Run 1 file…' }).click()
  const sure = dialog('Run 003_tidy.sql?')
  await sure.getByText('Drops the table nothing_here').waitFor()
  await page.waitForTimeout(300)
  await shot('sure')
  await sure.getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByText(/003_tidy\.sql stopped at statement 1 of 1/).waitFor()
  await panel().getByText(/Nothing of it was saved/).waitFor()
  await shot('stopped')
  await row('003_tidy.sql').getByText('Waiting', { exact: true }).waitFor()
})

it('takes one back, counts one as done and writes a new one', async () => {
  await row('002_add_city.sql').getByRole('button', { name: 'Take back…' }).click()
  await dialog(/^Take back/).getByRole('button', { name: 'Take back', exact: true }).click()
  await row('002_add_city.sql').getByText('Waiting', { exact: true }).waitFor()
  await row('003_tidy.sql').getByRole('button', { name: 'tidy' }).click()
  await row('003_tidy.sql').getByRole('button', { name: 'Count as done…' }).click()
  await dialog(/^Count/).getByRole('button', { name: 'Count as done', exact: true }).click()
  await row('003_tidy.sql').getByText('Done', { exact: true }).waitFor()
  await row('002_add_city.sql').getByText('Added after later ones ran').waitFor()
  await panel().getByRole('button', { name: 'New migration…' }).click()
  const d = dialog('New migration')
  await d.getByLabel('What it does').fill('Add a phone number')
  await d.getByLabel('SQL', { exact: true }).fill('ALTER TABLE customers ADD phone text;')
  await shot('new')
  await d.getByRole('button', { name: 'Write the file' }).click()
  await row('004_add_a_phone_number.sql').waitFor()
  expect(await readdir(join(folder, 'migrations'))).toContain('004_add_a_phone_number.sql')
  await panel().getByRole('button', { name: 'Run 2 files…' }).click()
  await dialog('Run 2 files?').getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByText('This database is up to date').waitFor()
  await shot('done')
  expect(problems).toEqual([])
})
