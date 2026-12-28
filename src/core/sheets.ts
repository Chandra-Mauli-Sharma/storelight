/** Writes rows to a tab of a Google spreadsheet. */
import { setTimeout as wait } from 'node:timers/promises'
import { sheetProblem, sheetUrl, spreadsheetId, type SheetPlace, type SheetResult } from '../shared/sheets'
import { isClipped, type Cell, type ColumnKind, type ConnectionProfile, type ResultColumn } from '../shared/types'
import type { OpenOptions, StreamSink } from './driver'
import { DbError } from './errors'
import { GoogleSignIn, readKey, type KeyFile } from './google'
import { openDoor, send, type Door } from './http'
import { excelDate } from './xlsxWrite'

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets'
const CELL_TEXT = 50_000
const MAX_CELLS = 10_000_000
const MAX_COLUMNS = 18_278
/** Google advises about 2 MB in a request, and counts the requests of a minute. */
const PART_CELLS = 20_000
const PART_CHARS = 1_500_000
const WAITS = [2000, 4000, 8000, 16_000, 32_000, 60_000]
const SAFE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/

interface Tab { sheetId: number; title: string; sheetType?: string; gridProperties?: { rowCount?: number; columnCount?: number } }
interface Value { userEnteredValue?: { stringValue?: string; numberValue?: number; boolValue?: boolean }; userEnteredFormat?: object }
interface Failure { error?: { code?: number; status?: string; message?: string; details?: { reason?: string; metadata?: Record<string, string> }[] } }

/** Text goes in as text, so nothing in a value ever becomes a formula. */
export function sheetCell(cell: Cell, kind: ColumnKind): { value: Value; cut: boolean } {
  if (cell === null) return { value: {}, cut: false }
  const text = isClipped(cell) ? cell.preview : cell
  // Sheets keeps 15 digits, so a longer number stays text.
  if (kind === 'number' && SAFE.test(text) && text.replace(/[-.]/g, '').length <= 15) return { value: { userEnteredValue: { numberValue: Number(text) } }, cut: false }
  if (kind === 'boolean' && (text === 'true' || text === 'false')) return { value: { userEnteredValue: { boolValue: text === 'true' } }, cut: false }
  const date = kind === 'temporal' ? excelDate(text) : null
  if (date) return { value: { userEnteredValue: { numberValue: date.days }, userEnteredFormat: { numberFormat: date.time ? { type: 'DATE_TIME', pattern: 'yyyy-mm-dd hh:mm:ss' } : { type: 'DATE', pattern: 'yyyy-mm-dd' } } }, cut: false }
  return { value: { userEnteredValue: { stringValue: text.slice(0, CELL_TEXT) } }, cut: isClipped(cell) || text.length > CELL_TEXT }
}

/** Another server than the one of Google, for tests. Only one on this computer. */
function server(): URL {
  const other = process.env['STORELIGHT_SHEETS_SERVER']
  return other && /^http:\/\/127\.0\.0\.1:\d+$/.test(other) ? new URL(other) : new URL('https://sheets.googleapis.com')
}

class Spreadsheet {
  private constructor(private readonly id: string, private readonly at: URL, private readonly door: Door, private readonly google: GoogleSignIn, readonly key: KeyFile) {}

  static async open(place: SheetPlace): Promise<Spreadsheet> {
    const problem = sheetProblem(place)
    if (problem) throw new DbError(problem)
    const key = await readKey(place.key.trim() || undefined)
    const at = server()
    const plain = at.protocol === 'http:'
    const profile = { host: at.hostname, port: Number(at.port || 443), tls: { mode: plain ? 'disable' : 'verify', caPath: '', certPath: '', keyPath: '' }, connectTimeoutMs: 15_000 } as ConnectionProfile
    const options: OpenOptions = { profile, secrets: {}, database: '' }
    const { door } = await openDoor(options, '').catch((error: Error) => { throw new DbError(`Google Sheets cannot be reached. ${error.message}`, { code: 'UNREACHABLE' }) })
    return new Spreadsheet(spreadsheetId(place.link)!, at, door, new GoogleSignIn(options, key, SCOPE), key)
  }

