import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { FakeSnowflake, fillShop } from '../snowflakeServer'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const server = new FakeSnowflake()
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `snowflake-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-snowflake-'))
  await server.start()
  await fillShop(server)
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
  await rm(folder, { recursive: true, force: true })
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

it('connects with an access token and shows a table', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'Snowflake' }).click()
  await d.getByText('Make a programmatic access token').waitFor()
  await d.getByLabel('Account', { exact: true }).fill('myorg-shop')
  await shot('form')
  await d.getByLabel('Name', { exact: true }).fill('Warehouse')
  await d.getByLabel('Account', { exact: true }).fill('127.0.0.1')
  await d.getByLabel('Port', { exact: true }).fill(String(server.port))
  await d.getByLabel('Access token', { exact: true }).fill(server.token)
  await d.getByLabel('Warehouse', { exact: true }).fill('small_wh')
  await d.getByLabel('Database', { exact: true }).fill('shop')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to Snowflake/).waitFor()
  await d.getByLabel(/^Save access token/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const token = dialog('Connect to Warehouse')
  await token.getByLabel('Access token for 127.0.0.1').fill(server.token)
  await token.getByLabel('Save in the keychain').uncheck()
  await token.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: /^ORDERS/ }).click()
  await panel().getByRole('gridcell', { name: 'Asha', exact: true }).waitFor()
  await shot('table')
})

it('runs a query and shows how it would run', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await write('SET least = 5; SELECT count(*) AS n FROM orders')
  await run()
  await panel().getByRole('gridcell', { name: '3', exact: true }).first().waitFor()
  await write('SELECT "customer name", total FROM orders ORDER BY total DESC')
  await run()
  await panel().getByRole('gridcell', { name: 'Asha' }).first().waitFor()
  await shot('query')
  await panel().getByRole('button', { name: 'Explain', exact: true }).click()
  await panel().getByText(/TableScan on SHOP\.PUBLIC\.ORDERS/).first().waitFor()
  await shot('plan')
  await write('SELECT totl FROM orders')
  await run()
  await panel().getByText(/totl/).last().waitFor()
  await shot('mistake')
})

it('makes a table by clicking', async () => {
  await page.getByRole('treeitem', { name: /^PUBLIC/ }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'New table…' }).click()
  const d = page.getByRole('dialog').last()
  await d.getByLabel('Table name').fill('NOTES')
  await d.getByLabel('Name of column 2').fill('BODY')
  await shot('designer')
  await d.getByRole('button', { name: /^Create/ }).click()
  await page.getByRole('treeitem', { name: /^NOTES/ }).waitFor()
  expect(server.asked.some((q) => q.sql.startsWith('CREATE TABLE "PUBLIC"."NOTES"'))).toBe(true)
})

it('shows what the queries of the last days cost', async () => {
  await page.getByRole('button', { name: /^Search/ }).click()
  await page.getByLabel('Search tables and actions').fill(' cost')
  await page.getByText(/^What .* cost$/).click()
  const tab = panel()
  await tab.getByText('$36.00', { exact: true }).waitFor()
  await tab.getByText('12.00 credits in the last 30 days').waitFor()
  await tab.getByText('BIG_WH').waitFor()
  await shot('cost')
  await tab.getByRole('row', { name: /big_log/ }).click()
  await tab.getByRole('button', { name: 'Open as a query' }).waitFor()
  await tab.getByLabel(/^Price of a/).fill('2')
  await tab.getByText('$24.00', { exact: true }).waitFor()
})

it('has nothing to complain about', () => { expect(problems).toEqual([]) })
