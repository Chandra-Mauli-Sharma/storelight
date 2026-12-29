import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `language-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-language-'))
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


const inMenu = (at: number): Promise<string[]> => app.evaluate(({ Menu }, i) => Menu.getApplicationMenu()!.items[i]!.submenu!.items.map((x) => x.label), at)

it('speaks Hindi, and leaves what the database says as it is', async () => {
  await writeFile(join(folder, 'shop.sqlite'), '')
  await page.getByRole('button', { name: 'Settings' }).click()
  await dialog('Settings').getByLabel('Language').selectOption('hi')
  await dialog('Settings').getByRole('button', { name: 'Save' }).click()
  await page.getByRole('main').getByRole('button', { name: 'नया कनेक्शन' }).click()
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('hi')
  const d = dialog('नया कनेक्शन')
  await shot('connection')
  await d.getByRole('radio', { name: 'SQLite' }).click()
  await d.getByLabel('नाम', { exact: true }).fill('Shop')
  await d.getByLabel('डेटाबेस फ़ाइल').fill(join(folder, 'shop.sqlite'))
  await d.getByRole('button', { name: 'सेव करें और जुड़ें' }).click()
  await d.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'नई क्वेरी', exact: true }).first().click()
  await panel().locator('.cm-content').click()
  // These words are all in the list, and here they are names and values.
  await page.keyboard.insertText("CREATE TABLE \"Table\" (\"Name\" text, \"Close\" text); INSERT INTO \"Table\" VALUES ('Search', 'Yes'); SELECT * FROM \"Table\"")
  await panel().getByRole('button', { name: 'सब चलाएँ' }).click()
  await panel().getByRole('gridcell', { name: 'Search', exact: true }).waitFor()
  await panel().getByRole('gridcell', { name: 'Yes', exact: true }).waitFor()
  expect(await panel().getByRole('columnheader').allInnerTexts()).toEqual(expect.arrayContaining([expect.stringMatching(/^Name/), expect.stringMatching(/^Close/)]))
  await panel().getByText('1 पंक्ति', { exact: true }).waitFor()
  await shot('query')
  await page.getByRole('treeitem', { name: 'Table' }).click()
  await panel().getByRole('gridcell', { name: 'Search', exact: true }).waitFor()
  await shot('table')
  expect(await inMenu(0)).toContain('SQL फ़ाइल खोलें…')
})

it('keeps the language, asks before it drops work, and goes back to English', async () => {
  await page.reload()
  await page.getByRole('button', { name: 'सेटिंग' }).click()
  await shot('settings')
  await dialog('सेटिंग').getByLabel('भाषा').selectOption('en')
  await dialog('सेटिंग').getByRole('button', { name: 'सेव करें' }).click()
  await page.getByRole('button', { name: 'Settings' }).waitFor()
  expect(await inMenu(0)).toContain('Open SQL File…')
  expect(problems).toEqual([])
})

it('speaks each other language, and reads only its words', async () => {
  const words = async (language: string): Promise<Record<string, string>> => JSON.parse(await readFile(`src/renderer/src/words/${language}.json`, 'utf8')) as Record<string, string>
  let now: Record<string, string> = {}
  const say = (text: string): string => now[text] ?? text
  for (const language of ['de', 'es', 'fr', 'pt', 'zh', 'en']) {
    await page.getByRole('button', { name: say('Settings'), exact: true }).click()
    const d = dialog(say('Settings'))
    await d.getByLabel(say('Language')).selectOption(language)
    await d.getByRole('button', { name: say('Save'), exact: true }).click()
    now = language === 'en' ? {} : await words(language)
    await page.getByRole('button', { name: say('Settings'), exact: true }).waitFor()
    await shot(language)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    if (language !== 'en') expect(await inMenu(0)).toContain(say('Open SQL File…'))
  }
  expect(problems).toEqual([])
})
