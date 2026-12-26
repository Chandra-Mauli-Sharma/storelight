import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { MongoClient } from 'mongodb'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const client = new MongoClient('mongodb://root:testpw@127.0.0.1:27018/')
const profile: ConnectionProfile = {
  id: 'seed', name: 'seed', engine: 'mysql', host: '127.0.0.1', port: 33061, user: 'root', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
}
const db = new Workspace(profile, { password: 'testpw' })
const sql = async (text: string) => { const { outcomes } = await db.run('seed', text, { database: '', maxRows: 10, manualCommit: false }); const failed = outcomes.find((o) => o.error); if (failed) throw new Error(failed.error!.message) }
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `combine-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

/** A picture of coloured noise, which cannot be packed small. */
function png(side: number): Buffer {
  const chunk = (name: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(name), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(side); head.writeUInt32BE(side, 4); head.set([8, 2], 8)
  const rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.from([0]), randomBytes(side * 3)])))
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}
const large = png(320)

async function connect(url: string, name: string): Promise<void> {
  await page.getByRole('button', { name: 'New connection' }).first().click()
  const d = dialog('New connection')
  await d.getByLabel('Paste a connection URL').fill(url)
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByLabel('Name', { exact: true }).fill(name)
  if (await d.getByLabel(/Save password/).isEnabled()) await d.getByLabel(/Save password/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const ask = dialog(/^Connect to/)
  await ask.getByLabel(/^Password for/).fill('testpw')
  await ask.getByLabel('Save in the keychain').uncheck()
  await ask.getByRole('button', { name: 'Connect' }).click()
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-combine-'))
  const small = png(12)
  await sql(`DROP DATABASE IF EXISTS combine_shop; CREATE DATABASE combine_shop; USE combine_shop;
    CREATE TABLE customers (id int PRIMARY KEY, name varchar(60), zip varchar(10), photo longblob);
    INSERT INTO customers VALUES (1, 'Asha Rao', '01234', 0x${small.toString('hex')}), (2, 'Ben Okafor', '5.10', 0x${large.toString('hex')}), (3, 'Mei Lin', NULL, NULL);`)
  await client.db('combine_visits').dropDatabase()
  await client.db('combine_visits').collection('visits').insertMany(Array.from({ length: 30 }, (_, i) => ({ customerId: 1 + (i % 2), page: `/p${i}`, seconds: i * 2 })))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await sql('DROP DATABASE IF EXISTS combine_shop').catch(() => {})
  await db.close()
  await client.db('combine_visits').dropDatabase()
  await client.close()
  await rm(folder, { recursive: true, force: true })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('shows a picture that is kept in a cell, also a large one', async () => {
  await connect('mysql://root:testpw@127.0.0.1:33061/combine_shop', 'Shop')
  await page.getByRole('treeitem', { name: /customers/ }).click()
  await panel().getByRole('gridcell', { name: 'Asha Rao', exact: true }).waitFor()
  await panel().getByRole('button', { name: 'Value', exact: true }).click()
  await panel().getByRole('gridcell', { name: /^0x89504E47/ }).first().click()
  const picture = panel().getByRole('img', { name: 'Picture in photo' })
  await panel().getByText('PNG, 12 × 12').waitFor()
  await panel().getByRole('gridcell', { name: /^0x89504E47/ }).nth(1).click()
  await panel().getByRole('button', { name: 'Show the picture' }).click()
  await panel().getByText('PNG, 320 × 320').waitFor()
  expect(await picture.evaluate((i) => (i as unknown as { complete: boolean }).complete)).toBe(true)
  await shot('picture')
  const path = join(folder, 'saved.png')
  await app.evaluate(({ dialog: d }, filePath) => { d.showSaveDialog = async () => ({ canceled: false, filePath }) }, path)
  await panel().getByRole('button', { name: 'Save as a file' }).click()
  await page.getByText('Saved', { exact: true }).waitFor()
  expect((await readFile(path)).equals(large)).toBe(true)
  await panel().getByRole('gridcell', { name: 'Mei Lin', exact: true }).click()
  expect(await picture.count()).toBe(0)
})

it('joins a MySQL table with a MongoDB collection', async () => {
  await panel().getByRole('button', { name: 'Export' }).click()
  await panel().getByRole('menuitem', { name: 'Combine with other data…' }).click()
  const d = dialog('Combine with other data')
  await d.getByLabel('Name of the place').fill('Shop and visits')
  await shot('dialog')
  await d.getByRole('button', { name: 'Add' }).click()
  await page.getByText(/^Added customers, 3 rows\. Now add/).waitFor()
  await connect('mongodb://root:testpw@127.0.0.1:27018/combine_visits?authSource=admin', 'Visits')
  await page.getByRole('treeitem', { name: /visits/ }).filter({ hasText: /^visits/ }).last().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Combine with other data…' }).click()
  await expect.poll(() => d.getByLabel('Put it in').locator('option:checked').innerText()).toBe('Shop and visits')
  await d.getByLabel('Name of the table there').fill('Customers')
  await d.getByRole('button', { name: 'Add' }).click()
  await d.getByText('There is already a table called customers. Choose another name.').waitFor()
  await d.getByLabel('Name of the table there').fill('visits')
  await d.getByRole('button', { name: 'Add' }).click()
  await page.getByText(/^Added visits, 30 rows\. Run the query/).waitFor()
  const editor = panel().locator('.cm-content')
  expect((await editor.innerText()).trim()).toBe('SELECT *\nFROM customers\nJOIN visits ON visits.customerId = customers.id\nLIMIT 100;'.replace('visits.customerId', 'visits."customerId"'))
  await editor.click()
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByText('30 rows', { exact: true }).waitFor()
  // Text that looks like a number stays as it was.
  expect(await panel().getByRole('gridcell', { name: '01234', exact: true }).count()).toBeGreaterThan(0)
  expect(await panel().getByRole('gridcell', { name: '5.10', exact: true }).count()).toBeGreaterThan(0)
  await shot('joined')
})

it('reads the tables again', async () => {
  await sql("INSERT INTO combine_shop.customers (id, name) VALUES (4, 'Liv Berg')")
  await client.db('combine_visits').collection('visits').insertOne({ customerId: 4, page: '/new', seconds: 1, device: 'phone' })
  await page.getByRole('treeitem', { name: /^Shop and visits/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Read its tables again' }).click()
  await page.getByText('2 tables are up to date, 35 rows').waitFor()
  await panel().locator('.cm-content').click()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('SELECT c.name, v.page, v.device FROM visits v JOIN customers c ON c.id = v."customerId" WHERE v.device IS NOT NULL')
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByRole('gridcell', { name: 'Liv Berg', exact: true }).waitFor()
})

it('changes several places of a query at once', async () => {
  await panel().locator('.cm-content').click()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('SELECT name FROM name WHERE name = 1')
  await page.keyboard.press(`${mod}+Home`)
  for (let i = 0; i < 9; i++) await page.keyboard.press('ArrowRight')
  // The first press selects the word at the cursor, and each one after that the next.
  for (let i = 0; i < 3; i++) await page.keyboard.press(`${mod}+d`)
  await page.keyboard.type('zip')
  expect((await panel().locator('.cm-content').innerText()).trim()).toBe('SELECT zip FROM zip WHERE zip = 1')
})

it('has settings for proxies, AWS and start-up SQL', async () => {
  await page.getByRole('treeitem', { name: /^Shop\b(?! and)/ }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  const d = dialog('Edit connection')
  await d.getByText('Proxy', { exact: true }).click()
  await d.getByLabel(/^Connect through a proxy/).check()
  await d.getByLabel('Proxy host').fill('127.0.0.1')
  await d.getByLabel('Proxy port').fill('1')
  await d.getByLabel('Password', { exact: true }).fill('testpw')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText('The proxy at 127.0.0.1:1 cannot be reached.').waitFor()
  await d.getByText('Encryption, timeouts and start-up SQL').click()
  await d.getByLabel(/^Start-up SQL/).scrollIntoViewIfNeeded()
  await shot('settings')
  await d.getByLabel(/^Connect through a proxy/).uncheck()
  await d.getByLabel(/^Start-up SQL/).fill('SET nonsense = 1')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/The start-up SQL of this connection failed/).waitFor()
  await d.getByLabel(/^Sign in with AWS/).check()
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/The region cannot be told from this host/).waitFor()
  expect(await d.getByLabel('Password', { exact: true }).count()).toBe(0)
  await d.getByLabel('AWS profile').scrollIntoViewIfNeeded()
  await shot('aws')
  await d.getByRole('button', { name: 'Cancel' }).click()
  expect(problems).toEqual([])
})
