import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { matchColumns } from '../../shared/csv'
import type { CsvPreview, DbErrorInfo, ProfileSummary, TableDetail } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { toast, type TableTab } from './state'

const NAMES: Record<string, string> = { ',': 'Comma', ';': 'Semicolon', '\t': 'Tab', '|': 'Vertical bar' }

export function ImportDialog({ tab, database, detail, profile, first, onDone, onClose }: {
  tab: TableTab
  database: string
  detail: TableDetail
  profile: ProfileSummary
  first: CsvPreview
  onDone: () => void
  onClose: () => void
}): ReactElement {
  const [preview, setPreview] = useState(first)
  const [header, setHeader] = useState(true)
  const targets = useMemo(() => detail.columns.filter((c) => !c.generated).map((c) => c.name), [detail])
  const width = Math.max(...preview.rows.map((r) => r.length))
  const names = Array.from({ length: width }, (_, i) => (header ? preview.rows[0]![i] : null) || `Column ${i + 1}`)
  const guess = (): (string | null)[] => (header ? matchColumns(names, targets) : names.map((_, i) => targets[i] ?? null))
  const [mapping, setMapping] = useState<(string | null)[]>(guess)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [rows, setRows] = useState<number | null>(null)
  const job = useRef('')
  useEffect(() => setMapping(guess()), [preview, header])
  useEffect(() => window.bridge.onExportProgress((p) => { if (p.jobId === job.current) setRows(p.rows) }), [])

  const used = mapping.filter((m) => m !== null)
  const repeated = used.find((m, i) => used.indexOf(m) !== i)
  const missing = detail.columns.filter((c) => !c.nullable && c.default === null && !c.autoIncrement && !c.generated && !used.includes(c.name)).map((c) => c.name)
  const production = profile.environment === 'production'
  const file = preview.path.split(/[\\/]/).at(-1)!

  const start = async (): Promise<void> => {
    job.current = crypto.randomUUID()
    setRows(0)
    setError(null)
    try {
      const count = await api.importCsv(profile.id, database, tab.schema, tab.table, { jobId: job.current, path: preview.path, separator: preview.separator, header, mapping })
      toast(`Imported ${formatCount(count)} ${count === 1 ? 'row' : 'rows'}`, 'good')
      onClose()
      onDone()
    } catch (e) {
      setError(errorInfo(e))
      setRows(null)
    }
  }
  const close = (): void => { if (rows === null) onClose() }
  return (
    <Modal title={`Import ${file} into ${tab.table}`} width={720} onClose={close} footer={
      <>
        {rows !== null && <span className="exporting">Importing, {formatCount(rows)} rows</span>}
        <span className="grow" />
        {rows === null ? <button onClick={onClose}>Cancel</button> : <button onClick={() => void api.cancelExport(job.current)}>Stop</button>}
        <button className={production ? 'danger' : 'primary'} disabled={rows !== null || !used.length || repeated !== undefined} onClick={() => void start()}>{production ? 'Import to production' : 'Import'}</button>
      </>
    }>
      <div className="import-options">
        <label className="field"><span>Values are separated by</span>
          <select value={preview.separator} disabled={rows !== null} onChange={(e) => { api.previewCsv(preview.path, e.target.value).then((p) => { setPreview(p); setError(null) }, (x: unknown) => setError(errorInfo(x))) }}>
            {Object.entries(NAMES).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={header} disabled={rows !== null} onChange={(e) => setHeader(e.target.checked)} />The first row has column names</label>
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
                  <select aria-label={`Column for ${name}`} value={mapping[i] ?? ''} disabled={rows !== null} onChange={(e) => setMapping(names.map((_, n) => (n === i ? e.target.value || null : (mapping[n] ?? null))))}>
                    <option value="">Leave out</option>
                    {targets.map((t) => <option key={t}>{t}</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {repeated !== undefined && <p className="bad">Two file columns go into {repeated}.</p>}
      {missing.length > 0 && <p className="warn">{missing.join(', ')} {missing.length === 1 ? 'needs a value' : 'need values'} and nothing fills {missing.length === 1 ? 'it' : 'them'}.</p>}
      <p className="muted">Rows are added to the table together. If one fails, none are added. An empty value without quotes becomes NULL.</p>
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}
