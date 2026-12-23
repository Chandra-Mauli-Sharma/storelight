import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { matchColumns } from '../../shared/csv'
import { columnNames } from '../../shared/guess'
import type { DbErrorInfo, FilePreview, ImportSource, ProfileSummary, TableDetail } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { toast } from './state'

const NAMES: Record<string, string> = { ',': 'Comma', ';': 'Semicolon', '\t': 'Tab', '|': 'Vertical bar' }

export function ImportDialog({ schema, table: given, database, detail, profile, first, onDone, onClose }: {
  schema: string
  /** Empty for a new table. */
  table: string
  database: string
  /** Null for a new table. */
  detail: TableDetail | null
  profile: ProfileSummary
  first: FilePreview
  onDone: (table: string) => void
  onClose: () => void
}): ReactElement {
  const [preview, setPreview] = useState(first)
  const [header, setHeader] = useState(true)
  const [name, setName] = useState(() => given || first.path.split(/[\\/]/).at(-1)!.replace(/\.\w+$/, '').replace(/[^\p{L}\p{N}_]+/gu, '_').slice(0, 60).toLowerCase())
  const table = given || name.trim()
  const targets = useMemo(() => (detail?.columns ?? []).filter((c) => !c.generated).map((c) => c.name), [detail])
  const width = Math.max(0, ...preview.rows.map((r) => r.length))
  const names = Array.from({ length: width }, (_, i) => (header ? preview.rows[0]?.[i] : null) || `Column ${i + 1}`)
  const guess = (): (string | null)[] => (!detail ? columnNames(names) : header ? matchColumns(names, targets) : names.map((_, i) => targets[i] ?? null))
  const [mapping, setMapping] = useState<(string | null)[]>(guess)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [rows, setRows] = useState<number | null>(null)
  const job = useRef('')
  useEffect(() => setMapping(guess()), [preview, header])
  useEffect(() => window.bridge.onExportProgress((p) => { if (p.jobId === job.current) setRows(p.rows) }), [])

  const used = mapping.filter((m) => m !== null)
  const plain = used.map((m) => (detail ? m : m.trim().toLowerCase()))
  const repeated = used.find((_, i) => plain.indexOf(plain[i]!) !== i)
  const unnamed = !table || used.some((m) => !m.trim())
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
      const count = await api.importFile(profile.id, database, schema, table, { jobId: job.current, path: preview.path, separator: preview.separator, sheet: preview.sheet, header, mapping }, !detail)
      toast(`Imported ${formatCount(count)} ${count === 1 ? 'row' : 'rows'}`, 'good')
      onClose()
      onDone(table)
    } catch (e) {
      setError(errorInfo(e))
      setRows(null)
    }
  }
  const close = (): void => { if (rows === null) onClose() }
  return (
    <Modal title={detail ? `Import ${file} into ${table}` : `Import ${file} into a new table`} width={720} onClose={close} footer={
      <>
        {rows !== null && <span className="exporting">Importing, {formatCount(rows)} rows</span>}
        <span className="grow" />
        {rows === null ? <button onClick={onClose}>Cancel</button> : <button onClick={() => void api.cancelExport(job.current)}>Stop</button>}
        <button className={production ? 'danger' : 'primary'} disabled={rows !== null || !used.length || repeated !== undefined || unnamed} onClick={() => void start()}>{production ? 'Import to production' : 'Import'}</button>
      </>
    }>
      <div className="import-options">
        {!detail && <label className="field"><span>Name of the new table</span><input value={name} disabled={rows !== null} onChange={(e) => setName(e.target.value)} /></label>}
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
                      <input type="checkbox" aria-label={`Import ${name}`} checked={mapping[i] !== null && mapping[i] !== undefined} disabled={rows !== null} onChange={(e) => place(i, e.target.checked ? columnNames(names)[i]! : null)} />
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
      <p className="muted">Rows are added to the table together. If one fails, none are added.{preview.format === 'csv' ? ' An empty value without quotes becomes NULL.' : ' An empty value becomes NULL.'}{!detail && ' The type of each column is chosen from all of its values. If no id column identifies every row, one is added.'}</p>
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}
