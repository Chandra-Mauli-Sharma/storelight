import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { hasSchemas, type DbErrorInfo, type ProfileSummary } from '../../shared/types'
import {
  accountLabel, accountName, allOf, blankUser, databaseLabel, draftOf, dropUserSql, futureRights, GRANT_OPTION, presetOf, presetRights, rightsFor, sameAccount, scopeId, SEQUENCES, storedDatabase, userProblem, userSql, withAccess,
  type Account, type DbUser, type Dialect, type Preset, type Scope, type UserDraft, type UsersInfo,
} from '../../shared/users'
import { useCommands } from './commands'
import { ask } from './dialogs'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { generatePassword } from '../../shared/password'
import { attempt, catalogDatabase, setStatus, toast, useApp, type UsersTab as Tab } from './state'

const PRESETS: [Preset, string][] = [['none', 'No access'], ['read', 'Read only'], ['write', 'Read and write'], ['all', 'Everything']]
const LABELS: Record<string, string> = { [SEQUENCES]: 'Use sequences', [GRANT_OPTION]: 'Pass on to others' }
const label = (right: string): string => LABELS[right] ?? right.toLowerCase().replaceAll('_', ' ').replace(/^./, (x) => x.toUpperCase())

/** Lists the users of a server, and changes who may do what. Every change is shown as SQL first. */
export function UsersTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement | null {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const server = useApp((s) => s.connected[tab.connectionId])
  const [database, setDatabase] = useState(server?.database ?? '')
  const [info, setInfo] = useState<UsersInfo | null>(null)
  const [picked, setPicked] = useState<Account | null>(null)
  const [before, setBefore] = useState<UserDraft | null>(null)
  const [draft, setDraft] = useState<UserDraft | null>(null)
  const [other, setOther] = useState<string[]>([])
  const [find, setFind] = useState('')
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [saving, setSaving] = useState(false)
  const catalog = profile ? catalogDatabase(profile.id, database) : ''
  const d = info?.dialect
  const user = info?.users.find((u) => picked && sameAccount(u, picked))

  const statements = useMemo(() => {
    if (!draft || !d || !info || userProblem(before, draft, info.users, d)) return []
    try { return userSql(before, draft, d) } catch { return [] }
  }, [draft, before, info])
  const problem = draft && d && info ? userProblem(before, draft, info.users, d) : null
  const touched = statements.length > 0 || (draft !== null && before === null && draft.name !== '')
  useEffect(() => setStatus(tab.id, { edits: touched ? 1 : 0 }), [touched])

  /** The last thing that was asked for. A slower answer to something before it is not shown over it. */
  const latest = useRef(0)
  /** Shows an account, or the form for a new one when there is none. */
  const show = async (from: UsersInfo, account: Account | null, where = catalog): Promise<UserDraft | null> => {
    const own = ++latest.current
    const found = account && from.users.find((u) => sameAccount(u, account))
    const { scopes, other: rest } = found || hasSchemas(from.dialect.engine)
      ? await api.userRights(tab.connectionId, where, found ?? { name: '', host: '' }, from.dialect) : { scopes: [], other: [] }
    if (own !== latest.current) return null
    const next = found ? draftOf(found, scopes, from.dialect) : blankUser(from.dialect, scopes)
    setPicked(found ? { name: found.name, host: found.host } : null)
    setBefore(found ? next : null)
    setDraft(next)
    setOther(rest)
    return found ? next : null
  }
  const load = async (account: Account | null = picked, where = catalog): Promise<UserDraft | null> => {
    setError(null)
    const own = ++latest.current
    try {
      const next = await api.users(tab.connectionId, where)
      setInfo(next)
      if (own !== latest.current) return null
      return await show(next, account ?? next.self, where)
    } catch (e) {
      setError(errorInfo(e))
      return null
    }
  }
  useEffect(() => void load(), [tab.id])
  const leave = async (): Promise<boolean> =>
    !touched || (await ask({ title: 'Leave without saving?', body: <p>Your changes to this user have not been saved.</p>, confirm: 'Leave anyway', danger: true })) !== null
  useCommands({ refresh: () => void leave().then((ok) => { if (ok) void load() }) }, active)

  if (!profile) return null
  const go = async (account: Account | null): Promise<void> => {
    if (info && (await leave())) { setError(null); await show(info, account).catch((e: unknown) => setError(errorInfo(e))) }
  }
  const production = profile.environment === 'production'
  const apply = async (sql: string[]): Promise<boolean> => {
    setSaving(true)
    setError(null)
    try {
      await api.applySchema(profile.id, catalog, sql)
      return true
    } catch (e) {
      setError(errorInfo(e))
      return false
    } finally {
      setSaving(false)
    }
  }
  const save = async (): Promise<void> => {
    if (!draft || !d || !info) return
    const own = before !== null && sameAccount(before, info.self)
    const yes = await ask({
      title: before ? `Change ${accountLabel(before)}?` : 'Create this user?', confirm: before ? 'Save changes' : 'Create', width: 620, danger: production || own, ...(production ? { typeToConfirm: profile.name } : {}),
      body: (
        <>
          <p>This runs on <strong>{profile.name}</strong>{production && ', which is marked as production'}.</p>
          {own && <p className="risk">This is the account you are connected with. You could lock yourself out.</p>}
          <code className="block tall">{userSql(before, draft, d, true).map((s) => `${s};`).join('\n')}</code>
        </>
      ),
    })
    if (!yes || !(await apply(statements))) return
    toast(before ? 'User changed' : 'User created', 'good')
    const wanted = { ...withAccess(before, draft, d), password: '' }
    const now = await load({ name: before ? draft.name : accountName(draft.name, d), host: draft.role && d.flavor === 'MariaDB' ? '' : draft.host })
    // An empty schema has no tables to hold a right, so it is left out.
    if (now && userSql({ ...now, scopes: now.scopes.filter((s) => s.tables !== 0) }, { ...wanted, scopes: wanted.scopes.filter((s) => s.tables !== 0) }, d).length) toast('The server kept some rights as they were. They may have been given by another account.', 'bad')
  }
  const remove = async (): Promise<void> => {
    if (!user || !d || !before) return
    const sql = dropUserSql(user, before.scopes, d, info?.users.flatMap((u) => (u.memberOf.some((m) => sameAccount(m, user)) ? [u.host ? u.name : (u.users?.find((x) => x.database === d.database)?.name ?? u.name)] : [])))
    const yes = await ask({
      title: `Remove ${accountLabel(user)}?`, confirm: 'Remove', danger: true, typeToConfirm: user.name, width: 560,
      body: <><p>Programs that sign in as this user stop working. It runs on <strong>{profile.name}</strong>{production && ', which is marked as production'}, and cannot be undone.</p><code className="block">{sql.map((s) => `${s};`).join('\n')}</code></>,
    })
    if (!yes || !(await apply(sql))) return
    toast(`Removed ${accountLabel(user)}`, 'good')
    await load(null)
  }

  const needle = find.trim().toLowerCase()
  const shown = info?.users.filter((u) => accountLabel(u).toLowerCase().includes(needle)) ?? []
  const change = (part: Partial<UserDraft>): void => { setError(null); setDraft((x) => x && { ...x, ...part }) }
  const locked = profile.readOnly || saving || user?.system === true
  const self = info !== null && picked !== null && sameAccount(info.self, picked)

  return (
    <div className="tab-body users">
      <aside>
        <div className="toolbar">
          <div className="search"><Icon name="search" size={14} /><input aria-label="Filter users" placeholder="Filter users" value={find} onChange={(e) => setFind(e.target.value)} /></div>
          <button className="icon-button" aria-label="New user" title="New user" disabled={!info || profile.readOnly} onClick={() => void go(null)}><Icon name="plus" /></button>
        </div>
        <div className="user-list">
          {shown.map((u) => (
            <button key={accountLabel(u)} aria-pressed={picked !== null && sameAccount(u, picked)} onClick={() => void go(u)}>
              <span className={u.system ? 'muted' : ''}>{u.name || '(anyone)'}{u.host && <span className="muted">@{u.host}</span>}</span>
              <span className="muted small">{u.system ? 'System' : u.role ? 'Role' : u.locked ? 'Locked' : u.superuser ? 'Admin' : ''}</span>
            </button>
          ))}
        </div>
      </aside>
      <div className="user-pane">
        {error && <ErrorPanel error={error} />}
        {!draft || !info || !d ? !error && <p className="empty">Loading</p> : (
          <>
            <div className="user-form">
              <header>
                <h2>{before ? accountLabel(before) : 'New user'}</h2>
                {self && <span className="muted">You are connected as this user</span>}
                <span className="grow" />
                {before && !self && !locked && <button className="quiet" onClick={() => void remove()}><Icon name="trash" />Remove</button>}
              </header>
              <fieldset disabled={locked}><AccountForm key={before ? accountLabel(before) : ''} draft={draft} isNew={!before} self={self} info={info} dialect={d} change={change} /></fieldset>
              <Rights locked={locked} draft={draft} dialect={d} profile={profile} databases={server?.databases ?? []} database={database} change={change}
                onDatabase={(next) => void leave().then((ok) => { if (ok) { setDatabase(next); void load(before ? picked : { name: '', host: '' }, next) } })} />
              {other.length > 0 && <><h3>Other rights</h3><p className="muted small">These can only be changed with SQL.</p><code className="block">{other.join('\n')}</code></>}
            </div>
            <footer className="toolbar statusbar">
              <span className="muted">{profile.readOnly ? 'This connection is read-only.' : user?.system ? 'The server needs this account, so it cannot be changed here.' : problem ?? (statements.length ? 'You will see the SQL before it runs.' : 'No changes.')}</span>
              <span className="grow" />
              {before && statements.length > 0 && <button disabled={saving} onClick={() => setDraft(before)}>Undo changes</button>}
              <button className={production ? 'danger' : 'primary'} disabled={locked || !statements.length} onClick={() => void save()}>{before ? 'Review changes' : 'Review and create'}</button>
            </footer>
          </>
        )}
      </div>
    </div>
  )
}

