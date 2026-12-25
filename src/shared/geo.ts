/** Finds places in a result: columns with a latitude and a longitude, and shapes as the databases write them. */
import { isClipped, type Cell, type ResultColumn } from './types'

export type Spot = [x: number, y: number]
export interface Shape {
  kind: 'point' | 'line' | 'area'
  /** The points, the line, or an outline and its holes. */
  parts: Spot[][]
}
export interface MapConfig {
  latitude: number | null
  longitude: number | null
  /** A column of shapes, in place of the two above. */
  shape: number | null
  /** Some programs write the latitude first. */
  swap?: boolean
  /** Rows with the same value here get the same colour. */
  colour: number | null
}
export interface MapItem { row: number; group: number; shapes: Shape[] }
export interface MapData {
  items: MapItem[]
  /** Rows without a place that can be read. */
  missing: number
  /** The coordinates are not on the Earth, such as those of a building plan. */
  plane: boolean
  groups: string[]
}
export const MOST_GROUPS = 7
const OTHER = 'Everything else'

type Nested = (Nested | number)[]
const isSpot = (v: unknown): v is number[] => Array.isArray(v) && v.length >= 2 && typeof v[0] === 'number' && typeof v[1] === 'number'

/** Coordinates as GeoJSON nests them. */
function shapesOf(type: string, c: unknown): Shape[] | null {
  const spots = (v: unknown): Spot[] | null => (Array.isArray(v) && v.length > 0 && v.every(isSpot) ? v.map((p) => [p[0]!, p[1]!]) : null)
  const each = (v: unknown, one: (x: unknown) => Shape[] | null): Shape[] | null => {
    if (!Array.isArray(v)) return null
    const all = v.map(one)
    return all.every((x) => x !== null) ? all.flat() : null
  }
  switch (type.toLowerCase()) {
    case 'point': return isSpot(c) ? [{ kind: 'point', parts: [[[c[0]!, c[1]!]]] }] : null
    case 'multipoint': { const s = spots(c); return s && s.map((p) => ({ kind: 'point', parts: [[p]] })) }
    case 'linestring': { const s = spots(c); return s && [{ kind: 'line', parts: [s] }] }
    case 'multilinestring': return each(c, (x) => shapesOf('linestring', x))
    case 'polygon': {
      if (!Array.isArray(c) || !c.length) return null
      const rings = c.map(spots)
      return rings.every((r) => r !== null) ? [{ kind: 'area', parts: rings }] : null
    }
    case 'multipolygon': return each(c, (x) => shapesOf('polygon', x))
    default: return null
  }
}

/** MongoDB can write a number as an object that names its type. */
const number = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(number)
  if (typeof v !== 'object' || v === null) return v
  const [only] = Object.entries(v)
  return only && /^\$number(?:Double|Int|Long|Decimal)$/.test(only[0]) ? Number(only[1]) : v
}
function fromJson(text: string): Shape[] | null {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return null }
  const read = (v: unknown): Shape[] | null => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
    const o = v as Record<string, unknown>
    const list = o['geometries'] ?? o['features']
    if (Array.isArray(list)) { const all = list.map(read); return all.length && all.every((x) => x !== null) ? all.flat() : null }
    if (o['geometry']) return read(o['geometry'])
    if (typeof o['type'] === 'string') return shapesOf(o['type'], number(o['coordinates']))
    const [lat, lon] = [number(o['lat'] ?? o['latitude']), number(o['lon'] ?? o['lng'] ?? o['longitude'])].map((n) => (typeof n === 'string' && n.trim() ? Number(n) : n))
    return typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat + lon) ? [{ kind: 'point', parts: [[[lon, lat]]] }] : null
  }
  return read(raw)
}

