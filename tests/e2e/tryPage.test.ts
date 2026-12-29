import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, resolve } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' }
const root = resolve('out/web')
let server: Server
let browser: Browser
let page: Page
const problems: string[] = []

beforeAll(async () => {
  if (!existsSync(join(root, 'index.html'))) throw new Error('Run npm run build:web first.')
  server = createServer((request, response) => {
    const path = new URL(request.url!, 'http://localhost').pathname
    readFile(join(root, path === '/' ? 'index.html' : path)).then((body) => { response.setHeader('content-type', TYPES[path === '/' ? '.html' : extname(path)] ?? 'application/octet-stream'); response.end(body) }, () => { response.statusCode = 404; response.end() })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  browser = await chromium.launch(existsSync('/opt/pw-browsers/chromium') ? { executablePath: '/opt/pw-browsers/chromium', args: ['--no-proxy-server'] } : { channel: 'chrome' })
  page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  page.setDefaultTimeout(10_000)
  page.on('pageerror', (e) => problems.push(e.message))
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)
})
afterAll(async () => { await browser?.close(); server?.close() })

it('keeps a pivot table above the buttons in a small window', async () => {
  await page.getByText('customers', { exact: true }).first().waitFor()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByRole('button', { name: 'Pivot' }).click()
  const table = (await page.locator('.pivot > .grid-wrap').boundingBox())!
  const buttons = (await page.getByRole('button', { name: 'Pivot' }).boundingBox())!
  expect(table.height).toBeGreaterThan(100)
  expect(table.y + table.height).toBeLessThanOrEqual(buttons.y)
})

it('fills a table with test data in the browser', async () => {
  await page.getByText('customers', { exact: true }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Fill with test data…' }).click()
  await page.getByRole('button', { name: /Add 100 rows/ }).click()
  await page.getByText('Added 100 rows to customers').waitFor()
  expect(problems).toEqual([])
})
