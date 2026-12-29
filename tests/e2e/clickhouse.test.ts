import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
let service: Server
let address: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `clickhouse-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })
const ask = () => page.getByRole('complementary', { name: 'Ask AI' })
const server = async (sql: string): Promise<void> => {
  const answer = await fetch('http://127.0.0.1:18123/', { method: 'POST', body: sql, headers: { 'X-ClickHouse-User': 'root', 'X-ClickHouse-Key': 'testpw' } })
  if (!answer.ok) throw new Error(await answer.text())
}

/** Stands in for both kinds of AI service. */
interface Asked { path: string; key: string | undefined; body: { model: string; tools?: unknown[]; system?: { text: string }[]; messages: { role: string; content: string }[] } }
/** Queries that the service asks for before it answers with `next`. */
let calls: string[] = []
const asked: Asked[] = []
let next: string | { status: number; message: string } = ''
/** Answers that are given one after the other before `next`. */
let answers: string[] = []
let hold = false
function startService(): Promise<Server> {
  const http = createServer((req, res) => {
    let text = ''
    req.on('data', (d) => { text += d }).on('end', () => {
      const path = req.url!.split('?')[0]!
      const key = (req.headers['x-api-key'] as string | undefined) ?? req.headers.authorization
      const json = (status: number, value: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
      if (key?.includes('wrong')) return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
      if (path.endsWith('/models')) return json(200, { data: [{ id: 'claude-opus-5-6', type: 'model' }, { id: 'claude-haiku-5-5', type: 'model' }], has_more: false, first_id: null, last_id: null })
      asked.push({ path, key, body: JSON.parse(text) })
      const ready = answers.shift()
      if (ready !== undefined) next = ready
      if (typeof next !== 'string') return json(next.status, { type: 'error', error: { type: 'x', message: next.message } })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const call = calls.shift()
      const pieces = call !== undefined ? [] : next.match(/[\s\S]{1,7}/g)!
      if (path.endsWith('/messages')) {
        const event = (type: string, value: object): void => void res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
        event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        for (const p of pieces) event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: p } })
        if (hold) return
        event('content_block_stop', { index: 0 })
        if (call !== undefined) {
          event('content_block_start', { index: 1, content_block: { type: 'tool_use', id: `t${asked.length}`, name: 'run_query', input: {} } })
          for (const p of JSON.stringify({ sql: call }).match(/[\s\S]{1,9}/g)!) event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: p } })
          event('content_block_stop', { index: 1 })
        }
        event('message_delta', { delta: { stop_reason: call !== undefined ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } })
        event('message_stop', {})
      } else {
        for (const p of pieces) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p }, finish_reason: null }] })}\n\n`)
        if (call !== undefined) {
          const input = JSON.stringify({ sql: call })
          const part = (value: object): void => void res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, ...value }] }, finish_reason: null }] })}\n\n`)
          part({ id: 'c1', type: 'function', function: { name: 'run_query', arguments: '' } })
          part({ function: { arguments: input.slice(0, 8) } })
          part({ function: { arguments: input.slice(8) } })
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: call !== undefined ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`)
      }
      res.end()
    })
  })
  return new Promise((done) => http.listen(0, '127.0.0.1', () => done(http)))
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-clickhouse-'))
  service = await startService()
  address = `http://127.0.0.1:${(service.address() as AddressInfo).port}`
  await server('DROP DATABASE IF EXISTS web')
  await server('CREATE DATABASE web')
  await server("CREATE TABLE web.visits (at DateTime, page LowCardinality(String) COMMENT 'Path without the host', country FixedString(2), ms UInt32, tags Array(String)) ENGINE = MergeTree ORDER BY (page, at)")
  await server("INSERT INTO web.visits SELECT toDateTime('2026-01-01 00:00:00') + number * 60, ['/', '/pricing', '/docs', '/blog'][number % 4 + 1], ['IN', 'NG', 'TW'][number % 3 + 1], 20 + number % 400, ['a', 'b'] FROM numbers(50000)")
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1', DB_CLIENT_CLAUDE_URL: address } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  service?.closeAllConnections()
  service?.close()
  await server('DROP DATABASE IF EXISTS web')
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

