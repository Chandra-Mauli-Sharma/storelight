import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { createRequire } from 'node:module'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { _electron, chromium, type Browser, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { lock } from '../../src/shared/phone'
import { mainWindow } from './window'

const electron = createRequire(import.meta.url)('electron') as unknown as string
const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
let browser: Browser
let phone: Page
let url = ''
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `phone-${name}.png`) }) }
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-phone-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await browser?.close()
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })


const request = (name: string, args: unknown[]): Promise<{ ok: boolean; value?: unknown; error?: { message: string } }> => page.evaluate(([n, a]) => window.bridge.request(n as 'listProfiles', a as unknown[]), [name, args] as const) as never
const shown = async (name: string): Promise<void> => { if (SHOTS) await phone.screenshot({ path: join(SHOTS, `phone-page-${name}.png`) }) }
const nearby = Object.values(networkInterfaces()).flat().some((a) => a!.family === 'IPv4' && !a!.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(a!.address))

it.runIf(nearby)('is off at first, and pairs a phone with a code that works once', async () => {
  await request('saveProfile', [{ id: 'shop', name: 'Shop', engine: 'sqlite', file: join(folder, 'shop.sqlite'), host: '', port: 1, user: '', database: '', environment: 'production', readOnly: false, tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0 }, {}, []])
  await writeFile(join(folder, 'shop.sqlite'), '')
  const id = ((await request('listProfiles', [])).value as { id: string }[])[0]!.id
  expect((await request('connect', [id, {}, false])).error).toBeUndefined()
  await request('run', [id, { tab: 't', script: "CREATE TABLE orders (city text, total integer, email text); INSERT INTO orders VALUES ('Pune', 120, 'asha@shop.in'), ('Kochi', 80, 'omar@shop.in')", database: '', maxRows: 10, manualCommit: false }])
  const q = (qid: string, name: string, sql: string) => request('saveQuery', [{ id: qid, name, sql, connectionId: id, database: '', short: '' }])
  await q('big', 'Large orders', 'SELECT city, total, email FROM orders WHERE total > :least')
  await q('all', 'Orders', 'SELECT * FROM orders ORDER BY total')
  await q('drop', 'Empty the shop', 'DELETE FROM orders')
  await request('saveDashboard', [{ id: 'board', name: 'Sales', every: null, cards: [
    { id: 'sum', title: 'Total', connectionId: id, database: '', sql: 'SELECT sum(total) AS total FROM orders', show: 'number', width: 'narrow', alert: { when: 'above', limit: '100' } },
    { id: 'by', title: 'By city', connectionId: id, database: '', sql: 'SELECT city, total FROM orders', show: 'chart', width: 'half' },
    { id: 'bad', title: 'Sneaky', connectionId: id, database: '', sql: 'DELETE FROM orders', show: 'table', width: 'half' },
  ] }])
  expect(((await request('phoneStatus', [])).value as { on: boolean; address: string | null })).toMatchObject({ on: false, address: null })
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByLabel('Search tables and actions').fill('phone')
  await page.keyboard.press('Enter')
  const d = dialog('Your phone')
  await d.getByRole('button', { name: 'Turn on' }).click()
  url = (await d.getByRole('img', { name: 'Code to scan' }).getAttribute('data-url'))!
  await shot('code')
  browser = await chromium.launch(existsSync('/opt/pw-browsers/chromium') ? { executablePath: '/opt/pw-browsers/chromium', args: ['--no-proxy-server'] } : { channel: 'chrome', args: ['--no-proxy-server'] })
  phone = await browser.newPage({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' })
  phone.on('pageerror', (e) => problems.push(e.message))
  phone.setDefaultTimeout(8000)
  await phone.goto(url)
  await phone.getByRole('button', { name: 'Sales' }).waitFor()
  await d.getByRole('listitem', { name: 'iPhone' }).waitFor()
  await shot('paired')
  expect(new URL(phone.url()).hash).toBe('')
  // The same code again, on another phone.
  const other = await browser.newPage()
  await other.goto(url)
  await other.getByRole('heading', { name: 'Pair this phone' }).waitFor()
  await other.close()
})

it.runIf(nearby)('shows dashboards and runs saved queries that only read', async () => {
  await phone.getByRole('button', { name: 'Sales' }).click()
  await phone.getByRole('article', { name: 'Total' }).getByText('200').waitFor()
  await phone.getByRole('article', { name: 'Sneaky' }).getByText('The phone only runs a single query that reads.').waitFor()
  await phone.getByRole('article', { name: 'By city' }).locator('svg').first().waitFor()
  // The page fills the screen: the bar at the bottom, the cards from side to side.
  expect((await phone.getByRole('navigation').boundingBox())!).toMatchObject({ x: 0, width: 390 })
  expect((await phone.getByRole('article', { name: 'Total' }).boundingBox())!.width).toBeGreaterThan(340)
  await shown('board')
  await phone.getByRole('button', { name: 'Queries' }).click()
  expect(await phone.getByRole('listitem').allInnerTexts()).toEqual([expect.stringContaining('Large orders'), expect.stringContaining('Orders')])
  await phone.getByRole('button', { name: /^Large orders/ }).click()
  await phone.getByLabel('least').fill('100')
  await phone.getByRole('button', { name: 'Run' }).click()
  await phone.getByRole('cell', { name: 'asha@shop.in' }).waitFor()
  expect(await phone.getByRole('cell', { name: 'Kochi' }).count()).toBe(0)
  await shown('query')
  // What is hidden in the app is hidden here.
  const settings = (await request('getSettings', [])).value as object
  await request('saveSettings', [{ ...settings, veil: true }])
  await phone.getByRole('button', { name: 'Run' }).click()
  await phone.getByRole('cell', { name: 'asha@shop.in' }).waitFor({ state: 'detached' })
  await request('saveSettings', [{ ...settings, veil: false }])
})

it.runIf(nearby)('allows or refuses what an AI tool asks', async () => {
  const d = dialog('Your phone')
  await d.getByRole('button', { name: 'Done' }).click()
  const { id: shop } = ((await request('listProfiles', [])).value as { id: string }[])[0]!
  expect((await request('saveAi', [{ enabled: true, access: { [shop]: 'approve' } }])).error).toBeUndefined()
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(new StdioClientTransport({ command: electron, args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), '--mcp'], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder }, stderr: 'ignore' }))
  const ask = async (sql: string): Promise<{ bad: boolean; text: string }> => {
    const r = await client.callTool({ name: 'execute_statement', arguments: { connection: 'Shop', sql, reason: 'Fix the city' } })
    return { bad: r.isError === true, text: (r.content as { text: string }[])[0]!.text }
  }
  try {
    const refused = ask('DELETE FROM orders')
    await phone.getByRole('button', { name: 'Requests' }).click()
    const card = phone.getByRole('article', { name: /asks$/ })
    await card.getByText('Fix the city').waitFor({ timeout: 9000 })
    await shown('request')
    await card.getByRole('button', { name: 'Refuse' }).click()
    expect(await refused).toMatchObject({ bad: true, text: expect.stringContaining('did not approve') as string })
    await card.waitFor({ state: 'detached' })
    await page.getByRole('dialog', { name: /wants to change Shop/ }).waitFor({ state: 'detached' })
    const allowed = ask("UPDATE orders SET city = 'Kollam' WHERE city = 'Kochi'")
    await card.getByRole('button', { name: 'Allow' }).click({ timeout: 9000 })
    // Production asks a second time.
    await card.getByRole('button', { name: 'Yes, run it' }).click()
    expect(await allowed).toMatchObject({ bad: false, text: expect.stringContaining('"rows_changed":1') as string })
    await page.getByRole('dialog', { name: /wants to change Shop/ }).waitFor({ state: 'detached' })
  } finally { await client.close() }
  await phone.getByRole('button', { name: 'Queries' }).click()
  await phone.getByRole('button', { name: /^Large orders/ }).click()
  await phone.getByLabel('least').fill('100')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByLabel('Search tables and actions').fill('phone')
  await page.keyboard.press('Enter')
  await d.waitFor()
})

