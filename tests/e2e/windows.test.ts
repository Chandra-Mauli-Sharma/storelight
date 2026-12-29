import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

let app: ElectronApplication
let page: Page
let folder: string
const shown = (p: Page) => p.locator('.tab-panel[data-active]')
const start = async (): Promise<void> => {
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data') } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
}
const move = async (tab: RegExp): Promise<Page> => {
  const opened = app.waitForEvent('window')
  await page.getByRole('tab', { name: tab }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to a new window' }).click()
  const other = await opened
  other.setDefaultTimeout(8000)
  await page.getByRole('tab', { name: tab }).waitFor({ state: 'detached' })
  return other
}
/** Closes it as its button does. */
const close = (p: Page): Promise<void> => app.browserWindow(p).then((w) => w.evaluate((x) => x.close()))
const names = (p: Page): Promise<string[]> => p.getByRole('tab').evaluateAll((all) => all.filter((t) => t.closest('.tab-list')).map((t) => t.textContent!.trim()))
const savedTabs = async (): Promise<string[]> => (JSON.parse(await readFile(join(folder, 'data', 'tabs.json'), 'utf8')) as { tabs: { title: string }[] }).tabs.map((t) => t.title).sort()

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-windows-'))
  await start()
  await page.getByRole('main').getByRole('button', { name: 'Try sample data' }).click()
  await shown(page).getByRole('gridcell', { name: 'Kitchen' }).first().waitFor()
  await page.getByRole('treeitem', { name: /^orders/ }).click()
  await shown(page).getByText(/1 to 200 of/).waitFor()
})
afterAll(async () => {
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('moves a tab to a window of its own, and back when that closes', async () => {
  const other = await move(/^orders/)
  await shown(other).getByRole('gridcell').first().waitFor()
  expect(await names(other)).toEqual(['orders'])
  expect(await names(page)).toEqual(['Sales by month'])
  if (process.env['SHOTS']) await other.screenshot({ path: join(process.env['SHOTS'], 'own-window.png') })
  // The connection is open there too, so a query runs without another question.
  await other.getByRole('button', { name: 'New query' }).click()
  await shown(other).getByRole('textbox', { name: 'SQL editor' }).click()
  await other.keyboard.insertText('SELECT 41 + 1 AS answer')
  await shown(other).getByRole('button', { name: 'Run', exact: true }).click()
  await shown(other).getByRole('gridcell', { name: '42', exact: true }).waitFor()
  // Both are kept, for the next start and for a crash.
  await expect.poll(savedTabs).toEqual(['Query 1', 'Sales by month', 'orders'])
  await close(other)
  await expect.poll(() => names(page)).toEqual(['Sales by month', 'orders', 'Query 1'])
  await expect.poll(() => app.windows().length).toBe(1)
})

it('keeps a tab here while something in it is unfinished', async () => {
  await page.getByRole('tab', { name: 'orders' }).click()
  const cell = shown(page).getByRole('gridcell', { name: 'paid', exact: true }).first()
  await cell.dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText('lost')
  await page.keyboard.press('Enter')
  await page.getByRole('tab', { name: 'orders' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to a new window' }).click()
  await page.getByText('Save or discard your changes first.').waitFor()
  expect(app.windows()).toHaveLength(1)
  await shown(page).getByRole('button', { name: 'Discard' }).click()
})

it('asks before a window with unsaved changes closes, and does not let the connection go', async () => {
  const other = await move(/^orders/)
  const cell = shown(other).getByRole('gridcell', { name: 'paid', exact: true }).first()
  await cell.dblclick()
  await other.keyboard.press('ControlOrMeta+a')
  await other.keyboard.insertText('lost')
  await other.keyboard.press('Enter')
  await other.getByRole('button', { name: 'Review and save' }).waitFor()
  await app.evaluate(({ dialog }) => { const at = globalThis as unknown as { asked: string[]; answer: number }; at.asked = []; at.answer = 0; dialog.showMessageBoxSync = ((_w: unknown, o: { message: string }) => { at.asked.push(o.message); return at.answer }) as never })
  await expect.poll(async () => { await close(other); return app.evaluate(() => (globalThis as unknown as { asked: string[] }).asked[0]) }).toBe('This window has 1 unsaved change.')
  expect(app.windows()).toHaveLength(2)
  await page.getByRole('treeitem', { name: /sample/i }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Disconnect' }).click()
  await page.getByText('Another window has unsaved work on this connection.').waitFor()
  await app.evaluate(() => { (globalThis as unknown as { answer: number }).answer = 1 })
  await close(other)
  await expect.poll(() => names(page)).toContain('orders')
})

it('takes over settings, closes with its last tab, and forgets that tab', async () => {
  const other = await move(/^Query 1/)
  await page.evaluate(async () => { const got = await window.bridge.request('getSettings', []); if (got.ok) await window.bridge.request('saveSettings', [{ ...(got.value as object), color: 'violet' }]) })
  await expect.poll(() => other.evaluate(() => document.documentElement.dataset['color'])).toBe('violet')
  await expect.poll(savedTabs).toEqual(['Query 1', 'Sales by month', 'orders'])
  await other.getByRole('tab', { name: 'Query 1' }).click({ button: 'right' })
  expect(await other.getByRole('menuitem', { name: 'Move to a new window' }).isDisabled()).toBe(true)
  // The window can be gone before the click has ended.
  await other.getByRole('menuitem', { name: 'Close', exact: true }).click().catch(() => {})
  await expect.poll(() => app.windows().length).toBe(1)
  await expect.poll(savedTabs).toEqual(['Sales by month', 'orders'])
})

it('brings every tab back after a restart', async () => {
  const other = await move(/^orders/)
  await shown(other).getByRole('gridcell').first().waitFor()
  await expect.poll(savedTabs).toEqual(['Sales by month', 'orders'])
  await app.close()
  await start()
  await expect.poll(async () => (await names(page)).sort()).toEqual(['Sales by month', 'orders'])
})
