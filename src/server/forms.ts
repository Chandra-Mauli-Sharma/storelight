import { join } from 'node:path'
import { DbError, toErrorInfo } from '../core/errors'
import { Rehearsals } from '../core/rehearse'
import type { Workspace } from '../core/workspace'
import { JsonFile } from '../main/store'
import { fillParams, findParams, type ParamValue } from '../shared/params'
import { aiReadObjection, judge, splitStatements } from '../shared/sql'
import { EVERYONE, FIELD_KINDS, type TeamField, type TeamForm, type TeamFormResult, type TeamPerson } from '../shared/team'
import type { Engine, Rehearsal } from '../shared/types'
import { onlyTouched, safeToRehearse, without, type Right, type Team } from './team'

const MOST_ROWS = 5000
const NOTHING_HIDDEN = { tables: [], columns: [] }
const list = <T>(raw: unknown): T[] => { if (!Array.isArray(raw)) throw new Error('Expected a list'); return raw as T[] }
const text = (raw: unknown, most: number): string => String(raw ?? '').trim().slice(0, most)
/** These take a date only when the word DATE stands before it. */
const DATE_WORD = new Set<Engine>(['oracle', 'trino', 'bigquery', 'snowflake'])
/** These have no TRUE and FALSE of their own, or not in every version. */
const ONE_AND_ZERO = new Set<Engine>(['mysql', 'mssql', 'oracle', 'sqlite'])

/** Turns what was typed into a value of the query. Only what is checked here may become more than quoted text. */
export function valueOf(field: TeamField, typed: unknown, engine: Engine): ParamValue {
  const value = typeof typed === 'string' ? typed : ''
  const wrong = (why: string): never => { throw new DbError(`${field.label}: ${why}`) }
  if (!value.trim()) return field.optional ? { kind: 'null', text: '' } : wrong('fill this in.')
  if (value.length > 10_000) wrong('this is too long.')
  if (field.kind === 'number') return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim()) ? { kind: 'number', text: value.trim() } : wrong('enter a number.')
  if (field.kind === 'date') {
    const day = value.trim()
    const at = /^\d{4}-\d\d-\d\d$/.test(day) ? new Date(`${day}T00:00:00Z`) : null
    if (!at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) return wrong('enter a date.')
    return DATE_WORD.has(engine) ? { kind: 'sql', text: `DATE '${day}'` } : { kind: 'text', text: day }
  }
  if (field.kind === 'yesno') {
    if (value !== 'yes' && value !== 'no') return wrong('choose yes or no.')
    return ONE_AND_ZERO.has(engine) ? { kind: 'number', text: value === 'yes' ? '1' : '0' } : { kind: 'sql', text: value === 'yes' ? 'TRUE' : 'FALSE' }
  }
  if (field.kind === 'choice' && !field.choices.includes(value)) return wrong('choose one of the list.')
  return { kind: 'text', text: value }
}
const fill = (form: TeamForm, engine: Engine, values: Record<string, unknown>): string => {
  const given = Object.fromEntries(form.fields.map((f) => [f.name, valueOf(f, values[f.name], engine)]))
  try { return fillParams(form.sql, engine, given) } catch (error) { throw new DbError((error as Error).message) }
}
/** A value of each kind, to look at the query as it will run. */
const EXAMPLE: Record<TeamField['kind'], string> = { text: 'x', number: '1', date: '2026-01-31', yesno: 'yes', choice: '' }

/** Queries that people run by filling in a form. The form gives them the right to exactly that query. */
export class Forms {
  private readonly file: JsonFile<TeamForm[]>
  private readonly rehearsals = new Map<string, Rehearsals<Workspace>>()
  /** The form that a shown change came from, as it was then. */
  private readonly from = new Map<string, string>()

  constructor(folder: string, private readonly team: Team) {
    this.file = new JsonFile(join(folder, 'forms.json'), [], list<TeamForm>)
    team.formRight = (person, id) => { try { return this.right(this.find(person, id)) } catch { return null } }
  }

