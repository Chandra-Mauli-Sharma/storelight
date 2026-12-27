import { hidesAnything, readNames } from './privacy'
import type { AiRule, Hidden } from './types'

/** The rule for every tool that has none of its own. */
export const EVERY_OTHER = '*'
export const MOST_ROWS = 1_000_000
export const nameOfTool = (tool: string): string => (tool === EVERY_OTHER ? 'Every other tool' : tool)
export const newRule = (tool: string): AiRule => ({ tool, hidden: { tables: [], columns: [] } })

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const plain = (tool: string): string => tool.trim().toLowerCase()

export function ruleFor(rules: AiRule[] | undefined, tool: string | undefined): AiRule | undefined {
  if (!rules || tool === undefined) return undefined
  return rules.find((r) => r.tool !== EVERY_OTHER && plain(r.tool) === plain(tool)) ?? rules.find((r) => r.tool === EVERY_OTHER)
}

/** Whether the tool may work now. Hours can go past midnight, such as from 22:00 until 06:00. */
export function inHours({ from, until }: Pick<AiRule, 'from' | 'until'>, now: Date): boolean {
  if (!from && !until) return true
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const [a, b] = [from ?? '00:00', until ?? '24:00']
  return a < b ? time >= a && time < b : time >= a || time < b
}
export const hoursText = ({ from, until }: Pick<AiRule, 'from' | 'until'>): string => (from && until ? `from ${from} until ${until}` : from ? `from ${from}` : until ? `until ${until}` : '')

export function joinHidden(a: Hidden, b: Hidden | undefined): Hidden {
  if (!b || (!hidesAnything(b) && !b.cover)) return a
  return { tables: readNames([...a.tables, ...b.tables].join('\n')), columns: readNames([...a.columns, ...b.columns].join('\n')), ...(a.cover || b.cover ? { cover: true } : {}) }
}

/** What a rule says, in one line. */
export function ruleText(rule: AiRule, names: (id: string) => string | undefined): string {
  if (rule.blocked) return 'May not use Storelight'
  const { tables, columns, cover } = rule.hidden
  const count = (n: number): string => `${n.toLocaleString('en-US')} ${n === 1 ? 'row' : 'rows'}`
  const all = [
    rule.connections ? `sees only ${rule.connections.map(names).filter(Boolean).join(', ') || 'connections that are gone'}` : '',
    rule.readOnly ? 'only reads' : rule.changes !== undefined ? `changes up to ${count(rule.changes)} at once` : '',
    rule.rows !== undefined ? `gets up to ${count(rule.rows)} at once` : '',
    tables.length + columns.length ? `never sees ${[...tables, ...columns].join(', ')}` : '', cover ? 'gets personal data covered' : '',
    hoursText(rule) && `works ${hoursText(rule)}`,
  ].filter(Boolean).join(', ')
  return all ? all.replace(/^./, (c) => c.toUpperCase()) : 'No limits of its own'
}

export function parseRules(raw: unknown): AiRule[] {
  const seen = new Set<string>()
  const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((n): n is string => typeof n === 'string') : [])
  const number = (value: unknown, low: number): number | undefined => (typeof value === 'number' && Number.isInteger(value) ? Math.min(MOST_ROWS, Math.max(low, value)) : undefined)
  return (Array.isArray(raw) ? raw as Partial<AiRule>[] : []).slice(0, 100).flatMap((r): AiRule[] => {
    const tool = typeof r?.tool === 'string' ? r.tool.trim().slice(0, 60) : ''
    if (!tool || seen.has(plain(tool))) return []
    seen.add(plain(tool))
    const [changes, rows] = [number(r.changes, 1), number(r.rows, 1)]
    const time = (value: unknown): value is string => typeof value === 'string' && TIME.test(value)
    return [{
      tool, hidden: { tables: readNames(names(r.hidden?.tables).join('\n')), columns: readNames(names(r.hidden?.columns).join('\n')), ...(r.hidden?.cover === true ? { cover: true } : {}) },
      ...(r.blocked === true ? { blocked: true } : {}), ...(r.readOnly === true ? { readOnly: true } : {}), ...(Array.isArray(r.connections) ? { connections: names(r.connections) } : {}),
      ...(changes !== undefined ? { changes } : {}), ...(rows !== undefined ? { rows } : {}), ...(time(r.from) ? { from: r.from } : {}), ...(time(r.until) ? { until: r.until } : {}),
    }]
  })
}
