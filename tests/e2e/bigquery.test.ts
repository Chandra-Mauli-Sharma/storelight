import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { FakeBigquery, fillShop } from '../bigqueryServer'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const server = new FakeBigquery()
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `bigquery-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-bigquery-'))
  await server.start()
  await fillShop(server)
  await writeFile(join(folder, 'key.json'), server.keyFile)
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await server.stop()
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

it('connects with a key file and shows a table', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'BigQuery' }).click()
  await d.getByText('gcloud auth application-default login').waitFor()
  await shot('form')
  expect(await d.getByRole('button', { name: 'Save and connect' }).isDisabled()).toBe(true)
  await d.getByLabel('Name', { exact: true }).fill('Warehouse')
  await d.getByLabel('Key file of a service account').fill(join(folder, 'key.json'))
  await d.getByLabel('Dataset').fill('shop')
  await d.getByLabel('Also show the projects').fill('bigquery-public-data')
  await d.getByText('Another server, for testing').click()
  await d.getByLabel('Host', { exact: true }).fill('127.0.0.1')
  await d.getByLabel('Port', { exact: true }).fill(String(server.port))
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to BigQuery/).waitFor()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^orders/ }).click()
  await panel().getByRole('gridcell', { name: 'Asha', exact: true }).waitFor()
  expect(server.queries.some((q) => q.sql.includes('orders'))).toBe(false)
  await shot('table')
})

it('runs a query, says how much it read, and shows what one would read', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await write('SELECT customer, SUM(total) AS spent FROM shop.orders GROUP BY customer ORDER BY spent DESC')
  await run()
  await panel().getByRole('gridcell', { name: 'Asha' }).first().waitFor()
  await panel().getByText('This read 1.91 MB.').first().waitFor()
  await shot('query')
  await panel().getByRole('button', { name: 'Explain', exact: true }).click()
  await panel().getByText('Reads 1.91 MB').first().waitFor()
  await shot('plan')
  await write('SELECT * FROM shop.big_log')
  await run()
  await panel().getByText(/it would read 50 GB/).first().waitFor()
  await shot('limit')
})

it('makes a table by clicking', async () => {
  await page.getByRole('treeitem', { name: /^shop/ }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'New table…' }).click()
  const d = page.getByRole('dialog').last()
  await d.getByLabel('Table name').fill('notes')
  await d.getByLabel('Name of column 2').fill('body')
  await d.getByText('BigQuery has no indexes').waitFor()
  await shot('designer')
  await d.getByRole('button', { name: /^Create/ }).click()
  await page.getByRole('treeitem', { name: /^notes/ }).waitFor()
  expect(server.queries.at(-1)?.sql.includes('CREATE TABLE `shop`.`notes` (\n  `id` INT64 NOT NULL,\n  `body` STRING\n)') || server.queries.some((q) => q.sql.startsWith('CREATE TABLE `shop`.`notes`'))).toBe(true)
})

it('shows what the queries of the last days cost', async () => {
  await page.getByRole('button', { name: /^Search/ }).click()
  await page.getByLabel('Search tables and actions').fill(' cost')
  await page.getByText(/^What .* cost$/).click()
  const tab = panel()
  await tab.getByText('$6.25', { exact: true }).waitFor()
  await tab.getByText('1 TB in the last 30 days').waitFor()
  await tab.getByText('etl@example.com', { exact: true }).waitFor()
  await shot('cost')
  await tab.getByRole('row', { name: /big_log/ }).click()
  await tab.getByRole('button', { name: 'Open as a query' }).waitFor()
  await tab.getByLabel(/^Price of a/).fill('12.5')
  await tab.getByText('$12.50', { exact: true }).waitFor()
})

it('has nothing to complain about', () => { expect(problems).toEqual([]) })
