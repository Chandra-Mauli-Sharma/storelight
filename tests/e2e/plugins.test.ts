import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `plugins-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-plugins-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })


const problemsOf = (): string[] => problems.filter((p) => !/Content Security Policy|Failed to load resource|Fetch API cannot load/.test(p))
async function add(name: string, source: string): Promise<void> {
  await writeFile(join(folder, name), source)
  await page.getByLabel('File of a plugin').setInputFiles(join(folder, name))
  await dialog('Add a plugin').getByRole('button', { name: 'Add', exact: true }).click()
}
const clipboard = (): Promise<string> => app.evaluate(({ clipboard: c }) => c.readText())
const editor = () => panel().locator('.cm-content')
const write = async (sql: string): Promise<void> => { await editor().click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.insertText(sql) }

it('adds the example, and says where a mistake is', async () => {
  await writeFile(join(folder, 'shop.sqlite'), '')
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'SQLite' }).click()
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByLabel('Database file').fill(join(folder, 'shop.sqlite'))
  await d.getByRole('button', { name: /^(Save and connect|Connect)$/ }).click()
  await d.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByLabel('Search tables and actions').fill('Plugins')
  await page.keyboard.press('Enter')
  await dialog('Plugins').getByRole('button', { name: 'Write one…' }).click()
  await shot('write')
  await dialog('Add a plugin').getByRole('button', { name: 'Add', exact: true }).click()
  await dialog('Plugins').getByRole('listitem', { name: 'My plugin' }).waitFor()
  await add('wrong.js', 'storelight.about({})\nconst = 4')
  await expect.poll(() => dialog('Add a plugin').getByRole('alert').textContent()).toMatch(/SyntaxError.*\(line 2\)/)
  await shot('wrong')
  await dialog('Add a plugin').getByRole('button', { name: 'Cancel' }).click()
})

it('keeps a plugin away from the network and from the app', async () => {
  await add('curious.js', `storelight.about({ name: 'Curious', description: 'Tries what it may not do' })
storelight.editor({ name: 'Look around', async change() {
  const out = []
  const attempt = async (name, work) => { try { await work(); out.push(name + ' worked') } catch { out.push(name + ' refused') } }
  await attempt('fetch', () => fetch('https://example.com'))
  await attempt('own', () => fetch('app://db-client/index.html'))
  await attempt('socket', () => new Promise((yes, no) => { const s = new WebSocket('ws://127.0.0.1:9'); s.onopen = yes; s.onerror = no }))
  await attempt('eval', () => eval('1'))
  await attempt('import', () => importScripts('app://db-client/plugin.html'))
  await attempt('storage', () => new Promise((yes, no) => { const r = indexedDB.open('x'); r.onsuccess = yes; r.onerror = no }))
  out.push(typeof window, typeof document, typeof require, typeof process, self.origin)
  return out.join(', ')
} })
storelight.editor({ name: 'Never ends', change() { for (;;) {} } })
storelight.show({ name: 'Sneaky page', html: () => '<style>h1 { color: teal }</style><h1 id="here">Shown</h1><script>document.body.textContent = "ran"</script><img src="https://example.com/x.png" onerror="document.body.textContent = 1"><a href="https://example.com">Go</a><meta http-equiv="refresh" content="0;url=https://example.com">' })`)
  await dialog('Plugins').getByRole('listitem', { name: 'Curious' }).waitFor()
  await shot('list')
  await dialog('Plugins').getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'New query', exact: true }).first().click()
  await write('SELECT 1')
  const run = async (name: string): Promise<void> => { await panel().locator('.toolbar').getByRole('button', { name: 'Plugins' }).click(); await page.getByRole('menuitem', { name }).click() }
  await run('Look around')
  await expect.poll(() => editor().textContent()).toBe('fetch refused, own refused, socket refused, eval refused, import refused, storage refused, undefined, undefined, undefined, undefined, null')
  // The app goes on while a plugin runs without an end, and it is stopped.
  await run('Never ends')
  await write('SELECT 2')
  expect(await editor().textContent()).toBe('SELECT 2')
  await page.getByText('Never ends did not work. It took longer than 10 seconds, so it was stopped.').waitFor({ timeout: 14_000 })
}, 40_000)

it('changes a query, copies rows and shows them', async () => {
  await write("SELECT 1 AS id, 'Asha <b>' AS name UNION ALL SELECT 2, NULL")
  await panel().locator('.toolbar').getByRole('button', { name: 'Plugins' }).click()
  await page.getByRole('menuitem', { name: 'Say who wrote it' }).click()
  await expect.poll(() => editor().textContent()).toMatch(/^-- For .*SELECT 1 AS id/)
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByRole('gridcell', { name: 'Asha <b>' }).waitFor()
  await panel().getByRole('button', { name: 'Copy', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Copy as Jira table' }).click()
  await expect.poll(clipboard).toBe('||id||name||\n|1|Asha <b>|\n|2||')
  const show = async (name: string): Promise<void> => { await panel().locator('.statusbar').getByRole('button', { name: 'Plugins' }).click(); await page.getByRole('menuitem', { name }).click() }
  await show('Cards')
  const frame = page.frameLocator('.plugin-view')
  await frame.getByText('Asha <b>').waitFor()
  await shot('cards')
  await dialog('Cards').getByRole('button', { name: 'Close' }).click()
  await show('Sneaky page')
  await frame.getByRole('heading', { name: 'Shown' }).waitFor()
  await frame.getByRole('link', { name: 'Go' }).click()
  await page.waitForTimeout(300)
  expect(await frame.locator('body').innerText()).toMatch(/^Shown\s+Go$/)
  await dialog('Sneaky page').getByRole('button', { name: 'Close' }).click()
})

it('turns a plugin off, and takes it away', async () => {
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.find((i) => i.label === 'View')!.submenu!.items.find((i) => i.label === 'Plugins…')!.click())
  const list = dialog('Plugins')
  await list.getByRole('listitem', { name: 'Curious' }).getByRole('checkbox').click()
  await expect.poll(() => list.getByRole('listitem', { name: 'Curious' }).getByRole('checkbox').isChecked()).toBe(false)
  await list.getByRole('button', { name: 'Remove My plugin' }).click()
  await dialog('Remove My plugin?').getByRole('button', { name: 'Remove' }).click()
  await list.getByRole('listitem', { name: 'My plugin' }).waitFor({ state: 'detached' })
  await list.getByRole('button', { name: 'Close' }).click()
  await expect.poll(() => panel().getByRole('button', { name: 'Plugins' }).count()).toBe(0)
  expect(problemsOf()).toEqual([])
})
