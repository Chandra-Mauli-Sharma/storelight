import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { athenaOf, newAthenaTable } from '../../shared/athena'
import { canCheck } from '../../shared/dataChecks'
import { createCosmos } from '../../shared/cosmos'
import { createDynamo } from '../../shared/dynamo'
import { createElastic } from '../../shared/elastic'
import { NEW_TOPIC, quoteTopic } from '../../shared/kafka'
import { NEW_COLLECTION } from '../../shared/qdrant'
import { canDebug } from '../../shared/debug'
import { callScript, editScript, isRelation, newScript } from '../../shared/routines'
import { ALL_KEYS, groupOf } from '../../shared/redis'
import { qualified } from '../../shared/sql'
import type { CombinedTable } from '../../shared/combine'
import { canBranch, canCompare, canDraw, hasAccounts, chargesByQuery, hasSchemas, canListen, isFile, isRelational, isSql, isStateless, mainSchema, rowNoun, type Branch, type DbObject, type Engine, type FilePreview, type ProfileSummary } from '../../shared/types'
import { ReplicationDialog } from './ReplicationDialog'
import { changeObject, connect, disconnect, formatBytes, formatCount, removeProfile } from './actions'
import { BackupDialog, type BackupTarget } from './BackupDialog'
import { BranchDialog, type BranchTarget } from './BranchDialog'
import { useCommands } from './commands'
import { CombineDialog, combineAgain, type CombineSource } from './CombineDialog'
import { CopyDialog, type CopySource } from './CopyDialog'
import { Designer, type DesignTarget } from './Designer'
import { ask } from './dialogs'
import { ImportDialog } from './ImportDialog'
import { EngineLogo, Icon, type IconName } from './icons'
import { ContextMenu, type MenuItem } from './menu'
import { api } from './request'
import { inTeam, offered } from './team'
import { keepStructure } from './CompareTab'
import { attempt, catalogDatabase, loadObjects, newQuery, objectsKey, openActivity, openLive, openCheckup, openPeople, openDescribe, openCompare, openMigrations, openSince, openDebug, openDiagram, openFind, openTable, openUsers, setState, tableChanged, useApp } from './state'
import { codeKinds } from '../../shared/codeFrom'
import { CodeDialog } from './CodeDialog'
import { canTrace, LineageDialog } from './LineageDialog'
import { ChecksDialog } from './ChecksDialog'
import { HistoryDialog } from './HistoryDialog'
import { canKeepHistory, HISTORY_TABLE } from '../../shared/tableHistory'
import { TestDataDialog } from './TestDataDialog'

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
  folder?: { name: string; ids: string[] }
  pinned?: boolean
  /** Holds what belongs to the server itself. */
  group?: true
}
interface Context {
  x: number
  y: number
  items: MenuItem[]
}

/** Databases that SQL Server keeps for itself. */
const MONGO_SYSTEM = new Set(['admin', 'config', 'local'])
const MS_SYSTEM = new Set(['master', 'model', 'msdb', 'tempdb'])
/** What the server keeps for itself: databases, or schemas where an engine has those. */
const SYSTEM: Partial<Record<Engine, Set<string>>> = {
  mysql: new Set(['information_schema', 'mysql', 'performance_schema', 'sys']),
  postgres: new Set(['information_schema', 'pg_catalog']),
  mssql: new Set(['INFORMATION_SCHEMA', 'sys', ...MS_SYSTEM]),
  clickhouse: new Set(['information_schema', 'INFORMATION_SCHEMA', 'system']),
  oracle: new Set(['SYS', 'SYSTEM']),
  db2: new Set(['SYSCAT', 'SYSIBM', 'SYSIBMADM', 'SYSPROC', 'SYSFUN', 'SYSSTAT', 'SYSTOOLS']),
  hana: new Set(['SYS', '_SYS_BI', '_SYS_BIC', '_SYS_REPO', '_SYS_STATISTICS']),
  mongodb: MONGO_SYSTEM,
  influx: new Set(['_internal', '_monitoring', '_tasks']),
  cassandra: new Set(['system', 'system_schema', 'system_auth', 'system_distributed', 'system_traces', 'system_views', 'system_virtual_schema', 'system_distributed_everywhere', 'system_replicated_keys']),
}
const isSystem = (engine: Engine | undefined, name: string): boolean => engine !== undefined && SYSTEM[engine]?.has(name) === true