  /** Those whose connection AI tools may use. */
  forTools(person: TeamPerson, connections: string[]): TeamForm[] {
    return this.file.get().filter((f) => { try { return this.may(person, f) && this.right(f).ai && (!connections.length || connections.includes(f.connectionId)) } catch { return false } })
  }
  all(person: TeamPerson): TeamForm[] {
    return this.file.get().filter((f) => this.may(person, f)).map((f) => (person.admin ? f : { ...f, sql: '', database: '', people: [] })).sort((a, b) => a.name.localeCompare(b.name))
  }
  private may(person: TeamPerson, form: TeamForm): boolean { return person.admin || form.people.includes(EVERYONE) || form.people.includes(person.id) }
  private find(person: TeamPerson, id: string): TeamForm {
    const form = this.file.get().find((f) => f.id === id)
    if (!form || !this.may(person, form)) throw new DbError('This form is gone, or is not for you.', { code: 'NO_ACCESS' })
    return form
  }
  private right(form: TeamForm): Right {
    const profile = this.team.profile(form.connectionId)
    return { profile, access: !form.changes || profile.readOnly ? 'read' : form.approval ? 'ask' : 'write', approves: false, hidden: NOTHING_HIDDEN, limited: false, ai: this.team.forTools(form.connectionId) }
  }

  async save(raw: TeamForm): Promise<TeamForm> {
    const profile = this.team.profile(String(raw?.connectionId))
    const { engine } = profile
    const known = new Set([EVERYONE, ...this.team.people.all().map((p) => p.id)])
    const sql = text(raw.sql, 100_000)
    const name = text(raw.name, 200)
    if (!name) throw new DbError('Enter a name.')
    if (!sql) throw new DbError('Write the query first.')
    const given = new Map(list<TeamField>(raw.fields).map((f) => [f.name, f]))
    const fields = findParams(sql, engine).map((p): TeamField => {
      const f = given.get(p.name)
      const kind = f && Object.hasOwn(FIELD_KINDS, f.kind) ? f.kind : p.kind === 'number' ? 'number' : 'text'
      const choices = kind === 'choice' ? [...new Set(list<string>(f?.choices ?? []).map((c) => text(c, 500)).filter(Boolean))].slice(0, 500) : []
      const label = text(f?.label, 200) || p.name
      if (kind === 'choice' && !choices.length) throw new DbError(`${label}: write what can be chosen.`)
      return { name: p.name, label, kind, choices, optional: f?.optional === true }
    })
    const draft: TeamForm = { id: text(raw.id, 100) || crypto.randomUUID(), name, about: text(raw.about, 2000), connectionId: profile.id, engine, database: text(raw.database, 200), sql, fields, people: [...new Set(list<string>(raw.people).filter((p) => known.has(p)))], approval: raw.approval === true, changes: false }
    const example = fill(draft, engine, Object.fromEntries(fields.map((f) => [f.name, f.choices[0] ?? EXAMPLE[f.kind]])))
    const statements = splitStatements(example, engine)
    const changes = statements.some((s) => judge(s.sql, engine).effect !== 'read' || aiReadObjection(s.sql, engine))
    if (changes && profile.readOnly) throw new DbError(`${profile.name} is read-only, so a form cannot change anything there.`)
    if (changes && !safeToRehearse(example, engine)) throw new DbError('A form can read, or change rows with INSERT, UPDATE, DELETE or MERGE. This is something else.')
    if (!changes && statements.length !== 1) throw new DbError('A form that reads holds one query.')
    const form = { ...draft, changes, approval: changes && draft.approval }
    await this.file.set([...this.file.get().filter((f) => f.id !== form.id), form])
    this.team.changed()
    return form
  }
  one(id: string): TeamForm | undefined { return this.file.get().find((f) => f.id === id) }
  /** Those that a person may fill in because someone chose so, and not only as an administrator. */
  given(person: string): TeamForm[] { return this.file.get().filter((f) => f.people.includes(person) || f.people.includes(EVERYONE)).sort((a, b) => a.name.localeCompare(b.name)) }
  /** Takes a form from one person. */
  async leave(person: string, id: string): Promise<TeamForm | null> {
    const form = this.one(id)
    if (!form?.people.includes(person)) return null
    await this.file.set(this.file.get().map((f) => (f.id === id ? { ...f, people: f.people.filter((p) => p !== person) } : f)))
    this.team.changed()
    return form
  }
  async remove(id: string): Promise<void> {
    await this.file.set(this.file.get().filter((f) => f.id !== id))
    this.team.changed()
  }

