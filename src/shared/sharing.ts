/** Saved queries, notebooks and dashboards as files that people can keep in Git and read in a review. */
import { COMBINES, type Combine } from './chart'
import { MAX_CARDS, type Alert, type Dashboard, type DashboardCard, type Filter } from './dashboard'
import { fromMarkdown, toMarkdown, type Notebook } from './notebook'
import type { Engine, SavedQuery } from './types'

export type SharedKind = 'queries' | 'notebooks' | 'dashboards'
export interface SharedItems { queries: SavedQuery[]; notebooks: Notebook[]; dashboards: Dashboard[] }

/** A connection that a file names and that is not on this computer has this before its name, in place of an id. */
const MISSING = 'missing:'
export const missingName = (connectionId: string | null): string | null => (connectionId?.startsWith(MISSING) ? connectionId.slice(MISSING.length) : null)
export interface Place { id: string; name: string; engine: Engine }

/** Files name a connection, because each computer has its own ids for them. */
function toPlace(connectionId: string | null, places: Place[]): { connection?: string; engine?: Engine } {
  const found = places.find((p) => p.id === connectionId)
  const name = found?.name ?? missingName(connectionId)
  return { ...(name ? { connection: name } : {}), ...(found ? { engine: found.engine } : {}) }
}
function fromPlace(head: Record<string, unknown>, places: Place[]): string | null {
  const { connection, engine } = head
  if (typeof connection !== 'string' || !connection) return null
  const named = places.filter((p) => p.name.toLowerCase() === connection.toLowerCase())
  return (typeof engine === 'string' ? named.find((p) => p.engine === engine) : named[0])?.id ?? `${MISSING}${connection.slice(0, 200)}`
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
function parseObject(json: string): Record<string, unknown> {
  try { const value: unknown = JSON.parse(json); return isObject(value) ? value : {} } catch { return {} }
}

/** Anyone can write these files, so a chart is only taken when every part of it is what it should be. */
function chartFrom(value: unknown): DashboardCard['chart'] {
  if (!isObject(value) || !Array.isArray(value['columns']) || !value['columns'].every((c) => typeof c === 'string') || !isObject(value['config'])) return undefined
  const { type, x, values, split, combine } = value['config']
  const columns = value['columns'] as string[]
  const index = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) < columns.length
  if ((type !== 'line' && type !== 'bar') || !index(x) || !Array.isArray(values) || values.length > 2 || !values.every(index) || !(split === null || index(split)) || !COMBINES.some((k) => k === combine)) return undefined
  return { config: { type, x, values, split, combine: combine as Combine }, columns }
}

/** A name that every system takes for a file. */
export const fileName = (name: string): string => name.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '-').replace(/^\.+|[. ]+$/g, '').slice(0, 100).trim() || 'Untitled'

const COMMENT: Record<string, string> = { '.sql': '--', '.js': '//', '.redis': '#' }
export const QUERY_FILES = Object.keys(COMMENT)
export const extensionFor = (kind: SharedKind, engine: Engine | undefined): string => (kind === 'notebooks' ? '.md' : kind === 'dashboards' ? '.json' : engine === 'mongodb' || engine === 'firestore' ? '.js' : engine === 'redis' ? '.redis' : engine === 'elastic' ? '.es' : engine === 'cassandra' ? '.cql' : engine === 'neo4j' ? '.cypher' : engine === 'couch' || engine === 'qdrant' ? '.http' : engine === 'influx' ? '.influxql' : engine === 'dynamo' ? '.partiql' : '.sql')

