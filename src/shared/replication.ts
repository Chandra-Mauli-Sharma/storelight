/** Publications and subscriptions of PostgreSQL, and the SQL that changes them. */
import { literal, qualified, quoteIdent } from './sql'

export const CHANGES = ['insert', 'update', 'delete', 'truncate'] as const
export type Change = (typeof CHANGES)[number]
export interface PublishedTable {
  schema: string
  name: string
  /** Null when every column is sent. */
  columns: string[] | null
  /** Only the rows that fit this, without brackets. Empty for every row. */
  filter: string
}
export interface Publication {
  name: string
  /** Also tables that are made later. */
  all: boolean
  /** Every table of these schemas, also those that are made later. */
  schemas: string[]
  tables: PublishedTable[]
  changes: Change[]
}
export interface Subscription {
  name: string
  enabled: boolean
  publications: string[]
  slot: string
  /** Where the rows come from, without a password. Empty when the account may not see it. */
  from: string
  /** Whether a worker is connected at this moment. */
  running: boolean
  /** When it last heard from the other server, in milliseconds since 1970. */
  heard: number | null
  /** Tables that are still being copied for the first time, and those that are up to date. */
  copying: number
  ready: number
  /** Null before PostgreSQL 15. */
  errors: number | null
}
export interface Slot {
  name: string
  logical: boolean
  database: string
  active: boolean
  /** How much of the log the server keeps for it. */
  kept: number | null
  lost: boolean
}
export interface Replication {
  version: number
  /** The server only sends changes of rows when this is `logical`. */
  walLevel: string
  publications: Publication[]
  subscriptions: Subscription[]
  slots: Slot[]
  /** Every table that can be published. Without a key, changed and deleted rows cannot be told apart. */
  tables: { schema: string; name: string; keyed: boolean }[]
}

const q = (name: string): string => quoteIdent(name, 'postgres')
const text = (value: string): string => literal(value, 'text', 'postgres')
const tableSql = (t: PublishedTable): string => `${qualified(t.schema, t.name, 'postgres')}${t.columns ? ` (${t.columns.map(q).join(', ')})` : ''}${t.filter.trim() ? ` WHERE (${t.filter.trim()})` : ''}`
const listSql = (p: Publication): string => [...(p.tables.length ? [`TABLE ${p.tables.map(tableSql).join(', ')}`] : []), ...(p.schemas.length ? [`TABLES IN SCHEMA ${p.schemas.map(q).join(', ')}`] : [])].join(', ')
const publish = (p: Publication): string => `publish = ${text(CHANGES.filter((c) => p.changes.includes(c)).join(', '))}`

/** The statements that turn `before` into `after`, or that make it. */
export function publicationSql(before: Publication | null, after: Publication): string[] {
  const name = q(after.name.trim())
  if (!before) return [`CREATE PUBLICATION ${name}${after.all ? ' FOR ALL TABLES' : listSql(after) ? ` FOR ${listSql(after)}` : ''}${after.changes.length < CHANGES.length ? ` WITH (${publish(after)})` : ''}`]
  const out: string[] = []
  if (!after.all && listSql(before) !== listSql(after)) {
    // An empty list cannot be set, so the last ones are taken out.
    out.push(listSql(after) ? `ALTER PUBLICATION ${name} SET ${listSql(after)}` : `ALTER PUBLICATION ${name} DROP ${listSql({ ...before, tables: before.tables.map((t) => ({ ...t, columns: null, filter: '' })) })}`)
  }
  if (publish(before) !== publish(after)) out.push(`ALTER PUBLICATION ${name} SET (${publish(after)})`)
  return out
}
export function publicationProblem(p: Publication, taken: string[], isNew: boolean): string | null {
  if (!p.name.trim()) return 'Give the publication a name.'
  if (isNew && taken.includes(p.name.trim())) return `${p.name.trim()} already exists.`
  if (!p.changes.length) return 'Choose at least one kind of change to send.'
  if (isNew && !p.all && !p.tables.length) return 'Choose at least one table.'
  return null
}

