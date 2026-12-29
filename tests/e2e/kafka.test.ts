import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `kafka-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const kafka = async (script: string): Promise<string> => (await promisify(execFile)('docker', ['exec', 'tests-kafka-1', 'bash', '-c', `cd /opt/kafka/bin && ${script.replaceAll('$B', '--bootstrap-server localhost:9092')}`])).stdout
const T = 'shop.orders'

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-kafka-'))
  await kafka(`./kafka-topics.sh $B --delete --if-exists --topic '${T}|shop.new'`)
  await kafka(`./kafka-topics.sh $B --create --topic ${T} --partitions 3`)
  await kafka(`(for i in $(seq 1 500); do echo "customer-$((i % 7)):{\\"id\\": $i, \\"status\\": \\"$([ $((i % 3)) = 0 ] && echo paid || echo open)\\", \\"total\\": $((i * 7 % 900)), \\"address\\": {\\"city\\": \\"Pune\\"}}"; done) | ./kafka-console-producer.sh $B --topic ${T} --property parse.key=true --property key.separator=:`)
  await kafka(`./kafka-console-consumer.sh $B --topic ${T} --group billing --from-beginning --max-messages 200 >/dev/null 2>&1`)
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
}, 60_000)
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await kafka(`./kafka-topics.sh $B --delete --if-exists --topic '${T}|shop.new'`).catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

const query = async (sql: string): Promise<void> => {
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await editor.fill(sql)
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
}
const menu = async (name: string | RegExp, item: string | RegExp): Promise<void> => {
  await page.getByRole('treeitem', { name }).first().click({ button: 'right' })
  await page.waitForTimeout(150)
  await page.getByRole('menuitem', { name: item }).click()
}

it('connects, and shows the newest messages of a topic', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByLabel('Paste a connection URL').fill('kafka://127.0.0.1:19092')
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByText(/Filled in .*Kafka at 127.0.0.1/).waitFor()
  await d.getByLabel('Name', { exact: true }).fill('Events')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to .*Kafka/).waitFor()
  await shot('connect')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^shop\.orders/ }).click()
  await panel().getByRole('gridcell', { name: /"id": 500/ }).waitFor()
  await shot('topic')
  await panel().getByRole('gridcell', { name: /"id": 500/ }).click({ button: 'right' })
  await shot('row-menu')
  await page.keyboard.press('Escape')
})

it('filters by a field inside the messages, and sends one from the table', async () => {
  await panel().getByRole('button', { name: 'Filter' }).click()
  await panel().getByLabel('SQL condition').fill("value.status = 'paid' AND value.total > 850")
  await panel().getByRole('button', { name: 'Apply' }).click()
  await panel().getByRole('button', { name: 'Filter (1)' }).waitFor()
  await panel().getByRole('gridcell', { name: /"status": "paid"/ }).first().waitFor()
  await page.waitForTimeout(300)
  expect(await panel().getByRole('gridcell', { name: /"status": "open"/ }).count()).toBe(0)
  await shot('filter')
  await panel().getByRole('button', { name: 'Add message' }).click()
  await panel().getByRole('gridcell').nth(6 * 6 + 3).dblclick()
  await page.keyboard.type('customer-9')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await page.keyboard.type('{"id": 777, "status": "paid", "total": 899}')
  await page.keyboard.press('Enter')
  await shot('add')
  await panel().getByRole('button', { name: /^(Review|Save)/ }).click()
  await page.waitForTimeout(250)
  await shot('review')
  await page.getByRole('dialog').getByRole('button', { name: /^(Save|Run|Send|Apply)/ }).click()
  await panel().getByRole('gridcell', { name: /"id": 777/ }).waitFor()
})

it('runs queries, with help while typing', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await query("SELECT key, value.total, value.address.city, time FROM shop.orders WHERE value.status = 'paid' ORDER BY time LIMIT 20")
  await panel().getByRole('gridcell', { name: 'Pune' }).first().waitFor()
  await shot('query')
  await query('SELECT * FROM shop.orders WHERE total > 5')
  await panel().getByText(/value\.total/).last().waitFor()
  await shot('mistake')
  await query('DROP TOPIC shop.orders')
  await page.getByRole('dialog').getByText(/permanently deletes the topic/).waitFor()
  await shot('danger')
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
})

it('shows who reads a topic', async () => {
  await menu(/^shop\.orders/, 'Who reads it')
  await panel().getByRole('gridcell', { name: 'billing' }).first().waitFor()
  await shot('readers')
  await page.getByRole('treeitem', { name: /^shop\.orders/ }).first().click({ button: 'right' })
  await page.waitForTimeout(200)
  await shot('menu')
  await page.keyboard.press('Escape')
  await page.getByRole('treeitem', { name: 'Events', exact: true }).click({ button: 'right' })
  await page.waitForTimeout(200)
  await shot('menu-connection')
  await page.keyboard.press('Escape')
})

it('listens to a topic and sends to it', async () => {
  await menu(/^shop\.orders/, 'Listen to new messages')
  await shot('live-start')
  await panel().getByRole('button', { name: 'Listen' }).click()
  await panel().getByText('Listening').first().waitFor()
  await panel().getByLabel('Message to send').fill('{"id": 501}')
  await panel().getByRole('button', { name: 'Send' }).click()
  await panel().getByText('{"id": 501}').first().waitFor()
  await shot('live')
})

it('exports a topic', async () => {
  const file = join(folder, 'orders.csv')
  await app.evaluate(({ dialog: d }, filePath) => { d.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath })) as never }, file)
  await page.getByRole('tab', { name: /^shop\.orders/ }).first().click()
  await panel().getByRole('button', { name: /^Export/ }).click()
  await page.waitForTimeout(200)
  await shot('export')
  await page.getByRole('menuitem', { name: /CSV/ }).first().click()
  await expect.poll(() => readFile(file, 'utf8').catch(() => ''), { timeout: 8000 }).toContain('"status"')
})

it('has no errors', () => { expect(problems).toEqual([]) })
