import { CosmosClient } from '@azure/cosmos'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { EMULATOR_KEY } from '../../src/shared/cosmos'
import { mainWindow } from './window'

const DB = `app_${process.pid}`
const server = new CosmosClient({ endpoint: 'http://127.0.0.1:18181/', key: EMULATOR_KEY, connectionPolicy: { enableEndpointDiscovery: false } })
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const panel = () => page.locator('.tab-panel[data-active]')
const shot = async (name: string): Promise<void> => { if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/cosmos-${name}.png` }) }

beforeAll(async () => {
  await server.databases.create({ id: DB })
  await server.database(DB).containers.create({ id: 'orders', partitionKey: { paths: ['/customer'] } })
  await server.database(DB).container('orders').items.create({ id: '1', customer: 'Asha', total: 5, tags: ['a'] })
  folder = await mkdtemp(join(tmpdir(), 'db-client-cosmos-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  app?.process().kill()
  await server.database(DB).delete()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('connects with a connection string, edits an item and queries it', async () => {
  await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByRole('radio', { name: 'Cosmos DB' }).click()
  await shot('empty')
  await d.getByLabel('Paste a connection URL to fill in the form').fill(`AccountEndpoint=http://127.0.0.1:18181/;AccountKey=${EMULATOR_KEY};Database=${DB}`)
  await page.keyboard.press('Enter')
  await expect.poll(() => d.getByRole('textbox', { name: 'Account' }).inputValue()).toBe('127.0.0.1')
  await d.getByLabel(/^Save key/).uncheck()
  await shot('form')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await d.waitFor({ state: 'detached' })
  await page.getByRole('treeitem', { name: /^orders/ }).last().click()
  await panel().getByRole('gridcell', { name: 'Asha' }).waitFor()
  await shot('table')
  await panel().getByRole('gridcell', { name: '5', exact: true }).dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('7')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  const sure = page.getByRole('dialog')
  await sure.getByText('These run one after the other').waitFor()
  await shot('save')
  await sure.getByRole('button', { name: /^Save/ }).click()
  await expect.poll(async () => (await server.database(DB).container('orders').item('1', 'Asha').read()).resource?.['total']).toBe(7)
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').fill('SELECT c.customer, c.total * 2 AS twice FROM orders c')
  await panel().getByRole('button', { name: 'Run all' }).click()
  await panel().getByRole('gridcell', { name: '14' }).waitFor()
  await shot('query')
  expect(problems).toEqual([])
})
