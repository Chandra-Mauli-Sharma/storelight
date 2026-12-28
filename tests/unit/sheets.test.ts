import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sheetCell, writeSheet } from '../../src/core/sheets'
import { isSheetUrl, sheetProblem, spreadsheetId, type SheetPlace } from '../../src/shared/sheets'
import type { Cell, ResultColumn } from '../../src/shared/types'
import { BOOK, EMAIL, sheetsServer } from '../sheetsServer'

const LINK = `https://docs.google.com/spreadsheets/d/${BOOK}/edit?gid=0#gid=0`
const COLUMNS = [{ name: 'id', kind: 'number' }, { name: 'name', kind: 'text' }] as ResultColumn[]
let server: Awaited<ReturnType<typeof sheetsServer>>
let folder: string
let place: SheetPlace
const never = new AbortController().signal
const send = (rows: Cell[][], { replace = false, signal = never, to = place, columns = COLUMNS } = {}) => writeSheet(to, replace, signal, async (sink) => {
  await sink.columns(columns)
  for (let i = 0; i < rows.length; i += 500) await sink.rows(rows.slice(i, i + 500))
})

beforeEach(async () => {
  server = await sheetsServer()
  folder = await mkdtemp(join(tmpdir(), 'storelight-sheets-'))
  await writeFile(join(folder, 'key.json'), server.keyFile)
  vi.stubEnv('STORELIGHT_SHEETS_SERVER', server.url)
  place = { link: LINK, key: join(folder, 'key.json'), tab: 'pens' }
  server.tab('Sheet1')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await server.close()
  await rm(folder, { recursive: true, force: true })
})

describe('Google Sheets', () => {
  it('knows the address of a spreadsheet', () => {
    for (const link of [LINK, `docs.google.com/spreadsheets/d/${BOOK}`, `https://docs.google.com/a/shop.example/spreadsheets/d/${BOOK}/edit`, `https://docs.google.com/spreadsheets/u/1/d/${BOOK}/edit`, ` ${BOOK} `]) expect(spreadsheetId(link), link).toBe(BOOK)
    for (const link of ['', 'https://docs.google.com/document/d/' + BOOK, 'https://docs.google.com/spreadsheets/d/e/2PACX-1vabcdefghijklmnopqrstuvwxyz/pubhtml', `https://evil.example/docs.google.com/spreadsheets/d/${BOOK}`, 'hello']) expect(spreadsheetId(link), link).toBeNull()
    expect(sheetProblem({ link: LINK, key: '', tab: ' ' })).toBe('Enter a name for the tab.')
    expect(isSheetUrl(`https://docs.google.com/spreadsheets/d/${BOOK}/edit#gid=5`)).toBe(true)
    expect(isSheetUrl(`file:///docs.google.com/spreadsheets/d/${BOOK}/edit#gid=5`)).toBe(false)
  })
  it('keeps what a value is, and never makes a formula', () => {
    expect(sheetCell('=IMPORTXML("x")', 'text').value).toEqual({ userEnteredValue: { stringValue: '=IMPORTXML("x")' } })
    expect(sheetCell('12.50', 'number').value).toEqual({ userEnteredValue: { numberValue: 12.5 } })
    expect(sheetCell('1234567890123456789', 'number').value).toEqual({ userEnteredValue: { stringValue: '1234567890123456789' } })
    expect(sheetCell('true', 'boolean').value).toEqual({ userEnteredValue: { boolValue: true } })
    expect(sheetCell('2026-01-01', 'temporal').value).toMatchObject({ userEnteredValue: { numberValue: 46_023 }, userEnteredFormat: { numberFormat: { type: 'DATE' } } })
    expect(sheetCell(null, 'text').value).toEqual({})
    expect(sheetCell('x'.repeat(50_001), 'text').cut).toBe(true)
  })
  it('makes a new tab with every row, in several parts', async () => {
    const rows = Array.from({ length: 25_000 }, (_, i): Cell[] => [String(i), i === 24_999 ? null : `pen ${i}`])
    const { rows: sent, url } = await send(rows)
    expect(sent).toBe(25_000)
    expect(isSheetUrl(url)).toBe(true)
    const shown = server.shown('pens')!
    expect(shown).toHaveLength(25_001)
    expect([shown[0], shown[1], shown.at(-1)]).toEqual([['id', 'name'], [0, 'pen 0'], [24_999, null]])
    expect(server.state.changes).toBeLessThan(8)
    expect(server.state.tabs.find((t) => t.title === 'pens')!.gridProperties).toMatchObject({ rowCount: 25_001, columnCount: 2, frozenRowCount: 1 })
  })
  it('sends only the names when there are no rows', async () => {
    expect((await send([])).rows).toBe(0)
    expect(server.shown('pens')).toEqual([['id', 'name']])
  })
  it('replaces a tab only when asked, and keeps the tab itself', async () => {
    const old = server.tab('Pens', [[{ userEnteredValue: { stringValue: 'old' } }, {}, { userEnteredValue: { stringValue: 'more' } }], [], [{ userEnteredValue: { numberValue: 1 } }]], 3, 3)
    await expect(send([['1', 'red']])).rejects.toThrow('There is already a tab called Pens')
    const { url } = await send([['1', 'red']], { replace: true })
    expect(url).toMatch(new RegExp(`gid=${old.sheetId}$`))
    expect(server.state.tabs.map((t) => t.title)).toEqual(['Sheet1', 'Pens'])
    expect(server.shown('Pens')).toEqual([['id', 'name'], [1, 'red'], [null]])
  })
  it('leaves everything as it was when it fails or is stopped', async () => {
    server.tab('pens', [[{ userEnteredValue: { stringValue: 'old' } }]])
    await expect(writeSheet(place, true, never, async (sink) => { await sink.columns(COLUMNS); await sink.rows([['1', 'a']]); throw new Error('The server went away') })).rejects.toThrow('went away')
    const job = new AbortController()
    await expect(writeSheet(place, true, job.signal, async (sink) => { await sink.columns(COLUMNS); job.abort(); await sink.rows(Array.from({ length: 11_000 }, () => ['1', 'a'])) })).rejects.toMatchObject({ info: { code: 'CANCELLED' } })
    expect(server.state.tabs.map((t) => t.title)).toEqual(['Sheet1', 'pens'])
    expect(server.shown('pens')).toEqual([['old']])
  })
  it('says what to do', async () => {
    server.state.shared = false
    await expect(send([])).rejects.toThrow(`Share the spreadsheet with ${EMAIL} as an editor`)
    server.state.shared = true
    await expect(send([], { to: { ...place, link: `https://docs.google.com/spreadsheets/d/${'z'.repeat(44)}/edit` } })).rejects.toThrow('There is no spreadsheet at this address.')
    server.state.answers.push([403, { error: { code: 403, message: 'off', details: [{ reason: 'SERVICE_DISABLED' }] } }])
    await expect(send([])).rejects.toThrow('The Google Sheets API is not turned on')
    server.state.answers.push([400, { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'This operation is not supported for this document' } }])
    await expect(send([])).rejects.toThrow('This is an Excel file in Google Drive')
    await expect(send([], { to: { ...place, key: join(folder, 'none.json') } })).rejects.toThrow('The key file could not be read')
  })
  it('waits when Google asks for it, and signs in again', async () => {
    server.state.answers.push([429, {}], [401, {}])
    expect((await send([['1', 'red']])).rows).toBe(1)
  })
})