/** Well-known text, such as POLYGON((0 0, 4 0, 4 4, 0 0)). */
function fromText(text: string): Shape[] | null {
  const collection = /^\s*GEOMETRYCOLLECTION(?:\s*(?:ZM|Z|M))?\s*\(([^]*)\)\s*$/i.exec(text)
  if (collection) {
    // Cut at the commas between shapes, which are followed by a name.
    const all = collection[1]!.split(/,\s*(?=[a-z])/i).map(fromText)
    return all.length && all.every((x) => x !== null) ? all.flat() : null
  }
  const found = /^\s*(POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON)(?:\s*(?:ZM|Z|M))?\s*(\([-+\d.eE\s,()]*\))\s*$/i.exec(text)
  if (!found) return null
  const type = found[1]!.toLowerCase()
  // Each place becomes a list, and the brackets are already there.
  const json = found[2]!.replace(/[-+\d.eE][-+\d.eE\s]*/g, (spot) => `[${spot.trim().split(/\s+/).map(Number).join(',')}]`).replaceAll('(', '[').replaceAll(')', ']')
  let nested: Nested
  try { nested = JSON.parse(json) as Nested } catch { return null }
  if (type === 'point') return shapesOf(type, nested[0])
  // Both MULTIPOINT((1 2), (3 4)) and MULTIPOINT(1 2, 3 4) are in use.
  return shapesOf(type, type === 'multipoint' ? nested.map((p) => (Array.isArray(p) && Array.isArray(p[0]) ? p[0] : p)) : nested)
}

function bytesOf(hex: string): DataView | null {
  if (hex.length % 2 || hex.length < 42 || !/^[\da-f]+$/i.test(hex)) return null
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return new DataView(bytes.buffer)
}

/** Well-known binary, with the additions of PostGIS. Everything has to be used up, or it is something else. */
function fromBinary(view: DataView, start: number): { shapes: Shape[]; srid: number } | null {
  let at = start
  let srid = 0
  const read = (): Shape[] => {
    const order = view.getUint8(at)
    if (order > 1) throw new RangeError()
    const little = order === 1
    const u32 = (): number => { at += 4; return view.getUint32(at - 4, little) }
    at++
    const head = u32()
    const flat = head & 0x0fffffff
    const type = flat % 1000
    const more = Math.floor(flat / 1000)
    const extra = more ? (more === 3 ? 2 : 1) : (head & 0x80000000 ? 1 : 0) + (head & 0x40000000 ? 1 : 0)
    if (head & 0x20000000) srid = u32()
    const spot = (): Spot => { const p: Spot = [view.getFloat64(at, little), view.getFloat64(at + 8, little)]; at += 16 + 8 * extra; return p }
    const some = <T>(one: () => T): T[] => { const n = u32(); if (n > view.byteLength) throw new RangeError(); return Array.from({ length: n }, one) }
    if (type === 1) { const p = spot(); return Number.isNaN(p[0]) ? [] : [{ kind: 'point', parts: [[p]] }] }
    if (type === 2) return [{ kind: 'line', parts: [some(spot)] }]
    if (type === 3) return [{ kind: 'area', parts: some(() => some(spot)) }]
    if (type >= 4 && type <= 7) return some(read).flat()
    throw new RangeError()
  }
  try {
    const shapes = read()
    return at === view.byteLength ? { shapes, srid } : null
  } catch { return null }
}