const write = async (sql: string): Promise<void> => {
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await editor.fill(sql)
}
const editorText = (): Promise<string> => panel().locator('.cm-content').evaluate((e) => [...e.querySelectorAll('.cm-line')].map((l) => l.textContent).join('\n'))
const question = async (text: string): Promise<void> => {
  await ask().getByLabel('Your question').fill(text)
  await ask().getByLabel('Your question').press('Enter')
}

it('connects to ClickHouse and shows a table', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByLabel('Paste a connection URL').fill('clickhouse://root:testpw@127.0.0.1:18123/web')
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByText('Filled in ClickHouse at 127.0.0.1').waitFor()
  await d.getByLabel('Name').fill('Events')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to ClickHouse/).waitFor()
  await shot('connect')
  if (await d.getByLabel(/Save password/).isEnabled()) await d.getByLabel(/Save password/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^visits/ }).click()
  await panel().getByRole('gridcell', { name: '2026-01-01 00:04:00' }).waitFor()
  await shot('table')
})

it('runs a query and shows its plan', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await write('SELECT page, count() AS n FROM visits GROUP BY page ORDER BY page')
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByRole('gridcell', { name: '12500' }).first().waitFor()
  await shot('query')
  await panel().getByRole('button', { name: 'Explain', exact: true }).click()
  await panel().getByText(/ReadFromMergeTree/).first().waitFor()
  await shot('plan')
})

it('backs up, compares and draws a database, and changes who may use it', async () => {
  const file = join(folder, 'web.sql')
  await app.evaluate(({ dialog: d }, filePath) => { d.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath })) as never }, file)
  const menu = async (item: string): Promise<void> => {
    await page.getByRole('treeitem', { name: 'web', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: item, exact: true }).click()
  }
  await menu('Back up…')
  await dialog('Back up web').getByRole('button', { name: 'Choose where to save' }).click()
  await page.getByText('Backed up to web.sql').waitFor()
  expect(await readFile(file, 'utf8')).toContain('INSERT INTO `visits`')

  await server('CREATE TABLE web.countries (id FixedString(2), name String) ENGINE = MergeTree ORDER BY id')
  await server('CREATE TABLE web.totals (country_id FixedString(2), n UInt64) ENGINE = MergeTree ORDER BY country_id')
  await menu('Show diagram')
  await panel().getByText('guessed from names').waitFor()
  await shot('diagram')
  await server('DROP TABLE web.countries')
  await server('DROP TABLE web.totals')

  await menu('Compare with…')
  await panel().getByRole('button', { name: 'Compare', exact: true }).waitFor()

  await page.getByRole('treeitem', { name: 'Events', exact: true }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Users and rights' }).click()
  await panel().getByRole('button', { name: 'New user' }).click()
  await panel().getByLabel('Name', { exact: true }).fill('e2e_reader')
  await panel().getByRole('button', { name: 'Generate' }).click()
  await panel().getByLabel('Give rights on').selectOption('web')
  await panel().getByRole('button', { name: 'Add the whole database' }).click()
  await shot('users')
  await panel().getByRole('button', { name: 'Review and create' }).click()
  await dialog('Create this user?').getByText('GRANT SELECT, dictGet ON `web`.*').waitFor()
  await dialog('Create this user?').getByRole('button', { name: 'Create' }).click()
  await page.getByText('User created').waitFor()
  await server('DROP USER e2e_reader')
  for (const title of ['web diagram', 'Compare web']) await page.getByRole('tab', { name: title }).click().then(() => page.keyboard.press('ControlOrMeta+w'))
  await page.getByRole('tab', { name: /Query 1/ }).click()
})