export function Sidebar({ hidden, onEdit, onCopy, onNew }: { hidden: boolean; onEdit: (p: ProfileSummary) => void; onCopy: (p: ProfileSummary) => void; onNew: () => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const admin = useApp((s) => s.team?.me.admin === true)
  const connected = useApp((s) => s.connected)
  const connecting = useApp((s) => s.connecting)
  const objects = useApp((s) => s.objects)
  const activeTab = useApp((s) => s.tabs.find((t) => t.id === s.activeTab))
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [schemas, setSchemas] = useState<Record<string, string[]>>({})
  const [filter, setFilter] = useState('')
  /** The row that has the keyboard, or gets it with Tab. */
  const [at, setAt] = useState(0)
  const [context, setContext] = useState<Context | null>(null)
  const [importing, setImporting] = useState<{ profile: ProfileSummary; database: string; schema: string; first: FilePreview } | null>(null)
  const [creating, setCreating] = useState<DesignTarget | null>(null)
  const [backup, setBackup] = useState<BackupTarget | null>(null)
  const [branching, setBranching] = useState<BranchTarget | null>(null)
  const [branches, setBranches] = useState<Branch[]>([])
  const loadBranches = (): void => void api.branches().then(setBranches, () => {})
  useEffect(loadBranches, [profiles])
  const branchOf = (id: string, database: string): Branch | undefined => branches.find((b) => b.connectionId === id && b.database === database)
  const [replicating, setReplicating] = useState<{ profile: ProfileSummary; database: string } | null>(null)
  const [coding, setCoding] = useState<{ profile: ProfileSummary; database: string; schema: string; table?: string } | null>(null)
  const [tracing, setTracing] = useState<{ profile: ProfileSummary; database: string; schema: string; table: string } | null>(null)
  const [looking, setLooking] = useState<{ profile: ProfileSummary; database: string; schema: string; table: string } | null>(null)
  const [checking, setChecking] = useState<{ profile: ProfileSummary; database: string; schema: string; table: string } | null>(null)
  const [filling, setFilling] = useState<{ profile: ProfileSummary; database: string; schema: string; table: string } | null>(null)
  const [copying, setCopying] = useState<CopySource | null>(null)
  const [combining, setCombining] = useState<CombineSource | null>(null)
  /** The tables that were copied here to be joined, to read them again. */
  const [combined, setCombined] = useState<CombinedTable[]>([])
  useEffect(() => { void api.combinedTables().then(setCombined, () => {}) }, [objects, profiles])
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
  const openCatalog = async (id: string, database: string, force = false): Promise<void> => {
    const key = `${id}/${database}`
    if (open.has(key) && !force) return toggle(key, false)
    if (await withSpinner(key, async () => {
      const info = await api.info(id, database)
      setSchemas((s) => ({ ...s, [key]: info.schemas }))
      const main = mainSchema(profiles.find((p) => p.id === id)!.engine, info.schemas)
      if (info.schemas.includes(main)) {
        await loadObjects(id, database, main, force)
        toggle(objectsKey(id, database, main), true)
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
      if (hasSchemas(profiles.find((p) => p.id === id)?.engine)) void openCatalog(id, info.database, true)
      else void openSchema(id, info.database, info.database, true)
    }
    for (const id of seen.current) if (!connected[id]) seen.current.delete(id)
  }, [connected])

  const openObject = async (id: string, database: string, schema: string, object: DbObject): Promise<void> => {
    if (isRelation(object.kind)) return openTable(id, database, schema, object.name)
    await openScript(id, database, schema, object)
  }
  /** Opens a script that replaces the object once it is changed and run. */
  const openScript = async (id: string, database: string, schema: string, object: DbObject): Promise<void> => {
    const { engine } = profiles.find((p) => p.id === id)!
    const definition = await attempt(() => api.definition(id, catalogDatabase(id, database), schema, object))
    if (definition) newQuery({ title: object.name, connectionId: id, database, whole: true, sql: editScript(engine, schema, object, definition) })
  }
  const newCollection = async (id: string, database: string): Promise<void> => {
    const answer = await ask({ title: 'New collection', confirm: 'Create', input: { label: 'Name', value: '' }, body: <p className="muted">Its documents can have any fields.</p> })
    const name = answer?.text.trim()
    if (name && (await attempt(async () => { await api.applySchema(id, database, [`db.createCollection(${JSON.stringify(name)})`]); return true }))) {
      await attempt(() => loadObjects(id, database, database, true))
      openTable(id, database, database, name)
    }
  }
  const moveTo = async (ids: string[], folder: string): Promise<void> => {
    await attempt(async () => { await api.setFolder(ids, folder); setState({ profiles: await api.listProfiles() }) })
  }
  const askFolder = async (ids: string[], value: string, rename = false): Promise<void> => {
    const answer = await ask({
      title: rename ? 'Rename folder' : 'Move to a folder', confirm: rename ? 'Rename' : 'Move', input: { label: 'Folder name', value },
      body: <p className="muted">{rename ? 'Leave it empty to take the folder away. Its connections stay.' : 'Use the name of a folder you have, or a new one. Leave it empty for none.'}</p>,
    })
    if (answer) await moveTo(ids, answer.text.trim())
  }

  const [pins, setPins] = useState<ReadonlySet<string>>(() => new Set(JSON.parse(localStorage.getItem('pins') ?? '[]') as string[]))
  const pin = (key: string): void => {
    const next = new Set(pins)
    if (!next.delete(key)) next.add(key)
    setPins(next)
    localStorage.setItem('pins', JSON.stringify([...next]))
  }

  const needle = filter.trim().toLowerCase()
  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    const addSchema = (p: ProfileSummary, database: string, schema: string, depth: number): void => {
      const key = objectsKey(p.id, database, schema)
      const list = objects[key]
      const matches = needle && list ? list.filter((o) => o.name.toLowerCase().includes(needle)) : list
      if (needle && !matches?.length && !schema.toLowerCase().includes(needle)) return
      out.push({ key, depth, label: schema, icon: hasSchemas(p.engine) ? 'schema' : 'database', expandable: true, action: () => void openSchema(p.id, database, schema), schema: { id: p.id, database, schema } })
      if (!open.has(key) && !(needle && matches?.length)) return
      if (list && !list.length) out.push({ key: `${key}/empty`, depth: depth + 1, label: 'Nothing here yet', expandable: false, action: () => {} })
      const isPinned = (o: DbObject): boolean => pins.has(`${key}/${o.kind}/${o.name}`)
      for (const object of pins.size ? (matches ?? []).toSorted((a, b) => Number(isPinned(b)) - Number(isPinned(a))) : matches ?? []) {
        out.push({
          ...(isPinned(object) ? { pinned: true } : {}),
          key: `${key}/${object.kind}/${object.name}/${object.signature ?? object.table ?? ''}`, depth: depth + 1, label: p.engine === 'redis' && object.name === ALL_KEYS ? 'All keys' : object.name, expandable: false,
          icon: object.kind === 'table' ? 'table' : object.kind.includes('view') ? 'view' : object.kind === 'trigger' ? 'trigger' : object.kind === 'event' ? 'event' : 'routine',
          note: object.rowEstimate !== null ? compact(object.rowEstimate) : '',
          title: [object.name + (object.signature !== undefined ? `(${object.signature})` : ''), object.table ? `trigger on ${object.table}` : (p.engine === 'mongodb' || p.engine === 'qdrant') && object.kind === 'table' ? 'collection' : p.engine === 'kafka' ? 'topic' : p.engine === 'redis' ? 'keys' : p.engine === 'elastic' ? (object.kind === 'view' ? 'alias' : object.signature ? '' : 'index') : object.kind, object.rowEstimate !== null && `about ${formatCount(object.rowEstimate)} ${rowNoun(p.engine)}s`, object.sizeBytes !== null && formatBytes(object.sizeBytes)].filter(Boolean).join('\n'),
          action: () => void openObject(p.id, database, schema, object), object: { database, schema, object },
        })
      }
    }
    // Folders come first, in the order of their names.
    const folders = [...new Set(profiles.flatMap((p) => p.folder ?? []))].sort((a, b) => a.localeCompare(b))
    const sorted = [...folders.flatMap((f) => profiles.filter((p) => p.folder === f)), ...profiles.filter((p) => !p.folder)]
    let folder = ''
    for (const p of sorted) {
      if (p.folder && p.folder !== folder) {
        folder = p.folder
        const inside = sorted.filter((x) => x.folder === p.folder)
        const key = `folder/${folder}`
        out.push({ key, depth: 0, label: folder, icon: 'folder', expandable: true, note: String(inside.length), action: () => toggle(key), folder: { name: folder, ids: inside.map((x) => x.id) } })
      }
      // A folder is open until it is closed.
      if (p.folder && open.has(`folder/${p.folder}`) && !needle) continue
      const base = p.folder ? 1 : 0
      out.push({ key: p.id, depth: base, label: p.name, profile: p, expandable: true, action: () => void openProfile(p) })
      const info = connected[p.id]
      if (!info || (!open.has(p.id) && !needle)) continue
      /** Puts what the server keeps for itself in one closed group at the end, unless the person connected to it. */
      const grouped = (names: string[], place: string, what: string, depth: number, add: (name: string, depth: number) => void): void => {
        const inside = names.filter((n) => isSystem(p.engine, n) && n !== info.database)
        for (const n of names) if (!inside.includes(n)) add(n, depth)
        if (!inside.length) return
        const key = `${place}/system`
        if (!needle) out.push({ key, depth, label: `System ${what}`, expandable: true, note: String(inside.length), action: () => toggle(key), group: true })
        if (open.has(key) || needle) for (const n of inside) add(n, needle ? depth : depth + 1)
      }
      if (!hasSchemas(p.engine)) grouped(info.databases, p.id, 'databases', base + 1, (d, depth) => addSchema(p, d, d, depth))
      else {
        grouped(info.databases, p.id, 'databases', base + 1, (d, depth) => {
          const key = `${p.id}/${d}`
          out.push({ key, depth, label: d, icon: 'database', expandable: true, action: () => void openCatalog(p.id, d), catalog: { id: p.id, database: d } })
          if (open.has(key) || needle) grouped(schemas[key] ?? [], key, 'schemas', depth + 1, (s, at) => addSchema(p, d, s, at))
        })
      }
    }
    if (!needle) return out
    // A row stays when its own name matches, or when something inside it does.
    let last = -1
    return out.toReversed().filter((row) => {
      if (row.depth >= last && !row.object && !row.label.toLowerCase().includes(needle)) return false
      last = row.depth
      return true
    }).reverse()
  }, [profiles, connected, objects, open, needle, schemas, pins])

  const list = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: (i) => (rows[i]?.profile ? 38 : 28), overscan: 15, getItemKey: (i) => rows[i]!.key,
    // The row that Tab goes to is always there, also when it is scrolled out of sight.
    rangeExtractor: (range) => { const seen = defaultRangeExtractor(range); return at >= rows.length || seen.includes(at) ? seen : [...seen, at].sort((a, b) => a - b) } })
  const focusRow = (index: number): void => {
    setAt(index)
    list.scrollToIndex(index)
    requestAnimationFrame(() => requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.focus({ preventScroll: true })))
  }
  /** The keys of a tree: up and down go through the rows, left and right close and open them. */
  const walk = (e: KeyboardEvent): void => {
    const from = Number((e.target as HTMLElement).closest<HTMLElement>('[data-index]')?.dataset['index'] ?? -1)
    const row = rows[from]
    if (!row || e.ctrlKey || e.metaKey || e.altKey) return
    const isOpen = (rows[from + 1]?.depth ?? 0) > row.depth
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 0) / 28) - 1)
    const next = e.key === 'ArrowDown' ? from + 1 : e.key === 'ArrowUp' ? from - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1
      : e.key === 'PageDown' ? Math.min(rows.length - 1, from + page) : e.key === 'PageUp' ? Math.max(0, from - page)
        : e.key === 'ArrowRight' && isOpen ? from + 1 : e.key === 'ArrowLeft' && (!isOpen || needle) ? rows.findLastIndex((r, i) => i < from && r.depth < row.depth) : null
    if (next === null) {
      if (e.key === 'ArrowRight' && row.expandable || e.key === 'ArrowLeft' && isOpen) { e.preventDefault(); row.action() }
      return
    }
    e.preventDefault()
    if (rows[next]) focusRow(next)
  }
  useEffect(() => list.measure(), [rows])

  const refresh = async (): Promise<void> => {
    await attempt(async () => {
      for (const [id] of Object.entries(connected)) {
        const info = await api.info(id, '')
        setState((s) => ({ connected: { ...s.connected, [id]: info } }))
      }
      // Schemas can come and go as well.
      for (const key of Object.keys(schemas)) {
        const cut = key.indexOf('/')
        if (!connected[key.slice(0, cut)]) continue
        const info = await api.info(key.slice(0, cut), key.slice(cut + 1)).catch(() => null)
        if (info) setSchemas((s) => ({ ...s, [key]: info.schemas }))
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
    if (row.folder) {
      const { name, ids } = row.folder
      return [{ label: 'Rename folder…', run: () => void askFolder(ids, name, true) }, { label: 'Take folder away', run: () => void moveTo(ids, '') }]
    }
    if (p) {
      return [
        connected[p.id] ? { label: 'Disconnect', run: () => void disconnect(p.id) } : { label: 'Connect', run: () => void openProfile(p) },
        { label: 'New query', run: () => void connect(p.id).then((ok) => { if (ok) newQuery({ connectionId: p.id }) }) },
        ...(combined.some((c) => c.connection === p.id) ? [{ label: 'Read its tables again', run: () => void combineAgain(p, combined.filter((c) => c.connection === p.id)) }] : []),
        { heading: 'Look into it' },
        ...(p.engine === 'kafka' ? [{ label: 'Consumer groups', run: () => void connect(p.id).then((ok) => { if (ok) newQuery({ title: 'Consumer groups', connectionId: p.id, sql: 'SHOW GROUPS;', runs: true }) }) }] : isFile(p.engine) ? [] : [{ label: 'Server activity', run: () => void connect(p.id).then((ok) => { if (ok) openActivity(p.id) }) }]),
        ...(chargesByQuery(p.engine) ? [{ label: 'What it cost…', run: () => void connect(p.id).then((ok) => { if (ok) openActivity(p.id, 'cost') }) }] : []),
        ...(isFile(p.engine) || isStateless(p.engine) || p.engine === 'kafka' ? [] : [{ label: 'Why is it slow right now?', run: () => void connect(p.id).then((ok) => { if (ok) openActivity(p.id, 'why') }) }]),
        ...(canListen(p.engine) ? [{ label: p.engine === 'mongodb' ? 'Live changes' : 'Live messages', run: () => void connect(p.id).then((ok) => { if (ok) openLive(p.id) }) }] : []),
        ...(!hasAccounts(p.engine) ? [] : [{ label: 'Users and rights', run: () => void connect(p.id).then((ok) => { if (ok) openUsers(p.id) }) }]),
        ...(p.engine === 'sqlite' ? [{ label: 'Compare with…', run: () => void connect(p.id).then((ok) => { if (ok) openCompare(p.id, 'main', 'main') }) }] : []),
        { heading: 'This connection' },
        { label: 'Edit', run: () => onEdit(p) },
        // Removing a connection to opened files deletes them, so there is only one for each.
        ...(/[\\/]opened-files[\\/]/.test(p.file ?? '') ? [] : [{ label: 'Duplicate…', run: () => onCopy(p) }]),
        { label: 'Move to a folder…', run: () => void askFolder([p.id], p.folder ?? '') },
        { label: 'Remove', danger: true, run: () => void removeProfile(p) },
      ]
    }
    if (row.object) {
      const [id] = JSON.parse(row.key.slice(0, row.key.indexOf(']') + 1)) as [string]
      const { database, schema, object } = row.object
      const owner = profiles.find((x) => x.id === id)!
      const relation = isRelation(object.kind)
      const change = (action: 'rename' | 'empty' | 'drop') => () => void changeObject(action, owner, database, schema, object)
      return [
        ...(relation ? [{ label: 'Open', run: row.action }] : []),
        ...(object.kind === 'procedure' || object.kind === 'function' ? [{ label: 'Run…', run: () => newQuery({ title: `Run ${object.name}`, connectionId: id, database, whole: true, sql: callScript(owner.engine, schema, object) }) }] : []),
        ...(canDebug(owner.engine) && !isSystem(owner.engine, schema) && (object.kind === 'procedure' || object.kind === 'function') ? [{ label: 'Go through line by line…', run: () => openDebug(id, database, schema, object) }] : []),
        ...(object.kind === 'table' || owner.readOnly || !isSql(owner.engine) ? [] : [{ label: 'Edit…', run: () => void openScript(id, database, schema, object) }]),
        ...(relation ? [{ label: row.pinned ? 'Unpin' : 'Pin to the top', run: () => pin(`${objectsKey(id, database, schema)}/${object.kind}/${object.name}`) }] : []),
        { label: 'Copy name', run: () => void api.copy(object.name) },
        ...(owner.engine === 'redis' || owner.engine === 'firestore' ? [] : [{ label: 'Show definition', run: () => void attempt(async () => newQuery({ title: object.name, connectionId: id, database, sql: await api.definition(id, catalogDatabase(id, database), schema, object) })) }]),
        ...(owner.engine === 'kafka' ? [
          { label: 'Listen to new messages', run: () => openLive(id, database, object.name) },
          { label: 'Who reads it', run: () => newQuery({ title: `Who reads ${object.name}`, connectionId: id, database, sql: `SHOW GROUPS FROM ${quoteTopic(object.name)};`, runs: true }) },
          { label: 'Partitions', run: () => newQuery({ title: `Partitions of ${object.name}`, connectionId: id, database, sql: `SHOW PARTITIONS FROM ${quoteTopic(object.name)};`, runs: true }) },
          { label: 'Settings', run: () => newQuery({ title: `Settings of ${object.name}`, connectionId: id, database, sql: `SHOW CONFIG FROM ${quoteTopic(object.name)};`, runs: true }) },
        ] : []),
        { heading: 'Copy and compare' },
        ...(relation && codeKinds(owner.engine).length ? [{ label: 'Copy as code…', run: () => setCoding({ profile: owner, database, schema, table: object.name }) }] : []),
        ...(relation ? [{ label: 'Combine with other data…', run: () => setCombining({ connectionId: id, database: catalogDatabase(id, database), name: object.name === ALL_KEYS ? 'keys' : object.name, source: { browse: { schema, table: object.name, filters: [], rawWhere: '', sort: null, limit: 1, offset: 0 } } }) }] : []),
        ...(object.kind === 'table' && isRelational(owner.engine) ? [{ label: 'Copy to another database…', run: () => setCopying({ profile: owner, database, schema, table: object.name }) }, { label: 'Copy some rows with what belongs to them…', run: () => setCopying({ profile: owner, database, schema, table: object.name, piece: true }) }, ...(branchOf(id, database) ? [{ label: `Compare rows with ${branchOf(id, database)!.origin}`, run: () => { const { origin } = branchOf(id, database)!; openCompare(id, database, schema, object.name, { database: origin, schema: hasSchemas(owner.engine) ? schema : origin }) } }] : []), { label: 'Compare rows with…', run: () => openCompare(id, database, schema, object.name) }] : []),
        ...(object.kind === 'table' && owner.engine === 'clickhouse' ? [{ label: 'Compare rows with…', run: () => openCompare(id, database, schema, object.name) }] : []),
        ...(object.kind === 'table' && owner.engine === 'mongodb' ? [{ label: 'Compare documents with…', run: () => openCompare(id, database, schema, object.name) }] : []),
        { heading: 'Look into it' },
        ...(relation && canTrace(owner.engine) ? [{ label: 'Where it is used…', run: () => setTracing({ profile: owner, database, schema, table: object.name }) }] : []),
        ...(object.kind === 'table' && canKeepHistory(owner.engine) && object.name !== HISTORY_TABLE ? [{ label: 'History of changes…', run: () => setLooking({ profile: owner, database, schema, table: object.name }) }] : []),
        ...(relation && canCheck(owner.engine) ? [{ label: 'Check the data…', run: () => setChecking({ profile: owner, database, schema, table: object.name }) }] : []),
        ...(owner.readOnly || owner.engine === 'redis' || owner.engine === 'firestore' ? [] : [
          { heading: 'Make changes' },
          ...(relation && owner.engine !== 'elastic' && owner.engine !== 'cassandra' && owner.engine !== 'dynamo' && owner.engine !== 'cosmos' && owner.engine !== 'influx' && owner.engine !== 'couch' && owner.engine !== 'neo4j' && owner.engine !== 'qdrant' && owner.engine !== 'kafka' && !athenaOf(owner) ? [{ label: 'Rename…', run: change('rename') }] : []),
          ...(object.kind === 'table' && canCompare(owner.engine) ? [{ label: 'Fill with test data…', run: () => setFilling({ profile: owner, database, schema, table: object.name }) }] : []),
          ...(object.kind === 'table' && owner.engine !== 'dynamo' && owner.engine !== 'cosmos' && owner.engine !== 'couch' && owner.engine !== 'neo4j' && !athenaOf(owner) ? [{ label: 'Empty…', danger: true, run: change('empty') }] : []),
          { label: owner.engine === 'neo4j' ? (schema === 'relationships' ? 'Delete these relationships…' : 'Delete these nodes…') : 'Drop…', danger: true, run: change('drop') },
        ]),
      ]
    }
    const backups = (id: string, database: string, schema?: string): MenuItem[] => {
      const owner = profiles.find((x) => x.id === id)!
      const branch = branchOf(id, database)
      return [
        ...(canBranch(owner.engine) ? [
          { heading: 'Branches' },
          ...(branch ? [
            { label: `Compare with ${branch.origin}`, run: () => { const main = hasSchemas(owner.engine) ? mainSchema(owner.engine, schemas[`${id}/${database}`] ?? []) : ''; openCompare(id, database, main || database, undefined, { database: branch.origin, schema: main || branch.origin }) } },
            { label: 'Delete this branch…', danger: true, disabled: owner.readOnly, run: () => setBranching({ profile: owner, database, origin: branch.origin }) },
          ] : []),
          { label: 'Make a branch…', disabled: owner.readOnly, run: () => setBranching({ profile: owner, database }) },
        ] : []),
        { heading: 'Backups' },
        { label: 'Back up…', run: () => setBackup({ kind: 'backup', profile: owner, database, ...(schema ? { schema } : {}) }) },
        { label: 'Restore from a file…', disabled: owner.readOnly, run: () => setBackup({ kind: 'restore', profile: owner, database, ...(schema ? { schema } : {}) }) },
        ...(owner.engine === 'mysql' || owner.engine === 'postgres' || owner.engine === 'mssql' ? [{ label: 'Test a backup…', disabled: owner.readOnly, run: () => setBackup({ kind: 'test', profile: owner, database }) }] : []),
      ]
    }
    if (row.catalog) {
      const { id, database } = row.catalog
      return [
        { label: 'New query', run: () => newQuery({ connectionId: id, database }) },
        { label: 'Copy name', run: () => void api.copy(database) },
        { label: 'Refresh', run: () => void openCatalog(id, database, true) },
        ...(profiles.find((x) => x.id === id)!.engine === 'postgres' ? [{ label: 'Publications and subscriptions…', run: () => setReplicating({ profile: profiles.find((x) => x.id === id)!, database }) }] : []),
        ...(profiles.find((x) => x.id === id)!.engine === 'oracle' || (profiles.find((x) => x.id === id)!.engine === 'mssql' && MS_SYSTEM.has(database)) ? [] : backups(id, database)),
      ]
    }
    if (row.schema) {
      const { id, database, schema } = row.schema
      const owner = profiles.find((x) => x.id === id)!
      const system = isSystem(owner.engine, schema)
      return [
        { label: 'New query', run: () => newQuery({ connectionId: id, database }) },
        ...(owner.engine === 'redis' || owner.engine === 'cassandra' || owner.engine === 'dynamo' || owner.engine === 'cosmos' || owner.engine === 'influx' ? [] : [{ label: 'Find…', run: () => openFind(id, database, schema) }]),
        ...(canDraw(owner.engine) && !((owner.engine === 'mongodb' || owner.engine === 'clickhouse') && system) ? [{ label: 'Show diagram', run: () => openDiagram(id, database, schema) }] : []),
        { label: 'Copy name', run: () => void api.copy(schema) },
        { label: 'Refresh', run: () => void openSchema(id, database, schema, true) },
        ...(owner.engine === 'kafka' ? [{ label: 'Consumer groups', run: () => newQuery({ title: 'Consumer groups', connectionId: id, database, sql: 'SHOW GROUPS;', runs: true }) }] : []),
        { heading: 'Create' },
        ...(owner.engine === 'redis' ? [{ label: 'New keys from a file…', disabled: owner.readOnly, run: () => void attempt(() => api.openImport()).then((first) => first && setImporting({ profile: owner, database, schema, first })) }] : [owner.engine === 'mongodb' ? { label: 'New collection…', disabled: owner.readOnly || MONGO_SYSTEM.has(schema), run: () => void newCollection(id, schema) } : owner.engine === 'elastic' ? { label: 'New index…', disabled: owner.readOnly, run: () => newQuery({ title: 'New index', connectionId: id, database, sql: createElastic('new-index', [{ name: 'name', type: 'text, keyword' }, { name: 'status', type: 'keyword' }, { name: 'total', type: 'double' }, { name: 'created', type: 'date' }]) }) } : owner.engine === 'neo4j' ? (schema === 'relationships' ? { label: 'New relationship…', disabled: owner.readOnly, run: () => newQuery({ title: 'New relationship', connectionId: id, database, sql: "MATCH (a:Person {name: 'Asha'}), (b:Person {name: 'Ravi'})\nCREATE (a)-[r:KNOWS {since: 2020}]->(b)\nRETURN a, r, b;" }) } : { label: 'New node…', disabled: owner.readOnly, run: () => newQuery({ title: 'New node', connectionId: id, database, sql: "CREATE (n:Person {name: 'Asha', born: date('1990-01-31')})\nRETURN n;" }) }) : owner.engine === 'kafka' ? { label: 'New topic…', disabled: owner.readOnly, run: () => newQuery({ title: 'New topic', connectionId: id, database, sql: NEW_TOPIC }) } : owner.engine === 'qdrant' ? { label: 'New collection…', disabled: owner.readOnly, run: () => newQuery({ title: 'New collection', connectionId: id, database, sql: NEW_COLLECTION }) } : owner.engine === 'couch' ? { label: 'New database…', disabled: owner.readOnly, run: () => newQuery({ title: 'New database', connectionId: id, database, sql: '# A name has small letters, digits and _ $ ( ) + - only, and starts with a letter.\nPUT /new-database\n\nPOST /new-database/_index\n{ "index": { "fields": ["created"] }, "name": "by-created" }' }) } : owner.engine === 'firestore' ? { label: 'New collection…', disabled: owner.readOnly, run: () => newQuery({ title: 'New collection', connectionId: id, database, sql: '// A collection is there as soon as it holds a document.\ndb.collection("new-collection").add({ name: "Asha", created: FieldValue.serverTimestamp() })' }) } : owner.engine === 'influx' ? { label: 'Write points…', disabled: owner.readOnly || system, run: () => newQuery({ title: 'Write points', connectionId: id, database, sql: '-- One point on each line: the measurement, its tags, its fields and the time in nanoseconds.\n-- Without a time, the point is of this moment.\nINSERT temperature,room=kitchen value=21.5,open=false\ntemperature,room=hall value=19' }) } : owner.engine === 'cosmos' ? { label: 'New container…', disabled: owner.readOnly, run: () => newQuery({ title: 'New container', connectionId: id, database, sql: `-- Items with the same customer are kept together, and a query that names the customer is fast.\n${createCosmos({ name: 'orders', paths: ['/customer'], throughput: 400 })};` }) } : owner.engine === 'dynamo' ? { label: 'New table…', disabled: owner.readOnly, run: () => newQuery({ title: 'New table', connectionId: id, database, sql: `-- Items with the same customer are kept together, sorted by when they were made. Only the key is declared.\n${createDynamo('new-table', [{ name: 'customer', type: 'string' }, { name: 'created', type: 'string' }])}` }) } : owner.engine === 'cassandra' ? { label: 'New table…', disabled: owner.readOnly || system, run: () => newQuery({ title: 'New table', connectionId: id, database, sql: `-- Rows with the same customer are kept together, newest first.\nCREATE TABLE ${qualified(schema, 'new_table', 'cassandra')} (\n  customer uuid,\n  created timestamp,\n  status text,\n  total decimal,\n  PRIMARY KEY (customer, created)\n) WITH CLUSTERING ORDER BY (created DESC);` }) } : athenaOf(owner) ? { label: 'New table…', disabled: owner.readOnly || system, run: () => newQuery({ title: 'New table', connectionId: id, database, sql: newAthenaTable(schema) }) } : { label: 'New table…', disabled: owner.readOnly || system, run: () => setCreating({ profile: owner, database, schema }) },
        { label: owner.engine === 'mongodb' || owner.engine === 'firestore' || owner.engine === 'qdrant' ? 'New collection from a file…' : owner.engine === 'kafka' ? 'New topic from a file…' : owner.engine === 'cosmos' ? 'New container from a file…' : owner.engine === 'elastic' ? 'New index from a file…' : owner.engine === 'influx' ? 'New measurement from a file…' : owner.engine === 'neo4j' ? 'New nodes from a file…' : owner.engine === 'couch' ? 'New database from a file…' : athenaOf(owner) ? 'New table from files in S3…': 'New table from a file…', disabled: owner.readOnly || system || (owner.engine === 'neo4j' && schema === 'relationships') || (owner.engine === 'mongodb' && MONGO_SYSTEM.has(schema)), run: () => (athenaOf(owner) ? newQuery({ title: 'New table', connectionId: id, database, sql: newAthenaTable(schema, true) }) : void attempt(() => api.openImport()).then((first) => first && setImporting({ profile: owner, database, schema, first }))) }]),
        ...(owner.readOnly || system ? [] : ({ sqlite: ['view', 'trigger'], duckdb: ['view', 'function', 'trigger'], postgres: ['view', 'function', 'procedure', 'trigger'], redshift: ['view', 'function', 'procedure'], databricks: ['view', 'function'], db2: ['view', 'function', 'procedure', 'trigger'], hana: ['view', 'function', 'procedure', 'trigger'], mssql: ['view', 'function', 'procedure', 'trigger'], mysql: ['view', 'function', 'procedure', 'trigger', 'event'], oracle: ['view', 'function', 'procedure', 'package', 'trigger'], mongodb: [], redis: [], clickhouse: ['view'], bigquery: ['view', 'function', 'procedure'], snowflake: ['view', 'function', 'procedure'], trino: ['view', 'function'], elastic: [], cassandra: [], dynamo: [], cosmos: [], influx: [], couch: [], qdrant: [], kafka: [], neo4j: [], firestore: [], spanner: ['view'] } as const)[owner.engine].filter((kind) => kind === 'view' || !athenaOf(owner)).map((kind) => ({
          label: `New ${kind}…`, run: () => newQuery({ title: `New ${kind}`, connectionId: id, database, whole: true, sql: newScript(owner.engine, schema, kind, database) }),
        }))),
        { heading: 'Check and describe' },
        ...(isRelational(owner.engine) ? [{ label: 'Check up…', run: () => openCheckup(id, database, schema) }, ...(system ? [] : [{ label: 'Personal data…', run: () => openPeople(id, database, schema) }])] : []),
        ...(owner.engine === 'redis' || system || athenaOf(owner) ? [] : [{ label: owner.engine === 'mongodb' || owner.engine === 'firestore' || owner.engine === 'qdrant' ? 'Describe collections…' : owner.engine === 'kafka' ? 'Describe topics…' : owner.engine === 'cosmos' ? 'Describe containers…' : owner.engine === 'elastic' ? 'Describe indices…' : 'Describe tables…', run: () => openDescribe(id, database, schema) }]),
        { heading: 'Copy and compare' },
        ...(system || !codeKinds(owner.engine).length ? [] : [{ label: 'Tables as code…', run: () => setCoding({ profile: owner, database, schema }) }]),
        ...(system || !isRelational(owner.engine) ? [] : [{ label: 'Move to another database…', run: () => setCopying({ profile: owner, database, schema, whole: true }) }, { label: 'Copy tables to…', run: () => setCopying({ profile: owner, database, schema }) }, { label: 'Copy a small piece to…', run: () => setCopying({ profile: owner, database, schema, piece: true }) }]),
        ...(!isRelational(owner.engine) || system ? [] : [...(hasSchemas(owner.engine) && branchOf(id, database) ? [{ label: `Compare with ${branchOf(id, database)!.origin}`, run: () => openCompare(id, database, schema, undefined, { database: branchOf(id, database)!.origin, schema }) }] : []), { label: 'Compare with…', run: () => openCompare(id, database, schema) }, { label: 'Migrations…', run: () => openMigrations(id, database, schema) }, { label: 'Keep this structure…', run: () => void keepStructure({ connectionId: id, database, schema }) }, { label: 'See what changed…', run: () => openSince(id, database, schema) }]),
        ...((owner.engine === 'mongodb' || owner.engine === 'clickhouse') && !system ? [{ label: 'Compare with…', run: () => openCompare(id, database, schema) }, { label: 'Keep this structure…', run: () => void keepStructure({ connectionId: id, database, schema }) }, { label: 'See what changed…', run: () => openSince(id, database, schema) }, ...backups(id, database)] : []),
        ...(owner.engine === 'oracle' ? (system ? [] : backups(id, database, schema)) : hasSchemas(owner.engine) || !isRelational(owner.engine) || system ? [] : backups(id, database)),
      ]
    }
    return []
  }

  return (
    <nav className="sidebar" hidden={hidden} aria-label="Databases">
      <div className="sidebar-top">
        <div className="search"><Icon name="search" size={14} /><input aria-label="Filter tables" placeholder="Filter tables" value={filter} onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && filter) { e.preventDefault(); setFilter('') }
            else if (e.key === 'ArrowDown' && rows.length) { e.preventDefault(); focusRow(0) }
            else if (e.key === 'Enter' && needle) rows.find((r) => r.object)?.action()
          }} />{filter && <button className="icon-button" aria-label="Clear the filter" title="Clear" onClick={() => setFilter('')}><Icon name="close" size={12} /></button>}</div>
        <button className="icon-button" aria-label="Refresh" title="Refresh" onClick={() => void refresh()}><Icon name="refresh" /></button>
        {(!inTeam || admin) && <button className="icon-button" aria-label="New connection" title="New connection" onClick={onNew}><Icon name="plus" /></button>}
      </div>
      <div className="tree" ref={scroller} role="tree" onKeyDown={walk}>
        {!profiles.length && <p className="tree-empty">Your connections and their tables are listed here.</p>}
        {profiles.length > 0 && !rows.length && <p className="tree-empty">Nothing matches. Only databases that are open are looked through.</p>}
        <div style={{ height: list.getTotalSize(), position: 'relative' }}>
          {list.getVirtualItems().map((v) => {
            const row = rows[v.index]!
            const p = row.profile
            const isOpen = needle ? (rows[v.index + 1]?.depth ?? 0) > row.depth : row.folder ? !open.has(row.key) : open.has(row.key) && (!p || Boolean(connected[p.id]))
            const current = row.object && activeTab?.type === 'table' && activeTab.table === row.object.object.name && activeTab.schema === row.object.schema && activeTab.database === row.object.database && row.key.includes(activeTab.connectionId)
            const busy = loading.has(row.key) || (p && connecting[p.id])
            return (
              <button key={v.key} role="treeitem" data-index={v.index} tabIndex={v.index === (at < rows.length ? at : 0) ? 0 : -1} onFocus={() => setAt(v.index)} aria-expanded={row.expandable ? isOpen : undefined} aria-level={row.depth + 1} title={row.title}
                className={p ? 'node connection' : 'node'} data-current={current ? '' : undefined} data-system={row.group || (row.schema && isSystem(profiles.find((x) => x.id === row.schema!.id)?.engine, row.label)) || (row.catalog && MS_SYSTEM.has(row.label)) ? '' : undefined} data-off={p && !connected[p.id] ? '' : undefined}
                style={{ height: v.size, transform: `translateY(${v.start}px)`, paddingLeft: 8 + row.depth * 14 }}
                onClick={row.action}
                onContextMenu={(e) => { e.preventDefault(); const items = offered(menuFor(row)); if (items.length) setContext({ x: e.clientX, y: e.clientY, items }) }}>
                {row.expandable ? <Icon name="chevron" size={12} className={isOpen ? 'chevron open' : 'chevron'} /> : <span className="indent" />}
                {p ? <EngineTile profile={p} /> : row.icon && <Icon name={row.icon} size={16} />}
                <span className="label">{row.label}</span>
                {row.pinned && <Icon name="pin" size={12} />}
                {p?.readOnly && <Icon name="lock" size={12} />}
                {busy ? <span className="spinner" /> : row.note && <span className="note">{row.note}</span>}
              </button>
            )
          })}
        </div>
      </div>
      {backup && <BackupDialog target={backup} onClose={() => setBackup(null)} />}
      {branching && <BranchDialog target={branching} onDone={loadBranches} onClose={() => setBranching(null)} />}
      {combining && <CombineDialog from={combining} onClose={() => setCombining(null)} />}
      {copying && <CopyDialog source={copying} onClose={() => setCopying(null)} />}
      {replicating && <ReplicationDialog {...replicating} onClose={() => setReplicating(null)} />}
      {coding && <CodeDialog {...coding} onClose={() => setCoding(null)} />}
      {tracing && <LineageDialog profile={tracing.profile} database={tracing.database} about={{ schema: tracing.schema, table: tracing.table }} onClose={() => setTracing(null)} />}
      {looking && <HistoryDialog {...looking} onClose={() => setLooking(null)} />}
      {checking && <ChecksDialog {...checking} onClose={() => setChecking(null)} />}
      {filling && <TestDataDialog {...filling} onClose={() => setFilling(null)} onDone={() => { const { profile, database, schema, table } = filling; void tableChanged(profile.id, database, schema, table, table).then(() => openTable(profile.id, database, schema, table)) }} />}
      {importing && (
        <ImportDialog {...importing} table="" detail={null} onClose={() => setImporting(null)} onDone={(name) => {
          const { profile, database, schema } = importing
          void openSchema(profile.id, database, schema, true)
          openTable(profile.id, database, schema, profile.engine === 'redis' ? groupOf(name) : name)
        }} />
      )}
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