  /** Those who may read the table see whole rows. Others see what the form itself changes. */
  private shown(person: TeamPerson, form: TeamForm, { canUndo: _undo, ...report }: Rehearsal): Rehearsal {
    if (!report.applied) this.from.set(report.token, JSON.stringify(form))
    if (this.from.size > 1000) this.from.delete(this.from.keys().next().value!)
    const own = this.team.rights(person).find((r) => r.profile.id === form.connectionId)
    return { ...report, tables: own ? without(report.tables, own.hidden) : onlyTouched(report.tables) }
  }
  private rehearsalsOf(person: TeamPerson): Rehearsals<Workspace> {
    const known = this.rehearsals.get(person.id) ?? new Rehearsals<Workspace>()
    this.rehearsals.set(person.id, known)
    return known
  }
  async run(person: TeamPerson, id: string, values: Record<string, unknown>, reason: string, slot: string, tool?: string): Promise<TeamFormResult> {
    const form = this.find(person, id)
    const right = this.right(form)
    const { engine } = right.profile
    const sql = fill(form, engine, values && typeof values === 'object' ? values : {})
    if (form.changes) {
      if (right.access === 'read') throw new DbError(`${right.profile.name} is read-only now, so nothing can be changed there.`, { code: 'READ_ONLY' })
      // Looked at again with the real values.
      if (!safeToRehearse(sql, engine)) throw new DbError('This cannot be run with these values.')
      if (form.approval || tool) return { request: await this.team.ask(person, form.connectionId, form.database, sql, reason, { form: { id: form.id, name: form.name, right }, ...(tool ? { tool } : {}) }) }
      const workspace = this.team.workspace(person.id, form.connectionId, true)
      const report = await this.rehearsalsOf(person).start(workspace, form.database, sql, (names) => this.team.table(workspace, form.database, names))
      return { report: this.shown(person, form, report) }
    }
    const objection = this.team.readObjection(right, sql)
    if (objection) throw objection
    const from = performance.now()
    const note = (rows: number | null, error?: string): Promise<string> => this.team.note(person, right, { database: form.database, sql, ms: performance.now() - from, ok: !error, rows, change: false, form: form.name, ...(tool ? { tool } : {}), ...(error ? { error } : {}) })
    try {
      const set = await this.team.workspace(person.id, form.connectionId, false).readOnce(slot, form.database, sql, MOST_ROWS, AbortSignal.timeout(300_000))
      await note(set.rows.length)
      return { set: { ...set, statement: '' } }
    } catch (error) {
      await note(null, toErrorInfo(error).message)
      throw error
    }
  }
  async apply(person: TeamPerson, id: string, token: string): Promise<Rehearsal> {
    const form = this.find(person, id)
    const right = this.right(form)
    if (right.access !== 'write' || this.from.get(token) !== JSON.stringify(form)) throw new DbError('This form has changed. Fill it in again.')
    const rehearsals = this.rehearsalsOf(person)
    const { database, sql } = rehearsals.about(token)
    const from = performance.now()
    const done = await rehearsals.apply(token, true)
    if (done.applied) await this.team.note(person, right, { database, sql, ms: performance.now() - from, ok: true, rows: done.rows ?? null, change: true, form: form.name, back: rehearsals.back(done.token) })
    return this.shown(person, form, done)
  }
  settled(): Promise<void> { return this.file.settled() }
}
