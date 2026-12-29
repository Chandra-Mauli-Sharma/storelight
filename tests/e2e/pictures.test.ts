import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

let app: ElectronApplication
let page: Page
let folder: string
let file: string
let service: Server
type Part = { type: string; text?: string; source?: { media_type: string; data: string } }
const asked: { messages: { role: string; content: string | Part[] }[] }[] = []
const panel = () => page.locator('.tab-panel[data-active]')
const ask = () => page.getByRole('complementary', { name: 'Ask AI' })
const icon = join(import.meta.dirname, '../../build/icon.png')
const picturesIn = (m: { content: string | Part[] }): number => (typeof m.content === 'string' ? 0 : m.content.filter((p) => p.type === 'image').length)

beforeAll(async () => {
  // It stands in for Claude, and answers every question with the same words.
  service = createServer((req, res) => {
    let text = ''
    req.on('data', (d) => { text += d }).on('end', () => {
      if (req.url!.includes('/models')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'claude-opus-5-6', type: 'model' }], has_more: false, first_id: null, last_id: null }))
      asked.push(JSON.parse(text) as (typeof asked)[number])
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (type: string, value: object): void => void res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
      event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `Answer ${asked.length}.` } })
      event('content_block_stop', { index: 0 })
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } })
      event('message_stop', {})
      res.end()
    })
  })
  await new Promise<void>((done) => service.listen(0, '127.0.0.1', done))
  folder = await mkdtemp(join(tmpdir(), 'db-client-pictures-'))
  file = join(folder, 'shop.sqlite')
  const db = new DatabaseSync(file)
  db.exec("CREATE TABLE pens (code TEXT, name TEXT COLLATE NOCASE, price INTEGER DEFAULT 1); INSERT INTO pens VALUES ('1', 'red', 2), ('2', 'blue', NULL); CREATE INDEX by_name ON pens (name)")
  db.close()
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CLAUDE_URL: `http://127.0.0.1:${(service.address() as AddressInfo).port}` } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  await page.getByRole('button', { name: 'New connection' }).first().click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByRole('radio', { name: 'SQLite' }).click()
  await d.getByLabel('Paste a connection URL to fill in the form').fill(`sqlite://${file}`)
  await page.keyboard.press('Enter')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await d.waitFor({ state: 'detached' })
})
afterAll(async () => {
  app?.process().kill()
  service?.closeAllConnections()
  service?.close()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('gives a SQLite table a primary key and another type, with its rows and its index', async () => {
  await page.getByRole('treeitem', { name: /^pens/ }).click()
  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByRole('button', { name: 'Change structure' }).click()
  const d = page.getByRole('dialog', { name: 'Change pens' })
  await d.getByLabel('Column 1 is in the primary key').check()
  await d.getByLabel('Type of column 1').fill('integer')
  await d.getByLabel('Default of column 3').fill('5')
  await d.getByText('the table is made again with all its rows').waitFor()
  if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/rebuild.png` })
  await d.getByRole('button', { name: 'Save changes' }).click()
  const sure = page.getByRole('dialog', { name: 'Run this statement?' })
  await sure.waitFor()
  if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/sure.png` })
  await sure.getByRole('button', { name: /^Run/ }).click()
  await d.waitFor({ state: 'detached' })
  const db = new DatabaseSync(file)
  expect(db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table'").get()!['sql']).toBe('CREATE TABLE "pens" (code integer NOT NULL, name TEXT COLLATE NOCASE, price INTEGER DEFAULT 5,\n  PRIMARY KEY ("code"))')
  expect(db.prepare('SELECT count(*) AS n FROM pens').get()!['n']).toBe(2)
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").get()!['name']).toBe('by_name')
  db.close()
})

it('sends pictures along with a question, smaller than they were', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').press('ControlOrMeta+i')
  await ask().getByLabel('API key').fill('test-key-1')
  await ask().getByRole('button', { name: 'Save' }).click()
  await ask().locator('input[type=file]').setInputFiles([icon, join(import.meta.dirname, '../../docs/images/table.png')])
  await ask().getByAltText('Picture 2 for the question').waitFor()
  await ask().getByRole('button', { name: 'Leave picture 2 out' }).click()
  await ask().getByLabel('Your question').fill('What is in this picture?')
  if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/picture.png` })
  await ask().getByLabel('Your question').press('Enter')
  await ask().getByText('Answer 1.').waitFor()
  const [first] = asked[0]!.messages
  expect(picturesIn(first!)).toBe(1)
  const { media_type: type, data } = (first!.content as Part[])[0]!.source!
  expect(type).toMatch(/^image\/(?:png|jpeg)$/)
  const size = await page.evaluate(async (url) => { const i = new Image(); i.src = url; await i.decode(); return Math.max(i.width, i.height) }, `data:${type};base64,${data}`)
  expect(size).toBeLessThanOrEqual(1568)
  // It is gone from the form, and stays with its question.
  expect(await ask().getByAltText('Picture 1 for the question').count()).toBe(0)
  await ask().getByAltText('Picture 1 of the question').waitFor()
})

it('takes a pasted picture, and sends the earlier one again with the next question', async () => {
  const pasted = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 40
    canvas.getContext('2d')!.fillRect(0, 0, 40, 40)
    const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!)))
    const data = new DataTransfer()
    data.items.add(new File([blob], 'shot.png', { type: 'image/png' }))
    return document.querySelector('.ask-form textarea')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  expect(pasted).toBe(false)
  await ask().getByAltText('Picture 1 for the question').waitFor()
  await ask().getByLabel('Your question').fill('And this one?')
  await ask().getByRole('button', { name: 'Ask', exact: true }).click()
  await ask().getByText('Answer 2.').waitFor()
  expect(asked[1]!.messages.map(picturesIn)).toEqual([1, 0, 1])
})
