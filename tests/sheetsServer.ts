/** Stands in for Google Sheets and its sign-in, with the rules that matter here: names are unique, and nothing fits outside of a grid. */
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

interface Value { userEnteredValue?: Record<string, unknown>; userEnteredFormat?: object }
interface Tab { sheetId: number; title: string; hidden?: boolean; gridProperties: { rowCount: number; columnCount: number; frozenRowCount?: number }; cells: Value[][] }
interface Range { sheetId: number; startRowIndex?: number; endRowIndex?: number; startColumnIndex?: number; endColumnIndex?: number }
type Request = Record<string, never> & {
  addSheet?: { properties: Partial<Tab> }; deleteSheet?: { sheetId: number }; updateSheetProperties?: { properties: Tab; fields: string }
  updateCells?: { start?: { sheetId: number; rowIndex: number }; range?: Range; rows?: { values: Value[] }[]; fields: string }; copyPaste?: { source: Range; destination: Range }
}
export const BOOK = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde'
export const EMAIL = 'writer@demo.iam.gserviceaccount.com'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

export async function sheetsServer() {
  const state = { tabs: [] as Tab[], shared: true, asked: 0, changes: 0, answers: [] as [number, object][] }
  let next = 100
  const tab = (title: string, cells: Value[][] = [], rowCount = 1000, columnCount = 26): Tab => { const made = { sheetId: next++, title, gridProperties: { rowCount, columnCount }, cells }; state.tabs.push(made); return made }
  const fail = (message: string): never => { throw Object.assign(new Error(message), { status: 400 }) }
  const of = (id: number): Tab => state.tabs.find((t) => t.sheetId === id) ?? fail(`No grid with id: ${id}`)
  const put = (to: Tab, row: number, rows: Value[][]): void => rows.forEach((values, i) => {
    if (row + i >= to.gridProperties.rowCount || values.length > to.gridProperties.columnCount) fail('Attempting to write past the last row or column')
    to.cells[row + i] = values
  })
  const change = (r: Request): object => {
    if (r.addSheet) {
      const { title = '', gridProperties, hidden } = r.addSheet.properties
      if (state.tabs.some((t) => t.title.toLowerCase() === title.toLowerCase())) fail(`A sheet with the name "${title}" already exists. Please enter another name.`)
      const made = tab(title)
      Object.assign(made, { gridProperties, ...(hidden ? { hidden } : {}) })
      return { addSheet: { properties: { sheetId: made.sheetId, title } } }
    }
    if (r.deleteSheet) { of(r.deleteSheet.sheetId); state.tabs = state.tabs.filter((t) => t.sheetId !== r.deleteSheet!.sheetId) }
    if (r.updateSheetProperties) {
      const { gridProperties: to } = of(r.updateSheetProperties.properties.sheetId)
      Object.assign(to, r.updateSheetProperties.properties.gridProperties)
      if ((to.frozenRowCount ?? 0) >= to.rowCount) fail('You can\'t freeze all visible rows on the sheet.')
    }
    if (r.updateCells) {
      const { start, range, rows, fields } = r.updateCells
      if (start) put(of(start.sheetId), start.rowIndex, rows!.map((x) => x.values))
      else { const t = of(range!.sheetId); t.cells = t.cells.map((row) => row.map(({ userEnteredFormat }) => (fields.includes('Format') || !userEnteredFormat ? {} : { userEnteredFormat }))) }
    }
    if (r.copyPaste) put(of(r.copyPaste.destination.sheetId), 0, of(r.copyPaste.source.sheetId).cells.slice(0, r.copyPaste.source.endRowIndex))
    return {}
  }
  const bodyOf = async (req: IncomingMessage): Promise<string> => { let text = ''; for await (const part of req) text += String(part); return text }
  const server = createServer((req, res) => void (async () => {
    const text = await bodyOf(req)
    const say = (status: number, body: object): void => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)) }
    if (req.url === '/token') {
      const [head, claim, signature] = (new URLSearchParams(text).get('assertion') ?? '').split('.')
      const { scope, iss } = JSON.parse(Buffer.from(claim ?? '', 'base64url').toString()) as { scope: string; iss: string }
      const good = createVerify('RSA-SHA256').update(`${head}.${claim}`).verify(publicKey, signature ?? '', 'base64url')
      return good && iss === EMAIL && scope === 'https://www.googleapis.com/auth/spreadsheets' ? say(200, { access_token: 'let-me-in', expires_in: 3600 }) : say(400, { error: 'invalid_grant' })
    }
    state.asked++
    const planned = state.answers.shift()
    if (planned) return say(...planned)
    if (req.headers.authorization !== 'Bearer let-me-in') return say(401, { error: { code: 401, status: 'UNAUTHENTICATED', message: 'No' } })
    if (!req.url?.startsWith(`/v4/spreadsheets/${BOOK}`)) return say(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' } })
    if (!state.shared) return say(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } })
    if (req.method === 'GET') return say(200, { sheets: state.tabs.map(({ cells: _cells, ...properties }) => ({ properties })) })
    // All of a request or nothing.
    const before = structuredClone(state.tabs)
    try {
      state.changes++
      say(200, { replies: (JSON.parse(text) as { requests: Request[] }).requests.map(change) })
    } catch (error) {
      state.tabs = before
      say(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: (error as Error).message } })
    }
  })().catch((error: Error) => { res.writeHead(500).end(error.message) }))
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    state, tab, url,
    keyFile: JSON.stringify({ type: 'service_account', project_id: 'demo', client_email: EMAIL, private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: `${url}/token` }),
    /** What a person sees in a tab. */
    shown: (title: string) => state.tabs.find((t) => t.title === title)?.cells.map((row) => row.map((v) => Object.values(v.userEnteredValue ?? {})[0] ?? null)),
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(done) }),
  }
}
