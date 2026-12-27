import type { ConnectionProfile, Hidden, ProfileSummary, Rehearsal, RehearsedTable, Secrets, ServerInfo } from './types'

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
  changed?: RehearsedTable[]
  undo?: 'possible' | 'done'
  undoneBy?: string
}
export interface TeamStatus {
  me: TeamPerson
  version: string
  /** Requests that wait for this person. */
  waiting: number
  /** What this person may do, by connection. */
  access: Record<string, { access: TeamAccess; approves: boolean; limited: boolean }>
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
  teamConnections(): TeamConnection[]
  testTeamConnection(profile: ConnectionProfile, secrets: Secrets): ServerInfo
  saveTeamConnection(profile: ConnectionProfile, secrets: Secrets, grants: TeamGrant[]): TeamConnection
  removeTeamConnection(id: string): void
}
export type TeamCall = keyof TeamCalls

export const ACCESS_NAMES: Record<TeamAccess, string> = { read: 'Read', ask: 'Read, and ask for changes', write: 'Read and change' }