function AccountForm({ draft, isNew, self, info, dialect: d, change }: { draft: UserDraft; isNew: boolean; self: boolean; info: UsersInfo; dialect: Dialect; change: (part: Partial<UserDraft>) => void }): ReactElement {
  const [visible, setVisible] = useState(false)
  const postgres = d.engine === 'postgres'
  const mssql = d.engine === 'mssql'
  const oracle = d.engine === 'oracle'
  const click = d.engine === 'clickhouse'
  const generate = (): void => {
    change({ password: generatePassword() })
    setVisible(true)
  }
  // An account cannot be a member of itself.
  const roles = info.users.filter((u): u is DbUser => (u.role || postgres) && !(u.name === draft.name && u.host === draft.host) && !draft.memberOf.some((m) => sameAccount(m, u)) && !(d.flavor === 'MariaDB' && u.system))
  return (
    <>
      {isNew && (
        <div className="user-line">
          <label className="field"><span>Name</span><input autoFocus value={draft.name} onChange={(e) => change({ name: e.target.value })} /></label>
          {!postgres && !mssql && !oracle && !click && !(draft.role && d.flavor === 'MariaDB') && <label className="field"><span>Can connect from</span><input value={draft.host} title="A host name or address. % means anywhere." onChange={(e) => change({ host: e.target.value })} /></label>}
          {d.roles && <label className="check"><input type="checkbox" checked={draft.role} onChange={(e) => change({ role: e.target.checked, password: '', ...(mssql ? { host: e.target.checked ? (d.database ?? '') : '', superuser: false, createDb: false } : {}) })} />A role that others can join, without signing in</label>}
        </div>
      )}
      {!draft.role && !draft.noPassword && (
        <div className="user-line">
          <label className="field"><span>{isNew ? 'Password' : 'New password'}</span><input type={visible ? 'text' : 'password'} autoComplete="new-password" spellCheck={false} placeholder={isNew ? '' : 'Unchanged'} value={draft.password} onChange={(e) => change({ password: e.target.value })} /></label>
          <button className="quiet" onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>
          <button className="quiet" onClick={generate}>Generate</button>
          <button className="quiet" disabled={!draft.password} onClick={() => { void api.copy(draft.password); toast('Password copied') }}><Icon name="copy" />Copy</button>
        </div>
      )}
      <div className="user-line checks">
        {postgres && !isNew && <label className="check"><input type="checkbox" checked={!draft.role} disabled={self} onChange={(e) => change({ role: !e.target.checked })} />Can sign in</label>}
        {!postgres && !click && !isNew && !draft.role && !(mssql && draft.host) && <label className="check"><input type="checkbox" checked={draft.locked} disabled={self} onChange={(e) => change({ locked: e.target.checked })} />Locked, cannot sign in</label>}
        {mssql && !draft.role && !draft.host && (
          <>
            <label className="check"><input type="checkbox" checked={draft.createDb} onChange={(e) => change({ createDb: e.target.checked })} />Can create databases</label>
            <label className="check"><input type="checkbox" checked={draft.superuser} disabled={self} onChange={(e) => change({ superuser: e.target.checked })} />Administrator, may do everything</label>
          </>
        )}
        {postgres && (
          <>
            <label className="check"><input type="checkbox" checked={draft.createDb} onChange={(e) => change({ createDb: e.target.checked })} />Can create databases</label>
            <label className="check"><input type="checkbox" checked={draft.createRole} onChange={(e) => change({ createRole: e.target.checked })} />Can create users</label>
            <label className="check"><input type="checkbox" checked={draft.superuser} disabled={self} onChange={(e) => change({ superuser: e.target.checked })} />Superuser, may do everything</label>
          </>
        )}
      </div>
      {d.roles && (roles.length > 0 || draft.memberOf.length > 0) && (
        <>
          <h3>Roles</h3>
          <div className="chips">
            {draft.memberOf.map((m) => <span key={accountLabel(m)} className="chip">{accountLabel(m)}<button className="icon-button" aria-label={`Leave ${accountLabel(m)}`} onClick={() => change({ memberOf: draft.memberOf.filter((x) => !sameAccount(x, m)) })}><Icon name="close" size={10} /></button></span>)}
            <select aria-label="Add a role" value="" onChange={(e) => { const [name, host] = JSON.parse(e.target.value) as [string, string]; change({ memberOf: [...draft.memberOf, { name, host }] }) }}>
              <option value="">Add role</option>
              {roles.map((r) => <option key={accountLabel(r)} value={JSON.stringify([r.name, r.host])}>{accountLabel(r)}</option>)}
            </select>
          </div>
        </>
      )}
    </>
  )
}

