import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'

export const D1_TOKEN = 'token-of-the-test'
type One = { sql: string }

/**
 * Answers like the REST API of Cloudflare D1, as far as it is used here, because the real one needs an account.
 * Its rules were compared with the engine of D1 that Cloudflare's own Miniflare runs.
 */
export async function startD1(): Promise<{ file: string; asked: string[]; close: () => Promise<void> }> {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE _cf_METADATA (key INTEGER PRIMARY KEY, value BLOB)')
  const asked: string[] = []
  const run = ({ sql }: One): object => {
    asked.push(sql)
    if (/^\s*(?:begin|commit|rollback|savepoint|release|end)\b/i.test(sql)) throw new Error('To execute a transaction, please use the state.storage.transaction() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements.')
    if (/^\s*(?:vacuum|attach|detach)\b|sqlite_version\(|load_extension\(/i.test(sql)) throw new Error('not authorized: SQLITE_AUTH')
    const statement = db.prepare(sql)
    const names = statement.columns().map((c) => c.name)
    if (!names.length) {
      const { changes, lastInsertRowid } = statement.run()
      return { results: { columns: [], rows: [] }, success: true, meta: { changes: Number(changes), last_row_id: Number(lastInsertRowid) } }
    }
    statement.setReturnArrays(true)
    const rows = (statement.all() as unknown as unknown[][]).map((row) => row.map((v) => (v instanceof Uint8Array ? [...v] : v)))
    return { results: { columns: names, rows }, success: true, meta: { changes: 0, last_row_id: 0 } }
  }
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (part) => { body += part })
    request.on('end', () => {
      const answer = (status: number, content: object): void => { response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(content)) }
      const no = (status: number, code: number, message: string): void => answer(status, { result: [], errors: [{ code, message }], messages: [], success: false })
      if (request.headers.authorization !== `Bearer ${D1_TOKEN}`) return no(401, 10000, 'Authentication error')
      if (request.url !== '/client/v4/accounts/acc0123/d1/database/11111111-2222-3333-4444-555555555555/raw') return no(404, 7404, 'The database could not be found')
      const asks = JSON.parse(body) as One & { batch?: One[] }
      db.exec('BEGIN')
      try {
        const result = (asks.batch ?? [asks]).map(run)
        db.exec('COMMIT')
        answer(200, { result, errors: [], messages: [], success: true })
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        no(400, 7500, `${(error as Error).message}: SQLITE_ERROR`)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    file: `d1://acc0123/11111111-2222-3333-4444-555555555555?${new URLSearchParams({ api: `http://127.0.0.1:${port}` })}`, asked,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
