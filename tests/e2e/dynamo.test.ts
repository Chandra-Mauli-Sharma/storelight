import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { DynamoSession } from '../../src/core/dynamo'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
let app: ElectronApplication
let page: Page
let folder: string
let server: DynamoSession
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `dynamo-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const read = async (sql: string): Promise<unknown[][]> => (await server.execute(sql, { maxRows: 10_000 }))[0]!.rows
const tables = async () => (await read('ListTables')).flat().filter((n) => /^(?:shop-|products|new-table)/.test(String(n)))
const clean = async () => { for (const t of await tables()) await read(`DeleteTable { "TableName": "${String(t)}" }`) }
const menuOn = async (name: string | RegExp): Promise<string[]> => {
  await page.getByRole('treeitem', { name }).click({ button: 'right' })
  return page.getByRole('menuitem').allInnerTexts()
}
const write = async (text: string): Promise<void> => {
  await panel().locator('.cm-content').click()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText(text)
  await page.keyboard.press('Escape')
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-dynamo-'))
  server = await DynamoSession.open({ profile: {
    id: 'x', name: 'x', engine: 'dynamo', host: '127.0.0.1', port: 18000, user: 'a', database: '', environment: 'development', readOnly: false, tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' },
    ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
  }, secrets: {}, database: '' })
  await clean()
  await read(`CreateTable { "TableName": "shop-orders", "BillingMode": "PAY_PER_REQUEST", "KeySchema": [{ "AttributeName": "customer", "KeyType": "HASH" }, { "AttributeName": "number", "KeyType": "RANGE" }],
    "AttributeDefinitions": [{ "AttributeName": "customer", "AttributeType": "S" }, { "AttributeName": "number", "AttributeType": "N" }, { "AttributeName": "status", "AttributeType": "S" }],
    "GlobalSecondaryIndexes": [{ "IndexName": "by-status", "KeySchema": [{ "AttributeName": "status", "KeyType": "HASH" }], "Projection": { "ProjectionType": "ALL" } }] }`)
  await server.insertAll(
    Array.from({ length: 640 }, (_, i) => `INSERT INTO "shop-orders" VALUE {'customer': '${['Asha Rao', 'Ben Okafor', 'Mei Lin'][i % 3]}', 'number': ${1001 + i}, 'status': '${['paid', 'new', 'shipped', 'paid'][i % 4]}', 'total': ${12.5 + (i * 37) % 400}, 'tags': <<'${['web', 'app'][i % 2]}'${i % 5 ? '' : ", 'gift'"}>>, 'address': {'city': '${['Pune', 'Lagos', 'Osaka'][i % 3]}', 'floor': ${i % 9}}${i % 4 ? '' : `, 'note': 'call first'`}}`),
    Array.from({ length: 640 }, (_, i) => String(i)),
  )
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
}, 60_000)
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await clean()
  await server.close()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}, 30_000)
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('connects to a region or to a server on this computer', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  const url = d.getByLabel('Paste a connection URL')
  await url.fill('dynamodb://ap-south-1?profile=work')
  await url.press('Enter')
  await d.getByText('Filled in DynamoDB at ap-south-1').waitFor()
  expect(await d.getByLabel('AWS profile').inputValue()).toBe('work')
  expect(await d.getByLabel('Port', { exact: true }).count()).toBe(0)
  await shot('region')
  await d.getByLabel('Region or host').fill('127.0.0.1')
  await d.getByLabel('Port', { exact: true }).fill('18000')
  await d.getByLabel('Region it stands for').fill('ap-south-1')
  await d.getByLabel('Access key ID').fill('local')
  await d.getByLabel('Name').fill('Shop')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText('Connected to DynamoDB. The connection is not encrypted.').waitFor()
  await shot('connect')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^shop-orders/ }).waitFor()
})

it('browses, filters and edits items', async () => {
  await page.getByRole('treeitem', { name: /^shop-orders/ }).click()
  await panel().getByRole('gridcell', { name: 'Asha Rao', exact: true }).or(panel().getByRole('gridcell', { name: 'Ben Okafor', exact: true })).or(panel().getByRole('gridcell', { name: 'Mei Lin', exact: true })).first().waitFor()
  await shot('table')
  await panel().getByRole('button', { name: 'Count exactly' }).click()
  await panel().getByText(/of 640/).waitFor()
  await panel().getByRole('button', { name: 'Filter' }).click()
  await panel().getByLabel('SQL condition').fill(`"customer" = 'Asha Rao' AND "total" > 300`)
  await panel().getByRole('button', { name: 'Apply' }).click()
  const { length } = await read(`SELECT * FROM "shop-orders" WHERE "customer" = 'Asha Rao' AND "total" > 300`)
  await panel().getByText(`1 to ${length} of ${length}`, { exact: true }).waitFor()
  const cell = panel().getByRole('gridcell', { name: 'paid', exact: true }).first()
  await cell.dblclick()
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.insertText('returned')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  const review = dialog('Save 1 change?')
  await review.getByText(/AND "status" = 'paid'/).waitFor()
  await review.getByText(/These run together/).waitFor()
  await shot('review')
  await review.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await read(`SELECT "number" FROM "shop-orders"."by-status" WHERE "status" = 'returned'`)).length).toBe(1)
  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByText(/Only the key of a table is fixed/).waitFor()
  await panel().getByRole('cell', { name: 'by-status', exact: true }).waitFor()
  await shot('structure')
})

it('runs queries and operations, with hints while typing', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.type('SELECT * FROM shop')
  await page.getByRole('option', { name: /^shop-orders table/ }).waitFor()
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await page.keyboard.type(' WHERE stat')
  await page.getByRole('option', { name: /^status/ }).waitFor()
  await shot('hints')
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await page.keyboard.type(" = 'returned'")
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByRole('gridcell', { name: 'returned', exact: true }).waitFor()
  await shot('query')
  for (const name of ['Explain', 'Format', 'Build']) expect(await panel().getByRole('button', { name, exact: true }).count()).toBe(0)
  await write('Scan { "TableName": "shop-orders", "Select": "COUNT" }')
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByRole('gridcell', { name: '640', exact: true }).waitFor()
  await write('SELECT * FORM "shop-orders"')
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByText(/Names go in double quotes/).waitFor()
  await shot('mistake')
  await write('DeleteTable { "TableName": "shop-orders" }')
  await page.keyboard.press(`${mod}+Enter`)
  await dialog('Run this statement?').getByText('It permanently deletes a table with every item in it.').waitFor()
  await dialog('Run this statement?').getByRole('button', { name: 'Cancel' }).click()
})

it('makes a table from a file and drops it, and offers only what works', async () => {
  const file = join(folder, 'products.csv')
  await writeFile(file, 'sku,price,tags\nA1,12.5,"[""new"",""red""]"\nA2,3,\n')
  await app.evaluate(({ dialog: d }, path) => { d.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] }) }, file)
  expect((await menuOn(/^tables/)).join()).not.toMatch(/Back up|Compare|diagram|New view|Find…|Copy tables/)
  await shot('menu')
  await page.getByRole('menuitem', { name: 'New table from a file…' }).click()
  const d = dialog('Import products.csv into a new table')
  await d.getByText(/The server takes each item on its own/).waitFor()
  await shot('import')
  await d.getByRole('button', { name: 'Import', exact: true }).click()
  await panel().getByRole('gridcell', { name: '["new", "red"]' }).waitFor()
  await shot('imported')
  const offered = await menuOn(/^products/)
  for (const name of ['Rename…', 'Empty…']) expect(offered).not.toContain(name)
  await page.getByRole('menuitem', { name: 'Drop…' }).click()
  const drop = dialog('Drop products?')
  await drop.getByText('This deletes the table and every item in it.', { exact: false }).waitFor()
  await drop.getByRole('textbox').fill('products')
  await drop.getByRole('button', { name: 'Drop table' }).click()
  await expect.poll(tables, { timeout: 8000 }).toEqual(['shop-orders'])
  await menuOn(/^tables/)
  await page.getByRole('menuitem', { name: 'New table…' }).click()
  await panel().locator('.cm-content').getByText(/PAY_PER_REQUEST/).waitFor()
  await page.keyboard.press(`${mod}+Enter`)
  await expect.poll(tables, { timeout: 8000 }).toEqual(['new-table', 'shop-orders'])
})

it('logs no errors in the interface', () => expect(problems).toEqual([]))
