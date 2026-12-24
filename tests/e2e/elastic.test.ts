import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `elastic-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const send = async (method: string, path: string, body?: string): Promise<{ [key: string]: unknown }> =>
  (await fetch(`http://127.0.0.1:19200${path}`, { method, headers: { authorization: `Basic ${Buffer.from('elastic:testpw').toString('base64')}`, 'content-type': 'application/json' }, ...(body ? { body } : {}) })).json() as Promise<{ [key: string]: unknown }>
const clean = () => send('DELETE', '/e2e-orders,e2e-notes,e2e-products?ignore_unavailable=true')

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-elastic-'))
  await clean()
  await send('PUT', '/e2e-orders', JSON.stringify({ mappings: { properties: { number: { type: 'integer' }, note: { type: 'text', fields: { keyword: { type: 'keyword' } } }, status: { type: 'keyword' }, city: { type: 'keyword' }, total: { type: 'double' }, placed: { type: 'date' }, customer: { properties: { name: { type: 'keyword' } } } } } }))
  await send('POST', '/e2e-orders/_bulk?refresh=true', Array.from({ length: 640 }, (_, i) => `{"create":{"_id":"${1001 + i}"}}\n${JSON.stringify({
    number: 1001 + i, status: ['paid', 'new', 'shipped'][i % 3], city: ['Pune', 'Mumbai', 'Lagos', 'Taipei', 'Oslo'][i % 5], total: 12.5 + (i * 37) % 400, placed: new Date(Date.UTC(2026, 0, 1, i)), customer: { name: ['Asha Rao', 'Ben Okafor', 'Mei Lin'][i % 3] }, note: i % 7 ? 'Leave at the door' : 'Gift wrap, please',
  })}\n`).join(''))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await clean()
  await rm(folder, { recursive: true, force: true })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('connects with a pasted URL', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByLabel('Paste a connection URL').fill('http://elastic:testpw@127.0.0.1:19200')
  await d.getByLabel('Paste a connection URL').press('Enter')
  // Nothing in this address says that it is Elasticsearch.
  await d.getByText(/This is not an Oracle, DynamoDB, Cassandra, Elasticsearch/).waitFor()
  await d.getByLabel('Paste a connection URL').fill('elasticsearch://elastic:testpw@127.0.0.1:19200')
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByText('Filled in Elasticsearch at 127.0.0.1').waitFor()
  expect(await d.getByLabel('Database', { exact: true }).count()).toBe(0)
  await d.getByLabel('Name').fill('Search')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to Elasticsearch 9/).waitFor()
  await shot('connect')
  if (await d.getByLabel(/Save password/).isEnabled()) await d.getByLabel(/Save password/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const ask = dialog(/^Connect to/)
  await ask.getByLabel(/^Password for/).fill('testpw')
  await ask.getByLabel('Save in the keychain').uncheck()
  await ask.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: /e2e-orders/ }).waitFor()
})

it('browses, filters and edits documents', async () => {
  await page.getByRole('treeitem', { name: /e2e-orders/ }).click()
  await panel().getByRole('gridcell', { name: '1001', exact: true }).first().waitFor()
  await shot('table')
  await panel().getByRole('button', { name: 'Filter' }).click()
  await panel().getByLabel('Elasticsearch query').fill('note:gift AND total:>300')
  await panel().getByRole('button', { name: 'Apply' }).click()
  const { count } = await send('GET', '/e2e-orders/_count?q=note:gift+AND+total:%3E300')
  await panel().getByText(`1 to ${count as number} of ${count as number}`, { exact: true }).waitFor()
  const cell = panel().getByRole('gridcell', { name: 'paid', exact: true }).first()
  await cell.dblclick()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('returned')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  const review = dialog('Save 1 change?')
  await review.getByText(/POST \/e2e-orders\/_update/).waitFor()
  await shot('review')
  await review.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await send('GET', '/e2e-orders/_count?q=status:returned'))['count']).toBe(1)
  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByText('text, keyword', { exact: true }).first().waitFor()
  await shot('structure')
})

it('runs requests, with hints while typing', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.type('GET /e2e-o')
  await page.getByRole('option', { name: 'e2e-orders' }).waitFor()
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await page.keyboard.type('/_se')
  await page.getByRole('option', { name: '_search' }).waitFor()
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await page.keyboard.type('\n{\n"agg')
  await page.getByRole('option', { name: 'aggs' }).waitFor()
  await shot('hints')
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  expect((await editor.innerText()).replace(/\s+/g, ' ')).toContain('GET /e2e-orders/_search { "aggs": {} }')
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('# Sales by city\nGET /e2e-orders/_search\n{\n  "size": 0,\n  "aggs": {\n    "city": {\n      "terms": { "field": "city" },\n      "aggs": { "sales": { "sum": { "field": "total" } } }\n    }\n  }\n}\n\nFROM e2e-orders\n| STATS n = COUNT(*) BY status')
  await page.keyboard.press(`${mod}+Shift+Enter`)
  await panel().getByRole('gridcell', { name: 'shipped', exact: true }).waitFor()
  await panel().getByRole('tab', { name: /1/ }).first().click().catch(() => {})
  await shot('query')
  expect(await panel().getByRole('button', { name: 'Explain' }).count()).toBe(0)
  await page.keyboard.press('Escape')
  await editor.click()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('POST /e2e-orders/_delete_by_query\n{ "query": { "match_all": {} } }')
  await page.keyboard.press(`${mod}+Enter`)
  await dialog('Run this statement?').getByText('It deletes every document, because its query matches all of them.').waitFor()
  await dialog('Run this statement?').getByRole('button', { name: 'Cancel' }).click()
})

it('makes an index from a file and drops it, and offers only what works', async () => {
  const file = join(folder, 'products.csv')
  await writeFile(file, 'sku,price,tags\nA1,12.5,"[""new"",""red""]"\nA2,3,\n')
  await app.evaluate(({ dialog: d }, path) => { d.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] }) }, file)
  await page.getByRole('treeitem', { name: 'docker-cluster' }).click({ button: 'right' })
  const items = await page.getByRole('menuitem').allInnerTexts()
  expect(items.join()).not.toMatch(/Back up|Compare|table|diagram|New view/)
  await shot('menu')
  await page.getByRole('menuitem', { name: 'New index from a file…' }).click()
  const d = dialog('Import products.csv into a new index')
  await d.getByLabel('Name of the new index').fill('e2e-products')
  await shot('import')
  await d.getByRole('button', { name: 'Import', exact: true }).click()
  await panel().getByRole('gridcell', { name: '["new","red"]' }).waitFor()
  await page.getByRole('treeitem', { name: /e2e-products/ }).click({ button: 'right' })
  expect(await page.getByRole('menuitem').allInnerTexts()).not.toContain('Rename…')
  await page.getByRole('menuitem', { name: 'Drop…' }).click()
  const drop = dialog('Drop e2e-products?')
  await drop.getByRole('textbox').fill('e2e-products')
  await drop.getByRole('button', { name: 'Drop index' }).click()
  await expect.poll(async () => (await send('GET', '/e2e-products'))['status']).toBe(404)
})

it('logs no errors in the interface', () => expect(problems).toEqual([]))
