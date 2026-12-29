/** Makes up rows that fit a table, for trying things out. Nothing here comes from real people. */
import type { Engine, TableColumn, TableDetail } from './types'

export const MAKERS = {
  auto: 'Left to the server', empty: 'Empty', link: 'A row it links to', choice: 'One of a list',
  name: 'Full name', first: 'First name', last: 'Last name', email: 'Email', phone: 'Phone', address: 'Street address', city: 'City', country: 'Country', code: 'Code',
  company: 'Company', product: 'Product', url: 'Web address', words: 'A few words', sentence: 'Sentence', paragraph: 'Paragraph',
  count: 'Numbered on', integer: 'Whole number', decimal: 'Number', boolean: 'Yes or no', date: 'Date', datetime: 'Date and time', time: 'Time', uuid: 'UUID', json: 'JSON', bytes: 'Bytes',
} as const
export type Maker = keyof typeof MAKERS
export interface ColumnPlan {
  column: string
  maker: Maker
  /** Numbers, or days as 2024-01-31. */
  min: string
  max: string
  choices: string[]
  /** How many of 100 values are left empty. */
  empty: number
}
/** What the database knows that its columns do not say. */
export interface TestDataContext {
  detail: TableDetail
  enums: Record<string, string[]>
  /** Per foreign key, some of the values that it can point at. */
  links: string[][][]
  /** Per unique index, the values that are taken. The columns are in the order of the index. */
  taken: { columns: string[]; rows: (string | null)[][] }[]
  /** The highest number of each whole-number column that must be unique. */
  highest: Record<string, string>
  /** MariaDB keeps JSON as text that it checks. */
  json: string[]
  /** MongoDB: how many items the lists hold, by their path. */
  lengths?: Record<string, [number, number]>
}
export const MAX_TEST_ROWS = 1_000_000

export const FIRST = 'Aarav Aisha Alex Amara Ana Anil Astrid Ben Bianca Carlos Chen Chloe Dana Diego Elena Emeka Emma Farah Finn Grace Hana Hugo Ines Ivan Jae Jonas Kavya Kofi Lars Leila Lin Lucas Maya Mei Mila Nadia Nikhil Noor Olga Omar Paolo Priya Ravi Rosa Sam Sara Tariq Tomas Uma Yuki Zara Zoe'.split(' ')
export const LAST = 'Abebe Ahmed Andersson Bauer Bianchi Brown Castro Chen Cohen Costa Diaz Dubois Eriksen Fischer Garcia Gupta Haddad Hansen Ito Iyer Jensen Kaur Khan Kim Kowalski Kumar Lee Lopez Martin Mehta Meyer Moreau Mwangi Nair Nguyen Novak Okafor Olsen Park Patel Rao Rossi Santos Sato Schmidt Silva Singh Smith Suzuki Tan Wang Weber Yilmaz'.split(' ')
const PLACES: [string, string][] = [['Accra', 'Ghana'], ['Amsterdam', 'Netherlands'], ['Bengaluru', 'India'], ['Berlin', 'Germany'], ['Bogotá', 'Colombia'], ['Cairo', 'Egypt'], ['Dublin', 'Ireland'], ['Hanoi', 'Vietnam'], ['Istanbul', 'Turkey'], ['Jakarta', 'Indonesia'], ['Kyoto', 'Japan'], ['Lagos', 'Nigeria'], ['Lima', 'Peru'], ['Lisbon', 'Portugal'], ['Mumbai', 'India'], ['Nairobi', 'Kenya'], ['Oslo', 'Norway'], ['Porto', 'Portugal'], ['Pune', 'India'], ['Quito', 'Ecuador'], ['Seoul', 'South Korea'], ['Toronto', 'Canada'], ['Valencia', 'Spain'], ['Warsaw', 'Poland']]
export const STREETS = 'Cedar Church Garden Harbour Hill Lake Maple Market Mill Oak Park River Station Sunset Temple Willow'.split(' ')
const WORDS = 'amber anchor basil breeze bridge bright canvas cedar cloud coral crisp dawn delta ember fern field forest gentle golden harbor hazel island jade kettle lantern lemon linen maple meadow mellow misty morning ocean olive orchid paper pebble pepper pine plum quiet rain river saffron silver slate smooth spring stone sunny tidal velvet violet walnut warm willow winter woven'.split(' ')
const THINGS = 'Backpack Blanket Bottle Bowl Brush Candle Chair Clock Cushion Desk Headphones Jacket Kettle Lamp Mirror Mug Notebook Pen Scarf Shelf Soap Speaker Table Towel Umbrella Vase Wallet'.split(' ')
const ENDINGS = ['Labs', 'Trading', 'Foods', 'Studio', 'Works', 'Partners', 'Supplies', 'Systems']

