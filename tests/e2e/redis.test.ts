import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '@redis/client'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
let app: ElectronApplication
let page: Page
let folder: string
// Valkey, because that one wants a password.
const client = createClient({ url: 'redis://:testpw@127.0.0.1:63792/7' })
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `redis-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-redis-'))
  await client.connect()
  await client.flushDb()
  const cities = ['Pune', 'Mumbai', 'Lagos', 'Taipei', 'Oslo']
  for (let i = 1; i <= 240; i++) {
    await client.hSet(`user:${i}`, { name: ['Asha Rao', 'Ben Okafor', 'Mei Lin', 'Liv Berg'][i % 4]!, city: cities[i % 5]!, plan: ['free', 'team', 'pro'][i % 3]!, logins: String((i * 37) % 400) })
    if (i <= 60) await client.set(`session:${(i * 7919 + 1e6).toString(16)}ab12`, JSON.stringify({ user: i, theme: 'dark' }), { EX: 3600 + i })
    if (i <= 25) await client.rPush(`user:${i}:cart`, [`SKU-${i}`, `SKU-${i + 1}`])
  }
  await client.zAdd('board:weekly', [{ value: 'asha', score: 120 }, { value: 'ben', score: 87.5 }])
  await client.sAdd('tags:popular', ['garden', 'kitchen'])
  await client.set('config:theme', 'dark')
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await client.flushDb()
  client.destroy()
  await rm(folder, { recursive: true, force: true })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('connects, and only asks for a password when the server wants one', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByLabel('Paste a connection URL').fill('redis://127.0.0.1:63792/7')
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByText('Filled in Redis at 127.0.0.1').waitFor()
  expect(await d.getByLabel('Database', { exact: true }).inputValue()).toBe('db7')
  await d.getByLabel('Name').fill('Cache')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText('This server needs a password.').waitFor()
  await d.getByLabel('Password', { exact: true }).fill('testpw')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to Valkey 8/).waitFor()
  await shot('connect')
  if (await d.getByLabel(/Save password/).isEnabled()) await d.getByLabel(/Save password/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const ask = dialog(/^Connect to/)
  await ask.getByLabel('Password for 127.0.0.1').fill('testpw')
  await ask.getByLabel('Save in the keychain').uncheck()
  await ask.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: /^user:\* / }).or(page.getByRole('treeitem', { name: /^user:\*\d/ })).first().waitFor()
})

it('shows hashes as a table, and edits them', async () => {
  await page.getByRole('treeitem', { name: /^user:\*/ }).first().click()
  await panel().getByRole('gridcell', { name: 'user:1', exact: true }).waitFor()
  await shot('hashes')
  await panel().getByRole('button', { name: 'Filter' }).click()
  await panel().getByLabel('Key pattern').fill('user:24*')
  await panel().getByRole('button', { name: 'Apply' }).click()
  await panel().getByText('1 to 2 of 2', { exact: true }).waitFor()
  await panel().getByRole('gridcell', { name: 'Asha Rao' }).first().dblclick()
  await panel().locator('.grid-input').fill('Asha "R"')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Add key' }).click()
  const added = panel().locator('.grid-row[data-state=new]')
  await added.getByRole('gridcell').nth(0).dblclick()
  await panel().locator('.grid-input').fill('user:2400')
  await page.keyboard.press('Enter')
  await added.getByRole('gridcell').nth(2).dblclick()
  await panel().locator('.grid-input').fill('Noor')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  const review = dialog('Save 2 changes?')
  await review.getByText('HSET user:2400 name Noor').waitFor()
  await shot('review')
  await review.getByRole('button', { name: 'Save', exact: true }).click()
  await panel().getByText('1 to 3 of 3', { exact: true }).waitFor()
  expect([await client.hGet('user:24', 'name'), await client.hGet('user:2400', 'name')]).toEqual(['Asha "R"', 'Noor'])
})

it('shows other keys with their type and value, and edits a list', async () => {
  await page.getByRole('treeitem', { name: /^All keys/ }).click()
  await panel().getByRole('gridcell', { name: 'board:weekly' }).waitFor()
  await shot('all')
  await page.getByRole('treeitem', { name: /^user:\*:cart/ }).click()
  await panel().getByRole('gridcell', { name: '["SKU-1", "SKU-2"]' }).dblclick()
  await panel().locator('.grid-input').fill('["SKU-1", "SKU-9"]')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  await dialog('Save 1 change?').getByText('LSET user:1:cart 1 SKU-9').waitFor()
  await dialog('Save 1 change?').getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => client.lRange('user:1:cart', 0, -1)).toEqual(['SKU-1', 'SKU-9'])
  // The type of a key that exists cannot be edited.
  await panel().getByRole('gridcell', { name: 'list', exact: true }).first().dblclick()
  expect(await panel().locator('.grid-input').count()).toBe(0)
})

it('runs commands, and asks before a database is emptied', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await page.locator('.cm-content:visible').click()
  await page.keyboard.type('hgeta', { delay: 15 })
  await page.locator('.cm-tooltip-autocomplete').getByText('HGETALL').first().waitFor()
  await page.keyboard.press('Escape')
  await page.keyboard.press(`${mod}+A`)
  await page.keyboard.insertText('# The best of this week\nZRANGE board:weekly 0 -1 REV WITHSCORES\nHGETALL user:24')
  await page.keyboard.press(`${mod}+Shift+Enter`)
  await panel().getByRole('gridcell', { name: 'Asha "R"' }).waitFor()
  await shot('query')
  await page.locator('.cm-content:visible').click()
  await page.keyboard.press(`${mod}+A`)
  await page.keyboard.insertText('FLUSHDB')
  await page.keyboard.press(`${mod}+Enter`)
  await dialog('Run this statement?').getByText(/deletes every key of this database/).waitFor()
  await page.keyboard.press('Escape')
  expect(await client.dbSize()).toBeGreaterThan(200)
})

it('adds keys from a file', async () => {
  const path = join(folder, 'Products 2026.csv')
  await writeFile(path, 'sku,name,price\nA-1,Garden hose,24.50\nB-2,"Lamp, small",12\n')
  await app.evaluate(({ dialog: d }, file) => { d.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [file] })) as never }, path)
  await page.getByRole('treeitem', { name: /^db7/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'New keys from a file…' }).click()
  const d = dialog('Import Products 2026.csv as keys')
  expect(await d.getByLabel('Keys start with').inputValue()).toBe('products_2026:')
  await d.getByLabel('Keys start with').fill('product:')
  await d.getByText('This makes keys such as product:A-1 and product:B-2.').waitFor()
  await shot('import')
  await d.getByRole('button', { name: 'Import', exact: true }).click()
  await panel().getByRole('gridcell', { name: 'Lamp, small' }).waitFor()
  await expect.poll(() => client.hGetAll('product:A-1')).toEqual({ sku: 'A-1', name: 'Garden hose', price: '24.50' })
  // The same file again finds its keys there.
  await panel().getByRole('button', { name: 'Import' }).click()
  await dialog(/^Import Products/).getByRole('button', { name: 'Import', exact: true }).click()
  await dialog(/^Import Products/).getByText('There is already a key product:A-1. Nothing was added.').waitFor()
  await dialog(/^Import Products/).getByRole('button', { name: 'Cancel' }).click()
})

it('shows who is connected', async () => {
  await page.getByRole('treeitem', { name: /^Cache/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Server activity' }).click()
  const waiting = client.duplicate()
  waiting.on('error', () => {})
  await waiting.connect()
  const answer = waiting.blPop('jobs:none', 0).then(() => 'done', (e: Error) => e.message)
  await panel().getByRole('button', { name: 'Refresh' }).click()
  await panel().getByRole('row', { name: /BLPOP/ }).click()
  await panel().getByText('Waiting for data').waitFor()
  await shot('activity')
  await panel().getByRole('button', { name: 'Stop query' }).click()
  await dialog('Stop this query?').getByRole('button', { name: 'Stop query' }).click()
  expect(await answer).toMatch(/UNBLOCKED/)
  waiting.destroy()
})

it('says when a new version is out', async () => {
  await app.evaluate(({ net }) => { net.fetch = (() => Promise.resolve(new Response('{"version":"99.0.0"}'))) as never })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = dialog('Settings')
  const box = settings.getByLabel('Tell me when a new version is out')
  await box.uncheck()
  await settings.getByRole('button', { name: 'Save' }).click()
  await settings.waitFor({ state: 'detached' })
  expect(await page.getByRole('button', { name: 'Update', exact: true }).count()).toBe(0)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await box.check()
  await settings.getByRole('button', { name: 'Save' }).click()
  await page.getByRole('button', { name: 'Update', exact: true }).click()
  await dialog('Storelight 99.0.0 is out').getByText('npx storelight@latest').waitFor()
  await shot('update')
  await dialog('Storelight 99.0.0 is out').getByRole('button', { name: 'Copy command' }).click()
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('npx storelight@latest')
})

it('only offers what fits Redis, and leaves no errors behind', async () => {
  await page.getByRole('treeitem', { name: /^user:\*/ }).first().click({ button: 'right' })
  expect(await page.getByRole('menuitem').allTextContents()).toEqual(['Open', 'Pin to the top', 'Copy name'])
  await page.keyboard.press('Escape')
  expect(problems).toEqual([])
})
