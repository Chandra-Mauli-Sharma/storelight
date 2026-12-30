import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

let app: ElectronApplication
let page: Page
let folder: string
const panel = () => page.locator('.tab-panel[data-active]')

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-first-steps-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data') } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
})
afterAll(async () => {
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('shows the rows of the first sample query at once', async () => {
  await page.getByRole('main').getByRole('button', { name: 'Try sample data' }).click()
  await panel().getByRole('gridcell', { name: 'Kitchen' }).first().waitFor()
})

it('says how many rows a small SQLite table has', async () => {
  await page.getByRole('treeitem', { name: /^orders/ }).click()
  await panel().getByText(/1 to 200 of about [\d,.]+/).waitFor()
})

it('lists the columns when a query names one that is not there', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().getByRole('textbox', { name: 'SQL editor' }).click()
  await page.keyboard.type('SELECT created_at FROM orders')
  await page.keyboard.press('Escape')
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByRole('alert').getByText('orders has id, customer_id, status, placed_at.').waitFor()
})

it('names a button that is only a picture soon after the pointer is on it', async () => {
  const button = page.getByRole('button', { name: 'Refresh', exact: true })
  await button.hover()
  const tip = page.locator('.tip')
  await expect.poll(() => tip.isVisible()).toBe(true)
  expect(await tip.textContent()).toBe('Refresh')
  await page.getByRole('button', { name: 'New connection', exact: true }).first().hover()
  await expect.poll(() => tip.textContent()).toBe('New connection')
  expect(await button.getAttribute('title')).toBe('Refresh')
  await page.mouse.move(700, 400)
  await expect.poll(() => tip.isVisible()).toBe(false)
})

it('shows the main fields of a new connection without scrolling, and scroll bars that a Mac does not hide', async () => {
  await page.getByRole('button', { name: 'New connection' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'New connection' })
  const body = dialog.locator('.modal-body')
  const bottom = await body.evaluate((e) => e.getBoundingClientRect().bottom)
  const field = (await dialog.getByLabel('Password', { exact: true }).boundingBox())!
  expect(field.y + field.height).toBeLessThan(bottom)
  // The system only draws its own bars, which hide, when these are set.
  expect(await body.evaluate((e) => [getComputedStyle(e).scrollbarWidth, getComputedStyle(e).scrollbarColor])).toEqual(['auto', 'auto'])
})

it('takes apart a host that has its port, and an address that is only that', async () => {
  const dialog = page.getByRole('dialog', { name: 'New connection' })
  await dialog.getByLabel('Host', { exact: true }).fill('http://localhost:33061')
  await dialog.getByLabel('User', { exact: true }).focus()
  expect(await dialog.getByLabel('Host', { exact: true }).inputValue()).toBe('localhost')
  expect(await dialog.getByLabel('Port', { exact: true }).inputValue()).toBe('33061')
  await dialog.getByLabel('Paste a connection URL').fill('127.0.0.1:5432')
  await dialog.getByLabel('Paste a connection URL').press('Enter')
  await dialog.getByText('Filled in PostgreSQL at 127.0.0.1. Enter the user and the password below.').waitFor()
  expect(await dialog.getByLabel('User', { exact: true }).inputValue()).toBe('postgres')
})

it('keeps the form open while the database does not let anyone in', async () => {
  const dialog = page.getByRole('dialog', { name: 'New connection' })
  await dialog.getByLabel('Port', { exact: true }).fill('54321')
  await dialog.getByLabel('Password', { exact: true }).fill('wrong')
  await dialog.getByRole('checkbox', { name: /Save password/ }).uncheck()
  await dialog.getByRole('button', { name: 'Save and connect' }).click()
  await dialog.getByText(/^The server did not accept this user and password/).waitFor()
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().waitFor()
  await dialog.getByRole('checkbox', { name: /Save password/ }).check()
  await dialog.locator('input[type=password]').first().fill('')
})

it('does not ask again for a password that was typed but is not to be saved', async () => {
  const dialog = page.getByRole('dialog', { name: 'New connection' })
  await dialog.getByRole('radio', { name: 'PostgreSQL' }).click()
  await dialog.getByLabel('Name', { exact: true }).fill('Shop')
  await dialog.getByLabel('Port', { exact: true }).fill('54321')
  await dialog.getByLabel('User', { exact: true }).fill('postgres')
  await dialog.getByLabel('Password', { exact: true }).fill('testpw')
  await dialog.getByRole('checkbox', { name: /Save password/ }).uncheck()
  await dialog.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByText('Shop PostgreSQL').or(page.getByRole('treeitem', { name: /^public/ })).first().waitFor()
  expect(await page.getByRole('dialog').count()).toBe(0)
})

it('adds a check constraint after trying it on the rows there are', async () => {
  await page.getByRole('treeitem', { name: /^orders/ }).click()
  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByRole('button', { name: 'Change structure' }).click()
  const change = page.getByRole('dialog', { name: 'Change orders' })
  await change.getByRole('button', { name: 'Add check' }).click()
  await change.getByLabel('Name of check 1').fill('known_status')
  await change.getByLabel('Condition of check 1').fill("status IN ('paid', 'shipped')")
  await change.getByRole('button', { name: 'Try it' }).click()
  await change.getByText(/^\d+ rows break it$/).waitFor()
  await change.getByLabel('Condition of check 1').fill("status <> ''")
  await change.getByRole('button', { name: 'Try it' }).click()
  await change.getByText('Every row keeps it').waitFor()
  if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/check.png` })
  await change.getByRole('button', { name: 'Save changes' }).click()
  await panel().getByRole('cell', { name: 'known_status' }).waitFor()

  await panel().getByRole('tab', { name: 'Data' }).click()
  await panel().getByRole('gridcell', { name: 'paid', exact: true }).first().dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  await page.getByRole('dialog', { name: 'Save 1 change?' }).getByRole('button', { name: 'Save' }).click()
  const failed = page.getByRole('dialog', { name: 'Your changes were not saved' })
  await failed.getByText("Every row has to keep this: status <> ''").waitFor()
  await failed.getByRole('button', { name: 'OK' }).click()
  await panel().getByRole('button', { name: 'Discard' }).click()
})