type Random = () => number
export function random(seed: number): Random {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const isWhole = (type: string): boolean => /^(?:tiny|small|medium|big)?int|^integer|^year|^number\(\d+\)$/i.test(type)
/** What fits in a column of whole numbers. */
function wholeRange(type: string, engine: Engine): [bigint, bigint] {
  const t = type.toLowerCase()
  if (t.startsWith('year')) return [1990n, 2030n]
  const digits = /^number\((\d+)\)/.exec(t)?.[1]
  if (digits) return [-(10n ** BigInt(digits)) + 1n, 10n ** BigInt(digits) - 1n]
  const bits = t.startsWith('tinyint') ? 8n : t.startsWith('smallint') ? 16n : t.startsWith('mediumint') ? 24n : t.startsWith('bigint') || engine === 'sqlite' ? 63n : 32n
  if (bits === 63n) return [-(2n ** 63n), 2n ** 63n - 1n]
  // SQL Server has no negative tinyint.
  if (t.includes('unsigned') || (engine === 'mssql' && bits === 8n)) return [0n, 2n ** bits - 1n]
  return [-(2n ** (bits - 1n)), 2n ** (bits - 1n) - 1n]
}
export const textLimit = (type: string): number => {
  const n = /char(?:acter|2)?(?: varying)?\((\d+)(?: char)?\)|(?:binary|raw)\((\d+)\)/i.exec(type)
  // The size of a type that someone named is not known here.
  return n ? Number(n[1] ?? n[2]) : type.startsWith('[') ? 10 : /^"?char(?:acter)?"?$/i.test(type) ? 1 : /^tinytext/i.test(type) ? 60 : 4000
}
export const listed = (type: string): string[] => {
  const inside = /^(?:enum|set)\((.*)\)/is.exec(type)?.[1]
  return inside ? [...inside.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replaceAll("''", "'")) : []
}

const BY_NAME: [RegExp, Maker][] = [
  [/e_?mail/, 'email'], [/first_?name|given_?name|fname/, 'first'], [/last_?name|surname|family_?name|lname/, 'last'], [/phone|mobile|^tel|fax/, 'phone'], [/company|organi[sz]ation|vendor|supplier|brand/, 'company'],
  [/country/, 'country'], [/city|town/, 'city'], [/address|street/, 'address'], [/url|website|link|image|avatar/, 'url'], [/product|item|sku_?name/, 'product'],
  [/(?:customer|user|full|contact|person|employee|author|owner|display).*name|^name$|^(?:customer|author|employee|contact)$/, 'name'], [/uuid|guid/, 'uuid'], [/code|sku|slug|token|^ref|reference|number|zip|postal|pin/, 'code'],
  [/title|subject|label|name/, 'words'], [/description|body|content|notes?$|comment|message|bio/, 'paragraph'],
]

/** A maker that suits the name and type of each column. */
export function guessPlan(context: TestDataContext, engine: Engine): ColumnPlan[] {
  const { detail, enums } = context
  const today = new Date()
  const day = (yearsAgo: number): string => `${today.getUTCFullYear() - yearsAgo}${today.toISOString().slice(4, 10)}`.replace('-02-29', '-02-28')
  return detail.columns.filter((c) => !c.generated).map((c): ColumnPlan => {
    // A field inside another one is named by its last part.
    const name = (engine === 'mongodb' ? c.name.split('.').at(-1)!.replaceAll('[]', '') : c.name).replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
    const single = context.taken.some((t) => t.columns.length === 1 && t.columns[0] === c.name)
    // SQL Server takes only one empty value where values must be unique.
    const mayMiss = c.nullable && !(single && engine === 'mssql')
    const plan = (maker: Maker, rest: Partial<ColumnPlan> = {}): ColumnPlan => ({ column: c.name, maker, min: '', max: '', choices: [], empty: mayMiss && maker !== 'auto' && maker !== 'empty' ? 10 : 0, ...rest })
    if (c.autoIncrement) return plan('auto')
    const key = detail.foreignKeys.findIndex((k) => k.columns.includes(c.name))
    if (key >= 0) return context.links[key]?.length ? plan('link') : c.nullable ? plan('empty') : plan('link')
    const choices = enums[c.name] ?? listed(c.type)
    if (choices.length) return plan('choice', { choices })
    const whole = isWhole(c.type)
    if (c.kind === 'boolean' || /^(?:tinyint\(1\)|bit(?:\(1\))?|bool)/i.test(c.type)) return plan('boolean')
    if (whole) {
      if (single && !c.type.startsWith('year')) return plan('count')
      const [low, high] = wholeRange(c.type, engine)
      const [min, max] = c.type.startsWith('year') ? [2000n, 2026n] : /age$/.test(name) ? [18n, 90n] : /percent|rating|score/.test(name) ? [0n, 100n] : /qty|quantity|stock|count/.test(name) ? [1n, 50n] : [1n, 1000n]
      return plan('integer', { min: String(min < low ? low : min), max: String(max > high ? high : max) })
    }
    if (c.kind === 'number' || /^money|^smallmoney/.test(c.type)) {
      const size = /\((\d+)(?:,\s*(\d+))?\)/.exec(c.type)
      const top = size ? 10 ** Math.min(3, Number(size[1]) - Number(size[2] ?? 0)) : 1000
      const place = /^lat|^coordinates$/.test(name) ? 90 : /^(?:lon|lng)/.test(name) ? 180 : 0
      return place && top >= place ? plan('decimal', { min: String(-place), max: String(place) }) : plan('decimal', { min: '0', max: String(top <= 1 ? 0 : top - 1) })
    }
    if (c.kind === 'temporal') {
      if (/^time(?!stamp)/i.test(c.type)) return plan('time')
      const born = /birth|dob/.test(name)
      return plan(/^date$/i.test(c.type) ? 'date' : 'datetime', born ? { min: day(70), max: day(18) } : { min: day(2), max: day(0) })
    }
    if (c.kind === 'json' || context.json.includes(c.name)) return plan('json')
    if (c.kind === 'binary' && !/geography|geometry|hierarchyid/.test(c.type)) return plan('bytes')
    if (/^(?:uuid|uniqueidentifier)$/.test(c.type)) return plan('uuid')
    if (c.kind !== 'text' || /^xml$/.test(c.type)) return plan(c.nullable ? 'empty' : 'auto')
    if (engine === 'sqlite' && /(?:_at|_on|date|time)$/.test(name)) return plan('datetime', { min: day(2), max: day(0) })
    const limit = textLimit(c.type)
    const found = BY_NAME.find(([pattern]) => pattern.test(name))?.[1]
    if (found === 'uuid' && limit >= 36) return plan('uuid')
    if (limit < 8 || (single && !found && !detail.rowKey.includes(c.name) && limit < 20)) return plan('code')
    if (detail.rowKey.length === 1 && detail.rowKey[0] === c.name) return plan(limit === 36 ? 'uuid' : 'code')
    return plan(found && found !== 'uuid' ? (found === 'paragraph' && limit < 200 ? 'sentence' : found) : limit > 255 ? 'sentence' : 'words')
  })
}

/** Gives a row at a time. Throws when no more rows fit, for example because a value must be unique. */
export function rowMaker(context: TestDataContext, plan: ColumnPlan[], engine: Engine, next: Random): { columns: string[]; row: () => (string | null)[] } {
  const { detail } = context
  const column = (name: string): TableColumn => {
    const found = detail.columns.find((c) => c.name === name)
    if (!found) throw new Error(`Column ${name} is not in ${detail.name}.`)
    return found
  }
  const used = plan.filter((p) => p.maker !== 'auto')
  const columns = used.map((p) => p.column)
  if (!columns.length) throw new Error('Choose what to fill in at least one column.')
  for (const p of plan) {
    const c = column(p.column)
    if (p.maker === 'auto' && !c.nullable && c.default === null && !c.autoIncrement) throw new Error(`${p.column} needs a value, so choose what to fill in.`)
    if (p.maker === 'empty' && !c.nullable) throw new Error(`${p.column} cannot be empty.`)
    if (p.maker === 'choice' && !p.choices.length) throw new Error(`Enter the list for ${p.column}.`)
  }
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!
  const digits = (n: number): string => Array.from({ length: n }, () => Math.floor(next() * 10)).join('')
  const hex = (n: number): string => Array.from({ length: n }, () => Math.floor(next() * 16).toString(16)).join('')
  const between = (min: bigint, max: bigint): bigint => {
    const span = max - min + 1n
    return min + ((BigInt(Math.floor(next() * 2 ** 32)) << 32n) + BigInt(Math.floor(next() * 2 ** 32))) % span
  }
  const wholeOf = (p: ColumnPlan, side: 'min' | 'max', fallback: bigint): bigint => {
    const text = p[side].trim()
    if (!text) return fallback
    if (!/^-?\d+$/.test(text)) throw new Error(`"${text}" is not a whole number, for ${p.column}.`)
    return BigInt(text)
  }
  const ordered = <T>(p: ColumnPlan, min: T, max: T): [T, T] => {
    if (min > max) throw new Error(`The lowest value of ${p.column} is above the highest.`)
    return [min, max]
  }
  const moment = (p: ColumnPlan): (() => string) => {
    const at = (text: string, fallback: number): number => {
      if (!text.trim()) return fallback
      const value = /^\d{4}-\d\d-\d\d$/.test(text.trim()) ? Date.parse(`${text.trim()}T00:00:00Z`) : Number.NaN
      if (Number.isNaN(value) || new Date(value).toISOString().slice(0, 10) !== text.trim()) throw new Error(`"${text}" is not a day such as 2024-01-31, for ${p.column}.`)
      return value
    }
    const [min, max] = ordered(p, at(p.min, Date.UTC(2020, 0, 1)), at(p.max, Date.UTC(2026, 0, 1)))
    return () => new Date(min + Math.floor(next() * (max - min + 86_400_000) / 1000) * 1000).toISOString().slice(0, 19).replace('T', ' ')
  }

  /** The place that the row is in, so that a city goes with its country. */
  let place = PLACES[0]!
  let first = ''
  let last = ''
  const PROSE: Partial<Record<Maker, () => string>> = {
    name: () => `${first} ${last}`, first: () => first, last: () => last,
    email: () => `${first}.${last}${digits(2)}@example.com`.toLowerCase(), phone: () => `+1 ${200 + Math.floor(next() * 700)} 555 01${digits(2)}`,
    address: () => `${1 + Math.floor(next() * 240)} ${pick(STREETS)} ${pick(['Street', 'Road', 'Lane', 'Avenue'])}`, city: () => place[0], country: () => place[1],
    company: () => `${cap(pick(WORDS))} ${pick(ENDINGS)}`, product: () => `${cap(pick(WORDS))} ${pick(THINGS)}`, url: () => `https://example.com/${pick(WORDS)}/${pick(WORDS)}-${digits(4)}`,
    words: () => cap(some(2 + Math.floor(next() * 2))), sentence, paragraph: () => Array.from({ length: 2 + Math.floor(next() * 3) }, sentence).join(' '),
  }
  function cap(text: string): string { return text[0]!.toUpperCase() + text.slice(1) }
  function some(n: number): string { return Array.from({ length: n }, () => pick(WORDS)).join(' ') }
  function sentence(): string { return `${cap(some(5 + Math.floor(next() * 7)))}.` }

  /** `tries` counts how often a value was taken already. Text then gets a number, because lists of names run out. */
  const makers = used.map((p): ((tries: number) => string | null) => {
    const c = column(p.column)
    const limit = textLimit(c.type)
    const prose = PROSE[p.maker]
    if (prose) {
      return (tries) => {
        const text = prose()
        const more = tries ? digits(Math.min(9, 2 + tries, limit)) : ''
        const at = p.maker === 'email' ? text.indexOf('@') : text.length
        // Whatever is too long loses the end of its first part, so that an email address stays one.
        const room = Math.max(0, limit - more.length - (text.length - at))
        return `${text.slice(0, Math.min(at, room)).trimEnd()}${more}${text.slice(at)}`.slice(0, limit)
      }
    }
    switch (p.maker) {
      case 'empty': return () => null
      case 'choice': return () => pick(p.choices)
      case 'code': return () => Array.from({ length: Math.min(limit, 10) }, () => pick([...'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'])).join('')
      case 'count': {
        let at = BigInt(context.highest[p.column] ?? '0')
        const [, high] = wholeRange(c.type, engine)
        return () => { if (++at > high) throw new Error(`${p.column} has no higher numbers left.`); return String(at) }
      }
      case 'integer': {
        const [min, max] = ordered(p, wholeOf(p, 'min', 1n), wholeOf(p, 'max', 1000n))
        return () => String(between(min, max))
      }
      case 'decimal': {
        const [low, high] = [p.min, p.max].map((v, i) => { const n = Number(v.trim() || [0, 1000][i]); if (!Number.isFinite(n)) throw new Error(`"${v}" is not a number, for ${p.column}.`); return n }) as [number, number]
        const [min, max] = ordered(p, low, high)
        const scale = Math.min(6, Number(/\(\d+,\s*(\d+)\)/.exec(c.type)?.[1] ?? (/^(?:decimal|numeric)\(\d+\)/i.test(c.type) ? 0 : 2)))
        return () => (min + next() * (max - min)).toFixed(scale)
      }
      case 'boolean': return () => (next() < 0.5 ? (c.kind === 'boolean' && engine === 'postgres' ? 'true' : '1') : c.kind === 'boolean' && engine === 'postgres' ? 'false' : '0')
      case 'date': { const at = moment(p); return () => at().slice(0, 10) }
      case 'datetime': return moment(p)
      case 'time': return () => `${String(Math.floor(next() * 24)).padStart(2, '0')}:${String(Math.floor(next() * 60)).padStart(2, '0')}:00`
      case 'uuid': return () => `${hex(8)}-${hex(4)}-4${hex(3)}-${pick([...'89ab'])}${hex(3)}-${hex(12)}`
      case 'json': return () => JSON.stringify({ [pick(WORDS)]: pick(WORDS), [pick(WORDS)]: Math.floor(next() * 100) })
      case 'bytes': return () => `${engine === 'postgres' ? '\\x' : '0x'}${hex(2 * Math.min(limit, 16))}`
      case 'link': {
        const key = detail.foreignKeys.findIndex((k) => k.columns.includes(p.column))
        if (key < 0) throw new Error(`${p.column} does not link to another table.`)
        const { refTable } = detail.foreignKeys[key]!
        if (!context.links[key]?.length) throw new Error(refTable === detail.name ? `${p.column} links to a row of this table, which has none yet. Leave it empty.` : `${p.column} links to ${refTable}, which has no rows. Fill that table first.`)
        return () => null // Filled in below, because all columns of a key come from one row.
      }
      default: throw new Error(`${p.column} has nothing to fill in.`)
    }
  })

  const linked = detail.foreignKeys.flatMap((k, i) => {
    const places = k.columns.map((name) => used.findIndex((p) => p.column === name && p.maker === 'link'))
    return places.some((at) => at >= 0) ? [{ places, rows: context.links[i]! }] : []
  })
  // Servers often take `A` and `a` for the same value, so they count as the same here.
  const same = (values: (string | null)[]): string | null => (values.includes(null) && engine !== 'mssql' ? null : JSON.stringify(values.map((v) => v && v.trimEnd().toLowerCase())))
  const unique = context.taken.flatMap((t) => {
    const places = t.columns.map((name) => columns.indexOf(name))
    if (places.some((at) => at < 0)) return []
    return [{ names: t.columns, places, seen: new Set(t.rows.map(same)) }]
  })

  return {
    columns,
    row: () => {
      let clash = unique[0]
      for (let tries = 0; tries < 60; tries++) {
        place = pick(PLACES)
        first = pick(FIRST)
        last = pick(LAST)
        const row = makers.map((make, i) => { const value = make(tries); return used[i]!.empty > next() * 100 && column(used[i]!.column).nullable ? null : value })
        for (const l of linked) {
          const from = pick(l.rows)
          const none = l.places.some((at) => at >= 0 && used[at]!.empty > 0 && column(used[at]!.column).nullable && used[at]!.empty > next() * 100)
          l.places.forEach((at, i) => { if (at >= 0) row[at] = none && column(used[at]!.column).nullable ? null : from[i]! })
        }
        const keys = unique.map((u) => same(u.places.map((at) => row[at]!)))
        clash = unique.find((u, i) => keys[i] !== null && u.seen.has(keys[i]!))
        if (clash) continue
        unique.forEach((u, i) => { if (keys[i] !== null) u.seen.add(keys[i]!) })
        return row
      }
      throw new Error(`${clash!.names.join(' and ')} must be unique, and there are not enough different values for that many rows.`)
    },
  }
}
