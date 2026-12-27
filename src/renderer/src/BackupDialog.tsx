import { useEffect, useRef, useState, type ReactElement } from 'react'
import { isFile, type DbErrorInfo, type ProfileSummary } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { refreshObjects, toast } from './state'

export interface BackupTarget {
  kind: 'backup' | 'restore'
  profile: ProfileSummary
  database: string
  /** For Oracle, which has no smaller databases, one schema. */
  schema?: string
}

/** Backs up a whole database to a file, or runs such a file into a database. */
export function BackupDialog({ target: { kind, profile, database, schema }, onClose }: { target: BackupTarget; onClose: () => void }): ReactElement {
  const [file, setFile] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const [progress, setProgress] = useState<string | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const job = useRef('')
  const restore = kind === 'restore'
  const { engine } = profile
  const production = profile.environment === 'production'
  const label = isFile(engine) ? profile.name : schema ?? database
  useEffect(() => window.bridge.onExportProgress((p) => {
    if (p.jobId === job.current) setProgress(restore ? `${formatCount(p.rows)} statements` : `${formatCount(p.rows)} rows${p.note ? `, ${p.note}` : ''}`)
  }), [])

  const start = async (): Promise<void> => {
    job.current = crypto.randomUUID()
    setError(null)
    setProgress('')
    try {
      if (restore) {
        const count = await api.restore(profile.id, database, file!, job.current, schema)
        toast(count === null ? `Restored into ${label}` : `Restored into ${label}, ${formatCount(count)} statements`, 'good')
      } else {
        const saved = await api.backup(profile.id, database, job.current, schema)
        if (!saved) return setProgress(null)
        toast(`Backed up to ${saved.path.split(/[\\/]/).at(-1)}`, 'good')
      }
      onClose()
    } catch (e) {
      setProgress(null)
      const info = errorInfo(e)
      if (info.code === 'CANCELLED') toast(info.message)
      else setError(info)
    } finally {
      if (restore) void refreshObjects(profile.id)
    }
  }
  const choose = async (): Promise<void> => {
    try {
      const path = await api.pickFile('backup')
      if (path) { setFile(path); setError(null) }
    } catch (e) {
      setError(errorInfo(e))
    }
  }

  const busy = progress !== null
  return (
    <Modal title={restore ? `Restore into ${label}` : `Back up ${label}`} width={540} onClose={() => { if (!busy) onClose() }} footer={
      <>
        {busy && <span className="exporting" role="status"><span className="spinner" /> {progress || (restore ? 'Restoring' : 'Backing up')}</span>}
        <span className="grow" />
        {busy ? <button onClick={() => void api.cancelExport(job.current)}>Stop</button> : <button onClick={onClose}>Cancel</button>}
        <button className={restore && production ? 'danger' : 'primary'} disabled={busy || (restore && (!file || (production && typed !== profile.name)))} onClick={() => void start()}>
          {restore ? 'Restore' : 'Choose where to save'}
        </button>
      </>
    }>
      {restore ? (
        <>
          <p>This runs a SQL file into <strong>{label}</strong> on <strong>{profile.name}</strong>. Use an empty {schema ? 'schema' : 'database'}, because tables that already exist are not replaced.</p>
          <div className="with-button file-choice">
            <button disabled={busy} onClick={() => void choose()}>Choose file</button>
            <span className={file ? '' : 'muted'}>{file ? file.split(/[\\/]/).at(-1) : 'A .sql or .sql.gz file'}</span>
          </div>
          <p className="muted small">{engine === 'mysql' || engine === 'oracle' ? `${engine === 'mysql' ? 'MySQL' : 'Oracle'} cannot undo this. If a statement fails, what ran before it stays.` : 'If anything fails, nothing is changed.'} Only run files that you trust.</p>
          {production && (
            <label className="field"><span>This is production. Type <strong>{profile.name}</strong> to continue</span><input value={typed} disabled={busy} onChange={(e) => setTyped(e.target.value)} /></label>
          )}
        </>
      ) : (
        <>
          <p>{{
            mysql: 'This saves the tables, rows, views, triggers, routines and events as one SQL file, all as they are at this moment.',
            postgres: 'This saves the whole database as one SQL file, with PostgreSQL’s own pg_dump program.',
            mssql: 'This saves the tables, rows, views, triggers and routines as one SQL file. Tables are read one after the other, so if others write meanwhile they may not match each other, unless the database allows snapshot isolation.',
            mongodb: '', clickhouse: '', bigquery: '', snowflake: '', trino: '', influx: '', couch: '', neo4j: '', elastic: '', cassandra: '', dynamo: '', oracle: 'This saves the tables, rows, sequences, synonyms, views, triggers, routines and packages of this schema as one SQL file, all as they are at this moment. It can be restored into a schema with another name.',
            redis: '',
            sqlite: 'This saves a copy of the file as it is at this moment, even if a program is using it.',
            duckdb: 'This writes the tables, rows, views and macros into a new DuckDB file, as they are at this moment.',
          }[engine]}</p>
          {!isFile(engine) && <p className="muted small">User accounts and their rights are not part of it.</p>}
        </>
      )}
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}
