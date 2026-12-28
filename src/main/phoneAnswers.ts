import { DbError } from '../core/errors'
import type { Workspace } from '../core/workspace'
import { CARD_ROWS, filled, type Dashboard } from '../shared/dashboard'
import { fillParams, findParams } from '../shared/params'
import { PHONE_ROWS, type PhoneCall, type PhoneCalls } from '../shared/phone'
import { aiReadObjection, splitStatements } from '../shared/sql'
import { isFile, isStateless, type ApprovalRequest, type Engine, type ProfileSummary, type ResultSet, type SavedQuery } from '../shared/types'

interface House {
  requests(): ApprovalRequest[]
  answer(id: string, allow: boolean): void
  dashboards(): Promise<Dashboard[]>
  queries(): Promise<SavedQuery[]>
  profiles(): ProfileSummary[]
  /** Connects with what is saved. */
  open(id: string): Promise<Workspace>
  /** Puts made-up values in place of personal ones when the app hides them too. */
  cover(set: ResultSet): ResultSet
  covers(): boolean
}

/** One statement that reads, by the same rules as for AI tools, which are the strictest. */
const reads = (sql: string, engine: Engine): boolean => splitStatements(sql, engine).length === 1 && aiReadObjection(sql, engine) === null

/** Everything that a phone may ask for. It names saved things and never sends a query, so nothing else can be run from it. */
export function phoneAnswers(house: House): { [K in PhoneCall]: (...args: Parameters<PhoneCalls[K]>) => Promise<ReturnType<PhoneCalls[K]>> } {
  let turn = 0
  const profile = (id: string | null): ProfileSummary => {
    const found = house.profiles().find((p) => p.id === id)
    if (!found) throw new DbError('Its connection is not on the computer any more.')
    return found
  }
  const run = async (id: string, database: string, sql: string, most: number): Promise<ResultSet> => {
    if (!reads(sql, profile(id).engine)) throw new DbError('The phone only runs a single query that reads.')
    const workspace = await house.open(id).catch((e: Error) => { throw new DbError(`${profile(id).name} could not be opened. Open it on the computer first. ${e.message}`) })
    // A few at a time, each on a connection of its own.
    return house.cover(await workspace.readOnce(`phone-${turn++ % 3}`, database, sql, most, AbortSignal.timeout(60_000)))
  }
  const canRead = (q: SavedQuery, engine: Engine): boolean => { try { return reads(filledIn(q.sql, engine), engine) } catch { return false } }
  /** With NULL for every value, only to see what kind of statement it is. */
  const filledIn = (sql: string, engine: Engine): string => fillParams(sql, engine, Object.fromEntries(findParams(sql, engine).map((p) => [p.name, { kind: p.kind === 'number' ? 'number' : 'null', text: p.kind === 'number' ? '1' : '' }])))
  return {
    look: async () => {
      const all = new Map(house.profiles().map((p) => [p.id, p]))
      return {
        // Without the rows when personal data is hidden in the app.
        requests: house.requests().map((r) => (house.covers() ? { ...r, ...(r.affects ? { affects: { ...r.affects, sample: [], after: undefined } } : {}), parts: undefined } as unknown as ApprovalRequest : r)),
        dashboards: (await house.dashboards()).map(({ id, name, cards }) => ({ id, name, cards: cards.map((c) => ({ id: c.id, title: c.title, show: c.show, ...(c.alert ? { alert: c.alert } : {}), ...(c.chart ? { chart: c.chart } : {}) })) })),
        queries: (await house.queries()).flatMap((q) => {
          const p = q.connectionId ? all.get(q.connectionId) : undefined
          return p && canRead(q, p.engine) ? [{ id: q.id, name: q.name, sql: q.sql.slice(0, 4000), connection: p.name, environment: p.environment, params: findParams(q.sql, p.engine) }] : []
        }),
        servers: [...all.values()].filter((p) => !isFile(p.engine) && !isStateless(p.engine)).map(({ id, name, engine, environment }) => ({ id, name, engine, environment })),
      }
    },
    answer: async (id, allow) => {
      if (!house.requests().some((r) => r.id === id)) return false
      house.answer(id, allow === true)
      return true
    },
    card: async (dashboard, id) => {
      const board = (await house.dashboards()).find((d) => d.id === dashboard)
      const card = board?.cards.find((c) => c.id === id)
      if (!board || !card) throw new DbError('This card is gone.')
      const ready = filled(card, profile(card.connectionId).engine, board.filters ?? {})
      if (!('sql' in ready)) throw new DbError(`Fill in the filters of this dashboard on the computer. ${ready.problem}`)
      return run(card.connectionId, card.database, ready.sql, card.show === 'table' ? PHONE_ROWS : CARD_ROWS)
    },
    query: async (id, values) => {
      const q = (await house.queries()).find((x) => x.id === id)
      if (!q) throw new DbError('This query is gone.')
      const { engine } = profile(q.connectionId)
      const names = findParams(q.sql, engine)
      // Text and numbers only. SQL as a value could turn it into another query.
      const given = Object.fromEntries(names.map((p) => {
        const v = Object.hasOwn(values ?? {}, p.name) ? values[p.name] : undefined
        return [p.name, { kind: v?.kind === 'number' || v?.kind === 'null' ? v.kind : 'text' as const, text: String(v?.text ?? '') }]
      }))
      return run(q.connectionId!, q.database, names.length ? fillParams(q.sql, engine, given) : q.sql, PHONE_ROWS)
    },
    health: async (id) => (await house.open(profile(id).id)).whySlow('phone-health', profile(id).database),
  }
}
