import { useEffect, useState, type ReactElement } from 'react'
import {
  CHANGES, dropPublicationSql, dropSlotSql, publicationProblem, publicationSql, subscriptionChange, subscriptionProblem, subscriptionSql,
  type Change, type Publication, type Replication, type SubscriptionDraft,
} from '../../shared/replication'
import type { DbErrorInfo, ProfileSummary } from '../../shared/types'
import { formatBytes, formatCount } from './actions'
import { ask, Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { toast, useApp } from './state'

const SENT: Record<Change, string> = { insert: 'New rows', update: 'Changed rows', delete: 'Deleted rows', truncate: 'Emptied tables' }
const NEW_ONE: Publication = { name: '', all: false, schemas: [], tables: [], changes: [...CHANGES] }
const NEW_SUBSCRIPTION: SubscriptionDraft = { name: '', host: '', port: '5432', database: '', user: '', password: '', more: '', publications: '', copy: true, enabled: true }
/** A log that is kept for nobody fills the disk sooner or later. */
const MUCH = 1024 ** 3

/** What a PostgreSQL database sends to others, and what it takes from them. */
export function ReplicationDialog({ profile, database, onClose }: { profile: ProfileSummary; database: string; onClose: () => void }): ReactElement {
  const [info, setInfo] = useState<Replication | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const [publication, setPublication] = useState<{ before: Publication | null; draft: Publication } | null>(null)
  const [subscription, setSubscription] = useState<SubscriptionDraft | null>(null)
  const load = (): Promise<void> => api.replication(profile.id, database).then((r) => { setInfo(r); setError(null) }, (e: unknown) => setError(errorInfo(e)))
  useEffect(() => { void load() }, [])
  const production = profile.environment === 'production'

  /** Shows the SQL, runs it when that is fine, and reads everything again. */
  const run = async (title: string, confirm: string, sql: string[], done: string, more: { danger?: boolean; text?: string; shown?: string[] } = {}): Promise<boolean> => {
    const yes = await ask({
      title, confirm, width: 620, danger: more.danger === true || production, ...(production ? { typeToConfirm: profile.name } : {}),
      body: <>{more.text && <p>{more.text}</p>}<p>This runs in <strong>{database}</strong> on <strong>{profile.name}</strong>{production && ', which is marked as production'}.</p><code className="block tall">{(more.shown ?? sql).map((s) => `${s};`).join('\n')}</code></>,
    })
    if (!yes) return false
    setBusy(true)
    setError(null)
    try {
      await api.applySchema(profile.id, database, sql)
      toast(done, 'good')
      await load()
      return true
    } catch (e) {
      setError(errorInfo(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  const locked = busy || profile.readOnly
  const problem = !info ? null : publication ? publicationProblem(publication.draft, info.publications.map((p) => p.name), publication.before === null) : subscription ? subscriptionProblem(subscription, info.subscriptions.map((s) => s.name)) : null
  const changes = publication && !problem ? publicationSql(publication.before, publication.draft) : []
  const save = async (): Promise<void> => {
    if (publication) {
      const { before } = publication
      if (await run(before ? `Change ${before.name}?` : 'Create this publication?', before ? 'Save changes' : 'Create', changes, before ? 'Publication changed' : 'Publication created')) setPublication(null)
    } else if (subscription) {
      const made = await run('Create this subscription?', 'Create', subscriptionSql(subscription), 'Subscription created', {
        shown: subscriptionSql(subscription, true), text: 'The tables have to be here already, with the same names. PostgreSQL connects to the other server by itself, so the address has to work from this server, and it keeps the password.',
      })
      if (made) setSubscription(null)
    }
  }
  const back = (): void => { setPublication(null); setSubscription(null); setError(null) }
  const form = publication !== null || subscription !== null

  return (
    <Modal title={`Publications and subscriptions of ${database}`} width={860} onClose={() => { if (!busy) onClose() }} footer={form ? <>
      {problem && <span className="muted small">{problem}</span>}
      <span className="grow" /><button disabled={busy} onClick={back}>Back</button>
      <button className="primary" disabled={locked || problem !== null || (publication !== null && !changes.length)} onClick={() => void save()}>{publication?.before ? 'Review changes' : 'Review and create'}</button>
    </> : <><button disabled={busy} onClick={() => void load()}>Refresh</button><span className="grow" /><button onClick={onClose}>Close</button></>}>
      {error && <ErrorPanel error={error} />}
      {!info ? !error && <p className="muted">Reading what the server sends and takes</p>
        : publication ? <PublicationForm info={info} draft={publication.draft} isNew={publication.before === null} onChange={(draft) => setPublication({ ...publication, draft })} />
          : subscription ? <SubscriptionForm draft={subscription} self={profile.id} onChange={setSubscription} /> : (
            <div className="replication">
              <header><h3>Publications</h3><span className="muted small">What this database sends to others</span><span className="grow" /><button disabled={locked} onClick={() => setPublication({ before: null, draft: NEW_ONE })}>New publication…</button></header>
              {info.walLevel !== 'logical' && <p className="warn small">{`This server keeps too little in its log to send changes (wal_level is ${info.walLevel}). Set wal_level to logical and restart PostgreSQL before others subscribe.`}</p>}
              {!info.publications.length && <p className="muted">None yet.</p>}
              {info.publications.map((p) => {
                const unkeyed = p.changes.includes('update') || p.changes.includes('delete') ? (p.all ? info.tables : info.tables.filter((t) => p.schemas.includes(t.schema) || p.tables.some((x) => x.schema === t.schema && x.name === t.name))).filter((t) => !t.keyed) : []
                return (
                  <article key={p.name}>
                    <div><strong>{p.name}</strong><span className="muted small">{p.changes.length === CHANGES.length ? 'Every change' : p.changes.map((c) => SENT[c]).join(', ')}</span><span className="grow" />
                      <button className="link" disabled={locked} onClick={() => setPublication({ before: p, draft: p })}>Edit</button>
                      <button className="link bad" disabled={locked} onClick={() => void run(`Remove ${p.name}?`, 'Remove', dropPublicationSql(p.name), 'Publication removed', { danger: true, text: 'Those who subscribe to it stop getting changes. The tables and their rows stay.' })}>Remove</button></div>
                    <p className="small">{p.all ? 'Every table, also new ones' : [...p.schemas.map((s) => `every table of ${s}`), ...p.tables.map((t) => `${t.schema}.${t.name}${t.filter ? ` where ${t.filter}` : ''}`)].join(', ') || 'No tables'}</p>
                    {unkeyed.length > 0 && <p className="warn small">{`Without a primary key, rows cannot be changed or deleted while this publication is there: ${unkeyed.slice(0, 5).map((t) => `${t.schema}.${t.name}`).join(', ')}${unkeyed.length > 5 ? ` and ${unkeyed.length - 5} more` : ''}.`}</p>}
                  </article>
                )
              })}

              <header><h3>Subscriptions</h3><span className="muted small">What this database takes from others</span><span className="grow" /><button disabled={locked} onClick={() => setSubscription(NEW_SUBSCRIPTION)}>New subscription…</button></header>
              {!info.subscriptions.length && <p className="muted">None yet.</p>}
              {info.subscriptions.map((s) => (
                <article key={s.name}>
                  <div><strong>{s.name}</strong><span className={!s.enabled ? 'muted small' : s.running ? 'good small' : 'warn small'}>{!s.enabled ? 'Paused' : s.running ? 'Running' : 'Not connected'}</span><span className="grow" />
                    <button className="link" disabled={locked} onClick={() => void run(s.enabled ? `Pause ${s.name}?` : `Go on with ${s.name}?`, s.enabled ? 'Pause' : 'Go on', s.enabled ? subscriptionChange.pause(s.name) : subscriptionChange.resume(s.name), s.enabled ? 'Subscription paused' : 'Subscription goes on', s.enabled ? { text: 'The other server keeps every change until this goes on, which takes room on its disk.' } : {})}>{s.enabled ? 'Pause' : 'Go on'}</button>
                    <button className="link" disabled={locked || !s.enabled} title="Takes in tables that were added to the publication" onClick={() => void run(`Look for new tables of ${s.name}?`, 'Look for them', subscriptionChange.refresh(s.name), 'Took in the tables of the publication')}>New tables</button>
                    <button className="link bad" disabled={locked} onClick={() => void run(`Remove ${s.name}?`, 'Remove', subscriptionChange.drop(s.name), 'Subscription removed', { danger: true, text: 'No more changes come in. The rows that are here stay.' })}>Remove</button>
                    {!s.running && <button className="link bad" disabled={locked} title="For when the other server cannot be reached any more" onClick={() => void run(`Remove ${s.name} here only?`, 'Remove here', subscriptionChange.dropHere(s.name), 'Subscription removed', { danger: true, text: 'The other server is not told. If it is still there, remove its replication slot too, because it keeps its log for that until its disk is full.' })}>Remove here only</button>}</div>
                  <p className="small">{`${s.publications.join(', ')}${s.from ? ` from ${s.from}` : ''}`}</p>
                  <p className="muted small">{[`${formatCount(s.ready)} tables up to date`, ...(s.copying ? [`${formatCount(s.copying)} being copied`] : []), ...(s.heard ? [`last heard ${new Date(s.heard).toLocaleString()}`] : [])].join(', ')}</p>
                  {(s.errors ?? 0) > 0 && <p className="warn small">{`It failed ${formatCount(s.errors!)} times so far. The log of this server says why, and it goes on trying.`}</p>}
                </article>
              ))}

              <header><h3>Kept for others</h3><span className="muted small">Replication slots of the whole server</span></header>
              {!info.slots.length && <p className="muted">None.</p>}
              {info.slots.map((s) => (
                <article key={s.name}>
                  <div><strong>{s.name}</strong><span className={s.lost ? 'bad small' : s.active ? 'good small' : 'warn small'}>{s.lost ? 'Lost, cannot go on' : s.active ? 'In use' : 'Nobody is connected'}</span><span className="muted small">{[s.database, s.kept === null ? '' : `${formatBytes(Math.max(0, s.kept))} kept`].filter(Boolean).join(', ')}</span><span className="grow" />
                    {!s.active && <button className="link bad" disabled={locked} onClick={() => void run(`Remove ${s.name}?`, 'Remove', dropSlotSql(s.name), 'Slot removed', { danger: true, text: 'Whoever used it cannot go on where it stopped, and has to copy everything again.' })}>Remove</button>}</div>
                  {!s.active && (s.kept ?? 0) > MUCH && <p className="warn small">The server keeps its log for this until somebody connects, and that can fill the disk.</p>}
                </article>
              ))}
            </div>
          )}
    </Modal>
  )
}

function PublicationForm({ info, draft, isNew, onChange }: { info: Replication; draft: Publication; isNew: boolean; onChange: (draft: Publication) => void }): ReactElement {
  const [find, setFind] = useState('')
  const filters = info.version >= 15
  const at = (t: { schema: string; name: string }): number => draft.tables.findIndex((x) => x.schema === t.schema && x.name === t.name)
  const shown = info.tables.filter((t) => `${t.schema}.${t.name}`.toLowerCase().includes(find.trim().toLowerCase()))
  return (
    <div className="copy-to">
      <label className="field"><span>Name</span><input autoFocus value={draft.name} disabled={!isNew} onChange={(e) => onChange({ ...draft, name: e.target.value })} /></label>
      <div className="field" role="group" aria-label="Send"><span>Send</span><div className="sent-choices">{CHANGES.filter((c) => c !== 'truncate' || info.version >= 11).map((c) => <label key={c} className="check"><input type="checkbox" checked={draft.changes.includes(c)} onChange={(e) => onChange({ ...draft, changes: CHANGES.filter((x) => (x === c ? e.target.checked : draft.changes.includes(x))) })} />{SENT[c]}</label>)}</div></div>
      <label className="check"><input type="checkbox" checked={draft.all} disabled={!isNew} onChange={(e) => onChange({ ...draft, all: e.target.checked, tables: [] })} />Every table, also those that are made later</label>
      {draft.schemas.length > 0 && <p className="muted small">{`It also has every table of ${draft.schemas.join(', ')}, which stays.`}</p>}
      {!draft.all && <>
        <input aria-label="Find a table" placeholder="Find a table" value={find} onChange={(e) => setFind(e.target.value)} />
        <div className="published">
          {shown.slice(0, 500).map((t) => {
            const i = at(t)
            return (
              <div key={`${t.schema}.${t.name}`}>
                <label className="check"><input type="checkbox" checked={i >= 0} onChange={(e) => onChange({ ...draft, tables: e.target.checked ? [...draft.tables, { schema: t.schema, name: t.name, columns: null, filter: '' }] : draft.tables.filter((_, x) => x !== i) })} />{t.schema}.{t.name}</label>
                {!t.keyed && <span className="warn small">No primary key</span>}
                {i >= 0 && draft.tables[i]!.columns && <span className="muted small">{`Only ${draft.tables[i]!.columns!.join(', ')}`}</span>}
                <span className="grow" />
                {i >= 0 && filters && <input aria-label={`Only rows of ${t.name} where`} placeholder="Only rows where, such as total > 100" value={draft.tables[i]!.filter} onChange={(e) => onChange({ ...draft, tables: draft.tables.map((x, n) => (n === i ? { ...x, filter: e.target.value } : x)) })} />}
              </div>
            )
          })}
          {!shown.length && <p className="muted">No table fits.</p>}
        </div>
      </>}
    </div>
  )
}

function SubscriptionForm({ draft, self, onChange }: { draft: SubscriptionDraft; self: string; onChange: (draft: SubscriptionDraft) => void }): ReactElement {
  const others = useApp((s) => s.profiles).filter((p) => p.engine === 'postgres' && p.id !== self)
  const set = (part: Partial<SubscriptionDraft>): void => onChange({ ...draft, ...part })
  const field = (label: string, name: 'name' | 'host' | 'port' | 'database' | 'user' | 'more' | 'publications', placeholder = ''): ReactElement => <label className="field"><span>{label}</span><input value={draft[name]} placeholder={placeholder} spellCheck={false} onChange={(e) => set({ [name]: e.target.value })} /></label>
  return (
    <div className="copy-to">
      {field('Name', 'name')}
      {others.length > 0 && (
        <label className="field"><span>Fill in from a connection</span>
          <select value="" onChange={(e) => { const p = others.find((x) => x.id === e.target.value); if (p) set({ host: p.host, port: String(p.port), database: p.database, user: p.user }) }}>
            <option value="">Choose a connection</option>{others.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      )}
      <div className="three-fields">{field('Host, as this server reaches it', 'host')}{field('Port', 'port')}{field('Database', 'database')}</div>
      <div className="three-fields">{field('User', 'user')}<label className="field"><span>Password</span><input type="password" autoComplete="new-password" value={draft.password} onChange={(e) => set({ password: e.target.value })} /></label>{field('More settings', 'more', 'sslmode=require')}</div>
      {field('Publications there', 'publications', 'shop_changes')}
      <label className="check"><input type="checkbox" checked={draft.copy} onChange={(e) => set({ copy: e.target.checked })} />Copy the rows that are there already</label>
      <label className="check"><input type="checkbox" checked={draft.enabled} onChange={(e) => set({ enabled: e.target.checked })} />Start at once</label>
    </div>
  )
}