it('sets up the assistant, and says when a key does not work', async () => {
  await panel().locator('.cm-content').press('ControlOrMeta+i')
  await ask().getByLabel('API key').fill('wrong-key')
  await shot('ask-setup')
  await ask().getByRole('button', { name: 'Save' }).click()
  await ask().getByText('The service did not accept this API key.').waitFor()
  await ask().getByLabel('API key').fill('test-key-1')
  await ask().getByRole('button', { name: 'Save' }).click()
  await ask().getByText('Rows stay here unless you add them').waitFor()
  await shot('ask-empty')
  expect(await readFile(join(folder, 'assistant.json'), 'utf8').catch(() => '')).not.toContain('test-key-1')
})

it('writes a query from plain words, and leaves running it to the person', async () => {
  next = '```sql\nSELECT country, count() AS visits\nFROM visits\nGROUP BY country\nORDER BY visits DESC;\n```\n\nThis counts the **visits** of each `country`, the busiest first.'
  await question('Which countries visit most?')
  await ask().getByText('the busiest first').waitFor()
  const sent = asked.at(-1)!
  expect(sent).toMatchObject({ path: '/v1/messages', key: 'Bearer test-key-1', body: { model: 'claude-opus-5-6' } })
  expect(sent.body.system![0]!.text).toContain('ClickHouse SQL')
  expect(sent.body.system![0]!.text).toMatch(/page LowCardinality\(String\).*Path without the host/)
  // Names of columns go out, and what is in them does not.
  expect(JSON.stringify(sent.body)).not.toMatch(/\/pricing|12500|testpw/)
  expect(sent.body.messages.at(-1)!.content).toContain('GROUP BY page')
  await shot('ask-answer')
  await ask().getByRole('button', { name: 'Put in editor' }).click()
  expect(await editorText()).toBe('SELECT country, count() AS visits\nFROM visits\nGROUP BY country\nORDER BY visits DESC;')
  await ask().getByRole('button', { name: 'Run it' }).click()
  await panel().getByRole('gridcell', { name: '16667' }).first().waitFor()
  // Everything under the result stays beside the assistant, and not below it.
  const button = (await panel().getByRole('button', { name: 'Value' }).boundingBox())!
  expect(button.x + button.width).toBeLessThanOrEqual((await ask().boundingBox())!.x)
  await shot('ask-result')
})

it('fixes a query that failed', async () => {
  await write('SELECT 1;\nSELECT contry FROM visits LIMIT 5')
  await page.keyboard.press('ControlOrMeta+End')
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  next = '```sql\nSELECT country FROM visits LIMIT 5\n```\nThe column is called `country`.'
  await panel().getByRole('button', { name: 'Fix with AI' }).click()
  await ask().getByText('The column is called').waitFor()
  const messages = asked.at(-1)!.body.messages
  expect(messages).toHaveLength(3)
  expect(messages.at(-1)!.content).toMatch(/SELECT contry[\s\S]*The server answered:[\s\S]*contry/)
  await shot('ask-fix')
  await ask().getByRole('button', { name: 'Put in editor' }).last().click()
  expect(await editorText()).toBe('SELECT 1;\nSELECT country FROM visits LIMIT 5')
})

it('sends rows only when they are chosen, and only for that result', async () => {
  await panel().getByRole('button', { name: 'Run all' }).click()
  await panel().getByRole('tab', { name: /5 rows/ }).click()
  const box = ask().getByLabel('Send the rows below the query too')
  expect(await box.isChecked()).toBe(false)
  next = 'They are all from the front page.'
  await question('What is this?')
  await ask().getByText('all from the front page').waitFor()
  expect(JSON.stringify(asked.at(-1)!.body.messages)).not.toContain('<rows>')
  await box.check()
  next = 'Five visits.'
  await shot('ask-rows')
  await question('And with the rows?')
  await ask().getByText('Five visits.').waitFor()
  expect(asked.at(-1)!.body.messages.at(-1)!.content).toMatch(/All 5 rows of its result:\n<rows>\n\["country"\]\n\["IN"\]/)
  await panel().getByRole('button', { name: 'Run all' }).click()
  await panel().getByRole('tab', { name: /5 rows/ }).click()
  await vi.waitFor(async () => expect(await box.isChecked()).toBe(false))
})

