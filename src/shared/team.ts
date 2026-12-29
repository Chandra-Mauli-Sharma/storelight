import type { ConnectionProfile, Hidden, ProfileSummary, Rehearsal, RehearsedTable, ResultSet, Secrets, ServerInfo } from './types'

/** What a person may do with one connection of a team: read, ask for changes, or make them alone. */
export type TeamAccess = 'read' | 'ask' | 'write'
/** Stands for every person of the team. */
export const EVERYONE = '*'

export interface TeamPerson {
  id: string
  name: string
  email: string
  /** May manage people and connections, and sees the whole record. */
  admin: boolean
  state: 'invited' | 'active' | 'off'
  /** Has a password here. Someone who only comes with an account of the company has none. */
  password: boolean
}
export interface TeamGrant {
  person: string
  access: TeamAccess
  /** May say yes to a change that someone else asks for. */
  approves: boolean
  hidden: Hidden
}
/** What an administrator sees of a connection. Passwords never leave the server. */
export interface TeamConnection {
  profile: ProfileSummary
  grants: TeamGrant[]
  /** People may let their AI tools use it, within their own rights. */
  ai: boolean
}
export interface TeamRequest {
  id: string
  at: number
  person: string
  personName: string
  connectionId: string
  connectionName: string
  environment: ConnectionProfile['environment']
  engine: ConnectionProfile['engine']
  database: string
  sql: string
  reason: string
  dangers: string[]
  /** What it did when it was rehearsed. Null when it cannot be rehearsed, such as a change of a table itself. */
  report: Rehearsal | null
  state: 'waiting' | 'saved' | 'declined' | 'withdrawn' | 'failed'
  byName?: string
  note?: string
  /** The name of the form that it was made with. */
  form?: string
  /** The AI tool that asks for it, in the name of the person. */
  tool?: string
  doneAt?: number
  error?: string
  /** This person may answer it. */
  mayAnswer: boolean
  mine: boolean
}
export interface TeamEntry {
  id: string
  at: number
  person: string
  personName: string
  connectionId: string
  connectionName: string
  database: string
  sql: string
  ms: number
  ok: boolean
  rows: number | null
  /** Changed something, or tried to. */
  change: boolean
  error?: string
  reason?: string
  approvedBy?: string
  /** The name of the form that it was made with. */
  form?: string
  /** The AI tool that did it, in the name of the person. */
  tool?: string
  changed?: RehearsedTable[]
  undo?: 'possible' | 'done'
  undoneBy?: string
}
export const FIELD_KINDS = { text: 'Text', number: 'Number', date: 'Date', choice: 'One of a list', yesno: 'Yes or no' } as const
/** What a person fills in. It stands for a :name in the query. */
export interface TeamField {
  name: string
  label: string
  kind: keyof typeof FIELD_KINDS
  choices: string[]
  /** May stay empty, which is NULL in the query. */
  optional: boolean
}
/** A query of an administrator that others run by filling in its values, also without any right to the connection. */
export interface TeamForm {
  id: string
  name: string
  about: string
  connectionId: string
  /** As the server found out. */
  engine: ConnectionProfile['engine']
  database: string
  /** Empty for those who may only fill it in. */
  sql: string
  fields: TeamField[]
  /** Who may use it. */
  people: string[]
  /** A change waits until someone else says yes. */
  approval: boolean
  /** Changes data, as the server found out. */
  changes: boolean
}
/** What came of a form: rows, a change to look at before it is saved, or a request. */
export interface TeamFormResult { set?: ResultSet; report?: Rehearsal; request?: TeamRequest }

/** A key with which an AI tool of a person reads what they may read. It is shown once. */
export interface TeamTool {
  id: string
  name: string
  made: number
  used: number | null
  /** May ask for changes. A person always says yes or no to each. */
  changes: boolean
  /** Only these, or all that the person may use when it is empty. */
  connections: string[]
}

export interface TeamStatus {
  me: TeamPerson
  /** The accounts of the company, when people may sign in with them. `only` when nobody uses a password. */
  company: { name: string; only: boolean } | null
  version: string
  /** Requests that wait for this person. */
  waiting: number
  /** How many forms this person may use. */
  forms: number
  /** What this person may do, by connection. */
  access: Record<string, { access: TeamAccess; approves: boolean; limited: boolean; ai: boolean }>
}

/** What the page of a team server can ask, besides what every Storelight can. */
export interface TeamCalls {
  teamStatus(): TeamStatus
  askTeam(connection: string, database: string, sql: string, reason: string): TeamRequest
  teamRequests(): TeamRequest[]
  answerTeam(id: string, allow: boolean, note: string): TeamRequest
  withdrawTeam(id: string): void
  teamRecord(search: string, changesOnly: boolean): TeamEntry[]
  undoTeam(id: string): number
  teamPeople(): TeamPerson[]
  /** Gives the end of a link with which the person chooses a password. It works once. */
  invitePerson(name: string, email: string, admin: boolean): { person: TeamPerson; token: string }
  renewInvite(id: string): string
  changePerson(id: string, change: { name?: string; admin?: boolean; off?: boolean }): TeamPerson
  removePerson(id: string): void
  changePassword(old: string, next: string): void
  teamForms(): TeamForm[]
  saveForm(form: TeamForm): TeamForm
  removeForm(id: string): void
  runForm(id: string, values: Record<string, string>, reason: string): TeamFormResult
  /** Makes the change that was shown, or tells what it would do by now. */
  applyForm(id: string, token: string): Rehearsal
  teamTools(): TeamTool[]
  makeTool(name: string, changes: boolean, connections: string[]): { tool: TeamTool; token: string }
  removeTool(id: string): void
  teamConnections(): TeamConnection[]
  testTeamConnection(profile: ConnectionProfile, secrets: Secrets): ServerInfo
  saveTeamConnection(profile: ConnectionProfile, secrets: Secrets, grants: TeamGrant[], ai: boolean): TeamConnection
  removeTeamConnection(id: string): void
}
export type TeamCall = keyof TeamCalls

export const ACCESS_NAMES: Record<TeamAccess, string> = { read: 'Read', ask: 'Read, and ask for changes', write: 'Read and change' }
