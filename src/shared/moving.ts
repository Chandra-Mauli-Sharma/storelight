/** What goes to another computer in one file, and how it joins what is there already. Nothing that is there is replaced. */
import type { Dashboard } from './dashboard'
import type { TableChecks } from './dataChecks'
import type { Meanings } from './meanings'
import type { Notebook } from './notebook'
import type { Place } from './places'
import type { Plugin } from './plugins'
import type { Schedule } from './schedule'
import type { ConnectionProfile, SavedQuery, Secrets, Settings } from './types'

export const MOVE_EXTENSION = 'storelight'
/** The shortest password for such a file, because it can be tried as often as someone likes. */
export const MOVE_PASSWORD = 10
const MOST = 5000

export type MovedPlace = Omit<Place, 'ready'> & { secret?: string }
export interface MoveContent {
  /** 1 for now. A newer version may write what this one cannot read. */
  version: number
  at: number
  connections: { profile: ConnectionProfile; secrets: Secrets }[]
  queries: SavedQuery[]
  dashboards: Dashboard[]
  notebooks: Notebook[]
  schedules: Schedule[]
  checks: TableChecks[]
  words: Meanings[]
  plugins: Plugin[]
  places: MovedPlace[]
  /** Without the key for stand-ins, which stays on each computer. */
  settings: Settings | null
  /** How the columns of tables are laid out, as the interface keeps it. */
  layouts: string
}
export const MOVE_KINDS = ['queries', 'dashboards', 'notebooks', 'schedules', 'checks', 'words', 'plugins', 'places'] as const
export type MoveKind = (typeof MOVE_KINDS)[number]
export type MoveCounts = Record<MoveKind | 'connections' | 'passwords', number>

export interface MovePreview {
  at: number
  connections: { profile: ConnectionProfile; /** The same one is here. */ known: boolean; password: boolean }[]
  /** How many of each would be added. */
  fresh: Record<MoveKind, number>
  counts: MoveCounts
  settings: boolean
}
export interface MoveChoice { connections: string[]; kinds: MoveKind[]; settings: boolean }
export interface MoveResult { counts: MoveCounts; /** Passwords that this computer cannot keep. */ unsaved: number; layouts: string; failed: string[] }

export const countsOf = (c: Pick<MoveContent, 'connections' | MoveKind>): MoveCounts => ({
  connections: c.connections.length, passwords: c.connections.filter((x) => Object.keys(x.secrets).length > 0).length,
  queries: c.queries.length, dashboards: c.dashboards.length, notebooks: c.notebooks.length, schedules: c.schedules.length, checks: c.checks.length, words: c.words.length, plugins: c.plugins.length, places: c.places.length,
})

const isText = (v: unknown): v is string => typeof v === 'string'
const only = <T>(raw: unknown, good: (item: Record<string, unknown>) => boolean): T[] => (Array.isArray(raw) ? raw.slice(0, MOST).filter((i) => typeof i === 'object' && i !== null && good(i as Record<string, unknown>)) as T[] : [])
const named = (i: Record<string, unknown>): boolean => isText(i['id']) && isText(i['name'])

/** Takes what has the right form. `profile`, `secrets`, `plugins` and `settings` check what this file knows nothing about. */
export function readMove(raw: unknown, read: { profile: (raw: unknown) => ConnectionProfile; secrets: (raw: unknown) => Secrets; plugins: (raw: unknown) => Plugin[]; settings: (raw: unknown) => Settings }): MoveContent {
  const r = (raw ?? {}) as Record<string, unknown>
  if (typeof r['version'] !== 'number') throw new Error('This file does not hold what Storelight writes.')
  if (r['version'] > 1) throw new Error('A newer version of Storelight made this file. Update this one first.')
  const place = (i: Record<string, unknown>): boolean => named(i) && isText(i['sql'])
  return {
    version: 1,
    at: typeof r['at'] === 'number' ? r['at'] : 0,
    connections: only<{ profile: unknown; secrets?: unknown }>(r['connections'], (i) => typeof i['profile'] === 'object').flatMap((c) => { try { return [{ profile: read.profile(c.profile), secrets: read.secrets(c.secrets ?? {}) }] } catch { return [] } }),
    queries: only<SavedQuery>(r['queries'], place).map(({ shared: _, ...q }) => q),
    dashboards: only<Dashboard>(r['dashboards'], (i) => named(i) && Array.isArray(i['cards'])).map(({ shared: _, ...d }) => d),
    notebooks: only<Notebook>(r['notebooks'], (i) => named(i) && Array.isArray(i['cells'])).map(({ shared: _, ...n }) => n),
    schedules: only<Schedule>(r['schedules'], (i) => place(i) && isText(i['connectionId']) && typeof i['repeat'] === 'object' && i['repeat'] !== null),
    checks: only<TableChecks>(r['checks'], (i) => ['connectionId', 'database', 'schema', 'table'].every((k) => isText(i[k])) && Array.isArray(i['checks'])),
    words: only<Meanings>(r['words'], (i) => isText(i['connectionId']) && Array.isArray(i['words'])),
    plugins: Array.isArray(r['plugins']) ? read.plugins(r['plugins']) : [],
    places: only<MovedPlace>(r['places'], (i) => named(i) && isText(i['kind'])),
    settings: typeof r['settings'] === 'object' && r['settings'] !== null ? read.settings(r['settings']) : null,
    layouts: isText(r['layouts']) ? r['layouts'] : '',
  }
}