it('marks names in an answer that the database does not have, and puts them right', async () => {
  next = 'Try this:\n\n```sql\nSELECT countri, count() FROM visits GROUP BY countri\n```'
  await question('Visits per country?')
  const doubts = ask().getByRole('note').last()
  await doubts.getByText(/countri/).first().waitFor()
  await shot('ask-doubts')
  while (await ask().getByRole('note').count()) await ask().getByRole('note').last().getByRole('button', { name: 'Change to country' }).first().click()
  await ask().locator('.ask-code').last().getByText('SELECT country, count() FROM visits GROUP BY country').waitFor()
})

it('explains a plan', async () => {
  await panel().getByRole('button', { name: 'Explain', exact: true }).click()
  next = 'It reads everything.'
  await panel().getByRole('button', { name: 'Explain with AI' }).click()
  await ask().getByText('It reads everything.').waitFor()
  expect(asked.at(-1)!.body.messages.at(-1)!.content).toMatch(/Its plan, as the server estimates it:[\s\S]*ReadFromMergeTree/)
  await shot('ask-plan')
})

it('turns words into a filter, which waits for Apply', async () => {
  await page.getByRole('tab', { name: /^visits/ }).click()
  await panel().getByRole('button', { name: 'Filter' }).click()
  await panel().getByLabel('SQL condition').fill('slow visits from india')
  next = "```sql\nWHERE country = 'IN'\n  AND ms > 400;\n```"
  await panel().getByRole('button', { name: 'Write with AI' }).click()
  await vi.waitFor(async () => expect(await panel().getByLabel('SQL condition').inputValue()).toBe("country = 'IN' AND ms > 400"))
  expect(asked.at(-1)!.body.messages).toHaveLength(1)
  await shot('ask-filter')
  await panel().getByText('1 to 200').waitFor()
  await panel().getByRole('button', { name: 'Apply' }).click()
  await panel().getByRole('button', { name: 'Filter (1)' }).waitFor()
  expect(await panel().locator('.error-panel').count()).toBe(0)
  await page.getByRole('tab', { name: /^Query 1/ }).click()
})

it('runs queries only once that is allowed, and only ones that read', async () => {
  expect(asked.every((a) => a.body.tools === undefined)).toBe(true)
  const box = ask().getByLabel('Let it run read-only queries here')
  await box.click()
  const d = dialog('Let Ask AI run queries here?')
  await d.getByText('are sent to Claude').waitFor()
  await page.waitForTimeout(250)
  await shot('ask-allow')
  await d.getByRole('button', { name: 'Cancel' }).click()
  expect(await box.isChecked()).toBe(false)
  await box.click()
  await d.getByRole('button', { name: 'Allow' }).click()
  await vi.waitFor(async () => expect(await box.isChecked()).toBe(true))

  calls = ['SELECT count() AS n FROM visits', 'ALTER TABLE visits DELETE WHERE 1', 'SELECT 1; DROP TABLE visits', "SELECT * FROM url('http://127.0.0.1:1/', CSV)"]
  next = 'There were 50,000 visits.'
  const before = asked.length
  await question('How many visits were there?')
  await ask().getByText('There were 50,000 visits.').waitFor()
  expect(asked).toHaveLength(before + 5)
  const results = asked.slice(before + 1).map((a) => (a.body.messages.at(-1)!.content as unknown as { type: string; content: string; is_error?: boolean }[])[0]!)
  expect(results[0]).toMatchObject({ type: 'tool_result', content: expect.stringContaining('50000') as string })
  expect(results.slice(1).map((r) => r.is_error)).toEqual([true, true, true])
  await ask().getByText('Ran 1 query, and 3 refused or failed').click()
  await ask().getByText('ALTER TABLE visits DELETE WHERE 1').scrollIntoViewIfNeeded()
  await shot('ask-explore')
  await page.getByRole('button', { name: 'History' }).click()
  await dialog('History').getByText('Ask AI').first().waitFor()
  await page.keyboard.press('Escape')
  await dialog('History').waitFor({ state: 'detached' })
  const left = await fetch('http://127.0.0.1:18123/?query=' + encodeURIComponent('SELECT count() FROM web.visits'), { headers: { 'X-ClickHouse-User': 'root', 'X-ClickHouse-Key': 'testpw' } })
  expect((await left.text()).trim()).toBe('50000')
})

