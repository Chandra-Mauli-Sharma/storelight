import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
let service: Server
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `qdrant-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const AT = 'http://127.0.0.1:16333/collections'
const call = async (method: string, path: string, body?: unknown) => (await (await fetch(AT + path, { method, headers: { 'api-key': 'testkey', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json()) as { result: { payload: Record<string, unknown> } }
/** A model that knows two things: warm and wet. */
const meaning = (text: string): number[] => [/warm|winter|wool/i.test(text) ? 1 : 0.1, /rain|wet/i.test(text) ? 1 : 0.1, 0.2]
const TITLES = ['Wool coat', 'Rain jacket', 'Sun hat', 'Warm socks for wet days']

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'storelight-qdrant-'))
  service = createServer((req, res) => {
    let text = ''
    req.on('data', (d) => { text += d }).on('end', () => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'tiny-embed' }] } : { data: [{ embedding: meaning((JSON.parse(text) as { input: string }).input) }] }))
    })
  })
  await new Promise<void>((done) => service.listen(0, '127.0.0.1', done))
  await writeFile(join(folder, 'assistant.json'), JSON.stringify({ service: 'other', url: `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`, model: 'chatty', explores: [] }))
  await call('DELETE', '/e2e-wares')
  await call('PUT', '/e2e-wares', { vectors: { size: 3, distance: 'Cosine' } })
  await call('PUT', '/e2e-wares/points?wait=true', { points: Array.from({ length: 300 }, (_, i) => ({ id: i + 1, vector: i < 4 ? meaning(TITLES[i]!) : [-1, -1, i / 300], payload: { title: TITLES[i] ?? `Thing ${i + 1}`, price: i * 1.5, stock: i } })) })
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
}, 40_000)
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  service?.close()
  await call('DELETE', '/e2e-wares').catch(() => {})
  await rm(folder, { recursive: true, force: true })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('connects with an API key and shows a collection', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'Qdrant' }).click()
  expect(await d.getByLabel('Port', { exact: true }).inputValue()).toBe('6333')
  expect(await d.getByLabel('User', { exact: true }).count()).toBe(0)
  await d.getByLabel('Name', { exact: true }).fill('Wares')
  await d.getByLabel('Port', { exact: true }).fill('16333')
  await d.getByLabel('API key', { exact: true }).fill('testkey')
  await d.getByRole('checkbox', { name: /Save key/ }).uncheck()
  await shot('form')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to Qdrant 1/).waitFor()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const asked = dialog('Connect to Wares')
  await asked.getByLabel('API key for 127.0.0.1').fill('testkey')
  await asked.getByLabel('Save in the keychain').uncheck()
  await shot('ask')
  await asked.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: /^e2e-wares/ }).click()
  await panel().getByRole('gridcell', { name: 'Rain jacket', exact: true }).waitFor()
  await panel().getByText(/1 to 200 of about 300/).waitFor()
  await shot('table')
})

it('changes a point in the grid', async () => {
  await panel().getByRole('gridcell', { name: 'Sun hat', exact: true }).dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Straw hat')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: /^(?:Review|Save)/ }).first().click()
  const review = dialog(/./)
  await review.getByText('points/payload').first().waitFor()
  await shot('review')
  await review.getByRole('button', { name: /^Save/ }).click()
  await review.waitFor({ state: 'hidden' })
  await expect.poll(async () => (await call('GET', '/e2e-wares/points/3')).result.payload).toEqual({ title: 'Straw hat', price: 3, stock: 2 })
})

it('searches by meaning', async () => {
  await panel().getByRole('button', { name: 'By meaning' }).click()
  const d = dialog('Search e2e-wares by meaning')
  await d.getByLabel('What do you look for?').fill('something for the winter')
  await d.getByLabel('Model that filled the column').fill('tiny-embed')
  expect(await d.getByLabel('Compare by').isDisabled()).toBe(true)
  await d.getByRole('button', { name: 'Search', exact: true }).click()
  await d.getByRole('gridcell', { name: 'Wool coat', exact: true }).waitFor()
  await shot('near')
  await d.getByRole('button', { name: 'Open as a query' }).click()
  await panel().locator('.cm-content').getByText('points/query').waitFor()
})

it('runs a request and empties the collection', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await editor.fill('POST /collections/e2e-wares/points/scroll\n{ "filter": { "must": [{ "key": "price", "range": { "gt": 447 } }] } }')
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByRole('gridcell', { name: '448.5', exact: true }).waitFor()
  await shot('query')
  await page.getByRole('treeitem', { name: /^e2e-wares/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Empty…' }).click()
  const sure = dialog('Empty e2e-wares?')
  await sure.getByRole('textbox').fill('e2e-wares')
  await sure.getByRole('button', { name: 'Delete every point' }).click()
  await expect.poll(async () => (await call('POST', '/e2e-wares/points/count', { exact: true })).result).toEqual({ count: 0 })
  expect(problems).toEqual([])
})