const samePlace = (p: ConnectionProfile): string => JSON.stringify([p.engine, p.file ?? [p.host.toLowerCase(), p.port, p.user, p.database, p.options ?? '', p.ssh.enabled ? p.ssh.host : '']])
/** The connection here that is the same as one in the file, by its id or by where it goes. */
export function matches(content: MoveContent, here: ConnectionProfile[]): Map<string, string> {
  const ids = new Set(here.map((p) => p.id))
  const places = new Map(here.map((p) => [samePlace(p), p.id]))
  return new Map(content.connections.flatMap(({ profile }) => {
    const id = ids.has(profile.id) ? profile.id : places.get(samePlace(profile))
    return id ? [[profile.id, id] as const] : []
  }))
}

export type Here = Pick<MoveContent, MoveKind> & { profiles: ConnectionProfile[] }
const checkKey = (c: TableChecks): string => JSON.stringify([c.connectionId, c.database, c.schema, c.table])

/** What would be added, with each thing pointing to the connection that is here. */
export function joining(content: MoveContent, here: Here, choice: MoveChoice): MoveContent {
  const same = matches(content, here.profiles)
  const connections = content.connections.filter((c) => choice.connections.includes(c.profile.id) && !same.has(c.profile.id))
  const present = new Set([...here.profiles.map((p) => p.id), ...connections.map((c) => c.profile.id)])
  const to = <T extends string | null>(id: T): T => (id === null ? id : ((same.get(id) ?? id) as T))
  const want = <K extends MoveKind>(kind: K, keyOf: (item: MoveContent[K][number]) => string, change: (item: MoveContent[K][number]) => MoveContent[K][number]): MoveContent[K] => {
    if (!choice.kinds.includes(kind)) return [] as unknown as MoveContent[K]
    const have = new Set((here[kind] as MoveContent[K][number][]).map(keyOf))
    return (content[kind] as MoveContent[K][number][]).map(change).filter((i) => { const key = keyOf(i); if (have.has(key)) return false; have.add(key); return true }) as MoveContent[K]
  }
  const id = (i: { id: string }): string => i.id
  const shorts = new Set(here.queries.flatMap((q) => q.short?.toLowerCase() ?? []))
  const sends = new Set([...here.places, ...(choice.kinds.includes('places') ? content.places : [])].map((p) => p.id))
  return {
    ...content,
    connections,
    queries: want('queries', id, (q) => {
      const { short, ...rest } = { ...q, connectionId: to(q.connectionId) }
      return short && !shorts.has(short.toLowerCase()) ? { ...rest, short } : rest
    }),
    dashboards: want('dashboards', id, (d) => ({ ...d, cards: d.cards.map((c) => ({ ...c, connectionId: to(c.connectionId) })) })),
    notebooks: want('notebooks', id, (n) => ({ ...n, connectionId: to(n.connectionId) })),
    // Both computers would run it otherwise, and the folder for its files may not be here.
    schedules: want('schedules', id, (s) => { const { last: _last, told: _told, send, ...rest } = s; const kept = send?.filter((p) => sends.has(p)); return { ...rest, ...(kept?.length ? { send: kept } : {}), connectionId: to(s.connectionId), on: false } }).filter((s) => present.has(s.connectionId)),
    checks: want('checks', checkKey, (c) => ({ ...c, connectionId: to(c.connectionId) })).filter((c) => present.has(c.connectionId)),
    words: want('words', (w) => w.connectionId, (w) => ({ ...w, connectionId: to(w.connectionId) })).filter((w) => present.has(w.connectionId)),
    plugins: want('plugins', id, (p) => p),
    places: want('places', id, (p) => p),
    settings: choice.settings ? content.settings : null,
    layouts: movedLayouts(content.layouts, to),
  }
}

/** The place of a layout begins with the id of its connection. */
function movedLayouts(text: string, to: (id: string) => string): string {
  try {
    const all = JSON.parse(text) as [string, unknown][]
    return JSON.stringify(all.flatMap(([place, layout]) => { try { const [id, ...rest] = JSON.parse(place) as string[]; return [[JSON.stringify([to(id!), ...rest]), layout]] } catch { return [] } }))
  } catch { return '' }
}

export function previewOf(content: MoveContent, here: Here): MovePreview {
  const same = matches(content, here.profiles)
  const joined = joining(content, here, { connections: content.connections.map((c) => c.profile.id), kinds: [...MOVE_KINDS], settings: false })
  const { connections: _c, passwords: _p, ...fresh } = countsOf(joined)
  return {
    at: content.at,
    connections: content.connections.map(({ profile, secrets }) => ({ profile, known: same.has(profile.id), password: Object.keys(secrets).length > 0 })),
    fresh, counts: countsOf(content), settings: content.settings !== null,
  }
}
