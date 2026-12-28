import { useEffect, useRef, useState, type ReactElement } from 'react'
import { titleOf, type Migration, type Migrations } from '../../shared/migrations'
import type { DbErrorInfo } from '../../shared/types'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { attempt, catalogDatabase, loadObjects, placeName, setStatus, toast, useApp, type MigrationsTab as Tab } from './state'

const STATE = { waiting: 'Waiting', done: 'Done', changed: 'Changed since', gone: 'File is gone', failed: 'Stopped' } as const
const TONE = { waiting: 'warn', done: 'good', changed: 'warn', gone: 'muted', failed: 'bad' } as const
const count = (n: number): string => `${formatCount(n)} ${n === 1 ? 'file' : 'files'}`
const moment = (at: string): string => { const d = new Date(at); return Number.isNaN(d.getTime()) ? at : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) }

/** The changes to a database that a team keeps as files, which of them ran here, and running the rest. */
export function MigrationsTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const place = [tab.connectionId, catalogDatabase(tab.connectionId, tab.database), tab.schema] as const
  const [found, setFound] = useState<Migrations | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [writing, setWriting] = useState(false)
  const [running, setRunning] = useState<string | null>(null)
  const job = useRef('')
  const engine = profile?.engine
  const production = profile?.environment === 'production'
  const locked = running !== null || (profile?.readOnly ?? true)

  const load = async (): Promise<void> => {
    try { setFound(await api.migrations(...place)) } catch (e) { setFound(null); setError(errorInfo(e)) }
  }
  const refresh = (): void => { setError(null); void load() }
  useEffect(refresh, [tab.id])
  useEffect(() => setStatus(tab.id, { running: running !== null }), [running !== null])
  useEffect(() => window.bridge.onExportProgress((p) => { if (p.jobId === job.current) setRunning(p.note ?? '') }), [])
  useCommands({ refresh: () => { if (running === null) refresh() } }, active)

  const pick = async (): Promise<void> => { if (await attempt(() => api.pickMigrationFolder(...place))) refresh() }
  const run = async (files: Migration[], back = false): Promise<void> => {
    const findings = back ? [] : files.flatMap((f) => f.findings.map((x) => ({ ...x, file: f.name })))
    const answer = await ask({
      title: back ? `Take back ${files[0]!.name}?` : `Run ${files.length === 1 ? files[0]!.name : count(files.length)}?`, width: 720, danger: back || production, confirm: production ? `${back ? 'Take back' : 'Run'} in production` : back ? 'Take back' : 'Run',
      body: (
        <>
          <p>{production && <><strong>{profile!.name}</strong> is marked as production. </>}{back ? 'This runs the part of the file that takes the change back. What the change deleted does not return.' : `${files.length === 1 ? 'It runs' : 'They run one after the other'} on ${placeName(tab.connectionId, tab.schema)}. ${engine === 'mysql' || engine === 'oracle' ? 'This server saves each change at once, so a file that fails can leave its first statements behind.' : 'Each file is saved as a whole, or not at all when it fails.'}`}</p>
          {findings.length > 0 && <ul className="migration-findings">{findings.map((x, i) => <li key={i}><Icon name="warning" /><span><strong>{x.title}</strong>, {x.file} line {x.line}. {x.why}</span></li>)}</ul>}
          <Sql className="block tall" engine={engine} text={files.map((f) => `-- ${f.name}\n${back ? f.down : f.up}`).join('\n\n')} />
        </>
      ),
    })
    if (!answer) return
    job.current = crypto.randomUUID()
    setError(null)
    setRunning('')
    try {
      const done = await api.runMigrations(...place, files.map(({ name, checksum }) => ({ name, checksum })), back, job.current)
      toast(back ? `Took back ${files[0]!.name}` : `Ran ${count(done)}`, 'good')
    } catch (e) { setError(errorInfo(e)) } finally { setRunning(null) }
    await load()
    void attempt(() => loadObjects(tab.connectionId, tab.database, tab.schema, true))
  }
  const mark = async (names: string[], ran: boolean, from?: string): Promise<void> => {
    if (!await ask({
      title: ran ? `Count ${names.length === 1 ? names[0] : count(names.length)} as done?` : `Forget that ${names[0]} ran?`, confirm: ran ? 'Count as done' : 'Forget',
      body: <p>{ran ? `${from ? `${from} ran ${names.length === 1 ? 'this file' : 'these files'} here already. ` : 'This is for a change that the database has already. '}Nothing is run, and only the history changes.` : 'The change itself stays in the database. Only the history forgets it, so a file with this name would run again.'}</p>,
    })) return
    if (await attempt(async () => { await api.markMigrations(...place, names, ran); return true })) refresh()
  }

  const waiting = found?.all.filter((m) => m.state === 'waiting') ?? []
  const stopped = found?.all.find((m) => m.state === 'failed')
  const upTo = (m: Migration): Migration[] => waiting.slice(0, waiting.indexOf(m) + 1)
  return (
    <div className="tab-body checkup migrations">
      <div className="toolbar">
        <h2>{tab.title}</h2>
        <span className="grow" />
        {found?.folder && <button className="quiet" title={found.folder} disabled={running !== null} onClick={() => void pick()}><Icon name="open" />Change folder…</button>}
        {found?.folder && <button className="quiet" disabled={running !== null} onClick={() => setWriting(true)}><Icon name="plus" />New migration…</button>}
        <button className="quiet" disabled={running !== null} onClick={refresh}><Icon name="refresh" />Refresh</button>
      </div>
      {error && <ErrorPanel error={error} />}
      {!found ? !error && <p className="empty">Reading the history</p> : !found.folder ? (
        <div className="empty">
          <p>Keep every change to this database as a SQL file in a folder, such as one in your Git repository. Storelight runs the new ones in order and remembers in the database which ran, so each copy of it can be brought up to date.</p>
          {found.all.length > 0 && <p>{count(found.all.length)} ran here already. Choose the folder that holds them.</p>}
          <button className="primary" onClick={() => void pick()}>Choose the folder…</button>
          <p className="muted small">Files of Flyway, dbmate, goose, golang-migrate and Prisma are understood too.</p>
        </div>
      ) : (
        <>
          <div className="checkup-page">
            {found.other && <div className="migration-note"><p>{found.other.tool} ran {count(found.other.names.length)} of these here, by its own history. Count them as done, so that they do not run again. Its history stays as it is.</p><button disabled={locked} onClick={() => void mark(found.other!.names, true, found.other!.tool)}>Count as done…</button></div>}
            {!found.all.length && <p className="muted">There is no migration in this folder yet. The name of each file starts with a number or a date, such as 001_customers.sql.</p>}
            <ul aria-label="Migrations">
              {found.all.map((m) => (
                <li key={m.name} aria-label={m.name}>
                  <div className="migration-line">
                    <button className="link" aria-expanded={open === m.name} title={m.name} onClick={() => setOpen(open === m.name ? null : m.name)}>{titleOf(m.name)}</button>
                    <span className="muted name">{m.name}</span>
                    {m.findings.length > 0 && <span className="warn small" title={m.findings.map((f) => f.title).join('\n')}>{formatCount(m.findings.length)} to look at</span>}
                    <span className="muted small when">{m.run ? `${m.run.state === 'marked' ? 'Counted as done' : moment(m.run.at)}${m.run.by ? ` by ${m.run.by}` : ''}` : m.late ? 'Added after later ones ran' : ''}</span>
                    <span className={`${TONE[m.state]} state`}>{STATE[m.state]}</span>
                  </div>
                  {open === m.name && (
                    <div className="migration-open">
                      {m.state === 'failed' && <p className="bad">{m.run?.note || 'It was started and did not finish. It may still be running.'}</p>}
                      {m.state === 'failed' && <p>Look at what the database has of it now. Then put the file right and run it again, or do the rest by hand and count it as done.</p>}
                      {m.state === 'changed' && <p>The file is not the one that ran here. Other databases may get something else, so it is better to put the difference into a new file.</p>}
                      {m.state === 'gone' && <p>It ran here, and its file is not in the folder. Perhaps it is on another branch in Git.</p>}
                      {m.findings.map((f, i) => <p key={i} className="warn small"><strong>{f.title}</strong>, line {f.line}. {f.why}{f.better ? ` Safer: ${f.better}` : ''}</p>)}
                      {m.up && <Sql className="block tall" engine={engine} text={m.up} />}
                      {m.down && <details><summary>What takes it back</summary><Sql className="block tall" engine={engine} text={m.down} /></details>}
                      <div className="person-actions">
                        {m.state === 'waiting' && <button disabled={locked} onClick={() => void run([m])}>Run only this…</button>}
                        {m.state === 'waiting' && waiting[0] !== m && <button disabled={locked} onClick={() => void run(upTo(m))}>Run up to here…</button>}
                        {m.state === 'failed' && <button disabled={locked} onClick={() => void run([m])}>Run again…</button>}
                        {m.state !== 'done' && m.state !== 'gone' && <button disabled={locked} onClick={() => void mark([m.name], true)}>{m.state === 'changed' ? 'Accept the file as it is…' : 'Count as done…'}</button>}
                        {m.down && m.state !== 'waiting' && <button disabled={locked} onClick={() => void run([m], true)}>Take back…</button>}
                        {m.run && <button className="quiet" disabled={locked} onClick={() => void mark([m.name], false)}>Forget that it ran…</button>}
                        {m.state !== 'gone' && <button className="quiet" onClick={() => void attempt(() => api.showMigration(...place, m.name))}>Show the file</button>}
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
          <footer className="toolbar statusbar">
            <span className="summary" title={found.folder}>{running !== null ? `Running ${running}` : stopped ? `${stopped.name} stopped in the middle, so look at it first` : waiting.length ? `${count(waiting.length)} waiting` : 'This database is up to date'}</span>
            <span className="grow" />
            {running !== null ? <button onClick={() => void api.cancelExport(job.current)}>Stop</button> : <button className={production ? 'danger' : 'primary'} disabled={locked || !waiting.length || stopped !== undefined} title={profile?.readOnly ? 'This connection is read-only' : undefined} onClick={() => void run(waiting)}>{waiting.length ? `Run ${count(waiting.length)}…` : 'Nothing to run'}</button>}
          </footer>
        </>
      )}
      {writing && <NewMigration place={place} onClose={() => setWriting(false)} onDone={(name) => { setWriting(false); setOpen(name); refresh() }} />}
    </div>
  )
}

/** Writes a new file. `up` is there already when it comes from a comparison. */
export function NewMigration({ place, up: given = '', ran: has, onClose, onDone }: { place: readonly [string, string, string]; up?: string; /** Whether this database has the change already. */ ran?: boolean; onClose: () => void; onDone: (name: string) => void }): ReactElement {
  const [title, setTitle] = useState('')
  const [up, setUp] = useState(given)
  const [down, setDown] = useState('')
  const [ran, setRan] = useState(has ?? false)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try { onDone(await api.newMigration(...place, title, up, down, ran)) } catch (e) { setError(errorInfo(e)); setBusy(false) }
  }
  return (
    <Modal title="New migration" width={680} onClose={onClose} footer={<><span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !title.trim()} onClick={() => void save()}>Write the file</button></>}>
      <div className="migration-form">
        <label className="field"><span>What it does</span><input value={title} placeholder="Add a city to customers" onChange={(e) => setTitle(e.target.value)} /></label>
        <label className="field"><span>SQL</span><textarea className="mono" rows={9} spellCheck={false} value={up} placeholder="ALTER TABLE customers ADD city varchar(100);" onChange={(e) => setUp(e.target.value)} /></label>
        <label className="field"><span>SQL that takes it back (optional)</span><textarea className="mono" rows={3} spellCheck={false} value={down} placeholder="ALTER TABLE customers DROP COLUMN city;" onChange={(e) => setDown(e.target.value)} /></label>
        {has !== undefined && <label className="check"><input type="checkbox" checked={ran} onChange={(e) => setRan(e.target.checked)} />This database has the change already, so count it as done here</label>}
        <p className="muted small">The name gets the next number or the time in front, like the files that are there. Nothing is run yet.</p>
        {error && <ErrorPanel error={error} />}
      </div>
    </Modal>
  )
}