export function writeQuery(query: SavedQuery, extension: string, places: Place[]): string {
  const head = { id: query.id, name: query.name, ...toPlace(query.connectionId, places), ...(query.database ? { database: query.database } : {}), ...(query.short ? { short: query.short } : {}) }
  return `${COMMENT[extension]} storelight: ${JSON.stringify(head)}\n${query.sql.trim()}\n`
}
/** A file that someone wrote by hand has no first line of ours, and is known by its path. */
export function readQuery(content: string, file: { path: string; name: string; extension: string }, places: Place[]): SavedQuery {
  const lines = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const first = /^(?:--|\/\/|#) storelight: (\{.*\})\n?/.exec(lines)
  const head = first ? parseObject(first[1]!) : {}
  return {
    id: text(head['id']) || `file:${file.path}`, name: (text(head['name']) || file.name).slice(0, 200), sql: lines.slice(first?.[0].length ?? 0).trim(),
    connectionId: fromPlace(head, places), database: text(head['database']), ...(text(head['short']) ? { short: text(head['short']) } : {}),
  }
}

export function writeNotebook(notebook: Notebook, places: Place[]): string {
  const engine = places.find((p) => p.id === notebook.connectionId)?.engine ?? 'mysql'
  const queries = notebook.cells.filter((c) => c.kind === 'query' && c.text.trim())
  const charts = Object.fromEntries(queries.flatMap((c, i) => (c.chart ? [[i, c.chart]] : [])))
  // Two dashes in a row would end the comment early in some readers.
  const head = JSON.stringify({ id: notebook.id, ...toPlace(notebook.connectionId, places), ...(notebook.database ? { database: notebook.database } : {}), ...(Object.keys(charts).length ? { charts } : {}) }).replaceAll('--', '-\\u002d').replaceAll('>', '\\u003e')
  return `<!-- storelight: ${head} -->\n${toMarkdown(notebook, engine, new Map())}`
}
export function readNotebook(content: string, file: { path: string; name: string }, places: Place[]): Notebook {
  const lines = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const first = /^<!-- storelight: (\{.*\}) -->\n?/.exec(lines)
  const head = first ? parseObject(first[1]!) : {}
  const connectionId = fromPlace(head, places)
  const engine = places.find((p) => p.id === connectionId)?.engine ?? (['mongodb', 'elastic', 'cassandra', 'dynamo', 'cosmos', 'influx', 'couch', 'neo4j', 'firestore', 'qdrant', 'kafka'] as const).find((e) => e === head['engine'])
  const { name, cells } = fromMarkdown(lines.slice(first?.[0].length ?? 0), engine)
  const charts = isObject(head['charts']) ? head['charts'] : {}
  let n = 0
  return {
    id: text(head['id']) || `file:${file.path}`, name: name ?? file.name, connectionId, database: text(head['database']),
    cells: cells.map((c) => { const chart = c.kind === 'query' ? chartFrom(charts[n++]) : undefined; return chart ? { ...c, chart } : c }),
  }
}

export function writeDashboard({ id, name, every, filters, cards }: Dashboard, places: Place[]): string {
  return `${JSON.stringify({ storelight: 'dashboard', id, name, every, ...(filters ? { filters } : {}), cards: cards.map(({ connectionId, ...card }) => ({ ...card, ...toPlace(connectionId, places) })) }, null, 2)}\n`
}
export function readDashboard(content: string, file: { path: string; name: string }, places: Place[]): Dashboard | null {
  const raw = parseObject(content.replace(/^\uFEFF/, ''))
  if (raw['storelight'] !== 'dashboard' || !Array.isArray(raw['cards'])) return null
  const seen = new Set<string>()
  const cards = raw['cards'].slice(0, MAX_CARDS).flatMap((c: unknown): DashboardCard[] => {
    if (!isObject(c) || typeof c['sql'] !== 'string') return []
    const id = text(c['id'])
    const own = id && !seen.has(id) ? id : crypto.randomUUID()
    seen.add(own)
    const alert = c['alert']
    const chart = chartFrom(c['chart'])
    return [{
      id: own, title: text(c['title']).slice(0, 200) || 'Untitled', connectionId: fromPlace(c, places) ?? MISSING, database: text(c['database']), sql: c['sql'],
      show: c['show'] === 'number' || c['show'] === 'chart' ? c['show'] : 'table', width: c['width'] === 'narrow' || c['width'] === 'full' ? c['width'] : 'half',
      ...(chart ? { chart } : {}),
      ...(isObject(alert) && (alert['when'] === 'above' || alert['when'] === 'below') && typeof alert['limit'] === 'string' ? { alert: { when: alert['when'], limit: alert['limit'] } satisfies Alert } : {}),
    }]
  })
  const filters: [string, Filter][] = Object.entries(isObject(raw['filters']) ? raw['filters'] : {}).flatMap(([key, f]) => (isObject(f) && typeof f['text'] === 'string'
    ? [[key, { kind: f['kind'] === 'number' || f['kind'] === 'date' ? f['kind'] : 'text', text: f['text'], ...(f['empty'] === true ? { empty: true as const } : {}) }]] : []))
  const every = raw['every']
  return {
    id: text(raw['id']) || `file:${file.path}`, name: (text(raw['name']) || file.name).slice(0, 200), cards, every: typeof every === 'number' && every >= 1 ? every : null,
    ...(filters.length ? { filters: Object.fromEntries(filters) } : {}),
  }
}