  private failure({ error }: Failure, status: number): DbError {
    const said = error?.message ?? `Google answered ${status}.`
    const reason = error?.details?.find((d) => d.reason)?.reason
    const { client_email: email } = this.key
    if (reason === 'SERVICE_DISABLED') return new DbError('The Google Sheets API is not turned on in the project of this sign-in. Turn it on in the Google Cloud console, wait a minute and try again.', { code: 'SERVICE_DISABLED', detail: said })
    if (reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') return new DbError('The Google sign-in of this computer may not use Google Sheets. Choose the key file of a service account.', { code: 'NO_SCOPE', detail: said })
    if (status === 404) return new DbError('There is no spreadsheet at this address.', { code: 'NOT_FOUND', detail: said })
    if (status === 403) return new DbError(email ? `Share the spreadsheet with ${email} as an editor, and try again.` : 'Your Google account may not change this spreadsheet.', { code: 'PERMISSION_DENIED', detail: said })
    if (/not supported for this document/i.test(said)) return new DbError('This is an Excel file in Google Drive. Open it there, choose File, Save as Google Sheets, and use the address of the new one.', { code: 'NOT_A_SHEET', detail: said })
    if (/10000000 cells/.test(said)) return new DbError('A Google spreadsheet holds up to 10 million cells, and this would be more. Send fewer rows, or use a new spreadsheet.', { code: 'TOO_LARGE', detail: said })
    if (status === 429) return new DbError('Google Sheets takes no more for now. Try again in a few minutes.', { code: 'BUSY', detail: said })
    return new DbError(said, { code: error?.status ?? String(status) })
  }

  private async ask<T>(method: string, path: string, body: object | undefined, signal: AbortSignal): Promise<T> {
    const { hostname, port, host } = this.at
    const text = body && JSON.stringify(body)
    let renewed = false
    for (let turn = 0; ; ) {
      const token = await this.google.token()
      const quota = this.key.type === 'service_account' ? undefined : this.key.quota_project_id
      const { status, answer } = await send(this.door, {
        method, host: hostname, port: Number(port || 443), path: `/v4/spreadsheets/${this.id}${path}`,
        headers: { host, authorization: `Bearer ${token}`, ...(quota ? { 'x-goog-user-project': quota } : {}), ...(text ? { 'content-type': 'application/json' } : {}) }, ...(text ? { body: text } : {}),
      }, signal)
      if (status === 200) return JSON.parse(answer) as T
      if (status === 401 && !renewed) { renewed = true; this.google.forget(); continue }
      // Every change says exactly what a tab holds afterwards, so one that did arrive does no harm the second time.
      if ((status === 429 || status === 503) && turn < WAITS.length) { await wait(WAITS[turn++], undefined, { signal }); continue }
      let failed: Failure = {}
      try { failed = JSON.parse(answer) as Failure } catch { /* A page rather than an answer. */ }
      throw this.failure(failed, status)
    }
  }

  async tabs(signal: AbortSignal): Promise<Tab[]> {
    const { sheets } = await this.ask<{ sheets: { properties: Tab }[] }>('GET', '?fields=sheets.properties(sheetId,title,sheetType,gridProperties(rowCount,columnCount))', undefined, signal)
    return sheets.map((s) => ({ ...s.properties, sheetId: s.properties.sheetId ?? 0 }))
  }
  change(requests: object[], signal: AbortSignal): Promise<{ replies: { addSheet?: { properties: Tab } }[] }> {
    return this.ask('POST', ':batchUpdate', { requests }, signal)
  }
  close(): void { this.door.destroy(); this.google.close() }
}

/**
 * Writes what `read` streams to a new tab, or puts it in place of what a tab holds when `replace` is set.
 * That tab only changes at the end and all at once, so a failed run leaves it as it was, and formulas that look at it go on working.
 */
export async function writeSheet(place: SheetPlace, replace: boolean, signal: AbortSignal, read: (sink: StreamSink) => Promise<void>, progress: (rows: number) => void = () => {}): Promise<SheetResult> {
  const id = spreadsheetId(place.link)
  const book = await Spreadsheet.open(place)
  let made: number | null = null
  try {
    const wanted = place.tab.trim()
    const same = (await book.tabs(signal)).find((t) => t.title.toLowerCase() === wanted.toLowerCase())
    if (same && !replace) throw new DbError(`There is already a tab called ${same.title}. Choose another name, or replace what it holds.`, { code: 'EXISTS' })
    if (same && (same.sheetType ?? 'GRID') !== 'GRID') throw new DbError(`${same.title} is not a tab with cells. Choose another name.`, { code: 'NOT_A_GRID' })
    let kinds: ColumnKind[] = []
    let row = 0
    let cut = 0
    let part: { values: Value[] }[] = []
    let size = 0
    const flush = async (): Promise<void> => {
      if (!part.length) return
      const need = row + part.length
      await book.change([
        { updateSheetProperties: { properties: { sheetId: made, gridProperties: { rowCount: Math.max(need, 2) } }, fields: 'gridProperties.rowCount' } },
        { updateCells: { start: { sheetId: made, rowIndex: row, columnIndex: 0 }, rows: part, fields: 'userEnteredValue,userEnteredFormat' } },
      ], signal)
      row = need
      part = []
      size = 0
      progress(row - 1)
    }
    await read({
      columns: async (columns: ResultColumn[]) => {
        if (!columns.length) throw new DbError('This gives no rows to send.')
        if (columns.length > MAX_COLUMNS) throw new DbError(`Google Sheets holds no more than ${MAX_COLUMNS.toLocaleString('en')} columns.`)
        kinds = columns.map((c) => c.kind)
        const title = same ? `Storelight ${crypto.randomUUID().slice(0, 8)}` : wanted
        const { replies } = await book.change([{ addSheet: { properties: { title, ...(same ? { hidden: true } : {}), gridProperties: { rowCount: 2, columnCount: kinds.length, frozenRowCount: 1 } } } }], signal)
        made = replies[0]!.addSheet!.properties.sheetId ?? 0
        part.push({ values: columns.map((c) => ({ userEnteredValue: { stringValue: c.name.slice(0, CELL_TEXT) }, userEnteredFormat: { textFormat: { bold: true } } })) })
      },
      rows: async (rows) => {
        if ((row + part.length + rows.length) * kinds.length > MAX_CELLS) throw new DbError('A Google spreadsheet holds up to 10 million cells, and this would be more. Send fewer rows, or export to CSV.', { code: 'TOO_LARGE' })
        for (const cells of rows) {
          const values = cells.map((cell, i) => {
            const { value, cut: short } = sheetCell(cell, kinds[i]!)
            if (short) cut++
            size += 60 + (value.userEnteredValue?.stringValue?.length ?? 0)
            return value
          })
          part.push({ values })
          if (part.length * kinds.length >= PART_CELLS || size >= PART_CHARS) await flush()
        }
      },
    })
    await flush()
    const grid = { startRowIndex: 0, endRowIndex: row, startColumnIndex: 0, endColumnIndex: kinds.length }
    if (same) {
      const { rowCount = 0, columnCount = 0 } = same.gridProperties ?? {}
      await book.change([
        { updateSheetProperties: { properties: { sheetId: same.sheetId, gridProperties: { rowCount: Math.max(rowCount, row), columnCount: Math.max(columnCount, kinds.length) } }, fields: 'gridProperties(rowCount,columnCount)' } },
        { updateCells: { range: { sheetId: same.sheetId }, fields: 'userEnteredValue' } },
        { copyPaste: { source: { sheetId: made, ...grid }, destination: { sheetId: same.sheetId, ...grid }, pasteType: 'PASTE_NORMAL' } },
        { deleteSheet: { sheetId: made } },
      ], signal)
      made = same.sheetId
    }
    return { rows: row - 1, url: sheetUrl(id!, made!), ...(cut ? { note: `${cut.toLocaleString('en-US')} long ${cut === 1 ? 'value was' : 'values were'} cut, because a cell in Google Sheets holds 50,000 characters` } : {}) }
  } catch (error) {
    // The tab that was being filled is of no use to anyone.
    if (made !== null) await book.change([{ deleteSheet: { sheetId: made } }], AbortSignal.timeout(10_000)).catch(() => {})
    if (signal.aborted) throw new DbError('Stopped. The spreadsheet is as it was.', { code: 'CANCELLED' })
    throw error
  } finally { book.close() }
}
