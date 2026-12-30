import { appendFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { log } from '../main/log'
import { EVERYONE, type TeamAction, type TeamGrant, type TeamPerson } from '../shared/team'

const IN_MEMORY = 5000
const SHOWN = 300
type Told = Omit<TeamAction, 'id' | 'at' | 'person' | 'personName'>
const terms = (g: TeamGrant | undefined): Omit<TeamGrant, 'person'> | null => (g ? { access: g.access, approves: g.approves, hidden: g.hidden } : null)

/** What administrators did to the team: who let in whom, and who changed what someone may do. Lines are only ever added. */
export class Actions {
  private readonly path: string
  private all: TeamAction[] = []
  private tail: Promise<unknown> = Promise.resolve()

  constructor(folder: string) {
    this.path = join(folder, 'actions.jsonl')
    if (!existsSync(this.path)) return
    // The last line can be cut short when the server was switched off.
    this.all = readFileSync(this.path, 'utf8').split('\n').flatMap((line) => { try { return line ? [JSON.parse(line) as TeamAction] : [] } catch { return [] } }).slice(-IN_MEMORY)
  }
  /** Written after it was done, so it is not told as failed when only this cannot be written. Null is the server itself. */
  async note(person: TeamPerson | null, told: Told): Promise<void> {
    const action: TeamAction = { id: crypto.randomUUID(), at: Date.now(), person: person?.id ?? '', personName: person?.name ?? '', ...told }
    this.all = [...this.all, action].slice(-IN_MEMORY)
    const work = this.tail.then(() => appendFile(this.path, `${JSON.stringify(action)}\n`, { mode: 0o600 }))
    this.tail = work.catch((error: unknown) => log('error', `actions: ${(error as Error).message}`))
    await this.tail
  }
  /** One line for each person whose access to a connection is now another. */
  async noteGrants(person: TeamPerson, connection: string, before: TeamGrant[], after: TeamGrant[], nameOf: (id: string) => string | undefined): Promise<void> {
    for (const id of new Set([...before, ...after].map((g) => g.person))) {
      const [was, is] = [before, after].map((all) => terms(all.find((g) => g.person === id)))
      const about = id === EVERYONE ? EVERYONE : nameOf(id)
      // Whoever left has lost it already.
      if (about !== undefined && JSON.stringify(was) !== JSON.stringify(is)) await this.note(person, { kind: 'access', about, more: connection, before: was!, after: is! })
    }
  }
  find(search: string): TeamAction[] {
    const word = String(search).trim().toLowerCase()
    return this.all.filter((a) => !word || [a.personName, a.about, a.more ?? ''].some((t) => t.toLowerCase().includes(word))).slice(-SHOWN).reverse()
  }
  settled(): Promise<unknown> { return this.tail }
}
