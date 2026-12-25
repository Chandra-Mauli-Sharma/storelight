import { afterAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { readShapes, suggestMap } from '../../src/shared/geo'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const at = (engine: Engine, port: number, user: string, database: string): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const square = [[[77, 12], [78, 12], [78, 13], [77, 12]]]
const hole = [[[0, 0], [9, 0], [9, 9], [0, 9], [0, 0]], [[1, 1], [1, 2], [2, 2], [1, 1]]]
const point = { kind: 'point', parts: [[[77.59, 12.97]]] }

/** Every server keeps its shapes in a form of its own, and they all have to end up in the same place. */
describe.each([
  { name: 'MySQL', profile: at('mysql', 33061, 'root', 'shop'), password: 'testpw', queries: {
    "ST_GeomFromText('POINT(12.97 77.59)', 4326)": [point], 'POINT(77.59, 12.97)': [point], "ST_GeomFromText('POLYGON((12 77, 12 78, 13 78, 12 77))', 4326)": [{ kind: 'area', parts: square }],
    "ST_GeomFromText('POLYGON((0 0, 9 0, 9 9, 0 9, 0 0), (1 1, 1 2, 2 2, 1 1))')": [{ kind: 'area', parts: hole }], "ST_GeomFromText('GEOMETRYCOLLECTION(POINT(77.59 12.97), LINESTRING(0 0, 1 1))')": [point, { kind: 'line', parts: [[[0, 0], [1, 1]]] }],
    'ST_AsGeoJSON(POINT(77.59, 12.97))': [point],
  } },
  { name: 'MariaDB', profile: at('mysql', 33062, 'root', 'shop'), password: 'testpw', queries: { 'POINT(77.59, 12.97)': [point], "ST_GeomFromText('MULTIPOINT(77.59 12.97, 1 2)')": [point, { kind: 'point', parts: [[[1, 2]]] }] } },
  { name: 'PostgreSQL', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw', queries: { 'point(77.59, 12.97)': [point] } },
  { name: 'SQL Server', profile: at('mssql', 14331, 'sa', 'tempdb'), password: 'Test-pw-1', queries: {
    'geography::Point(12.97, 77.59, 4326)': [point], "geometry::STGeomFromText('POINT(77.59 12.97)', 0)": [point], "geography::STGeomFromText('POLYGON((77 12, 78 12, 78 13, 77 12))', 4326)": [{ kind: 'area', parts: square }],
    "geometry::STGeomFromText('POLYGON((0 0, 9 0, 9 9, 0 9, 0 0), (1 1, 1 2, 2 2, 1 1))', 0)": [{ kind: 'area', parts: hole }], "geometry::STGeomFromText('LINESTRING(0 0, 1 1)', 0)": [{ kind: 'line', parts: [[[0, 0], [1, 1]]] }],
    "geometry::STGeomFromText('GEOMETRYCOLLECTION(POINT(77.59 12.97), LINESTRING(0 0, 1 1, 2 0))', 0)": [point, { kind: 'line', parts: [[[0, 0], [1, 1], [2, 0]]] }], "geometry::STGeomFromText('POINT(77.59 12.97 5)', 0)": [point],
    "geometry::STGeomFromText('MULTIPOLYGON(((0 0, 9 0, 9 9, 0 9, 0 0), (1 1, 1 2, 2 2, 1 1)), ((77 12, 78 12, 78 13, 77 12)))', 0)": [{ kind: 'area', parts: hole }, { kind: 'area', parts: square }],
  } },
])('places on $name', ({ profile, password, queries }) => {
  const ws = new Workspace(profile, { password })
  afterAll(() => ws.close())
  it.each(Object.entries(queries))('reads %s', async (sql, shapes) => {
    const [outcome] = (await ws.run('t', `SELECT 'here' AS name, ${sql} AS place`, { database: '', maxRows: 5, manualCommit: false })).outcomes
    expect(outcome!.error).toBeUndefined()
    const { columns, rows } = outcome!.results[0]!
    const value = rows[0]![1] as string
    const sorted = (list: unknown): string => JSON.stringify(list)
    const found = readShapes(value, columns[1]!.type)
    // SQL Server turns some outlines round, which are the same shape.
    const same = found?.map((s, i) => { const want = shapes[i] as typeof s | undefined; return { ...s, parts: s.parts.map((p, n) => (sorted(p.toReversed()) === sorted(want?.parts[n]) ? p.toReversed() : p)) } })
    expect(same, `${columns[1]!.type} ${value}`).toEqual(shapes)
    expect(suggestMap(columns, rows)).toMatchObject({ shape: 1 })
  })
})
