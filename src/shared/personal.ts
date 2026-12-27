/**
 * Finds what is about a person in a result, covers it on the screen, and swaps it for made-up values in files and copies.
 *
 * It goes by the names of columns and by the look of their values. Free text that mentions someone is not found.
 */
import { FIRST, LAST, STREETS } from './testData'
import { isClipped, type Cell, type ColumnKind } from './types'

export const PERSONAL = {
  email: 'Email address', name: 'Name', first: 'First name', last: 'Last name', user: 'User name', phone: 'Phone number', address: 'Address', postal: 'Postal code',
  born: 'Date of birth', card: 'Card number', account: 'Bank account', id: 'Official number', ip: 'Network address', place: 'Location', secret: 'Secret', other: 'Marked by you',
} as const
export type PersonalKind = keyof typeof PERSONAL
/** What a person decided about columns, by their names in small letters. */
export interface PersonalNames { hide: string[]; show: string[] }
export const NO_NAMES: PersonalNames = { hide: [], show: [] }
interface Named { name: string; type?: string; kind?: ColumnKind }

const words = (name: string): string => name.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/[^\p{L}\p{N}]+/gu, '_').toLowerCase()
/** The name says something about the value and does not hold it. */
const ABOUT = /_(?:id|ids|count|type|kind|verified|verification|confirmed|valid|validated|status|state|sent|enabled|opt_?in|opt_?out|at|on|template|subject|format|length|provider|label|preference|source|version|expiry|expires|hash_algo)$|^(?:is|has|num|no_of|count)_/
const BY_NAME: [RegExp, PersonalKind][] = [
  [/(?:^|_)(?:password|passwd|pwd|passphrase|secret|api_?key|private_?key|access_?token|refresh_?token|auth_?token|session_?token|token|otp|cvv2?|cvc2?|cvn|security_answer)(?:_|$)/, 'secret'],
  [/(?:^|_)(?:ip|ipv4|ipv6|ip_?addr(?:ess)?|remote_addr|client_ip|mac_?addr(?:ess)?)$/, 'ip'],
  [/(?:^|_)e_?mails?(?:_|$)/, 'email'],
  [/(?:^|_)(?:phones?|mobile|cell_?phone|tel|telephone|fax|whatsapp|msisdn)(?:_?(?:no|number|num|\d+))?$/, 'phone'],
  [/(?:^|_)(?:card_?(?:no|num|number)|cc_?(?:no|num|number)|credit_?card(?:_?(?:no|num|number))?|debit_?card(?:_?(?:no|num|number))?)$/, 'card'],
  [/(?:^|_)(?:iban|bank_?account(?:_?(?:no|num|number))?|account_?(?:no|num|number)|acct_?(?:no|num|number)|routing_?(?:no|num|number)|sort_?code|swift|upi(?:_?id)?|vpa)$/, 'account'],
  [/(?:^|_)(?:ssn|nino|social_security(?:_?(?:no|num|number))?|aad?haa?r(?:_?(?:no|num|number))?|pan(?:_?(?:no|num|number|card))?|passport(?:_?(?:no|num|number))?|national_?id(?:_?(?:no|num|number))?|identity_?(?:no|number)|tax_?(?:id|no|number)|voter_?id|driv(?:er|ers|ing)_?licen[cs]e(?:_?(?:no|num|number))?|licen[cs]e_?plate|medical_record(?:_?(?:no|num|number))?|mrn|cpf|curp|dni)$/, 'id'],
  [/(?:^|_)(?:dob|date_?of_?birth|birth_?(?:date|day)|born(?:_on)?)$/, 'born'],
  [/(?:^|_)(?:first_?name|given_?name|fname|forename|middle_?name)$/, 'first'],
  [/(?:^|_)(?:last_?name|surname|family_?name|lname|maiden_?name)$/, 'last'],
  [/(?:^|_)(?:user_?name|user_?login|screen_?name|nick_?name|handle)$|^login$/, 'user'],
  [/(?:^|_)(?:zip(?:_?code)?|post(?:al)?_?code|pin_?code)$/, 'postal'],
  [/(?:^|_)(?:lat|latitude|lng|lon|longitude|geo_?location|gps)$/, 'place'],
  [/(?:^|_)(?:(?:street|home|billing|shipping|delivery|postal|mailing|ship|bill)_?(?:to_?)?addr(?:ess)?(?:es)?|address(?:es)?(?:_?(?:line)?_?\d)?|street(?:_?(?:line)?_?\d)?|addr_?(?:line)?_?\d?|house_?(?:no|number))$/, 'address'],
  [/(?:^|_)(?:full|customer|client|contact|person|employee|patient|student|teacher|doctor|driver|passenger|guest|member|author|owner|holder|cardholder|card_holder|account_holder|beneficiary|recipient|sender|receiver|buyer|seller|billing|shipping|legal|real|father|mother|spouse|guardian|emergency_contact|manager|lead|candidate|applicant)_?names?$/, 'name'],
  [/^(?:surname_and_name|name_and_surname)$/, 'name'],
]
const PEOPLE = /(?:^|_)(?:people|persons?|customers?|clients?|users?|contacts?|employees?|patients?|students?|teachers?|doctors?|drivers?|passengers?|guests?|members?|authors?|staff|leads?|candidates?|applicants?|subscribers?|actors?|directors?)$/
const MAY_BE_NUMBER: ReadonlySet<PersonalKind> = new Set(['phone', 'card', 'account', 'id', 'postal', 'place', 'secret'])