it('writes a query below the comment that asks for it, and changes one', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await write('SELECT 1;\n\n-- visits from India by page')
  const offer = panel().getByRole('button', { name: /^Write it with AI/ })
  await offer.waitFor()
  await shot('ask-comment')
  next = "```sql\nSELECT page, count() AS n FROM visits WHERE country = 'IN' GROUP BY page;\n```"
  await page.keyboard.press('ControlOrMeta+Shift+I')
  await vi.waitFor(async () => expect(await editorText()).toBe("SELECT 1;\n\n-- visits from India by page\nSELECT page, count() AS n FROM visits WHERE country = 'IN' GROUP BY page;"))
  expect(asked.at(-1)!.body.messages.at(-1)!.content).toContain('visits from India by page')
  await shot('ask-comment-done')
  await write('-- only the ten slowest please\nSELECT * FROM visits;\nSELECT 2')
  await page.keyboard.press('ControlOrMeta+Home')
  await panel().getByRole('button', { name: /^Change it with AI/ }).waitFor()
  next = '```sql\nSELECT * FROM visits ORDER BY ms DESC LIMIT 10;\n```'
  await panel().getByRole('button', { name: /^Change it with AI/ }).dispatchEvent('pointerdown')
  await vi.waitFor(async () => expect((await editorText()).replace(/ *Change it with AI.*/, '')).toBe('-- only the ten slowest please\nSELECT * FROM visits ORDER BY ms DESC LIMIT 10;\nSELECT 2'))
  expect(asked.at(-1)!.body.tools).toBeUndefined()
  await page.getByRole('tab', { name: /^Query 1/ }).click()
})

it('writes the cards of a dashboard, corrects one, and never runs a change', async () => {
  await page.getByRole('button', { name: 'Dashboards' }).click()
  await dialog('Dashboards').getByRole('button', { name: 'New dashboard' }).click()
  await dialog('New dashboard').getByLabel('Name').fill('Visits')
  await page.keyboard.press('Enter')
  await panel().getByText('Nothing here yet').waitFor()
  await shot('board-empty')
  await panel().getByRole('button', { name: 'Write with AI' }).last().click()
  const d = dialog('Write cards with AI')
  await d.getByLabel('What do you want to see?').fill('Visits and where they come from')
  await page.waitForTimeout(250)
  await shot('board-ask')
  const card = (title: string, show: string, sql: string): object => ({ title, show, sql })
  const say = (cards: object[]): string => `\`\`\`json\n${JSON.stringify(cards, null, 2)}\n\`\`\``
  answers = [
    say([card('Visits', 'number', 'SELECT count() AS visits FROM visits;'), card('By country', 'chart', 'SELECT contry, count() AS visits FROM visits GROUP BY contry'),
      card('Slowest', 'table', 'SELECT page, country, ms FROM visits ORDER BY ms DESC LIMIT 20'), card('Clean up', 'number', 'ALTER TABLE visits DELETE WHERE 1')]),
    say([card('By country', 'chart', 'SELECT country, count() AS visits FROM visits GROUP BY country ORDER BY visits DESC'), card('Clean up', 'number', 'TRUNCATE TABLE visits')]),
  ]
  const before = asked.length
  await d.getByRole('button', { name: 'Write cards' }).click()
  await d.getByRole('button', { name: 'Add 3 cards' }).waitFor()
  await d.getByText('50,000').waitFor()
  await d.getByText('This is not a plain read, so it was not run.').waitFor()
  expect(await d.getByLabel('Clean up').isDisabled()).toBe(true)
  await shot('board-proposals')
  expect(asked).toHaveLength(before + 2)
  const sent = JSON.stringify(asked.slice(before))
  expect(sent).toContain('visits')
  expect(asked.at(-1)!.body.messages).toHaveLength(3)
  expect(asked.at(-1)!.body.messages.at(-1)!.content).toMatch(/"By country": .*contry/)
  // What the queries returned is not part of it.
  expect(sent).not.toMatch(/50,?000/)
  expect(asked.at(-1)!.body.tools).toBeUndefined()
  await d.getByLabel('Slowest').uncheck()
  await d.getByRole('button', { name: 'Add 2 cards' }).click()
  const region = (name: string) => panel().getByRole('region', { name, exact: true })
  await region('Visits').getByText('50,000', { exact: true }).waitFor()
  await region('By country').locator('.chart svg').first().waitFor()
  expect(await panel().getByRole('region').count()).toBe(2)
  await shot('board')
  // The next cards know what is there, and an answer without cards is shown as it is.
  await panel().getByRole('button', { name: 'Write with AI' }).click()
  await d.getByLabel('What do you want to see?').fill('Sales')
  next = 'This database has no sales.'
  await page.keyboard.press('Enter')
  await d.getByText('This database has no sales.').waitFor()
  expect(asked.at(-1)!.body.messages.at(-1)!.content).toContain('["Visits","By country"]')
  await d.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('tab', { name: /^Query 1/ }).click()
})

