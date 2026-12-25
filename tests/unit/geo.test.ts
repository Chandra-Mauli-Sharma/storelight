import { expect, it } from 'vitest'
import { buildMap, readShapes, suggestMap } from '../../src/shared/geo'
import type { ColumnKind, ResultColumn } from '../../src/shared/types'

const column = (name: string, type = 'text', kind: ColumnKind = 'text'): ResultColumn => ({ name, type, kind })
const point = (x: number, y: number) => [{ kind: 'point', parts: [[[x, y]]] }]

it('reads shapes as text', () => {
  expect(readShapes('POINT(77.59 12.97)')).toEqual(point(77.59, 12.97))
  expect(readShapes('SRID=4326;POINT Z (1 -2.5e0 9)')).toEqual(point(1, -2.5))
  expect(readShapes('MULTIPOINT((1 2), (3 4))')).toEqual([...point(1, 2), ...point(3, 4)])
  expect(readShapes('MULTIPOINT(1 2, 3 4)')).toEqual([...point(1, 2), ...point(3, 4)])
  expect(readShapes('POLYGON((0 0, 4 0, 4 4, 0 0), (1 1, 2 1, 2 2, 1 1))')).toEqual([{ kind: 'area', parts: [[[0, 0], [4, 0], [4, 4], [0, 0]], [[1, 1], [2, 1], [2, 2], [1, 1]]] }])
  expect(readShapes('GEOMETRYCOLLECTION(POINT(1 2), LINESTRING(0 0, 1 1))')).toEqual([...point(1, 2), { kind: 'line', parts: [[[0, 0], [1, 1]]] }])
  expect(readShapes('{"type":"Point","coordinates":[77.59,12.97]}')).toEqual(point(77.59, 12.97))
  expect(readShapes('{"type":"Point","coordinates":[{"$numberDouble":"77.5"},{"$numberInt":"12"}]}')).toEqual(point(77.5, 12))
  expect(readShapes('{"lat":12.97,"lon":"77.59"}')).toEqual(point(77.59, 12.97))
  expect(readShapes('(77.59,12.97)', 'point')).toEqual(point(77.59, 12.97))
  expect(readShapes('12.97,77.59', 'geo_point')).toEqual(point(77.59, 12.97))
  for (const no of ['Pointless', 'POINT EMPTY', 'POINT(1)', '(1,2)', '{"type":"Point"}', '{"type":"order","coordinates":1}', 'POLYGON((a b))', '', 'deadbeef'.repeat(8)]) expect(readShapes(no), no).toBeNull()
})

it('reads shapes as PostGIS and MySQL keep them', () => {
  expect(readShapes('0101000020E6100000000000000000F03F0000000000000040')).toEqual(point(1, 2))
  expect(readShapes('0xE61000000101000000000000000000F03F0000000000000040')).toEqual(point(1, 2))
  expect(readShapes('0x000000000101000000000000000000F03F0000000000000040')).toEqual(point(1, 2))
  // One degree east, in the metres of web maps.
  const [web] = readShapes('SRID=3857;POINT(111319.49079327358 0)')!
  expect(web!.parts[0]![0]![0]).toBeCloseTo(1, 9)
  expect(web!.parts[0]![0]![1]).toBeCloseTo(0, 9)
})

it('finds where the places are', () => {
  const map = (names: ResultColumn[], ...rows: (string | null)[][]) => suggestMap(names, rows)
  expect(map([column('id'), column('Lat'), column('lng')], ['1', '12.9', '77.5'], ['2', null, null])).toMatchObject({ latitude: 1, longitude: 2 })
  // A pair belongs together, whatever comes first.
  expect(map([column('drop_longitude'), column('pickupLat'), column('pickupLng'), column('drop_latitude')], ['1', '2', '3', '4'])).toMatchObject({ latitude: 1, longitude: 2 })
  expect(map([column('flat'), column('long')], ['1', '2'])).toBeNull()
  expect(map([column('lat'), column('lon')], ['north', 'east'])).toBeNull()
  expect(map([column('n', 'int', 'number'), column('place')], ['1', 'POINT(1 2)'])).toMatchObject({ shape: 1 })
  expect(map([column('a')], ['x'])).toBeNull()
})

it('groups the places by a value and counts what has none', () => {
  const columns = [column('lat'), column('lon'), column('city')]
  const rows = [['1', '2', 'Pune'], ['3', '4', 'Delhi'], ['5', '6', 'Pune'], [null, '6', 'Pune']]
  expect(buildMap(columns, rows, { latitude: 0, longitude: 1, shape: null, colour: 2 })).toMatchObject({ missing: 1, plane: false, groups: ['Pune', 'Delhi'], items: [{ row: 0, group: 0 }, { row: 1, group: 1 }, { row: 2, group: 0 }] })
  const many = Array.from({ length: 20 }, (_, i) => ['1', '2', `c${i}`])
  const data = buildMap(columns, many, { latitude: 0, longitude: 1, shape: null, colour: 2 })
  expect([data.groups.length, data.groups.at(-1), data.items.at(-1)!.group]).toEqual([7, 'Everything else', 6])
  expect(buildMap([column('g')], [['POINT(5000 3)']], { latitude: null, longitude: null, shape: 0, colour: null }).plane).toBe(true)
})