function kindByName({ name, kind }: Named): PersonalKind | null {
  const plain = words(name)
  if (kind === 'boolean') return null
  const found = BY_NAME.find(([pattern]) => pattern.test(plain))?.[1]
  if (!found) return null
  // A national or tax id ends in "id" and still is one.
  if (found !== 'id' && found !== 'account' && found !== 'born' && ABOUT.test(plain)) return null
  if (kind === 'temporal') return found === 'born' ? found : null
  if (kind === 'number') return MAY_BE_NUMBER.has(found) ? found : null
  return found
}

const EMAIL = /^[^\s@<>"',;:()[\]{}]+@[^\s@<>"',;:()[\]{}]+\.[\p{L}\d-]{2,}$/u
const IBAN = /^[A-Z]{2}\d{2} ?(?:[A-Z\d]{4} ?){2,7}[A-Z\d]{1,4}$/
const PHONE = /^\+\d[\d ().-]{6,18}\d$/
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/
function isCard(text: string): boolean {
  const digits = text.replace(/[ -]/g, '')
  if (!/^[3-6]\d{12,18}$/.test(digits)) return false
  let sum = 0
  for (let i = 0; i < digits.length; i++) { const d = Number(digits[digits.length - 1 - i]); sum += i % 2 ? (d > 4 ? d * 2 - 9 : d * 2) : d }
  return sum % 10 === 0
}
const LOOKS: [PersonalKind, (text: string) => boolean][] = [['email', (t) => EMAIL.test(t)], ['account', (t) => IBAN.test(t)], ['phone', (t) => PHONE.test(t)], ['card', isCard], ['ip', (t) => IPV4.test(t)]]
/** Most values of a column have to look the same before it is taken for more than chance. */
function kindByLook(values: string[]): PersonalKind | null {
  if (!values.length) return null
  for (const [kind, test] of LOOKS) {
    const hits = values.filter(test).length
    if (hits / values.length >= 0.8 && (kind !== 'card' || hits >= 4)) return kind
  }
  return null
}

const textOf = (cell: Cell | undefined): string | null => (cell === null || cell === undefined ? null : isClipped(cell) ? cell.preview : cell)
const LOOKED_AT = 100

/** What each column holds about people, or null. The table helps with a column that is only called "name". */
export function personalColumns(columns: readonly Named[], rows: readonly (readonly (Cell | undefined)[])[], names: PersonalNames = NO_NAMES, table = ''): (PersonalKind | null)[] {
  const [hide, show] = [new Set(names.hide), new Set(names.show)]
  const found = columns.map((column, c): PersonalKind | null => {
    const plain = column.name.toLowerCase()
    if (show.has(plain)) return null
    const named = kindByName(column)
    if (named) return named
    if (hide.has(plain)) return 'other'
    if (column.kind === 'boolean' || column.kind === 'temporal' || column.kind === 'binary' || column.kind === 'json') return null
    const values: string[] = []
    for (let r = 0; r < rows.length && values.length < LOOKED_AT; r++) { const text = textOf(rows[r]![c]); if (text) values.push(text) }
    const looks = kindByLook(values)
    return looks === 'card' || column.kind !== 'number' ? looks : null
  })
  const people = PEOPLE.test(words(table)) || found.some((k) => k === 'email' || k === 'phone' || k === 'born' || k === 'first' || k === 'last')
  return people ? found.map((k, i) => k ?? (/^names?$/i.test(columns[i]!.name) && columns[i]!.kind !== 'number' && !show.has(columns[i]!.name.toLowerCase()) ? 'name' : null)) : found
}

const DOTS = '•••'
const digitsOf = (text: string): string => text.replace(/\D/g, '')
/** How a value looks while it is covered. The number of dots says nothing about its length. */
export function cover(text: string, kind: PersonalKind): string {
  if (!text) return text
  switch (kind) {
    case 'email': { const [user, host] = [text.slice(0, text.lastIndexOf('@')), text.slice(text.lastIndexOf('@') + 1)]; return user ? `${[...user][0]!}${DOTS}@${[...host][0] ?? ''}${DOTS}` : DOTS }
    case 'name': case 'first': case 'last': return text.trim().split(/\s+/).slice(0, 4).map((w) => `${[...w][0] ?? ''}${DOTS}`).join(' ')
    case 'card': return `•••• ${digitsOf(text).slice(-4)}`
    case 'phone': case 'account': case 'id': { const end = text.replace(/[^\p{L}\d]/gu, ''); return end.length > 5 ? `•••••• ${end.slice(-2)}` : '••••••' }
    case 'born': return /^\d{4}-\d\d-\d\d/.test(text) ? `${text.slice(0, 4)}-••-••` : '••••••'
    default: return '••••••'
  }
}

// Not in the types of TypeScript yet.
declare global { interface JSON { rawJSON: (text: string) => unknown; isRawJSON: (value: unknown) => boolean } }
/** Numbers with more digits than JavaScript keeps stay as they are written. */
const parseExact = (text: string): unknown => JSON.parse(text, ((_key: string, value: unknown, context: { source?: string }) => (typeof value === 'number' && context.source !== undefined && String(value) !== context.source ? JSON.rawJSON(context.source) : value)) as (key: string, value: unknown) => unknown)

/** Goes into JSON, where each field has a name of its own. Gives null when nothing in it is personal, or when it is no JSON. */
function insideJson(text: string, all: PersonalKind | null, names: PersonalNames, change: (text: string, kind: PersonalKind) => string, numbers = false): string | null {
  if (!/^\s*[[{]/.test(text)) return null
  let value: unknown
  try { value = parseExact(text) } catch { return null }
  const [hide, show] = [new Set(names.hide), new Set(names.show)]
  let changed = false
  const walk = (v: unknown, kind: PersonalKind | null): unknown => {
    if (JSON.isRawJSON(v)) return v
    if (Array.isArray(v)) return v.map((x) => walk(x, kind))
    if (v && typeof v === 'object') {
      const people = Object.keys(v).some((k) => { const f = kindByName({ name: k }); return f === 'email' || f === 'phone' || f === 'born' || f === 'first' || f === 'last' })
      return Object.fromEntries(Object.entries(v).map(([k, x]) => {
        const plain = k.toLowerCase()
        const own = show.has(plain) ? null : kindByName({ name: k }) ?? (hide.has(plain) ? 'other' : people && plain === 'name' ? 'name' : null)
        return [k, walk(x, kind ?? own)]
      }))
    }
    if (typeof v === 'string') { const k = kind ?? (EMAIL.test(v) ? 'email' : null); if (k && v) { changed = true; return change(v, k) } }
    else if (typeof v === 'number' && kind && (MAY_BE_NUMBER.has(kind) || kind === 'other')) { changed = true; const out = change(String(v), kind); return numbers ? Number(out) : out }
    return v
  }
  const out = walk(value, all)
  return changed ? JSON.stringify(out) : null
}

/** One value, covered when it has to be. An email address is covered in any column. */
export function coverCell(cell: Cell, kind: PersonalKind | null, names: PersonalNames = NO_NAMES, json = false): Cell {
  if (cell === null) return cell
  const text = isClipped(cell) ? cell.preview : cell
  if (kind) return insideJson(text, kind, names, cover) ?? cover(text, kind)
  if (text.includes('@') && EMAIL.test(text)) return cover(text, 'email')
  // The rest of a long document cannot be looked at, so none of it is shown when a part has to be covered.
  if (isClipped(cell)) return json || /^\s*[[{]/.test(text) ? '••••••' : cell
  return text.length > 1 ? insideJson(text, null, names, cover) ?? cell : cell
}

/** A keyed hash. It is not for secrets, only so that nobody without the key can tell which made-up value stands for whom. */
function mix(text: string, key: string, turn = 0): number {
  let [a, b] = [0xdeadbeef ^ turn, 0x41c6ce57 ^ turn]
  for (const part of [key, '\0', text, '\0', key]) for (let i = 0; i < part.length; i++) { const c = part.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677) }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return 4294967296 * (2097151 & b) + (a >>> 0)
}

const [LOWER, UPPER, DIGITS, HEX] = ['abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789', '0123456789abcdef']
const UUID = /^\{?[\da-f]{8}-?(?:[\da-f]{4}-?){3}[\da-f]{12}\}?$/
/**
 * Swaps each letter for a letter and each digit for a digit. Two values never become the same one, so what was unique stays unique,
 * and the same value always becomes the same one, so tables still fit together.
 */
function sameShape(text: string, key: string, number = false): string {
  const chars = [...text]
  // A first digit that turned into 0 would be lost in a column of numbers.
  let first = number
  const hex = UUID.test(text)
  const sets = chars.map((c) => { const set = hex ? (HEX.includes(c) ? HEX : null) : LOWER.includes(c) ? LOWER : UPPER.includes(c) ? UPPER : DIGITS.includes(c) ? DIGITS : null; if (set && first) { first = false; return null } return set })
  const at = sets.flatMap((s, i) => (s ? [i] : []))
  if (!at.length) return text
  const shape = sets.map((s, i) => (s === LOWER ? 'a' : s === UPPER ? 'A' : s === DIGITS || s === HEX ? '0' : chars[i]!)).join('')
  if (at.length === 1) {
    const set = sets[at[0]!]!
    chars[at[0]!] = set[(set.indexOf(chars[at[0]!]!) + (mix(shape, key) % set.length)) % set.length]!
    return chars.join('')
  }
  // Each half is moved along by an amount that the other half decides, which can always be undone.
  const half = at.length >> 1
  const halves = [at.slice(0, half), at.slice(half)]
  for (let turn = 0; turn < 6; turn++) {
    const [moved, other] = [halves[turn % 2]!, halves[1 - (turn % 2)]!]
    const told = `${shape}\0${other.map((i) => chars[i]!).join('')}`
    let [amount, left] = [0, 0]
    for (const [n, i] of moved.entries()) {
      if (left < 1000) { amount = mix(told, key, turn * 1000 + n); left = Number.MAX_SAFE_INTEGER }
      const set = sets[i]!
      chars[i] = set[(set.indexOf(chars[i]!) + (amount % set.length)) % set.length]!
      amount = Math.floor(amount / set.length); left = Math.floor(left / set.length)
    }
  }
  return chars.join('')
}

export interface StandInRules { number?: boolean; /** Two different values must stay different. */ unique?: boolean; /** The longest text that fits. */ most?: number }
/** A made-up value that fits where the real one was. */
export function standIn(text: string, kind: PersonalKind, key: string, { number = false, unique = false, most = Infinity }: StandInRules = {}): string {
  if (!text) return text
  const pick = (list: readonly string[], about: string): string => list[mix(text.trim().toLowerCase(), key + about) % list.length]!
  const fits = (made: string): string => (made.length <= most ? made : sameShape(text, key, number))
  switch (kind) {
    case 'first': return unique ? sameShape(text, key) : fits(pick(FIRST, 'first'))
    case 'last': return unique ? sameShape(text, key) : fits(pick(LAST, 'last'))
    case 'name': return unique ? sameShape(text, key) : fits(/\s/.test(text.trim()) ? `${pick(FIRST, 'first')} ${pick(LAST, 'last')}` : pick(FIRST, 'first'))
    case 'address': return unique ? sameShape(text, key) : fits(`${1 + (mix(text, `${key}n`) % 180)} ${pick(STREETS, 'street')} Street`)
    case 'email': {
      // People write the same address in large and small letters.
      const at = text.lastIndexOf('@')
      const user = sameShape(text.slice(0, at).toLowerCase(), key)
      if (at < 1) return sameShape(text, key)
      // The hosts are left out, so two people of the same name at two hosts are told apart by a number.
      const made = `${user}.${(mix(text.slice(at).toLowerCase(), key) % 36 ** 6).toString(36)}@example.com`
      return made.length <= most ? made : `${sameShape(text.slice(0, at).toLowerCase(), key)}@${sameShape(text.slice(at + 1).toLowerCase(), key)}`
    }
    case 'born': {
      const date = /^(\d{4})-\d\d-\d\d/.exec(text)
      if (!date) return sameShape(text, key)
      const n = mix(text.slice(0, 10), key)
      return `${date[1]}-${String(1 + (n % 12)).padStart(2, '0')}-${String(1 + (Math.floor(n / 12) % 28)).padStart(2, '0')}${text.slice(10)}`
    }
    case 'ip': return IPV4.test(text) ? `10.${[8, 16, 24].map((b) => Math.floor(mix(text, key) / 2 ** b) % 256).join('.')}` : /^[\da-f:]+$/i.test(text) ? `2001:db8::${(mix(text, key) % 65536).toString(16)}:${(mix(text, key, 1) % 65536).toString(16)}` : sameShape(text, key)
    // Near enough for a map of a country, and not for finding a door.
    case 'place': return /^-?\d+\.\d+$/.test(text) ? String(Math.round(Number(text) * 10) / 10) : sameShape(text, key, number)
    default:
      // Any column can be marked by hand, also one that takes only certain words.
      if (kind === 'other' && /^(?:true|false|t|f|yes|no)$/i.test(text)) return text
      return /^\d{4}-\d\d-\d\d/.test(text) ? standIn(text, 'born', key) : sameShape(text, key, number)
  }
}
/** One value of a row for a file or a copy. */
export function standInCell(cell: Cell, kind: PersonalKind | null, key: string, names: PersonalNames = NO_NAMES, rules: StandInRules = {}): Cell {
  if (cell === null) return cell
  // What is this long is read in full before it is written.
  if (isClipped(cell)) return kind || /^\s*[[{]/.test(cell.preview) ? '' : cell
  const swap = (text: string, k: PersonalKind): string => standIn(text, k, key, rules)
  if (kind) return insideJson(cell, kind, names, swap, true) ?? swap(cell, kind)
  if (cell.includes('@') && EMAIL.test(cell)) return swap(cell, 'email')
  return cell.length > 1 ? insideJson(cell, null, names, swap, true) ?? cell : cell
}

/** Swaps the rows of a stream. The columns are judged by the first rows that come, and later ones can add to that. */
export function standInRows(columns: readonly Named[], key: string, names: PersonalNames, table = '', rulesOf: (column: number) => StandInRules = (c) => ({ number: columns[c]!.kind === 'number' })): (rows: Cell[][]) => Cell[][] {
  const kinds: (PersonalKind | null)[] = columns.map(() => null)
  const rules = columns.map((_, c) => rulesOf(c))
  return (rows) => {
    personalColumns(columns, rows, names, table).forEach((k, c) => { kinds[c] ??= k })
    return rows.map((row) => row.map((cell, c) => standInCell(cell, kinds[c] ?? null, key, names, rules[c])))
  }
}
