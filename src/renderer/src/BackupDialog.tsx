import { useEffect, useRef, useState, type ReactElement } from 'react'
import { isFile, type BackupTested, type DbErrorInfo, type ProfileSummary } from '../../shared/types'
import { remoteOf } from '../../shared/remoteSqlite'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { refreshObjects, toast } from './state'

export interface BackupTarget {
  kind: 'backup' | 'restore' | 'test'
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
  const [tested, setTested] = useState<BackupTested | null>(null)
  const job = useRef('')
  const test = kind === 'test'
  const restore = kind === 'restore' || test
  const { engine } = profile
  const remote = engine === 'sqlite' ? remoteOf(profile.file) : null
  const mongo = engine === 'mongodb'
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
      if (test) {
        setTested(null)
        setTested(await api.testBackup(profile.id, database, file!, job.current))
        return setProgress(null)
      }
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
      if (restore && !test) void refreshObjects(profile.id)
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
    <Modal title={test ? `Test a backup of ${label}` : restore ? `Restore into ${label}` : `Back up ${label}`} width={540} onClose={() => { if (!busy) onClose() }} footer={
      <>
        {busy && <span className="exporting" role="status"><span className="spinner" /> {progress || (test ? 'Restoring into a trial database' : restore ? 'Restoring' : 'Backing up')}</span>}
        <span className="grow" />
        {busy ? <button onClick={() => void api.cancelExport(job.current)}>Stop</button> : <button onClick={onClose}>{tested ? 'Close' : 'Cancel'}</button>}
        <button className={restore && !test && production ? 'danger' : 'primary'} disabled={busy || (restore && (!file || (!test && production && typed !== profile.name)))} onClick={() => void start()}>
          {test ? (tested ? 'Test again' : 'Test') : restore ? 'Restore' : 'Choose where to save'}
        </button>
      </>
    }>
      {test ? (
        <>
          <p>This restores a SQL file into a new, empty database on <strong>{profile.name}</strong>, counts what arrived, compares it with <strong>{label}</strong> as it is now, and deletes the new database again. <strong>{label}</strong> itself is only read.</p>
          <div className="with-button file-choice">
            <button disabled={busy} onClick={() => void choose()}>Choose file</button>
            <span className={file ? '' : 'muted'}>{file ? file.split(/[\\/]/).at(-1) : 'A .sql or .sql.gz file'}</span>
          </div>
          {!tested && <p className="muted small">Your account has to be allowed to make a database, and the server needs room for a second copy for a moment. Only test files that you trust.</p>}
          {tested && (
            <div className="backup-tested" role="status">
              <p><strong>This backup can be restored.</strong> {formatCount(tested.tables)} {tested.tables === 1 ? 'table' : 'tables'}{tested.views ? ` and ${formatCount(tested.views)} ${tested.views === 1 ? 'view' : 'views'}` : ''} with {formatCount(tested.rows)} {tested.rows === 1 ? 'row' : 'rows'} arrived in {tested.ms < 1000 ? `${tested.ms} ms` : `${(tested.ms / 1000).toFixed(1)} s`}.</p>
              {tested.differs.length === 0 && tested.missing.length === 0
                ? <p>Every table has as many rows as {label} has now.</p>
                : (
                  <>
                    <p>It is not the same as {label} now. That is expected if rows changed after the backup was made.</p>
                    <ul>
                      {tested.differs.slice(0, 50).map((d) => <li key={d.table}><code>{d.table}</code>: {formatCount(d.backup)} in the backup, {d.now === null ? 'no such table now' : `${formatCount(d.now)} now`}</li>)}
                      {tested.missing.slice(0, 50).map((t) => <li key={t}><code>{t}</code>: not in the backup</li>)}
                    </ul>
                  </>
                )}
              {tested.left && <p className="warn">The database {tested.trial} could not be deleted, so delete it yourself: {tested.left}</p>}
            </div>
          )}
        </>
      ) : restore ? (
        <>
          {mongo ? <p>This runs a file that <em>Back up</em> made for MongoDB into <strong>{label}</strong> on <strong>{profile.name}</strong>. Use an empty database, because collections that already exist are not replaced. An archive of mongodump cannot be read here.</p> : <p>This runs a SQL file into <strong>{label}</strong> on <strong>{profile.name}</strong>. Use an empty {schema ? 'schema' : 'database'}, because tables that already exist are not replaced.</p>}
          <div className="with-button file-choice">
            <button disabled={busy} onClick={() => void choose()}>Choose file</button>
            <span className={file ? '' : 'muted'}>{file ? file.split(/[\\/]/).at(-1) : mongo ? 'A .js or .js.gz file' : 'A .sql or .sql.gz file'}</span>
          </div>
          <p className="muted small">{mongo || engine === 'clickhouse' || engine === 'mysql' || engine === 'oracle' || remote?.kind === 'd1' ? `${mongo ? 'MongoDB' : engine === 'clickhouse' ? 'ClickHouse' : engine === 'mysql' ? 'MySQL' : engine === 'oracle' ? 'Oracle' : 'Cloudflare D1'} cannot undo this. If a statement fails, what ran before it stays.` : 'If anything fails, nothing is changed.'} Only run files that you trust.</p>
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
            mongodb: 'This saves the collections with their options, documents and indexes, and the views, as one file of commands that Storelight and the shell of MongoDB can run. Collections are read one after the other, so if others write meanwhile they may not match each other.', spanner: '', redshift: '', databricks: '', hana: '', db2: '', clickhouse: 'This saves the tables, rows, views and dictionaries as one SQL file. Tables are read one after the other, so if others write meanwhile they may not match each other. For very large databases, the BACKUP statement of ClickHouse is faster.', bigquery: '', snowflake: '', trino: '', influx: '', couch: '', qdrant: '', kafka: '', firestore: '', neo4j: '', elastic: '', cassandra: '', dynamo: '', cosmos: '', oracle: 'This saves the tables, rows, sequences, synonyms, views, triggers, routines and packages of this schema as one SQL file, all as they are at this moment. It can be restored into a schema with another name.',
            redis: '',
            sqlite: remote ? 'This saves the tables, rows, indexes, views and triggers as one SQL file, which can be restored here or into a SQLite file. Rows are read in parts, so if others write meanwhile the tables may not match each other.' : 'This saves a copy of the file as it is at this moment, even if a program is using it.',
            duckdb: 'This writes the tables, rows, views and macros into a new DuckDB file, as they are at this moment.',
          }[engine]}</p>
          {!isFile(engine) && <p className="muted small">User accounts and their rights are not part of it.</p>}
        </>
      )}
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}