export interface SubscriptionDraft {
  name: string
  host: string
  port: string
  database: string
  user: string
  password: string
  /** More settings of a connection, such as sslmode=require. */
  more: string
  publications: string
  /** Also the rows that are there already. */
  copy: boolean
  enabled: boolean
}
const setting = (name: string, value: string): string[] => (value.trim() ? [`${name}=${/^[\w.:/-]+$/.test(value) ? value : `'${value.replace(/[\\']/g, '\\$&')}'`}`] : [])
/** What the server connects with. The password is always in quotes, so that it can be found and hidden. */
export function connectionText(d: SubscriptionDraft, mask = false): string {
  return [...setting('host', d.host.trim()), ...setting('port', d.port.trim()), ...setting('dbname', d.database.trim()), ...setting('user', d.user.trim()), ...(d.password ? [`password='${mask ? '••••••' : d.password.replace(/[\\']/g, '\\$&')}'`] : []), ...(d.more.trim() ? [d.more.trim()] : [])].join(' ')
}
export function subscriptionSql(d: SubscriptionDraft, mask = false): string[] {
  const name = d.name.trim()
  // The other server names its slot after the subscription, and takes fewer letters for that.
  const slot = /^[a-z0-9_]{1,63}$/.test(name) ? '' : name.toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 63)
  const options = [...(slot ? [`slot_name = ${text(slot)}`] : []), ...(d.copy ? [] : ['copy_data = false']), ...(d.enabled ? [] : ['enabled = false'])]
  return [`CREATE SUBSCRIPTION ${q(name)} CONNECTION ${text(connectionText(d, mask))} PUBLICATION ${publicationNames(d.publications).map(q).join(', ')}${options.length ? ` WITH (${options.join(', ')})` : ''}`]
}
export const publicationNames = (list: string): string[] => [...new Set(list.split(',').map((n) => n.trim()).filter(Boolean))]
export function subscriptionProblem(d: SubscriptionDraft, taken: string[]): string | null {
  if (!d.name.trim()) return 'Give the subscription a name.'
  if (taken.includes(d.name.trim())) return `${d.name.trim()} already exists.`
  if (!d.host.trim() || !d.database.trim() || !d.user.trim()) return 'Say which server, database and user the rows come from.'
  if (d.port.trim() && !/^\d{1,5}$/.test(d.port.trim())) return 'The port is a number.'
  if (!publicationNames(d.publications).length) return 'Name at least one publication on the other server.'
  return null
}
export const subscriptionChange = {
  pause: (name: string): string[] => [`ALTER SUBSCRIPTION ${q(name)} DISABLE`],
  resume: (name: string): string[] => [`ALTER SUBSCRIPTION ${q(name)} ENABLE`],
  refresh: (name: string): string[] => [`ALTER SUBSCRIPTION ${q(name)} REFRESH PUBLICATION`],
  drop: (name: string): string[] => [`DROP SUBSCRIPTION ${q(name)}`],
  /** For when the other server cannot be reached any more, or has no slot for it. */
  dropHere: (name: string): string[] => [`ALTER SUBSCRIPTION ${q(name)} DISABLE`, `ALTER SUBSCRIPTION ${q(name)} SET (slot_name = NONE)`, `DROP SUBSCRIPTION ${q(name)}`],
}
export const dropPublicationSql = (name: string): string[] => [`DROP PUBLICATION ${q(name)}`]
export const dropSlotSql = (name: string): string[] => [`SELECT pg_catalog.pg_drop_replication_slot(${text(name)})`]

/** Takes the password out of what a server connects with. */
export const withoutPassword = (connection: string): string => (/^\w+:\/\//.test(connection)
  ? connection.replace(/^(\w+:\/\/[^:@/]*:)[^@]*@/, '$1***@').replace(/([?&]password=)[^&]*/gi, '$1***')
  : connection.replace(/(\bpassword\s*=\s*)(?:'(?:[^'\\]|\\.)*'|(?:[^\s'\\]|\\.)+)/gi, '$1***'))
