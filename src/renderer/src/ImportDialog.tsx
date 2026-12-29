import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { matchColumns } from '../../shared/csv'
import { holdsWholeKeys } from '../../shared/redis'
import { columnNames } from '../../shared/guess'
import { oracleWord } from '../../shared/oracle'
import { inCapitals, type DbErrorInfo, type FilePreview, type ImportSource, type ProfileSummary, type TableDetail } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { toast } from './state'

const NAMES: Record<string, string> = { ',': 'Comma', ';': 'Semicolon', '\t': 'Tab', '|': 'Vertical bar' }

export function ImportDialog({ schema, table: given, database, detail, profile, first, onDone, onClose }: {
  schema: string
  /** Empty for a new table. For Redis, what the keys start with. */
  table: string
  database: string
  /** Null for a new table. */
  detail: TableDetail | null
  profile: ProfileSummary
  first: FilePreview
  onDone: (table: string) => void
  onClose: () => void
}): ReactElement {
  const redis = profile.engine === 'redis'
  // A name in capitals needs no quotes in Oracle.
  const plainly = (name: string): string => (inCapitals(profile.engine) ? oracleWord(name) : name)
  const elastic = profile.engine === 'elastic'
  const cassandra = profile.engine === 'cassandra'
  const dynamo = profile.engine === 'dynamo' || profile.engine === 'cosmos'
  const influx = profile.engine === 'influx'
  const couch = profile.engine === 'couch'
  const neo = profile.engine === 'neo4j'
  const qdrant = profile.engine === 'qdrant'
  const kafka = profile.engine === 'kafka'
  const fire = profile.engine === 'firestore'
  const [preview, setPreview] = useState(first)
  const [header, setHeader] = useState(true)
  const [name, setName] = useState(() => {
    // An export of keys has their whole names.
    if (redis && first.rows[0]?.includes('key')) return ''
    return given || `${first.path.split(/[\\/]/).at(-1)!.replace(/\.\w+$/, '').replace(/[^\p{L}\p{N}_]+/gu, '_').slice(0, 60).toLowerCase()}${redis ? ':' : ''}`
  })
  const table = redis ? name.trim() : given || plainly(name.trim())
  const targets = useMemo(() => (detail?.columns ?? []).filter((c) => !c.generated).map((c) => c.name), [detail])
  const width = Math.max(0, ...preview.rows.map((r) => r.length))
  const names = Array.from({ length: width }, (_, i) => (header ? preview.rows[0]?.[i] : null) || `Column ${i + 1}`)
  const guess = (): (string | null)[] => (redis ? names.map((n) => n.trim()) : !detail ? columnNames(names).map(plainly) : header ? matchColumns(names, targets) : names.map((_, i) => targets[i] ?? null))
  const [mapping, setMapping] = useState<(string | null)[]>(guess)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [rows, setRows] = useState<number | null>(null)
  const job = useRef('')
  const guessKey = (): number => Math.max(0, ['key', 'id', '_id'].map((n) => names.findIndex((x) => x.trim().toLowerCase() === n)).find((i) => i >= 0) ?? 0)
  const [keyColumn, setKeyColumn] = useState(guessKey)
  useEffect(() => { setMapping(guess()); setKeyColumn(guessKey()) }, [preview, header])
  useEffect(() => window.bridge.onExportProgress((p) => { if (p.jobId === job.current) setRows(p.rows) }), [])

  const used = mapping.filter((m) => m !== null)
  const plain = used.map((m) => (detail || redis ? m : m.trim().toLowerCase()))
  const repeated = used.find((_, i) => plain.indexOf(plain[i]!) !== i)
  const unnamed = (!table && !redis) || used.some((m) => !m.trim())
  const missing = (detail?.columns ?? []).filter((c) => !c.nullable && c.default === null && !c.autoIncrement && !c.generated && !used.includes(c.name)).map((c) => c.name)
  const production = profile.environment === 'production'
  const file = preview.path.split(/[\\/]/).at(-1)!

  const place = (at: number, column: string | null): void => setMapping(names.map((_, n) => (n === at ? column : (mapping[n] ?? null))))
  const show = (choice: Partial<ImportSource>): void => {
    api.previewImport(preview.path, choice).then((p) => { setPreview(p); setError(null) }, (x: unknown) => setError(errorInfo(x)))
  }
  const start = async (): Promise<void> => {
    job.current = crypto.randomUUID()
    setRows(0)
    setError(null)
    try {
      const count = await api.importFile(profile.id, database, schema, table, { jobId: job.current, path: preview.path, separator: preview.separator, sheet: preview.sheet, header, mapping, ...(redis ? { keyColumn } : {}) }, !detail)
      toast(`Imported ${formatCount(count)} ${redis ? 'key' : 'row'}${count === 1 ? '' : 's'}`, 'good')
      onClose()
      onDone(table)
    } catch (e) {
      setError(errorInfo(e))
      setRows(null)
    }
  }
  const examples = preview.rows.slice(header ? 1 : 0, 3).flatMap((r) => (r[keyColumn] ? [table + r[keyColumn]] : []))
  const keyNote = `${examples.length ? `This makes keys such as ${examples.join(' and ')}. ` : ''}${holdsWholeKeys(mapping) ? 'The type and value of each key are read from the file.' : 'Each row becomes a hash, with the names on the right as its fields. Empty values are left out.'}${mapping.includes('ttl') ? ' The ttl column says after how many seconds a key is deleted.' : ''} Keys that exist already are never replaced: if there is one, nothing is added.`
  const close = (): void => { if (rows === null) onClose() }
  return (
    <Modal title={detail ? `Import ${file} into ${table}` : redis ? `Import ${file} as keys` : `Import ${file} into a new ${elastic ? 'index' : influx ? 'measurement' : couch ? 'database' : fire || qdrant ? 'collection' : kafka ? 'topic' : neo ? 'label' : 'table'}`} width={720} onClose={close} footer={
      <>
        {rows !== null && <span className="exporting">Importing, {formatCount(rows)} {redis ? 'keys' : 'rows'}</span>}
        <span className="grow" />
        {rows === null ? <button onClick={onClose}>Cancel</button> : <button onClick={() => void api.cancelExport(job.current)}>Stop</button>}
        <button className={production ? 'danger' : 'primary'} disabled={rows !== null || !used.length || repeated !== undefined || unnamed} onClick={() => void start()}>{production ? 'Import to production' : 'Import'}</button>
      </>
    }>
      <div className="import-options">
        {!detail && <label className="field"><span>{redis ? 'Keys start with' : elastic ? 'Name of the new index' : influx ? 'Name of the new measurement' : couch ? 'Name of the new database' : fire || qdrant ? 'Name of the new collection' : kafka ? 'Name of the new topic' : neo ? 'Label of the new nodes' : 'Name of the new table'}</span><input value={name} disabled={rows !== null} onChange={(e) => setName(e.target.value)} /></label>}
        {redis && (
          <label className="field"><span>The rest of the key is in</span>
            <select value={keyColumn} disabled={rows !== null} onChange={(e) => setKeyColumn(Number(e.target.value))}>
              {names.map((label, i) => <option key={i} value={i}>{label}</option>)}
            </select>
          </label>
        )}
        {preview.format === 'csv' && (
          <label className="field"><span>Values are separated by</span>
            <select value={preview.separator} disabled={rows !== null} onChange={(e) => show({ separator: e.target.value })}>
              {Object.entries(NAMES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        )}
        {preview.sheets.length > 1 && (
          <label className="field"><span>Sheet</span>
            <select value={preview.sheet} disabled={rows !== null} onChange={(e) => show({ sheet: Number(e.target.value) })}>
              {preview.sheets.map((label, i) => <option key={i} value={i}>{label}</option>)}
            </select>
          </label>
        )}
        {preview.format !== 'json' && <label className="check"><input type="checkbox" checked={header} disabled={rows !== null} onChange={(e) => setHeader(e.target.checked)} />The first row has column names</label>}
      </div>
      <div className="mapping">
        <table>
          <thead><tr><th>In the file</th><th>First values</th><th>Goes into</th></tr></thead>
          <tbody>
            {names.map((name, i) => (
              <tr key={i}>
                <td>{name}</td>
                <td className="mono muted">{preview.rows.slice(header ? 1 : 0, 4).map((r) => r[i] ?? 'NULL').join(', ')}</td>
                <td>
                  {detail ? (
                    <select aria-label={`Column for ${name}`} value={mapping[i] ?? ''} disabled={rows !== null} onChange={(e) => place(i, e.target.value || null)}>
                      <option value="">Leave out</option>
                      {targets.map((t) => <option key={t}>{t}</option>)}
                    </select>
                  ) : (
                    <span className="new-column">
                      <input type="checkbox" aria-label={`Import ${name}`} checked={mapping[i] !== null && mapping[i] !== undefined} disabled={rows !== null} onChange={(e) => place(i, e.target.checked ? guess()[i]! : null)} />
                      <input aria-label={`Column for ${name}`} value={mapping[i] ?? ''} disabled={rows !== null || (mapping[i] ?? null) === null} onChange={(e) => place(i, e.target.value)} />
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {repeated !== undefined && <p className="bad">Two file columns go into {repeated}.</p>}
      {missing.length > 0 && <p className="warn">{missing.join(', ')} {missing.length === 1 ? 'needs a value' : 'need values'} and nothing fills {missing.length === 1 ? 'it' : 'them'}.</p>}
      {redis ? <p className="muted">{keyNote}</p> : <p className="muted">{influx ? 'Points are written in groups. If one is refused, those before it stay. A point with the same time and tags as another takes its place.' : kafka ? 'Each line of the file becomes a message. If one is refused, those before it stay.' : qdrant ? 'Points are added in groups. If one is refused, such as because its id is already there, those before it stay.' : elastic || couch ? 'The server takes each document on its own. If one fails, those before it stay.' : cassandra ? 'The server takes each row on its own. If one fails, those before it stay. A row whose key is already there is written over.' : fire ? 'Documents are added 500 at a time. If some fail, such as because their ID is already there, those before them stay.' : dynamo ? 'The server takes each item on its own. If one fails, such as because its key is already there, those before it stay.' : 'Rows are added to the table together. If one fails, none are added.'}{preview.format === 'csv' ? ' An empty value without quotes becomes NULL.' : ' An empty value becomes NULL.'}{!detail && (influx ? ' The first date becomes the time, short texts become tags, and the rest become fields.' : fire ? ' The type of each field is chosen from all of its values. A column named __name__ gives the documents their IDs, and others get one of their own.' : kafka ? ' A column named key becomes the key of the message, and the others together become its value as JSON.' : qdrant ? ' A column named id gives the points their ids, which are whole numbers or UUIDs, and others get one of their own. A list of numbers in a column named vector becomes the vector, compared by its direction (cosine).' : elastic || couch ? ' The type of each field is chosen from all of its values. A column named _id gives the documents their _id.' : ' The type of each column is chosen from all of its values. If no id column identifies every row, one is added.')}</p>}
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}
