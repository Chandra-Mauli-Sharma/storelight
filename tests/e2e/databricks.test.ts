import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { FakeDatabricks, WAREHOUSE } from '../databricksServer'
import { mainWindow } from './window'

const server = new FakeDatabricks()
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const panel = () => page.locator('.tab-panel[data-active]')
const shot = async (name: string): Promise<void> => { if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/databricks-${name}.png` }) }

beforeAll(async () => {
  await server.start()
  await server.put(`USE unity."default"; CREATE TABLE pens (id BIGINT NOT NULL, name VARCHAR, tags VARCHAR[]); INSERT INTO pens VALUES (1, 'red', ['a', 'b'])`)
  folder = await mkdtemp(join(tmpdir(), 'db-client-databricks-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  app?.process().kill()
  await server.stop()
  await rm(folder, { recursive: true, force: true })
})

it('connects with an address, shows a table and queries it', async () => {
  await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByRole('radio', { name: 'Databricks' }).click()
  await shot('empty')
  await d.getByLabel('Paste a connection URL to fill in the form').fill(`jdbc:databricks://adb-1.2.azuredatabricks.net:443;httpPath=/sql/1.0/warehouses/${WAREHOUSE};AuthMech=3;UID=token;PWD=${server.token};ConnCatalog=main`)
  await page.keyboard.press('Enter')
  await expect.poll(() => d.getByLabel('HTTP path of the warehouse').inputValue()).toBe(WAREHOUSE)
  await shot('form')
  await d.getByLabel('Workspace').fill('127.0.0.1')
  await d.getByLabel('Port', { exact: true }).fill(String(server.port))
  await d.getByLabel(/^Save access token/).uncheck()
  if (!(await d.getByLabel('Encryption (TLS)').isVisible())) await d.getByText(/^Encryption/).first().click()
  await d.getByLabel(/^(?:Encryption|Mode)/).first().selectOption('disable')
  await shot('local')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await d.waitFor({ state: 'detached' })
  await page.getByRole('treeitem', { name: /^default/ }).click()
  await page.getByRole('treeitem', { name: /^pens/ }).last().click()
  await panel().getByRole('gridcell', { name: 'red' }).waitFor()
  await shot('table')
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').fill("SELECT name, tags, 'it\\'s' AS said FROM pens")
  await panel().getByRole('button', { name: 'Run all' }).click()
  await panel().getByRole('gridcell', { name: "it's" }).waitFor()
  await shot('query')
  expect(problems).toEqual([])
})
