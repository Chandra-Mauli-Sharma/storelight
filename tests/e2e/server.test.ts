import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createConnection, type Connection } from 'mysql2/promise'
import { chromium, devices, type Browser, type BrowserContextOptions, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { startServer } from '../../src/server/index'

const SHOTS = process.env['SHOTS']
const PASSWORD = 'a long password'
let browser: Browser
let running: Awaited<ReturnType<typeof startServer>>
let folder: string
let mysql: Connection
let admin: Page
let asha: Page
let tool: Client
let at: string
let told = ''
const problems: string[] = []
const shot = async (page: Page, name: string): Promise<void> => {
  if (!SHOTS) return
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(SHOTS, `team-${name}.png`), style: '.toasts { display: none !important }' })
}
const visit = async (path: string, extra: BrowserContextOptions = {}): Promise<Page> => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1, acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'], ...extra })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  await page.goto(at + path)
  return page
}
const panel = (page: Page) => page.locator('.tab-panel:not([hidden])')
const write = async (page: Page, sql: string): Promise<void> => {
  await panel(page).locator('.cm-content').click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText(sql)
}
const city = async (id: number): Promise<string> => ((await mysql.query('SELECT city FROM storefront.customers WHERE id = ?', [id]))[0] as { city: string }[])[0]!.city

