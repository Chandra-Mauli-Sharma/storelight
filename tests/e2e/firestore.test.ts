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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `firestore-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-firestore-'))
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


const PROJECT = `demo-app-${process.pid}`
const ROOT = `projects/${PROJECT}/databases/(default)/documents`
const call = async (path: string, body?: unknown): Promise<Record<string, never>> => (await fetch(`http://127.0.0.1:18090/v1/${ROOT}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json() as Promise<Record<string, never>>

it('fills in the form from an address and shows a collection', async () => {
  await call(':commit', { writes: Array.from({ length: 300 }, (_, i) => ({ update: { name: `${ROOT}/orders/order-${String(i).padStart(4, '0')}`, fields: { city: { stringValue: ['Pune', 'Goa', 'Agra'][i % 3] }, total: { doubleValue: i * 1.5 }, paid: { booleanValue: i % 2 === 0 }, at: { timestampValue: '2026-01-31T10:00:00Z' }, address: { mapValue: { fields: { pin: { stringValue: '411001' } } } } } } })) })
  await call(':commit', { writes: [{ update: { name: `${ROOT}/orders/order-0001/items/1`, fields: { sku: { stringValue: 'S1' } } } }] })
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'Firestore' }).click()
  await d.getByLabel('Project ID', { exact: true }).waitFor()
  await shot('empty-form')
  await d.getByLabel(/URL/).first().fill(`firestore://127.0.0.1:18090/${PROJECT}`)
  await page.keyboard.press('Enter')
  await expect.poll(() => d.getByLabel('Project ID', { exact: true }).inputValue()).toBe(PROJECT)
  expect(await d.getByLabel('Port', { exact: true }).inputValue()).toBe('18090')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await shot('form')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to Firestore/).waitFor()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^orders/ }).click()
  await panel().getByRole('gridcell', { name: 'order-0001', exact: true }).waitFor()
  await panel().getByText(/1 to 200/).waitFor()
  await shot('table')
})

it('filters and changes a document in the grid', async () => {
  await panel().getByRole('gridcell', { name: 'Goa', exact: true }).first().dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Delhi')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: /^(?:Review|Save)/ }).first().click()
  const review = dialog(/./)
  await review.getByText('lastUpdateTime').first().waitFor()
  await shot('review')
  await review.getByRole('button', { name: /^Save/ }).click()
  await review.waitFor({ state: 'hidden' })
  await expect.poll(async () => ((await call('/orders/order-0001'))['fields'] as unknown as Record<string, unknown>)).toMatchObject({ city: { stringValue: 'Delhi' }, total: { doubleValue: 1.5 } })
  await panel().getByRole('button', { name: /^Filter/ }).first().click()
  await panel().getByLabel('Firestore condition', { exact: true }).fill('where("total", ">", 445)')
  await shot('filter')
  await page.keyboard.press('Enter')
  await panel().getByRole('gridcell', { name: '448.5', exact: true }).waitFor()
  expect(await panel().getByRole('gridcell', { name: 'order-0001', exact: true }).count()).toBe(0)
})

it('shows collections below documents, and runs a command', async () => {
  await page.getByRole('treeitem', { name: /^\*\/items/ }).click()
  await panel().getByRole('gridcell', { name: 'orders/order-0001/items/1', exact: true }).waitFor()
  await page.getByRole('treeitem', { name: /^\*\/items/ }).click({ button: 'right' })
  await shot('menu')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'New query' }).click()
  await write('db.collection("orders").where("total", ">", 440).orderBy("total", "desc").limit(3).get()')
  await run()
  await panel().getByRole('gridcell', { name: 'order-0299', exact: true }).waitFor()
  await shot('query')
  await write('db.collection("orders").where("city", "==", "Pune").count()')
  await run()
  await panel().getByRole('gridcell', { name: '100', exact: true }).waitFor()
  await write('db.collection("orders").delete()')
  await run()
  await panel().getByText(/one document at a time/).first().waitFor()
  await shot('wrong')
  expect(problems).toEqual([])
})
