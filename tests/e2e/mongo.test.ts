import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MongoClient, ObjectId } from 'mongodb'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
let app: ElectronApplication
let page: Page
let folder: string
const client = new MongoClient('mongodb://root:testpw@127.0.0.1:27018/')
const db = client.db('mongo_shop')
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `mongo-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-mongo-'))
  await db.dropDatabase()
  const asha = new ObjectId()
  const cities = ['Pune', 'Mumbai', 'Lagos', 'Taipei', 'Oslo']
  await db.collection('orders').insertMany(Array.from({ length: 640 }, (_, i) => ({
    number: 1001 + i, customer: { name: ['Asha Rao', 'Ben Okafor', 'Mei Lin', 'Liv Berg'][i % 4], city: cities[i % 5] }, status: ['paid', 'new', 'shipped'][i % 3], total: 12.5 + (i * 37) % 400,
    items: Array.from({ length: 1 + (i % 3) }, (__, n) => ({ sku: `SKU-${(i + n) % 20}`, qty: 1 + n })), placedAt: new Date(Date.UTC(2026, 0, 1, i)), ...(i % 7 === 0 ? { note: 'Gift wrap' } : {}), customerId: asha,
  })))
  await db.collection('orders').createIndex({ status: 1, placedAt: -1 })
  await db.collection('customers').insertOne({ _id: asha, name: 'Asha Rao' })
  await client.db('mongo_shop_copy').dropDatabase()
  await client.db('mongo_shop_copy').createCollection('orders')
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await db.dropDatabase()
  await client.close()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('connects with a pasted URL', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByLabel('Paste a connection URL').fill('mongodb://root:testpw@127.0.0.1:27018/mongo_shop?authSource=admin')
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByText('Filled in MongoDB at 127.0.0.1').waitFor()
  expect(await d.getByLabel('Options').inputValue()).toBe('authSource=admin')
  await d.getByLabel('Name').fill('Shop')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to MongoDB 8/).waitFor()
  await shot('connect')
  if (await d.getByLabel(/Save password/).isEnabled()) await d.getByLabel(/Save password/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /orders/ }).waitFor()
})

it('browses, filters and edits documents', async () => {
  await page.getByRole('treeitem', { name: /orders/ }).click()
  await panel().getByRole('gridcell', { name: '1001', exact: true }).waitFor()
  await shot('table')
  await panel().getByRole('button', { name: 'Filter' }).click()
  await panel().getByLabel('MongoDB filter').fill('{ "customer.city": "Oslo", total: { $gt: 300 } }')
  await panel().getByRole('button', { name: 'Apply' }).click()
  const wanted = await db.collection('orders').countDocuments({ 'customer.city': 'Oslo', total: { $gt: 300 } })
  await panel().getByText(`1 to ${wanted} of ${wanted}`, { exact: true }).waitFor()
  const first = (await db.collection('orders').find({ 'customer.city': 'Oslo', total: { $gt: 300 } }).sort({ _id: 1 }).limit(1).toArray())[0]!
  const cell = panel().getByRole('gridcell', { name: first['status'] as string, exact: true }).first()
  await cell.dblclick()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('returned')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  const review = dialog('Save 1 change?')
  await review.getByText(/db\.orders\.updateOne\(\{ _id: ObjectId/).waitFor()
  await review.getByText(/no replica set/).waitFor()
  await shot('review')
  await review.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await db.collection('orders').findOne({ _id: first._id }))!['status']).toBe('returned')
  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByText('status, placedAt (descending)').waitFor()
  await shot('structure')
})

it('runs commands, with a hint while typing and a chart', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.type('db.ord')
  await page.getByRole('option', { name: 'orders' }).waitFor()
  // The editor takes Enter for a new line in the first 75 ms, so that a list that opens late catches nobody out.
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  expect(await editor.innerText()).toContain('db.orders')
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('// Sales by city\ndb.orders.aggregate([\n  { $group: { _id: "$customer.city", total: { $sum: "$total" }, orders: { $sum: 1 } } },\n  { $sort: { total: -1 } }\n])')
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByRole('gridcell', { name: 'Oslo', exact: true }).waitFor()
  await shot('aggregate')
  expect(await panel().getByRole('button', { name: 'Explain' }).count()).toBe(0)
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('db.orders.deleteMany({})')
  await page.keyboard.press(`${mod}+Enter`)
  await dialog('Run this statement?').getByText('It deletes every document, because its filter is empty.').waitFor()
  await dialog('Run this statement?').getByRole('button', { name: 'Cancel' }).click()
})

it('makes and drops a collection, and offers only what works', async () => {
  await page.getByRole('treeitem', { name: 'mongo_shop', exact: true }).click({ button: 'right' })
  const items = await page.getByRole('menuitem').allInnerTexts()
  expect(items).toEqual(expect.arrayContaining(['Show diagram', 'Compare with…', 'Back up…', 'Restore from a file…']))
  expect(items.join()).not.toMatch(/table|Migrations|Check up/)
  await page.getByRole('menuitem', { name: 'New collection…' }).click()
  await dialog('New collection').getByLabel('Name').fill('notes')
  await dialog('New collection').getByRole('button', { name: 'Create' }).click()
  await page.getByRole('treeitem', { name: /notes/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Drop…' }).click()
  const d = dialog('Drop notes?')
  await d.getByRole('textbox').fill('notes')
  await d.getByRole('button', { name: 'Drop collection' }).click()
  await expect.poll(async () => (await db.listCollections().toArray()).map((c) => c.name).sort()).toEqual(['customers', 'orders'])
})

it('draws what belongs together', async () => {
  await page.getByRole('treeitem', { name: 'mongo_shop', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Show diagram' }).click()
  await panel().getByText('customerId').first().waitFor()
  await page.waitForTimeout(300)
  await shot('diagram')
})

it('backs up the database, restores it into another one and compares the two', async () => {
  const other = client.db('mongo_shop_copy')
  const file = join(folder, 'shop.js')
  try {
    await app.evaluate(({ dialog: d }, filePath) => {
      d.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath })) as never
      d.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [filePath] })) as never
    }, file)
    await page.getByRole('treeitem', { name: 'mongo_shop', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Back up…' }).click()
    await shot('backup')
    await dialog('Back up mongo_shop').getByRole('button', { name: 'Choose where to save' }).click()
    await page.getByText('Backed up to shop.js').waitFor()
    expect(await readFile(file, 'utf8')).toContain('db.orders.insertMany([')

    await other.collection('orders').drop()
    await page.getByRole('treeitem', { name: 'mongo_shop_copy', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Restore from a file…' }).click()
    const d = dialog('Restore into mongo_shop_copy')
    await d.getByRole('button', { name: 'Choose file' }).click()
    await shot('restore')
    await d.getByRole('button', { name: 'Restore', exact: true }).click()
    await page.getByText(/Restored into mongo_shop_copy/).waitFor()
    expect(await other.collection('orders').countDocuments()).toBe(640)

    await other.collection('orders').dropIndex('status_1_placedAt_-1')
    await page.getByRole('treeitem', { name: 'mongo_shop', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Compare with…' }).click()
    await panel().getByLabel('Make this: database').selectOption('mongo_shop_copy')
    await panel().getByRole('button', { name: 'Compare', exact: true }).click()
    await panel().getByText('Index status_1_placedAt_-1 is missing').waitFor()
    await shot('compare')
    await panel().getByRole('button', { name: /Write commands for Shop/ }).click()
    await panel().getByText('db.orders.createIndex').waitFor()
  } finally { await other.dropDatabase() }
})

it('fills a collection with test data', async () => {
  await page.getByRole('treeitem', { name: /^orders/ }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Fill with test data…' }).click()
  const d = dialog('Fill orders with test data')
  await d.getByText('items[].sku').waitFor()
  await shot('test-data')
  await d.getByRole('button', { name: /^Add 100/ }).click()
  await expect.poll(() => db.collection('orders').countDocuments()).toBe(740)
})

it('logs no errors in the interface', () => expect(problems).toEqual([]))
