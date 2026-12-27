import { mkdtemp, rm } from 'node:fs/promises'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `neo4j-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-neo4j-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

const write = async (sql: string): Promise<void> => {
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await editor.fill(sql)
}
const run = () => panel().getByRole('button', { name: 'Run', exact: true }).click()

const cypher = async (statement: string): Promise<unknown[][]> => {
  const answer = await fetch('http://127.0.0.1:17474/db/neo4j/query/v2', { method: 'POST', headers: { authorization: `Basic ${Buffer.from('neo4j:testpassword').toString('base64')}`, 'content-type': 'application/json' }, body: JSON.stringify({ statement }) })
  return ((await answer.json()) as { data: { values: unknown[][] } }).data.values
}
const CLEAN = 'MATCH (n) WHERE n:Film OR n:Actor OR n:Director DETACH DELETE n'

it('fills in the form from an address and shows the nodes of a label', async () => {
  await cypher(CLEAN)
  await cypher(`UNWIND range(1, 12) AS i CREATE (f:Film {title: 'Film ' + i, year: 2000 + i, released: date({year: 2000 + i, month: 3, day: 1})})
    WITH collect(f) AS films UNWIND range(1, 20) AS i CREATE (a:Actor {name: 'Actor ' + i, born: 1960 + i}) WITH films, a, i
    UNWIND [i % 12, (i * 5) % 12] AS k WITH films[k] AS f, a, i, k CREATE (a)-[:ACTED_IN {role: 'Role ' + k}]->(f)`)
  await cypher(`MATCH (f:Film) WHERE f.year > 2006 MERGE (d:Director {name: 'Director ' + (f.year % 3)}) CREATE (d)-[:DIRECTED]->(f)`)
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'Neo4j' }).click()
  expect(await d.getByLabel('Port', { exact: true }).inputValue()).toBe('7474')
  await d.getByLabel('Name', { exact: true }).fill('Movies')
  await d.getByLabel('Port', { exact: true }).fill('17474')
  await d.getByLabel('Password', { exact: true }).fill('testpassword')
  await d.getByRole('checkbox', { name: /Save password/ }).uncheck()
  await shot('form')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to Neo4j/).waitFor()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const asked = dialog('Connect to Movies')
  await asked.getByLabel(/^Password for/).fill('testpassword')
  await asked.getByLabel('Save in the keychain').uncheck()
  await asked.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: /^Film/ }).last().click()
  await panel().getByRole('gridcell', { name: 'Film 3', exact: true }).waitFor()
  await panel().getByText(/1 to 12 of/).waitFor()
  await shot('table')
})

it('changes a node in the grid', async () => {
  await panel().getByRole('gridcell', { name: '2003', exact: true }).first().dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('1999')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: /^(?:Review|Save)/ }).first().click()
  const review = dialog(/./)
  await review.getByText('elementId').first().waitFor()
  await shot('review')
  await review.getByRole('button', { name: /^Save/ }).click()
  await review.waitFor({ state: 'hidden' })
  await expect.poll(async () => cypher("MATCH (f:Film {title: 'Film 3'}) RETURN f.year")).toEqual([[1999]])
})

it('runs a query, draws its graph and brings the neighbours of a node', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await write("MATCH (a:Actor)-[r:ACTED_IN]->(f:Film)\nWHERE f.year > 2004\nRETURN a, r, f")
  await run()
  await panel().getByRole('button', { name: 'Graph' }).click()
  const nodes = panel().locator('.graph-node')
  await panel().getByText('ACTED_IN').first().waitFor()
  await shot('graph')
  const before = await nodes.count()
  await nodes.filter({ hasText: 'Film 9' }).dblclick()
  await expect.poll(() => nodes.count()).toBeGreaterThan(before)
  await panel().getByLabel('What was picked').getByText('Film 9').first().waitFor()
  await shot('graph-picked')
  await panel().getByRole('button', { name: 'Graph' }).click()
})

it('shows how a query runs, and suggests labels and properties', async () => {
  await panel().getByRole('button', { name: 'Explain' }).click()
  await panel().getByText('Produce results').waitFor()
  await shot('plan')
  await write('')
  await page.keyboard.type('match (x:Act')
  await page.locator('.cm-tooltip-autocomplete').getByText('Actor', { exact: true }).waitFor()
  await page.keyboard.press('Enter')
  await page.keyboard.press('End')
  await page.keyboard.type(' where x.bo')
  await page.locator('.cm-tooltip-autocomplete').getByText('born', { exact: true }).waitFor()
  await shot('suggest')
  await page.keyboard.press('Escape')
})

it('draws how the labels are connected', async () => {
  await page.getByRole('treeitem', { name: /^nodes/ }).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Show diagram' }).click()
  await panel().locator('.table-card').filter({ hasText: 'DIRECTED' }).waitFor()
  await shot('diagram')
  await cypher(CLEAN)
  expect(problems).toEqual([])
})
