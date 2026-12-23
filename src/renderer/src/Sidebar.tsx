import { useVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { DbObject, ProfileSummary } from '../../shared/types'
import { changeObject, connect, disconnect, formatBytes, formatCount, removeProfile } from './actions'
import { BackupDialog, type BackupTarget } from './BackupDialog'
import { useCommands } from './commands'
import { CopyDialog, type CopySource } from './CopyDialog'
import { Designer, type DesignTarget } from './Designer'
import { EngineLogo, Icon, type IconName } from './icons'
import { ContextMenu, type MenuItem } from './menu'
import { api } from './request'
import { attempt, catalogDatabase, loadObjects, newQuery, objectsKey, openActivity, openCompare, openDiagram, openFind, openTable, openUsers, setState, useApp } from './state'

interface Row {
  key: string
  depth: number
  label: string
  icon?: IconName
  profile?: ProfileSummary
  expandable: boolean
  note?: string
  title?: string
  action: () => void
  /** A schema, or a database on MySQL. */
  schema?: { id: string; database: string; schema: string }
  /** A PostgreSQL database, which holds schemas. */
  catalog?: { id: string; database: string }
  object?: { database: string; schema: string; object: DbObject }
}
interface Context {
  x: number
  y: number
  items: MenuItem[]
}

const SYSTEM = new Set(['information_schema', 'mysql', 'performance_schema', 'sys', 'pg_catalog'])

export function Sidebar({ onEdit, onNew }: { onEdit: (p: ProfileSummary) => void; onNew: () => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const connected = useApp((s) => s.connected)
  const connecting = useApp((s) => s.connecting)
  const objects = useApp((s) => s.objects)
  const activeTab = useApp((s) => s.tabs.find((t) => t.id === s.activeTab))
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [pgSchemas, setPgSchemas] = useState<Record<string, string[]>>({})
  const [filter, setFilter] = useState('')
  const [context, setContext] = useState<Context | null>(null)
  const [creating, setCreating] = useState<DesignTarget | null>(null)
  const [backup, setBackup] = useState<BackupTarget | null>(null)
  const [copying, setCopying] = useState<CopySource | null>(null)
  const scroller = useRef<HTMLDivElement>(null)

  const toggle = (key: string, force?: boolean): void => setOpen((o) => {
    const next = new Set(o)
    if (force ?? !next.has(key)) next.add(key)
    else next.delete(key)
    return next
  })
  const withSpinner = async (key: string, work: () => Promise<unknown>): Promise<boolean> => {
    setLoading((l) => new Set(l).add(key))
    const done = await attempt(async () => { await work(); return true })
    setLoading((l) => { const next = new Set(l); next.delete(key); return next })
    return done ?? false
  }
  const openSchema = async (id: string, database: string, schema: string, force = false): Promise<void> => {
    const key = objectsKey(id, database, schema)
    if (open.has(key) && !force) return toggle(key, false)
    if (await withSpinner(key, () => loadObjects(id, database, schema, force))) toggle(key, true)
  }
  const openPgDatabase = async (id: string, database: string, force = false): Promise<void> => {
    const key = `${id}/${database}`
    if (open.has(key) && !force) return toggle(key, false)
    if (await withSpinner(key, async () => {
      const info = await api.info(id, database)
      setPgSchemas((s) => ({ ...s, [key]: info.schemas }))
      if (info.schemas.includes('public')) {
        await loadObjects(id, database, 'public', force)
        toggle(objectsKey(id, database, 'public'), true)
      }
    })) toggle(key, true)
  }
  const openProfile = async (profile: ProfileSummary): Promise<void> => {
    if (open.has(profile.id) && connected[profile.id]) return toggle(profile.id, false)
    if (!(await connect(profile.id))) return
    toggle(profile.id, true)
  }
  // Show the default database as soon as a connection opens, however it was opened.
  const seen = useRef<Set<string>>(new Set())
  useEffect(() => {
    for (const [id, info] of Object.entries(connected)) {
      if (seen.current.has(id)) continue
      seen.current.add(id)
      toggle(id, true)
      if (!info.database) continue
      if (info.flavor === 'PostgreSQL') void openPgDatabase(id, info.database, true)
      else void openSchema(id, info.database, info.database, true)
    }
    for (const id of seen.current) if (!connected[id]) seen.current.delete(id)
  }, [connected])

  const openObject = async (id: string, database: string, schema: string, object: DbObject): Promise<void> => {
    if (object.kind !== 'procedure' && object.kind !== 'function') return openTable(id, database, schema, object.name)
    const sql = await attempt(() => api.definition(id, catalogDatabase(id, database), schema, object))
    if (sql) newQuery({ title: object.name, connectionId: id, database, sql })
  }

  const needle = filter.trim().toLowerCase()
  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    const addSchema = (p: ProfileSummary, database: string, schema: string, depth: number): void => {
      const key = objectsKey(p.id, database, schema)
      const list = objects[key]
      const matches = needle && list ? list.filter((o) => o.name.toLowerCase().includes(needle)) : list
      if (needle && !matches?.length && !schema.toLowerCase().includes(needle)) return
      out.push({ key, depth, label: schema, icon: p.engine === 'postgres' ? 'schema' : 'database', expandable: true, action: () => void openSchema(p.id, database, schema), schema: { id: p.id, database, schema } })
      if (!open.has(key) && !(needle && matches?.length)) return
      if (list && !list.length) out.push({ key: `${key}/empty`, depth: depth + 1, label: 'Nothing here yet', expandable: false, action: () => {} })
      for (const object of matches ?? []) {
        out.push({
          key: `${key}/${object.kind}/${object.name}/${object.signature ?? ''}`, depth: depth + 1, label: object.name, expandable: false,
          icon: object.kind === 'table' ? 'table' : object.kind.includes('view') ? 'view' : 'routine',
          note: object.rowEstimate !== null ? compact(object.rowEstimate) : '',
          title: [object.name + (object.signature !== undefined ? `(${object.signature})` : ''), object.kind, object.rowEstimate !== null && `about ${formatCount(object.rowEstimate)} rows`, object.sizeBytes !== null && formatBytes(object.sizeBytes)].filter(Boolean).join('\n'),
          action: () => void openObject(p.id, database, schema, object), object: { database, schema, object },
        })
      }
    }
    for (const p of profiles) {
      out.push({ key: p.id, depth: 0, label: p.name, profile: p, expandable: true, action: () => void openProfile(p) })
      const info = connected[p.id]
      if (!info || (!open.has(p.id) && !needle)) continue
      if (p.engine !== 'postgres') for (const d of info.databases) addSchema(p, d, d, 1)
      else {
        for (const d of info.databases) {
          const key = `${p.id}/${d}`
          out.push({ key, depth: 1, label: d, icon: 'database', expandable: true, action: () => void openPgDatabase(p.id, d), catalog: { id: p.id, database: d } })
          if (open.has(key)) for (const s of pgSchemas[key] ?? []) addSchema(p, d, s, 2)
        }
      }
    }
    return out
  }, [profiles, connected, objects, open, needle, pgSchemas])

  const list = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: (i) => (rows[i]?.profile ? 38 : 28), overscan: 15, getItemKey: (i) => rows[i]!.key })
  useEffect(() => list.measure(), [rows])

  const refresh = async (): Promise<void> => {
    await attempt(async () => {
      for (const [id] of Object.entries(connected)) {
        const info = await api.info(id, '')
        setState((s) => ({ connected: { ...s.connected, [id]: info } }))
      }
      for (const key of Object.keys(objects)) {
        const [id, database, schema] = JSON.parse(key) as [string, string, string]
        // A schema that was dropped elsewhere simply disappears.
        await loadObjects(id, database, schema, true).catch(() => {})
      }
    })
  }
  useCommands({ refresh: () => void refresh() }, !activeTab || activeTab.type === 'query')

  const menuFor = (row: Row): Context['items'] => {
    const p = row.profile
    if (p) {
      return [
        connected[p.id] ? { label: 'Disconnect', run: () => void disconnect(p.id) } : { label: 'Connect', run: () => void openProfile(p) },
        { label: 'New query', run: () => void connect(p.id).then((ok) => { if (ok) newQuery({ connectionId: p.id }) }) },
        ...(p.engine === 'sqlite' ? [] : [{ label: 'Server activity', run: () => void connect(p.id).then((ok) => { if (ok) openActivity(p.id) }) }, { label: 'Users and rights', run: () => void connect(p.id).then((ok) => { if (ok) openUsers(p.id) }) }]),
        { label: 'Edit', run: () => onEdit(p) },
        { label: 'Remove', danger: true, run: () => void removeProfile(p) },
      ]
    }
    if (row.object) {
      const [id] = JSON.parse(row.key.slice(0, row.key.indexOf(']') + 1)) as [string]
      const { database, schema, object } = row.object
      const owner = profiles.find((x) => x.id === id)!
      const routine = object.kind === 'procedure' || object.kind === 'function'
      const change = (action: 'rename' | 'empty' | 'drop') => () => void changeObject(action, owner, database, schema, object)
      return [
        { label: 'Open', run: row.action },
        { label: 'Copy name', run: () => void api.copy(object.name) },
        { label: 'Show definition', run: () => void attempt(async () => newQuery({ title: object.name, connectionId: id, database, sql: await api.definition(id, catalogDatabase(id, database), schema, object) })) },
        ...(object.kind === 'table' ? [{ label: 'Copy to another database…', run: () => setCopying({ profile: owner, database, schema, table: object.name }) }] : []),
        ...(routine || owner.readOnly ? [] : [
          'line' as const,
          { label: 'Rename…', run: change('rename') },
          ...(object.kind === 'table' ? [{ label: 'Empty…', danger: true, run: change('empty') }] : []),
          { label: 'Drop…', danger: true, run: change('drop') },
        ]),
      ]
    }
    const backups = (id: string, database: string): MenuItem[] => {
      const owner = profiles.find((x) => x.id === id)!
      return [
        'line',
        { label: 'Back up…', run: () => setBackup({ kind: 'backup', profile: owner, database }) },
        { label: 'Restore from a file…', disabled: owner.readOnly, run: () => setBackup({ kind: 'restore', profile: owner, database }) },
      ]
    }
    if (row.catalog) {
      const { id, database } = row.catalog
      return [
        { label: 'New query', run: () => newQuery({ connectionId: id, database }) },
        { label: 'Copy name', run: () => void api.copy(database) },
        { label: 'Refresh', run: () => void openPgDatabase(id, database, true) },
        ...backups(id, database),
      ]
    }
    if (row.schema) {
      const { id, database, schema } = row.schema
      const owner = profiles.find((x) => x.id === id)!
      return [
        { label: 'New table…', disabled: owner.readOnly || SYSTEM.has(schema), run: () => setCreating({ profile: owner, database, schema }) },
        { label: 'New query', run: () => newQuery({ connectionId: id, database }) },
        { label: 'Find a value…', run: () => openFind(id, database, schema) },
        { label: 'Show diagram', run: () => openDiagram(id, database, schema) },
        ...(SYSTEM.has(schema) ? [] : [{ label: 'Copy tables to…', run: () => setCopying({ profile: owner, database, schema }) }]),
        ...(owner.engine === 'sqlite' || SYSTEM.has(schema) ? [] : [{ label: 'Compare with…', run: () => openCompare(id, database, schema) }]),
        { label: 'Copy name', run: () => void api.copy(schema) },
        { label: 'Refresh', run: () => void openSchema(id, database, schema, true) },
        ...(owner.engine === 'postgres' || SYSTEM.has(schema) ? [] : backups(id, database)),
      ]
    }
    return []
  }

  return (
    <nav className="sidebar" aria-label="Databases">
      <div className="sidebar-top">
        <div className="search"><Icon name="search" size={14} /><input aria-label="Filter tables" placeholder="Filter tables" value={filter} onChange={(e) => setFilter(e.target.value)} /></div>
        <button className="icon-button" aria-label="Refresh" title="Refresh" onClick={() => void refresh()}><Icon name="refresh" /></button>
        <button className="icon-button" aria-label="New connection" title="New connection" onClick={onNew}><Icon name="plus" /></button>
      </div>
      <div className="tree" ref={scroller} role="tree">
        <div style={{ height: list.getTotalSize(), position: 'relative' }}>
          {list.getVirtualItems().map((v) => {
            const row = rows[v.index]!
            const p = row.profile
            const isOpen = open.has(row.key) && (!p || Boolean(connected[p.id]))
            const current = row.object && activeTab?.type === 'table' && activeTab.table === row.object.object.name && activeTab.schema === row.object.schema && activeTab.database === row.object.database && row.key.includes(activeTab.connectionId)
            const busy = loading.has(row.key) || (p && connecting[p.id])
            return (
              <button key={v.key} role="treeitem" aria-expanded={row.expandable ? isOpen : undefined} aria-level={row.depth + 1} title={row.title}
                className={p ? 'node connection' : 'node'} data-current={current ? '' : undefined} data-system={SYSTEM.has(row.label) ? '' : undefined} data-off={p && !connected[p.id] ? '' : undefined}
                style={{ height: v.size, transform: `translateY(${v.start}px)`, paddingLeft: 8 + row.depth * 14 }}
                onClick={row.action}
                onContextMenu={(e) => { e.preventDefault(); const items = menuFor(row); if (items.length) setContext({ x: e.clientX, y: e.clientY, items }) }}>
                {row.expandable ? <Icon name="chevron" size={12} className={isOpen ? 'chevron open' : 'chevron'} /> : <span className="indent" />}
                {p ? <EngineTile profile={p} /> : row.icon && <Icon name={row.icon} size={16} />}
                <span className="label">{row.label}</span>
                {p?.readOnly && <Icon name="lock" size={12} />}
                {busy ? <span className="spinner" /> : row.note && <span className="note">{row.note}</span>}
              </button>
            )
          })}
        </div>
      </div>
      {backup && <BackupDialog target={backup} onClose={() => setBackup(null)} />}
      {copying && <CopyDialog source={copying} onClose={() => setCopying(null)} />}
      {creating && (
        <Designer target={creating} onClose={() => setCreating(null)} onDone={(name) => {
          const { profile, database, schema } = creating
          setCreating(null)
          void openSchema(profile.id, database, schema, true)
          openTable(profile.id, database, schema, name)
        }} />
      )}
      {context && <ContextMenu {...context} close={() => setContext(null)} />}
    </nav>
  )
}

/** The logo of the database, coloured by environment. MariaDB is only known once connected. */
export function EngineTile({ profile, size = 20 }: { profile: ProfileSummary; size?: number }): ReactElement {
  const flavor = useApp((s) => s.connected[profile.id]?.flavor)
  return (
    <span className="tile" data-env={profile.environment} style={{ width: size, height: size }} aria-hidden="true">
      <EngineLogo engine={flavor === 'MariaDB' ? 'mariadb' : profile.engine} size={Math.round(size * 0.76)} />
    </span>
  )
}

const compact = (n: number): string => (n < 1000 ? String(n) : new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n))
