/** Turns a JSON file into rows: a list of objects, or one object on each line. */
type Source = { source?: string }
interface RawNumber { rawJSON: string }
const { rawJSON, isRawJSON } = JSON as unknown as { rawJSON: (text: string) => RawNumber; isRawJSON: (value: unknown) => value is RawNumber }

// Numbers keep the text they have in the file, because long ones would be rounded.
const parse = (text: string): unknown => JSON.parse(text, ((_key: string, value: unknown, context: Source) => (typeof value === 'number' && context.source ? rawJSON(context.source) : value)) as (key: string, value: unknown) => unknown)
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value) && !isRawJSON(value)

function cell(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (isRawJSON(value)) return value.rawJSON
  return typeof value === 'boolean' ? String(value) : JSON.stringify(value)
}

/** The first row has the names of the columns, in the order they first appear. */
export function jsonRows(text: string): (string | null)[][] {
  let list: unknown
  try {
    list = parse(text)
  } catch (whole) {
    const lines = text.split('\n')
    try {
      list = lines.flatMap((line) => (line.trim() ? [parse(line)] : []))
    } catch {
      throw new Error(`This is not valid JSON. ${(whole as Error).message}`)
    }
  }
  if (isObject(list)) {
    // Many services wrap the list, as in {"data": [...], "total": 3}.
    const lists = Object.values(list).filter((v) => Array.isArray(v) && v.length > 0 && v.every(isObject))
    list = lists.length === 1 ? lists[0] : [list]
  }
  if (!Array.isArray(list) || !list.length || !list.every(isObject)) throw new Error('This file must hold a list of objects, such as [{"name": "Asha"}].')
  const names = new Map<string, number>()
  for (const row of list) for (const key of Object.keys(row)) if (!names.has(key)) names.set(key, names.size)
  const columns = [...names.keys()]
  return [columns, ...list.map((row) => columns.map((c) => (Object.hasOwn(row, c) ? cell((row as Record<string, unknown>)[c]) : null)))]
}