function Rights({ locked, draft, dialect: d, profile, databases, database, change, onDatabase }: {
  locked: boolean; draft: UserDraft; dialect: Dialect; profile: ProfileSummary; databases: string[]; database: string; change: (part: Partial<UserDraft>) => void; onDatabase: (name: string) => void
}): ReactElement {
  const postgres = d.engine === 'postgres'
  const oracle = d.engine === 'oracle'
  const schemas = useApp((s) => s.connected[profile.id]?.schemas) ?? []
  const [adding, setAdding] = useState('')
  const [tables, setTables] = useState<string[]>([])
  useEffect(() => {
    setTables([])
    if (!adding || adding === '*') return
    let current = true
    void attempt(() => api.objects(profile.id, oracle ? database : '', adding)).then((all) => { if (current && all) setTables(all.filter((o) => o.kind === 'table' || o.kind === 'view').map((o) => o.name)) })
    return () => { current = false }
  }, [adding])
  const set = (scope: Scope): void => change({ scopes: draft.scopes.map((s) => (scopeId(s) === scopeId(scope) ? scope : s)) })
  const add = (table: string): void => {
    const scope: Scope = { kind: adding === '*' ? 'server' : table ? 'table' : 'database', database: adding === '*' ? '' : table ? adding : storedDatabase(adding, d), name: table, rights: {}, everyone: [] }
    if (!draft.scopes.some((s) => scopeId(s) === scopeId(scope))) change({ scopes: [...draft.scopes, { ...scope, rights: allOf(scope.kind === 'server' ? [] : presetRights('read', scope.kind, d)) }] })
    setAdding('')
  }
  if (draft.superuser && d.engine === 'mssql') return <><h3>Rights</h3><p className="muted">An administrator may do everything, whatever is chosen for each database.</p></>
  if (draft.superuser && postgres) return <><h3>Rights</h3><p className="muted">A superuser may do everything, whatever is chosen for each database.</p></>
  const line = (s: Scope): ReactElement => <ScopeLine key={scopeId(s)} locked={locked} scope={s} dialect={d} onChange={set} />
  if (postgres) {
    return (
      <>
        <h3>Databases</h3>
        {draft.scopes.filter((s) => s.kind === 'database').map(line)}
        <h3>Schemas in <select aria-label="Database to show" value={database} onChange={(e) => onDatabase(e.target.value)}>{databases.map((n) => <option key={n}>{n}</option>)}</select></h3>
        {draft.scopes.filter((s) => s.kind === 'schema').map(line)}
        <p className="muted small">Rights on tables count for every table and view that a schema has now. New tables only follow when you choose that, and only the ones that you create with this connection.</p>
      </>
    )
  }
  if (d.engine === 'mssql') {
    return (
      <>
        <h3>Rights in <select aria-label="Database to show" value={database} onChange={(e) => onDatabase(e.target.value)}>{databases.map((n) => <option key={n}>{n}</option>)}</select></h3>
        {draft.scopes.filter((s) => s.kind === 'database').map(line)}
        {draft.scopes.some((s) => s.kind === 'schema') && <h3>Only in one schema</h3>}
        {draft.scopes.filter((s) => s.kind === 'schema').map(line)}
        <p className="muted small">Rights also count for tables that are made later. Rights that come from a role are not shown here.</p>
      </>
    )
  }
  return (
    <>
      <h3>Rights</h3>
      {oracle && draft.superuser && <p className="muted">The role DBA already allows almost everything.</p>}
      {!draft.scopes.length && <p className="muted">None yet.</p>}
      {draft.scopes.map(line)}
      {!locked && <div className="user-line">
        <select aria-label="Give rights on" value={adding} onChange={(e) => setAdding(e.target.value)}>
          <option value="">Give rights on</option>
          <option value="*">{oracle ? 'The whole database' : 'The whole server'}</option>
          {(oracle ? schemas : databases).map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
        {adding && adding !== '*' && (
          <select aria-label="Only on one table" value="" onChange={(e) => add(e.target.value)}>
            <option value="">{oracle ? 'Choose a table' : 'Every table, or choose one'}</option>
            {tables.map((t) => <option key={t}>{t}</option>)}
          </select>
        )}
        {adding && (!oracle || adding === '*') && <button onClick={() => add('')}>{adding === '*' ? (oracle ? 'Add the whole database' : 'Add the whole server') : 'Add the whole database'}</button>}
      </div>}
    </>
  )
}

function ScopeLine({ locked, scope, dialect: d, onChange }: { locked: boolean; scope: Scope; dialect: Dialect; onChange: (scope: Scope) => void }): ReactElement {
  const [open, setOpen] = useState(false)
  const postgres = d.engine === 'postgres'
  const title = scope.kind === 'server' ? (d.engine === 'oracle' ? 'The whole database' : 'The whole server') : scope.kind === 'schema' ? scope.name : scope.kind === 'table' ? `${scope.database}.${scope.name}` : databaseLabel(scope.database, d)
  const update = (rights: Scope['rights'], follow = (scope.future?.length ?? 0) > 0): void => onChange({ ...scope, rights, ...(scope.future ? { future: follow ? futureRights(rights) : [] } : {}) })
  const known = rightsFor(scope.kind, d)
  const all = [...new Set([...known, ...(hasSchemas(d.engine) ? [] : [GRANT_OPTION]), ...Object.keys(scope.rights)])]
  const held = Object.keys(scope.rights)
  const boxes = (
    <fieldset className="rights" disabled={locked}>
      {all.map((r) => (
        <label key={r} className="check" title={scope.everyone.includes(r) ? 'Everyone on this server has this' : scope.rights[r] === 'some' ? 'Only some tables have this' : undefined}>
          <input type="checkbox" checked={scope.rights[r] === 'all'} ref={(box) => { if (box) box.indeterminate = scope.rights[r] === 'some' }} onChange={() => {
            const { [r]: now, ...rest } = scope.rights
            update(now === 'all' ? rest : { ...rest, [r]: 'all' })
          }} />
          <span>{label(r)}{scope.everyone.includes(r) && <span className="muted"> (everyone)</span>}</span>
        </label>
      ))}
    </fieldset>
  )
  if (postgres && scope.kind === 'database') return <div className="scope" role="group" aria-label={title}><div><strong>{title}</strong>{boxes}</div></div>
  return (
    <div className="scope" role="group" aria-label={title}>
      <div>
        <strong>{title}</strong>
        <select aria-label={`Rights on ${title}`} disabled={locked} value={presetOf(scope, d)} onChange={(e) => { if (e.target.value === 'custom') setOpen(true); else update(allOf(presetRights(e.target.value as Preset, scope.kind, d))) }}>
          {PRESETS.filter(([value]) => value !== 'all' || d.engine !== 'oracle').map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          <option value="custom">Custom</option>
        </select>
        <button className="link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide details' : held.length ? `${held.length} ${held.length === 1 ? 'right' : 'rights'}` : 'Details'}</button>
        <span className="grow" />
        {scope.kind === 'schema' && <span className="muted small">{scope.tables === 0 ? 'No tables yet' : `${scope.tables} ${scope.tables === 1 ? 'table' : 'tables'}`}</span>}
        {postgres && scope.kind === 'schema' && <label className="check"><input type="checkbox" checked={(scope.future?.length ?? 0) > 0} disabled={locked || !futureRights(scope.rights).length && !scope.future?.length} onChange={(e) => update(scope.rights, e.target.checked)} />New tables too</label>}
      </div>
      {open && boxes}
    </div>
  )
}