it('can be stopped, and says what went wrong', async () => {
  hold = true
  next = 'This goes on and on'
  await question('Tell me a lot')
  await ask().getByText('This goes on and on').waitFor()
  await ask().getByRole('button', { name: 'Stop' }).click()
  await ask().getByRole('button', { name: 'Ask', exact: true }).waitFor()
  hold = false
  next = { status: 400, message: 'Your credit balance is too low' }
  await question('And now?')
  await ask().getByText('There is no credit left on this API key.').waitFor()
  next = 'It works again.'
  await ask().getByRole('button', { name: 'Try again' }).click()
  await ask().getByText('It works again.').waitFor()
})

it('works with other services, and does not take the key along', async () => {
  await ask().getByRole('button', { name: 'Set up the assistant' }).click()
  await ask().getByLabel('Service').selectOption('other')
  await ask().getByLabel('Address').fill(`${address}/v1`)
  await ask().getByRole('button', { name: 'Save' }).click()
  await ask().getByText('Choose a model from the list.').waitFor()
  await ask().getByLabel('Model').selectOption('claude-haiku-5-5')
  await ask().getByRole('button', { name: 'Save' }).click()
  next = 'Hello from the other one.'
  await question('Hello')
  await ask().getByText('Hello from the other one.').waitFor()
  expect(asked.at(-1)).toMatchObject({ path: '/v1/chat/completions', body: { model: 'claude-haiku-5-5' } })
  expect(asked.at(-1)!.key).toBeUndefined()
  // What was allowed for one service is not allowed for the next.
  expect(asked.at(-1)!.body.tools).toBeUndefined()
  await ask().getByLabel('Let it run read-only queries here').click()
  await dialog('Let Ask AI run queries here?').getByText('are sent to your service').waitFor()
  await dialog('Let Ask AI run queries here?').getByRole('button', { name: 'Allow' }).click()
  await vi.waitFor(async () => expect(await ask().getByLabel('Let it run read-only queries here').isChecked()).toBe(true))
  calls = ["SELECT count() AS n FROM visits WHERE country = 'IN'"]
  next = 'India has 16,667.'
  await question('How many from India?')
  await ask().getByText('India has 16,667.').waitFor()
  expect(asked.at(-1)!.body.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c1', content: expect.stringContaining('16667') as string })
  await ask().getByRole('button', { name: 'Close the assistant' }).click()
  await ask().waitFor({ state: 'hidden' })
  expect(problems).toEqual([])
})