/** The format that SQL Server keeps its own spatial types in. A geography has the latitude first. */
function fromSqlServer(view: DataView, geography: boolean): { shapes: Shape[]; srid: number } | null {
  try {
    const srid = view.getInt32(0, true)
    const [version, flags] = [view.getUint8(4), view.getUint8(5)]
    if (version !== 1 && version !== 2) return null
    let at = 6
    const extra = (flags & 1 ? 1 : 0) + (flags & 2 ? 1 : 0)
    const u32 = (): number => { at += 4; return view.getInt32(at - 4, true) }
    const spot = (): Spot => { const [a, b] = [view.getFloat64(at, true), view.getFloat64(at + 8, true)]; at += 16; return geography ? [b, a] : [a, b] }
    if (flags & 8) { const p = spot(); return at + 8 * extra === view.byteLength ? { shapes: [{ kind: 'point', parts: [[p]] }], srid } : null }
    if (flags & 16) return { shapes: [{ kind: 'line', parts: [[spot(), spot()]] }], srid }
    const count = u32()
    if (count * 16 > view.byteLength) return null
    const spots = Array.from({ length: count }, spot)
    at += 8 * extra * count
    const figures = Array.from({ length: u32() }, () => { at++; return u32() })
    const shapes = Array.from({ length: u32() }, () => { u32(); const first = u32(); return { first, type: view.getUint8(at++) } })
    const out: Shape[] = []
    shapes.forEach((s, i) => {
      const kind = ({ 1: 'point', 2: 'line', 3: 'area' } as const)[s.type]
      if (!kind || s.first < 0) return
      const until = shapes.slice(i + 1).find((x) => x.first >= 0)?.first ?? figures.length
      out.push({ kind, parts: figures.slice(s.first, until).map((from, n) => spots.slice(from, figures[s.first + n + 1] ?? spots.length)) })
    })
    return { shapes: out, srid }
  } catch { return null }
}

/** Metres on the maps of the web, back to degrees. */
const fromWeb = ([x, y]: Spot): Spot => [(x / 20037508.342789244) * 180, (Math.atan(Math.exp((y / 20037508.342789244) * Math.PI)) * 360) / Math.PI - 90]

/** The shapes in one value, or null when it holds none. */
export function readShapes(value: string, type = ''): Shape[] | null {
  const text = value.trim()
  if (text.length < 5) return null
  let found: { shapes: Shape[]; srid: number } | null = null
  if (text.startsWith('{')) found = wrap(fromJson(text))
  else if (/^(?:0x|\\x)?[\da-f]{42,}$/i.test(text)) {
    const view = bytesOf(text.replace(/^(?:0x|\\x)/i, ''))
    // MySQL puts four bytes in front, which say how the numbers are meant.
    if (view) found = /^geo(?:graphy|metry)$/i.test(type) && fromSqlServer(view, /graphy/i.test(type)) || fromBinary(view, 0) || withFour(view)
  } else if (/^\s*[a-z]/i.test(text)) {
    const srid = /^SRID=(\d+);/i.exec(text)
    found = wrap(fromText(srid ? text.slice(srid[0].length) : text), Number(srid?.[1] ?? 0))
  } else if (/^point$/i.test(type) || /^geo_point$/i.test(type)) {
    const pair = /^\(?\s*(-?[\d.]+(?:e[-+]?\d+)?)\s*,\s*(-?[\d.]+(?:e[-+]?\d+)?)\s*\)?$/i.exec(text)
    // Elasticsearch writes the latitude first.
    if (pair) { const [a, b] = [Number(pair[1]), Number(pair[2])]; found = wrap([{ kind: 'point', parts: [[/^geo/i.test(type) ? [b, a] : [a, b]]] }]) }
  }
  if (!found?.shapes.length) return null
  const web = found.srid === 3857 || found.srid === 900913
  const shapes = web ? found.shapes.map((s) => ({ ...s, parts: s.parts.map((p) => p.map(fromWeb)) })) : found.shapes
  return shapes.every((s) => s.parts.every((p) => p.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)))) ? shapes : null
}
const wrap = (shapes: Shape[] | null, srid = 0): { shapes: Shape[]; srid: number } | null => shapes && { shapes, srid }
const withFour = (view: DataView): { shapes: Shape[]; srid: number } | null => { const f = fromBinary(view, 4); return f && { shapes: f.shapes, srid: view.getUint32(0, true) } }

