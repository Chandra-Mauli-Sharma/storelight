import { useEffect, useRef, useState, type ReactElement } from 'react'
import { isSql, type Engine, type ExportFormat, type ExportRequest, type SheetRequest } from '../../shared/types'
import { formatCount } from './actions'
import { Icon } from './icons'
import { api } from './request'
import { attempt, toast, useApp } from './state'

export function ExportMenu({ onPick, onCombine, onSheet, disabled, engine }: { engine: Engine | undefined; onPick: (format: ExportFormat, personal: boolean) => void; onCombine?: (() => void) | undefined; onSheet: (personal: boolean) => void; disabled?: boolean }): ReactElement {
  const [open, setOpen] = useState(false)
  const veil = useApp((s) => s.settings.veil)
  const [personal, setPersonal] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: Event): void => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [open])
  return (
    <div className="menu-anchor" ref={ref} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <button className="quiet" disabled={disabled} aria-haspopup="menu" aria-expanded={open} onClick={() => { setPersonal(veil); setOpen(!open) }}><Icon name="download" />Export</button>
      {open && (
        <div className="menu" role="menu">
          {([['csv', 'CSV'], ['xlsx', 'Excel'], ['json', 'JSON'], ['jsonl', 'JSON Lines'], ['parquet', 'Parquet'], ['sql', 'SQL inserts'], ['markdown', 'Markdown table'], ['html', 'HTML page'], ['xml', 'XML']] as const).filter(([format]) => format !== 'sql' || isSql(engine) || engine === 'cassandra' || engine === 'dynamo' || engine === 'cosmos' || engine === 'influx').map(([format, label]) => (
            <button key={format} role="menuitem" onClick={() => { setOpen(false); onPick(format, personal) }}>{label}</button>
          ))}
          <button data-app-only role="menuitem" onClick={() => { setOpen(false); onSheet(personal) }}>Google Sheets…</button>
          <hr /><label className="menu-check" title="Puts made-up names, email addresses and numbers in place of the real ones. The same person gets the same ones in every file."><input type="checkbox" checked={personal} onChange={(e) => setPersonal(e.target.checked)} />Replace personal data</label>
          {onCombine && <><hr /><button role="menuitem" onClick={() => { setOpen(false); onCombine() }}>Combine with other data…</button></>}
        </div>
      )}
    </div>
  )
}

/** Runs an export that streams from the server, and shows how far it has got. */
export function useExport(): { running: number | null; start: (id: string, database: string, request: Omit<ExportRequest, 'jobId'>) => Promise<void>; send: (id: string, database: string, request: Omit<SheetRequest, 'jobId'>) => Promise<void>; stop: () => void } {
  const [running, setRunning] = useState<number | null>(null)
  const job = useRef<string | null>(null)
  useEffect(() => window.bridge.onExportProgress((p) => { if (p.jobId === job.current) setRunning(p.rows) }), [])
  return {
    running,
    start: async (id, database, request) => {
      if (job.current) return
      job.current = crypto.randomUUID()
      setRunning(0)
      const result = await attempt(() => api.export(id, database, { ...request, jobId: job.current! }))
      job.current = null
      setRunning(null)
      if (result) toast(`Saved ${formatCount(result.rows)} rows to ${result.path.split(/[\\/]/).at(-1)}${result.note ? `. ${result.note}.` : ''}`, 'good')
    },
    send: async (id, database, request) => {
      if (job.current) return
      job.current = crypto.randomUUID()
      setRunning(0)
      const sent = await attempt(() => api.toSheet(id, database, { ...request, jobId: job.current! }))
      job.current = null
      setRunning(null)
      if (sent) toast(`Sent ${formatCount(sent.rows)} ${sent.rows === 1 ? 'row' : 'rows'} to Google Sheets${sent.note ? `. ${sent.note}.` : ''}`, 'good', { label: 'Open', run: () => void attempt(() => api.openSheet(sent.url)) })
    },
    stop: () => { if (job.current) void api.cancelExport(job.current) },
  }
}

export function ExportStatus({ rows, stop }: { rows: number | null; stop: () => void }): ReactElement | null {
  if (rows === null) return null
  return <span className="exporting">Exporting, {formatCount(rows)} rows <button className="link" onClick={stop}>Stop</button></span>
}
