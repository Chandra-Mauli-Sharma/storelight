import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ParquetWriter } from '../../src/core/parquetWrite'
import type { Cell, ColumnKind } from '../../src/shared/types'

let folder: string
let n = 0
beforeAll(async () => { folder = await mkdtemp(join(tmpdir(), 'storelight-parquet-')) })
afterAll(() => rm(folder, { recursive: true, force: true }))

/** Writes the file and has DuckDB, which is not ours, read it. */
async function through(columns: [string, string, ColumnKind][], batches: Cell[][][], query = 'SELECT * FROM f'): Promise<{ types: string[]; names: string[]; rows: (string | null)[][] }> {
  const path = join(folder, `${++n}.parquet`)
  const writer = new ParquetWriter(`${path}.rows`)
  writer.open(columns.map(([name, type, kind]) => ({ name, type, kind })))
  for (const b of batches) await writer.rows(b)
  const parts: Buffer[] = []
  for await (const p of writer.write()) parts.push(p)
  await writer.close()
  await writeFile(path, Buffer.concat(parts))
  const db = await DuckDBInstance.create()
  const c = await db.connect()
  await c.run("SET TimeZone = 'UTC'")
  await c.run(`CREATE VIEW f AS SELECT * FROM read_parquet('${path}')`)
  const about = await c.runAndReadAll('DESCRIBE f')
  const r = await c.runAndReadAll(query)
  const out = { types: about.getRows().map((x) => String(x[1])), names: about.getRows().map((x) => String(x[0])), rows: r.getRows().map((x) => x.map((v) => (v === null ? null : String(v)))) }
  c.closeSync()
  return out
}
const typeOf = async (type: string, kind: ColumnKind, values: Cell[]) => { const r = await through([['x', type, kind]], [values.map((v) => [v])]); return [r.types[0], ...r.rows.map((x) => x[0])] }

describe('a Parquet file', () => {
  it('keeps numbers exact, in the type that they had', async () => {
    expect(await typeOf('int4', 'number', ['1', null, '-9223372036854775808'])).toEqual(['BIGINT', '1', null, '-9223372036854775808'])
    expect(await typeOf('bigint unsigned', 'number', ['18446744073709551615', '1'])).toEqual(['DECIMAL(20,0)', '18446744073709551615', '1'])
    expect(await typeOf('decimal(10,2)', 'number', ['12.50', '-0.01', '7'])).toEqual(['DECIMAL(10,2)', '12.50', '-0.01', '7.00'])
    expect(await typeOf('numeric', 'number', ['12345678901234567890.123', '-1'])).toEqual(['DECIMAL(23,3)', '12345678901234567890.123', '-1.000'])
    expect(await typeOf('float8', 'number', ['1.5', '3', 'NaN', '-Infinity', '1e300'])).toEqual(['DOUBLE', '1.5', '3', 'NaN', '-Infinity', '1e+300'])
    expect((await typeOf('numeric', 'number', [`1${'0'.repeat(40)}`]))[0]).toBe('VARCHAR')
  })
  it('keeps days and moments', async () => {
    expect(await typeOf('date', 'temporal', ['2026-01-31', '1969-12-31', null])).toEqual(['DATE', '2026-01-31', '1969-12-31', null])
    expect(await typeOf('timestamp', 'temporal', ['2026-01-31 10:20:30.123456', '1960-02-29 00:00:00'])).toEqual(['TIMESTAMP', '2026-01-31 10:20:30.123456', '1960-02-29 00:00:00'])
    expect(await typeOf('timestamptz', 'temporal', ['2026-01-31 10:20:30+05:30', '2026-01-31T00:00:00Z'])).toEqual(['TIMESTAMP WITH TIME ZONE', '2026-01-31 04:50:30+00', '2026-01-31 00:00:00+00'])
    expect(await typeOf('datetime2(7)', 'temporal', ['2026-01-31 10:20:30.1234567'])).toEqual(['TIMESTAMP_NS', '2026-01-31 10:20:30.1234567'])
    // MySQL can hold a day that does not exist, and one such value must not spoil the others.
    expect(await typeOf('date', 'temporal', ['2026-01-31', '0000-00-00'])).toEqual(['VARCHAR', '2026-01-31', '0000-00-00'])
  })
  it('keeps text, JSON, bytes, yes and no', async () => {
    const r = await through([['name', 'text', 'text'], ['doc', 'jsonb', 'json'], ['raw', 'bytea', 'binary'], ['ok', 'bool', 'boolean'], ['name', 'uuid', 'other']],
      [[['Ünï "x"\n', '{"a":[1]}', '0x00ff', 'true', 'u'], ['', null, null, 'false', null], [null, '[]', '0x41', null, 'w']]], 'SELECT name, doc->\'a\'->>0, hex(raw), ok, name_2 FROM f')
    expect(r.names).toEqual(['name', 'doc', 'raw', 'ok', 'name_2'])
    expect(r.types).toEqual(['VARCHAR', 'JSON', 'BLOB', 'BOOLEAN', 'VARCHAR'])
    expect(r.rows).toEqual([['Ünï "x"\n', '1', '00FF', 'true', 'u'], ['', null, null, 'false', null], [null, null, '41', null, 'w']])
  })
  it('holds more rows than fit in one part, and leaves no other file', async () => {
    const batches = Array.from({ length: 25 }, (_, b) => Array.from({ length: 10_000 }, (_, i) => { const id = b * 10_000 + i; return [String(id), id % 3 ? `row ${id}` : null] }))
    const r = await through([['id', 'int8', 'number'], ['t', 'text', 'text']], batches, 'SELECT count(*), sum(id), count(t), max(t) FROM f')
    expect(r.rows[0]!.map(String)).toEqual(['250000', '31249875000', '166666', 'row 99998'])
    expect((await readdir(folder)).filter((f) => f.endsWith('.rows'))).toEqual([])
  })
  it('can have no rows', async () => {
    const r = await through([['id', 'int4', 'number'], ['at', 'timestamptz', 'temporal']], [])
    expect([r.types, r.rows]).toEqual([['BIGINT', 'TIMESTAMP WITH TIME ZONE'], []])
  })
})