const degrees = (cell: Cell | undefined, most: number): number | null => {
  if (typeof cell !== 'string' || !/^\s*-?\d+(?:\.\d+)?\s*$/.test(cell)) return null
  const n = Number(cell)
  return Math.abs(n) <= most ? n : null
}
const LATITUDE = /(^|[^a-z])(latitude|lat)($|[^a-z])/i
const LONGITUDE = /(^|[^a-z])(longitude|long|lng|lon)($|[^a-z])/i
/** startLat is written like start_lat for this. */
const apart = (name: string): string => name.replace(/([a-z])([A-Z])/g, '$1_$2')

/** Where the places are in a result, or null when it has none. */
export function suggestMap(columns: ResultColumn[], rows: Cell[][]): MapConfig | null {
  const sample = rows.slice(0, 200)
  /** Most of the values that are there have to fit. */
  const most = (column: number, fits: (cell: Cell | undefined) => boolean): boolean => {
    const there = sample.filter((r) => r[column] !== null && r[column] !== undefined)
    return there.length > 0 && there.filter((r) => fits(r[column])).length >= there.length * 0.8
  }
  const pairs = columns.flatMap((c, latitude) => {
    const name = apart(c.name)
    if (!LATITUDE.test(name)) return []
    const rest = name.replace(LATITUDE, '$1$3').toLowerCase()
    const longitude = columns.findIndex((o) => LONGITUDE.test(apart(o.name)) && apart(o.name).replace(LONGITUDE, '$1$3').toLowerCase() === rest)
    return longitude >= 0 && most(latitude, (v) => degrees(v, 90) !== null) && most(longitude, (v) => degrees(v, 180) !== null) ? [{ latitude, longitude }] : []
  })
  if (pairs[0]) return { ...pairs[0], shape: null, colour: null }
  const shape = columns.findIndex((c, i) => c.kind !== 'number' && c.kind !== 'temporal' && most(i, (v) => typeof v === 'string' && readShapes(v, c.type) !== null))
  return shape < 0 ? null : { latitude: null, longitude: null, shape, colour: null }
}

export function buildMap(columns: ResultColumn[], rows: Cell[][], config: MapConfig): MapData {
  const text = (cell: Cell | undefined): string => (cell === null || cell === undefined ? 'NULL' : isClipped(cell) ? cell.preview : cell)
  const items: MapItem[] = []
  let missing = 0
  rows.forEach((r, row) => {
    let shapes: Shape[] | null = null
    if (config.shape !== null) {
      const cell = r[config.shape]
      shapes = typeof cell === 'string' ? readShapes(cell, columns[config.shape]?.type) : null
      if (shapes && config.swap) shapes = shapes.map((s) => ({ ...s, parts: s.parts.map((p) => p.map(([x, y]): Spot => [y, x])) }))
    } else if (config.latitude !== null && config.longitude !== null) {
      const [lat, lon] = [degrees(r[config.latitude], 90), degrees(r[config.longitude], 180)]
      if (lat !== null && lon !== null) shapes = [{ kind: 'point', parts: [[[lon, lat]]] }]
    }
    if (shapes?.length) items.push({ row, group: 0, shapes })
    else missing++
  })
  let groups: string[] = []
  if (config.colour !== null) {
    const counts = new Map<string, number>()
    for (const i of items) { const v = text(rows[i.row]![config.colour]); counts.set(v, (counts.get(v) ?? 0) + 1) }
    const names = [...counts].sort((a, b) => b[1] - a[1]).map(([name]) => name)
    groups = names.length > MOST_GROUPS ? [...names.slice(0, MOST_GROUPS - 1), OTHER] : names
    const at = new Map(groups.map((g, i) => [g, i]))
    for (const i of items) i.group = at.get(text(rows[i.row]![config.colour])) ?? groups.length - 1
  }
  const plane = items.some((i) => i.shapes.some((s) => s.parts.some((p) => p.some(([x, y]) => Math.abs(x) > 180.001 || Math.abs(y) > 90.001))))
  return { items, missing, plane, groups }
}