beforeAll(async () => {
  mysql = await createConnection({ host: '127.0.0.1', port: 33061, user: 'root', password: 'testpw', multipleStatements: true })
  await mysql.query(`DROP DATABASE IF EXISTS storefront; CREATE DATABASE storefront; USE storefront; CREATE TABLE customers (id INT PRIMARY KEY, name VARCHAR(40), email VARCHAR(60), city VARCHAR(40));
    INSERT INTO customers VALUES (1, 'Asha', 'asha@shop.in', 'Pune'), (2, 'Ravi', 'ravi@shop.in', 'Goa'), (3, 'Meera', 'meera@shop.in', 'Delhi')`)
  folder = await mkdtemp(join(tmpdir(), 'storelight-team-page-'))
  running = await startServer({ folder, host: '127.0.0.1', port: 0, url: '', key: '', pages: resolve('out/team'), version: '9.9.9', tell: (t) => { told += `${t}\n` } })
  at = `http://127.0.0.1:${running.port}`
  browser = await chromium.launch(existsSync('/opt/pw-browsers/chromium') ? { executablePath: '/opt/pw-browsers/chromium' } : { channel: 'chrome' })
})
afterAll(async () => {
  await browser?.close()
  await running?.stop()
  await mysql?.query('DROP DATABASE IF EXISTS storefront')
  await mysql?.end()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

afterEach(async ({ task }) => { if (SHOTS && task.result?.state === 'fail') for (const [name, page] of Object.entries({ admin, asha })) if (page) { await shot(page, `failed-${name}`); console.log(name, await page.locator('.toasts').allInnerTexts(), problems) } })

it('lets the first administrator in with the link, and shares a connection without its password', async () => {
  admin = await visit(`/#invite=${/#invite=([\w-]+)/.exec(told)![1]!}`)
  await admin.getByRole('heading', { name: 'Welcome, Administrator' }).waitFor()
  await shot(admin, '1-welcome')
  await admin.getByLabel('Password').fill(PASSWORD)
  await admin.getByRole('button', { name: 'Save and go in' }).click()
  await admin.getByRole('heading', { name: 'No connections yet' }).waitFor()
  await admin.getByRole('main').getByRole('button', { name: /^Add a connection/ }).click()
  const d = admin.getByRole('dialog', { name: 'New connection' })
  expect(await d.getByRole('radio', { name: 'SQLite' }).count()).toBe(0)
  await d.getByLabel('Paste a connection URL').fill('mysql://root:testpw@127.0.0.1:33061/storefront')
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByRole('button', { name: 'Test' }).click()
  await d.getByText(/^Connected to MySQL/).waitFor()
  await d.getByRole('button', { name: 'Save', exact: true }).click()
  await admin.getByRole('dialog', { name: 'Who may use Shop' }).getByRole('button', { name: 'Cancel' }).click()
  await admin.getByRole('treeitem', { name: 'Shop', exact: true }).waitFor()
  expect(await readFile(join(folder, 'connections.json'), 'utf8')).not.toContain('testpw')
})

it('invites someone who may only ask for changes', async () => {
  await admin.getByRole('button', { name: 'Team', exact: true }).click()
  await panel(admin).getByRole('button', { name: 'People' }).click()
  await panel(admin).getByRole('button', { name: 'Invite someone' }).click()
  const d = admin.getByRole('dialog', { name: 'Invite someone' })
  await d.getByLabel('Name', { exact: true }).fill('Asha')
  await d.getByLabel(/^Email address/).fill('asha@shop.in')
  await d.getByRole('button', { name: 'Make a link' }).click()
  const l = admin.getByRole('dialog', { name: 'A link for Asha' })
  const link = await l.locator('code').innerText()
  await l.getByRole('button', { name: 'Copy link' }).click()
  await admin.getByText('Copied').waitFor()
  expect(await admin.evaluate(() => navigator.clipboard.readText())).toBe(link)
  await panel(admin).getByRole('listitem', { name: 'Asha' }).getByText('Has not signed in yet').waitFor()

  asha = await visit(new URL(link).hash.replace('#', '/#'))
  await asha.getByLabel('Password').fill(PASSWORD)
  await asha.getByRole('button', { name: 'Save and go in' }).click()
  await asha.getByText('An administrator chooses which databases you may use').waitFor()

  await panel(admin).getByRole('button', { name: 'Connections' }).click()
  await panel(admin).getByRole('listitem', { name: 'Shop' }).getByRole('button', { name: 'Who may use it' }).click()
  const w = admin.getByRole('dialog', { name: 'Who may use Shop' })
  await w.getByLabel('What Asha may do').selectOption('ask')
  await w.getByRole('group', { name: 'Asha' }).getByRole('button', { name: 'Hide some' }).click()
  await w.getByLabel('Columns, in any table').fill('email')
  await shot(admin, '2-access')
  await w.getByRole('button', { name: 'Save' }).click()
  await w.waitFor({ state: 'detached' })
  // It shows up on the other screen by itself.
  await asha.getByRole('main').getByText('You may read, and ask for changes').waitFor()
})

it('says why a connection does not open, without a form that only the app has', async () => {
  await asha.route('**/api/request', (route) => (route.request().postDataJSON().name === 'connect' ? route.fulfill({ json: { ok: false, error: { message: 'The server refused the connection.' } } }) : route.fallback()))
  await asha.getByRole('main').getByRole('button', { name: /^Shop/ }).click()
  await asha.locator('.toasts').getByText('The server refused the connection.').waitFor()
  expect(await asha.getByRole('button', { name: 'Edit connection' }).count()).toBe(0)
  await asha.unroute('**/api/request')
})

it('shows rows without what is hidden, and offers nothing that a page cannot do', async () => {
  await asha.getByRole('main').getByRole('button', { name: /^Shop/ }).click()
  await panel(asha).locator('.cm-content').waitFor()
  expect(await panel(asha).getByRole('button', { name: 'Ask AI' }).isVisible()).toBe(false)
  expect(await asha.getByRole('button', { name: 'MCP' }).isVisible()).toBe(false)
  await write(asha, 'SELECT * FROM customers ORDER BY id')
  await panel(asha).getByRole('button', { name: 'Run', exact: true }).click()
  await panel(asha).getByText('an administrator keeps some columns private. Open the table to see the others.').waitFor()
  await write(asha, 'SELECT id, name, city FROM customers ORDER BY id')
  await panel(asha).getByRole('button', { name: 'Run', exact: true }).click()
  await panel(asha).getByRole('gridcell', { name: 'Meera' }).waitFor()
  await asha.getByRole('treeitem', { name: /^customers/ }).click()
  await panel(asha).getByRole('gridcell', { name: 'Meera' }).waitFor()
  expect(await panel(asha).getByText('meera@shop.in').count()).toBe(0)
  await asha.getByRole('tab', { name: 'Query 1' }).click()
  await asha.getByRole('treeitem', { name: 'Shop', exact: true }).click({ button: 'right' })
  expect(await asha.getByRole('menuitem').allInnerTexts()).toEqual(['Disconnect', 'New query'])
  await asha.keyboard.press('Escape')
})

it('runs plugins in the page of the person who added them, and never as the server', async () => {
  const page = await fetch(`${at}/plugin.html`)
  expect(page.headers.get('content-security-policy')).toBe("sandbox allow-scripts; frame-ancestors 'self'")
  await asha.getByRole('button', { name: 'Search', exact: true }).click()
  await asha.getByLabel('Search tables and actions').fill('Plugins')
  await asha.keyboard.press('Enter')
  await asha.getByRole('dialog', { name: 'Plugins' }).getByRole('button', { name: 'Write one…' }).click()
  const d = asha.getByRole('dialog', { name: 'Add a plugin' })
  await d.getByLabel('Code of the plugin').fill(`storelight.about({ name: 'Look' })
storelight.editor({ name: 'Reach the server', async change() { try { await fetch('${at}/'); return 'reached' } catch { return 'SELECT 3' } } })`)
  await d.getByRole('button', { name: 'Add', exact: true }).click()
  await asha.getByRole('dialog', { name: 'Plugins' }).getByRole('listitem', { name: 'Look' }).waitFor()
  await asha.getByRole('dialog', { name: 'Plugins' }).getByRole('button', { name: 'Close' }).click()
  await panel(asha).locator('.toolbar').getByRole('button', { name: 'Plugins' }).click()
  await asha.getByRole('menuitem', { name: 'Reach the server' }).click()
  await expect.poll(() => panel(asha).locator('.cm-content').textContent()).toBe('SELECT 3')
  // Someone else does not get it.
  expect(await admin.getByRole('button', { name: 'Plugins' }).count()).toBe(0)
})

it('asks for a change, which a second person sees row by row and saves', async () => {
  await write(asha, "UPDATE customers SET city = 'Mumbai' WHERE id = 1")
  await panel(asha).getByRole('button', { name: 'Run', exact: true }).click()
  const d = asha.getByRole('dialog', { name: 'Ask for this change' })
  await d.getByLabel('Why is it needed?').fill('Asha moved in December')
  await shot(asha, '3-ask')
  await d.getByRole('button', { name: 'Ask', exact: true }).click()
  const sent = asha.getByRole('dialog', { name: 'Sent' })
  await sent.getByText('Mumbai').last().waitFor()
  await sent.getByRole('button', { name: 'Close' }).last().click()
  expect(await city(1)).toBe('Pune')

  await admin.getByText('A change waits for your answer').waitFor()
  await admin.getByRole('button', { name: 'Look' }).click()
  const request = panel(admin).getByRole('article', { name: 'Change by Asha' })
  await request.getByText('Asha moved in December').waitFor()
  await request.getByRole('region', { name: 'customers' }).getByText('Mumbai').waitFor()
  await shot(admin, '4-request')
  await request.getByRole('button', { name: 'Yes, save it' }).click()
  await asha.getByText('Administrator saved your change to Shop').waitFor()
  expect(await city(1)).toBe('Mumbai')
})

it('keeps a record, and takes a change back', async () => {
  await panel(admin).getByRole('button', { name: 'Record' }).click()
  const entry = panel(admin).getByRole('listitem').filter({ hasText: 'Asha in Shop' })
  await entry.getByText(/Administrator said yes/).click()
  await entry.getByText('Why: Asha moved in December').waitFor()
  await shot(admin, '5-record')
  await entry.getByRole('button', { name: 'Undo' }).click()
  await admin.getByRole('dialog', { name: 'Take this change back?' }).getByRole('button', { name: 'Take it back' }).click()
  await admin.getByText('Put back 1 row').waitFor()
  expect(await city(1)).toBe('Pune')
})

it('changes data on its own where that is allowed, and saves files', async () => {
  await admin.getByRole('treeitem', { name: 'Shop', exact: true }).click()
  await admin.getByRole('treeitem', { name: /^customers/ }).click()
  await panel(admin).getByRole('gridcell', { name: 'Goa' }).dblclick()
  await admin.keyboard.press('Control+a')
  await admin.keyboard.type('Panaji')
  await admin.keyboard.press('Enter')
  await panel(admin).getByRole('button', { name: 'Review and save' }).click()
  await admin.getByRole('dialog', { name: /^Save 1/ }).getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => city(2)).toBe('Panaji')
  await panel(admin).getByRole('button', { name: 'Export' }).click()
  const [file] = await Promise.all([admin.waitForEvent('download'), admin.getByRole('menuitem', { name: 'CSV' }).click()])
  expect(file.suggestedFilename()).toBe('customers.csv')
  expect(await readFile(await file.path(), 'utf8')).toContain('Panaji')
  await shot(admin, '6-table')
})

it('makes a form out of a query, which someone fills in without writing SQL', async () => {
  await admin.getByRole('button', { name: 'Team', exact: true }).click()
  await panel(admin).getByRole('button', { name: 'Forms' }).click()
  await panel(admin).getByText('No forms yet').waitFor()
  const make = async (name: string, about: string, sql: string): Promise<void> => {
    await panel(admin).getByRole('button', { name: 'New form' }).click()
    const d = admin.getByRole('dialog', { name: 'New form' })
    await d.getByLabel('Name', { exact: true }).fill(name)
    await d.getByLabel('What it is for').fill(about)
    await d.getByLabel(/^Query, with/).fill(sql)
  }
  const d = admin.getByRole('dialog', { name: 'New form' })
  await make('Look up a customer', 'Everyone who lives in a city', 'SELECT name, city FROM customers WHERE city = :city')
  await d.getByRole('button', { name: 'Save', exact: true }).click()
  await panel(admin).getByRole('heading', { name: 'Look up a customer' }).waitFor()
  await panel(admin).getByRole('button', { name: 'All forms' }).click()
  await make('Move a customer', 'When someone tells us their new city', 'UPDATE customers SET city = :new_city WHERE id = :id')
  await d.getByLabel('Kind of new_city').selectOption('One of a list')
  await d.getByLabel('What can be chosen').fill('Pune\nChennai')
  await d.getByLabel('Kind of id').selectOption('Number')
  await d.getByLabel('What people see for id').fill('Customer number')
  await shot(admin, '8-new-form')
  await d.getByRole('button', { name: 'Save', exact: true }).click()
  await panel(admin).getByRole('heading', { name: 'Move a customer' }).waitFor()
  await panel(admin).getByRole('button', { name: 'All forms' }).click()
  await panel(admin).getByRole('button', { name: 'Copy a link to Move a customer' }).click()
  const link = await admin.evaluate(() => navigator.clipboard.readText())
  expect(link).toMatch(/\/#form=[\w-]+$/)
  await shot(admin, '9-forms')

  await asha.goto('about:blank')
  await asha.goto(link)
  await panel(asha).getByLabel('New city').selectOption('Chennai')
  await panel(asha).getByLabel('Customer number').fill('3')
  await panel(asha).getByRole('button', { name: 'See what changes' }).click()
  await panel(asha).getByRole('region', { name: 'customers' }).getByText('Chennai').waitFor()
  expect(await panel(asha).getByText('meera@shop.in').count()).toBe(0)
  expect(await city(3)).toBe('Delhi')
  await shot(asha, '10-form')
  await panel(asha).getByRole('button', { name: 'Save this change' }).click()
  await panel(asha).getByText('Saved.', { exact: true }).waitFor()
  expect(await city(3)).toBe('Chennai')
  await panel(asha).getByRole('button', { name: 'All forms' }).click()
  await panel(asha).getByRole('button', { name: 'Look up a customer' }).click()
  await panel(asha).getByLabel('City').fill('Chennai')
  await panel(asha).getByLabel('City').press('Enter')
  await panel(asha).getByRole('gridcell', { name: 'Meera' }).waitFor()
  await shot(asha, '11-look-up')
  const [file] = await Promise.all([asha.waitForEvent('download'), panel(asha).getByRole('button', { name: 'Save as CSV' }).click()])
  expect(await readFile(await file.path(), 'utf8')).toContain('Meera,Chennai')
})

it('lets an AI tool work in the name of a person, who says yes to its change', async () => {
  await admin.getByRole('tab', { name: 'Team' }).click()
  await panel(admin).getByRole('button', { name: 'Connections' }).click()
  await panel(admin).getByRole('listitem', { name: 'Shop' }).getByRole('button', { name: 'Who may use it' }).click()
  await admin.getByRole('dialog').getByLabel(/^People may let their AI tools/).check()
  await admin.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click()
  await admin.getByRole('dialog').waitFor({ state: 'detached' })
  await panel(admin).getByRole('button', { name: 'You', exact: true }).click()
  await panel(admin).getByRole('button', { name: 'Connect an AI tool' }).click()
  const d = admin.getByRole('dialog', { name: 'Connect an AI tool' })
  await d.getByLabel(/^It may ask for changes/).check()
  await shot(admin, '12-new-tool')
  await d.getByRole('button', { name: 'Make a key' }).click()
  const way = await admin.getByRole('dialog', { name: 'Connect Claude Code' }).getByRole('region', { name: /^For Claude Code/ }).locator('code').innerText()
  await admin.getByRole('button', { name: 'Done' }).click()
  await panel(admin).getByRole('listitem', { name: 'Claude Code' }).getByText('Reads, and asks for changes').waitFor()
  await shot(admin, '13-you')

  const [, url, authorization] = /storelight-team (\S+) --header "Authorization: (.+)"$/.exec(way)!
  tool = new Client({ name: 'claude-code', version: '1' })
  await tool.connect(new StreamableHTTPClientTransport(new URL(url!), { requestInit: { headers: { authorization: authorization! } } }))
  const change = tool.callTool({ name: 'execute_statement', arguments: { connection: 'Shop', sql: "UPDATE customers SET city = 'Kochi' WHERE id = 2", reason: 'Ravi wrote that he moved to Kochi' } })
  await admin.getByRole('button', { name: 'Look' }).last().click()
  const request = panel(admin).getByRole('article', { name: 'Change by Claude Code' })
  await request.getByText('Ravi wrote that he moved to Kochi').waitFor()
  await shot(admin, '14-tool-asks')
  await request.getByRole('button', { name: 'Yes, save it' }).click()
  expect(JSON.stringify(await change)).toContain('rows_changed')
  expect(await city(2)).toBe('Kochi')

  // The same key lets a program get the rows of a form from an address.
  const origin = new URL(url!).origin
  const get = async (path: string, init: RequestInit = {}): Promise<{ status: number; body: string }> => {
    const answer = await fetch(`${origin}${path}`, { ...init, headers: { authorization: authorization!, ...init.headers } })
    return { status: answer.status, body: await answer.text() }
  }
  const listed = JSON.parse((await get('/v1/forms')).body) as { forms: { id: string; name: string; reads_only: boolean; values: { name: string }[] }[] }
  const look = listed.forms.find((f) => f.name === 'Look up a customer')!
  expect(look).toMatchObject({ reads_only: true, values: [{ name: 'city' }] })
  const kochi = JSON.parse((await get(`/v1/forms/${look.id}?city=Kochi`)).body) as { columns: string[]; rows: Record<string, string>[] }
  expect(kochi.columns).toEqual(['name', 'city'])
  expect(kochi.rows.length).toBeGreaterThan(0)
  expect(kochi.rows.every((r) => r['city'] === 'Kochi')).toBe(true)
  expect((await get(`/v1/forms/${look.id}`, { method: 'POST', body: JSON.stringify({ city: 'Kochi' }) })).body).toBe(JSON.stringify({ form: 'Look up a customer', ...kochi, more: false }))
  expect((await get(`/v1/forms/${look.id}?city=Kochi&format=csv`)).body.split('\r\n')[0]).toBe('name,city')
  // A value is a value and never SQL, a form that changes data is not answered here, and nothing is answered without a key.
  expect(JSON.parse((await get(`/v1/forms/${look.id}?city=${encodeURIComponent("x' OR '1'='1")}`)).body).rows).toEqual([])
  const changing = listed.forms.find((f) => !f.reads_only)
  if (changing) expect((await get(`/v1/forms/${changing.id}`)).status).toBe(403)
  expect((await get('/v1/forms/none')).status).toBe(404)
  expect((await fetch(`${origin}/v1/forms`)).status).toBe(401)
  expect((await fetch(`${origin}/v1/forms`, { headers: { authorization: 'Bearer sl_wrongwrongwrongwrongwrong' } })).status).toBe(401)
})

it('shows an administrator what a person can reach, and ends keys and sign-ins', async () => {
  const other = await visit('/')
  await other.getByLabel('Email address').fill('asha@shop.in')
  await other.getByLabel('Password').fill(PASSWORD)
  await other.getByRole('button', { name: 'Sign in' }).click()
  await other.getByRole('button', { name: 'Team', exact: true }).click()
  await panel(other).getByRole('button', { name: 'You', exact: true }).click()
  // Someone who is not an administrator sees nothing of it.
  expect(await panel(other).getByRole('group', { name: 'Admin' }).count()).toBe(0)
  await panel(other).getByRole('button', { name: 'Connect an AI tool' }).click()
  await other.getByRole('dialog').getByLabel('Name', { exact: true }).fill('Cursor')
  await other.getByRole('dialog').getByRole('button', { name: 'Make a key' }).click()
  await other.getByRole('button', { name: 'Done' }).click()

  await admin.getByRole('tab', { name: 'Team' }).click()
  const manage = panel(admin).getByRole('group', { name: 'Admin' })
  await manage.getByRole('button', { name: 'Keys and sign-ins' }).click()
  await panel(admin).getByRole('listitem', { name: 'Cursor, Asha' }).waitFor()
  await shot(admin, '15-keys')
  await panel(admin).getByRole('listitem', { name: 'Cursor, Asha' }).getByRole('button', { name: 'Asha' }).click()
  await panel(admin).getByRole('heading', { name: 'Asha' }).waitFor()
  await shot(admin, '16-person')
  await panel(admin).getByRole('region', { name: 'Keys' }).getByRole('button', { name: 'End it' }).click()
  await admin.getByRole('dialog').getByRole('button', { name: 'End it' }).click()
  await panel(admin).getByText('There are no keys.').waitFor()
  // The last one to sign in stands first, and has to sign in again without doing anything.
  await panel(admin).getByRole('region', { name: 'Sign-ins' }).getByRole('button', { name: 'Sign out', exact: true }).first().click()
  await other.getByRole('heading', { name: 'Sign in to Storelight' }).waitFor()
  await other.context().close()

  const level = panel(admin).getByLabel('What Asha may do in Shop')
  const had = await level.inputValue()
  await level.selectOption(had === 'read' ? 'write' : 'read')
  await panel(admin).getByRole('listitem', { name: 'Shop' }).getByText(had === 'read' ? 'May read and change' : 'May read').first().waitFor()
  await level.selectOption(had)
  await manage.getByRole('button', { name: 'Changes to the team' }).click()
  await panel(admin).getByText('Administrator changed what Asha may do in Shop').first().waitFor()
  await panel(admin).getByText('Administrator ended the key Cursor of Asha').waitFor()
  await shot(admin, '17-actions')
})

it('fits on a phone, where someone answers a request and looks at a table', async () => {
  const { viewport, ...phone } = devices['iPhone 15']!
  const page = await visit('/', { ...phone, viewport, storageState: await admin.context().storageState() })
  // Nothing reaches past the edge, so nobody has to push the page sideways.
  const fits = async (): Promise<void> => expect(await page.evaluate(() => [...document.querySelectorAll('main, .tabs, .toolbar, .statusbar, .checkup-page, dialog[open]')].filter((e) => e.getClientRects().length && (e.scrollWidth > innerWidth || e.getBoundingClientRect().right > innerWidth + 1)).map((e) => e.className || e.tagName))).toEqual([])
  const open = async (name: string | RegExp, group = 'Show'): Promise<void> => { await panel(page).getByRole('group', { name: group }).getByRole('button', { name }).click(); await fits() }
  for (const name of ['Connections', 'People', 'Keys and sign-ins', 'Changes to the team']) { await open(name, 'Admin'); await shot(page, `phone-${name.toLowerCase().replaceAll(' ', '-')}`) }
  await open('People', 'Admin')
  await panel(page).getByRole('button', { name: 'Asha', exact: true }).click()
  await panel(page).getByRole('heading', { name: 'Asha' }).waitFor()
  await fits()
  await shot(page, 'phone-person')
  for (const name of ['Forms', 'Record', 'You']) { await open(name); await shot(page, `phone-${name.toLowerCase()}`) }

  const change = tool.callTool({ name: 'execute_statement', arguments: { connection: 'Shop', sql: "UPDATE customers SET city = 'Surat' WHERE id = 2", reason: 'Ravi moved once more' } })
  await open(/^Requests/)
  const request = panel(page).getByRole('article', { name: 'Change by Claude Code' })
  await request.getByText('Ravi moved once more').waitFor()
  await fits()
  await shot(page, 'phone-request')
  await request.getByRole('button', { name: 'Yes, save it' }).click()
  await change
  expect(await city(2)).toBe('Surat')

  await page.getByRole('button', { name: 'Show the sidebar' }).click()
  await shot(page, 'phone-sidebar')
  await page.getByRole('button', { name: 'Close the sidebar' }).click()
  await page.getByRole('button', { name: 'Show the sidebar' }).click()
  await page.locator('.sidebar').getByText('Shop', { exact: true }).click()
  await page.locator('.sidebar').getByText('customers', { exact: true }).dblclick()
  await panel(page).getByText('Surat').waitFor()
  await shot(page, 'phone-table')
  await fits()
  await page.context().close()
  await tool.close()
})

it('remembers open tabs, and goes back to the sign-in when someone is turned off', async () => {
  await asha.getByRole('tab', { name: 'Query 1' }).click()
  await write(asha, 'SELECT 42')
  await asha.waitForTimeout(900)
  await asha.reload()
  await panel(asha).locator('.cm-content').getByText('42').waitFor()
  await admin.getByRole('tab', { name: 'Team' }).click()
  await panel(admin).getByRole('button', { name: 'People' }).click()
  await panel(admin).getByRole('listitem', { name: 'Asha' }).getByRole('button', { name: 'Turn off' }).click()
  await asha.getByRole('heading', { name: 'Sign in to Storelight' }).waitFor()
  await shot(asha, '7-sign-in')
  await asha.getByLabel('Email address').fill('asha@shop.in')
  await asha.getByLabel('Password').fill(PASSWORD)
  await asha.getByRole('button', { name: 'Sign in' }).click()
  await asha.getByText('is not right').waitFor()
  expect(problems.filter((p) => !p.includes('401'))).toEqual([])
})