it.runIf(nearby)('answers nobody else, and sends nothing that can be read on the way', async () => {
  const home = new URL(url).origin
  expect((await fetch(`${home}/index.html`)).status).toBe(404)
  expect((await fetch(`${home}/assets/..%2f..%2fmain%2findex.js`)).status).toBe(404)
  const stolen = JSON.parse((await phone.evaluate(() => localStorage.getItem('storelight-phone')))!) as { id: string; key: string }
  const send = (id: string, body: Uint8Array) => fetch(`${home}/call`, { method: 'POST', headers: { 'x-phone': id }, body: body as BodyInit })
  expect((await send(stolen.id, lock({ hello: 'x' }, 'A'.repeat(43)))).status).toBe(401)
  expect((await send('someone', lock({ hello: 'x' }, stolen.key))).status).toBe(401)
  // A message that someone saw and sends again does not count twice.
  const seen: { body: Buffer; id: string }[] = []
  phone.on('request', (r) => { if (r.url().endsWith('/call')) seen.push({ body: r.postDataBuffer()!, id: r.headers()['x-phone']! }) })
  await phone.getByRole('button', { name: 'Run' }).click()
  await expect.poll(() => seen.length).toBeGreaterThan(0)
  await phone.getByRole('cell', { name: 'asha@shop.in' }).waitFor()
  expect(seen[0]!.body.toString('latin1')).not.toContain('least')
  const { unlock } = await import('../../src/shared/phone')
  const again = await send(seen[0]!.id, new Uint8Array(seen[0]!.body))
  expect(unlock(new Uint8Array(await again.arrayBuffer()), stolen.key)).toMatchObject({ error: { message: 'This was sent before.' } })
  expect(await readFile(join(folder, 'phone.json'), 'utf8')).not.toContain(stolen.key)
})

it.runIf(nearby)('leaves a phone out after it was removed, and closes the page', async () => {
  const d = dialog('Your phone')
  await d.getByRole('button', { name: 'Remove iPhone' }).click()
  await dialog('Remove iPhone?').getByRole('button', { name: 'Remove' }).click()
  await phone.getByRole('heading', { name: 'Pair this phone' }).waitFor({ timeout: 9000 })
  await shown('alone')
  await d.getByRole('button', { name: 'Turn off' }).click()
  await d.getByRole('button', { name: 'Turn on' }).waitFor()
  await expect(fetch(new URL(url).origin)).rejects.toThrow()
  expect(problems.filter((p) => !/401|Failed to load/.test(p))).toEqual([])
})
