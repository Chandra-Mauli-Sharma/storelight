import { mkdtemp, rm } from 'node:fs/promises'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `trino-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-trino-'))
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

const write = async (sql: string): Promise<void> => {
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await editor.fill(sql)
}
const run = () => panel().getByRole('button', { name: 'Run', exact: true }).click()

it('connects without a password and shows a table', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'Trino' }).click()
  expect(await d.getByLabel('Port', { exact: true }).inputValue()).toBe('8080')
  await d.getByLabel('Name', { exact: true }).fill('Lake')
  await d.getByLabel('Port', { exact: true }).fill('18081')
  await d.getByLabel('Catalog', { exact: true }).fill('tpch')
  await d.getByLabel('Schema', { exact: true }).fill('tiny')
  await shot('form')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to Trino/).waitFor()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^nation/ }).click()
  await panel().getByRole('gridcell', { name: 'ALGERIA', exact: true }).waitFor()
  await shot('table')
})

it('runs a query over two catalogs and shows how it would run', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await write('SELECT n.name, count(*) AS customers FROM customer c JOIN nation n ON n.nationkey = c.nationkey GROUP BY n.name ORDER BY customers DESC')
  await run()
  await panel().getByRole('gridcell', { name: 'INDONESIA', exact: true }).waitFor()
  await shot('query')
  await panel().getByRole('button', { name: 'Explain', exact: true }).click()
  await panel().getByText(/Table scan of tiny\.customer|Scan project of tiny\.customer|Scan filter.* of tiny\.customer/).first().waitFor()
  await shot('plan')
  await write('SELECT nme FROM nation')
  await run()
  await panel().getByText(/cannot be resolved/).waitFor()
  await shot('mistake')
})

it('makes a table by clicking', async () => {
  await page.getByRole('treeitem', { name: /^memory/ }).click()
  await page.getByRole('treeitem', { name: /^default/ }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'New table…' }).click()
  const d = page.getByRole('dialog').last()
  const name = `notes_${process.pid}`
  await d.getByLabel('Table name').fill(name)
  await d.getByLabel('Name of column 2').fill('body')
  await shot('designer')
  await d.getByRole('button', { name: /^Create/ }).click()
  await page.getByRole('treeitem', { name: new RegExp(`^${name}`) }).waitFor()
  await page.getByRole('button', { name: 'New query' }).click()
  await write(`DROP TABLE memory.default.${name}`)
  await run()
  await dialog(/.*/).getByRole('button', { name: /^(?:Run|Drop)/ }).click()
  await page.getByRole('treeitem', { name: new RegExp(`^${name}`) }).waitFor({ state: 'detached' })
})

it('has nothing to complain about', () => { expect(problems).toEqual([]) })
