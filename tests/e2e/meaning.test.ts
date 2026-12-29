import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
let service: Server
const asked: { model: string; input: string }[] = []
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `meaning-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const profile: ConnectionProfile = {
  id: 'pg', name: 'Shop', engine: 'postgres', host: '127.0.0.1', port: 54322, user: 'postgres', database: 'postgres', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
}
const server = new Workspace({ ...profile, id: 'seed' }, { password: 'testpw' })
/** A model that knows two things: warm and wet. */
const meaning = (text: string): number[] => [/warm|winter|wool/i.test(text) ? 1 : 0.1, /rain|wet/i.test(text) ? 1 : 0.1, 0.2]
const ITEMS = ['Wool coat', 'Rain jacket', 'Sun hat', 'Warm socks for wet days']

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'storelight-meaning-'))
  service = createServer((req, res) => {
    let text = ''
    req.on('data', (d) => { text += d }).on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'chatty' }, { id: 'tiny-embed' }, { id: 'wide-embed' }] }))
      const body = JSON.parse(text) as { model: string; input: string }
      asked.push(body)
      res.end(JSON.stringify({ data: [{ embedding: body.model === 'wide-embed' ? [1, 2, 3, 4] : meaning(body.input) }] }))
    })
  })
  await new Promise<void>((done) => service.listen(0, '127.0.0.1', done))
  const { outcomes } = await server.run('t', `CREATE EXTENSION IF NOT EXISTS vector; DROP TABLE IF EXISTS wares; CREATE TABLE wares (id int PRIMARY KEY, title text, place vector(3)); INSERT INTO wares VALUES ${ITEMS.map((t, i) => `(${i + 1}, '${t}', '[${meaning(t).join()}]')`).join(', ')}`, { database: 'postgres', maxRows: 5, manualCommit: false })
  const bad = outcomes.find((o) => o.error)
  if (bad) throw new Error(bad.error!.message)
  await writeFile(join(folder, 'connections.json'), JSON.stringify([{ profile, secrets: {} }]))
  await writeFile(join(folder, 'assistant.json'), JSON.stringify({ service: 'other', url: `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`, model: 'chatty', explores: [] }))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(10_000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
}, 40_000)
afterAll(async () => {
  await app?.close().catch(() => {})
  service?.close()
  await server.run('t', 'DROP TABLE IF EXISTS wares', { database: 'postgres', maxRows: 5, manualCommit: false }).catch(() => {})
  await server.close()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })
const titles = (d: ReturnType<typeof dialog>): Promise<string[]> => d.getByRole('gridcell').allInnerTexts().then((all) => all.filter((t) => ITEMS.includes(t)))

it('finds rows by what words mean', async () => {
  await page.getByRole('treeitem', { name: /^Shop/ }).click()
  const p = dialog(/^Connect to/)
  await p.getByLabel(/^Password for/).fill('testpw')
  await p.getByLabel('Save in the keychain').uncheck()
  await p.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: 'wares', exact: true }).dblclick()
  await panel().getByRole('button', { name: 'By meaning' }).click()
  const d = dialog('Search wares by meaning')
  await d.getByLabel('What do you look for?').fill('something for the winter')
  await expect.poll(() => d.locator('datalist option').count()).toBe(2)
  await d.getByLabel('Model that filled the column').fill('wide-embed')
  await d.getByRole('button', { name: 'Search', exact: true }).click()
  await d.getByText('place holds 3 numbers for each row, and this model gives 4.').waitFor()
  await d.getByLabel('Model that filled the column').fill('tiny-embed')
  await d.getByRole('button', { name: 'Search', exact: true }).click()
  await expect.poll(() => titles(d)).toEqual(['Wool coat', 'Warm socks for wet days', 'Sun hat', 'Rain jacket'])
  expect(asked.at(-1)).toMatchObject({ model: 'tiny-embed', input: 'something for the winter' })
  await d.getByText('Without an index each search reads the whole table.').waitFor()
  await shot('words')
  await d.getByRole('button', { name: 'Open as a query' }).click()
  await expect.poll(() => panel().locator('.cm-content').innerText()).toContain('ORDER BY "place" <=>')
  expect(problems).toEqual([])
})

it('finds rows that mean the same as one of them, without a model', async () => {
  const before = asked.length
  await page.getByRole('tab', { name: /^wares/ }).click()
  await panel().getByRole('gridcell', { name: 'Rain jacket' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rows that mean the same…' }).click()
  const d = dialog('Rows of wares that mean the same')
  await expect.poll(() => titles(d)).toEqual(['Warm socks for wet days', 'Sun hat', 'Wool coat'])
  await shot('row')
  expect(asked.length).toBe(before)
  await d.getByRole('button', { name: 'Write one' }).click()
  await expect.poll(() => panel().locator('.cm-content').innerText()).toContain('USING hnsw ("place" vector_cosine_ops)')
  expect(problems).toEqual([])
})
