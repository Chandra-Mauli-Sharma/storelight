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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `couch-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-couch-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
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



const AT = 'http://127.0.0.1:15984'
const call = (method: string, path: string, body?: unknown) => fetch(AT + path, { method, headers: { authorization: `Basic ${Buffer.from('root:testpw').toString('base64')}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })

it('fills in the form from an address and shows a database', async () => {
  await call('DELETE', '/e2e-orders')
  await call('PUT', '/e2e-orders')
  await call('POST', '/e2e-orders/_bulk_docs', { docs: Array.from({ length: 300 }, (_, i) => ({ _id: `order-${String(i).padStart(4, '0')}`, city: ['Pune', 'Goa', 'Agra'][i % 3], total: i * 1.5, paid: i % 2 === 0, items: [{ sku: `S${i}` }] })) })
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'CouchDB' }).click()
  expect(await d.getByLabel('Port', { exact: true }).inputValue()).toBe('5984')
  await d.getByLabel('Name', { exact: true }).fill('Orders')
  await d.getByLabel('Port', { exact: true }).fill('15984')
  await d.getByLabel('User', { exact: true }).fill('root')
  await d.getByLabel('Password', { exact: true }).fill('testpw')
  await d.getByRole('checkbox', { name: /Save password/ }).uncheck()
  await shot('form')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to CouchDB 3/).waitFor()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const asked = dialog('Connect to Orders')
  await asked.getByLabel(/^Password for/).fill('testpw')
  await asked.getByLabel('Save in the keychain').uncheck()
  await asked.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: /^e2e-orders/ }).click()
  await panel().getByRole('gridcell', { name: 'order-0001', exact: true }).waitFor()
  await panel().getByText(/1 to 200 of about 300/).waitFor()
  await shot('table')
})

it('changes a document in the grid', async () => {
  await panel().getByRole('gridcell', { name: 'Goa', exact: true }).first().dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Delhi')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: /^(?:Review|Save)/ }).first().click()
  const review = dialog(/./)
  await review.getByText('PATCH').first().waitFor()
  await shot('review')
  await review.getByRole('button', { name: /^Save/ }).click()
  await review.waitFor({ state: 'hidden' })
  await expect.poll(async () => ((await (await call('GET', '/e2e-orders/order-0001')).json()) as { city: string; items: unknown[] })).toMatchObject({ city: 'Delhi', items: [{ sku: 'S1' }] })
})

it('runs a request', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await write('POST /e2e-orders/_find\n{ "selector": { "total": { "$gt": 440 } }, "fields": ["city", "total"] }')
  await run()
  await panel().getByRole('gridcell', { name: '448.5', exact: true }).waitFor()
  await shot('query')
  await call('DELETE', '/e2e-orders')
  expect(problems).toEqual([])
})
