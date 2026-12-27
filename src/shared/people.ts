import type { PersonalKind } from './personal'

/** A column that holds something about people. */
export interface PeopleColumn { table: string; column: string; type: string; kind: PersonalKind; readers: number[] }
/** An account that can read at least one of them. */
export interface PeopleReader { name: string; /** May read everything on the server or in the database. */ all?: true; role?: true }
export interface PeopleReport {
  columns: PeopleColumn[]
  /** The columns name them by their place in this list. */
  readers: PeopleReader[]
  tables: number
  /** Tables whose rows could not be read, and why. */
  skipped: { table: string; reason: string }[]
  /** What is not known about who can read. */
  note?: string
}
export interface PersonTable { name: string; columns: string[]; rows: (string | null)[][]; /** The column that held the value. Without it, the rows belong to others that did. */ by?: string; /** Found by the name of a column, not by a foreign key. */ guessed?: true }
export interface PersonFound {
  tables: PersonTable[]
  /** Takes the rows out, those that point at others first. */
  remove: string
  /** Keeps the rows and empties what is personal in them. Empty when nothing is. */
  blank: string
  notes: string[]
}
