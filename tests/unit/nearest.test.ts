import { expect, it } from 'vitest'
import { indexSql, isEmbedder, measureOf, nearSql, vectorColumns, vectorProblem } from '../../src/shared/nearest'
import type { TableColumn, TableDetail } from '../../src/shared/types'

const column = (name: string, type: string): TableColumn => ({ name, type, kind: 'other', nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '' })
const detail: TableDetail = { schema: 'public', name: 'items', kind: 'table', columns: [{ ...column('id', 'integer'), kind: 'number' }, column('v', 'vector(3)'), column('closeness', 'text')], indexes: [], foreignKeys: [], referencedBy: [], rowKey: ['id'] }
const request = { schema: 'public', table: 'items', filters: [], rawWhere: '', sort: null, limit: 100, offset: 0 }

it('knows columns that hold vectors', () => {
  expect(vectorColumns([column('a', 'vector(1536)'), column('b', 'halfvec(8)'), column('c', 'vector'), column('d', 'ext.vector(3)'), column('e', 'tsvector'), column('f', 'text')], 'postgres').map((c) => [c.name, c.size])).toEqual([['a', 1536], ['b', 8], ['c', null], ['d', 3]])
  expect(vectorColumns([column('a', 'FLOAT[3]'), column('b', 'FLOAT[]')], 'duckdb').map((c) => c.name)).toEqual(['a'])
  expect(vectorColumns([column('a', 'vector(3)')], 'mysql')).toEqual([])
})
it('says when a model does not fit the column', () => {
  const v = vectorColumns(detail.columns, 'postgres')[0]!
  expect(vectorProblem([1, 2], v)).toContain('holds 3 numbers for each row, and this model gives 2')
  expect(vectorProblem(['1; DROP TABLE items', 2, 3], v)).toContain('list of numbers')
  expect(vectorProblem([1, 2, 3], v)).toBeNull()
  expect(() => nearSql(detail, v, { vector: [1] }, 'cosine', request, 5, 'postgres')).toThrow('holds 3')
})
it('finds the measure of an index, and leaves the vectors out', () => {
  const v = vectorColumns(detail.columns, 'postgres')[0]!
  expect(measureOf(['CREATE INDEX a ON public.items USING btree (id)', 'CREATE INDEX b ON public.items USING hnsw (v vector_l2_ops)'], 'v')).toBe('euclidean')
  expect(measureOf(['CREATE INDEX b ON public.items USING ivfflat ("My v" ext.vector_ip_ops) WITH (lists=10)'], 'My v')).toBe('product')
  expect(measureOf(['CREATE INDEX b ON public.items USING hnsw (w vector_l2_ops)'], 'v')).toBeNull()
  const sql = nearSql(detail, v, { row: { id: '7' } }, 'cosine', { ...request, rawWhere: 'id < 9' }, 5, 'postgres')
  expect(sql).toMatch(/AS "closeness_", "id", "closeness"\nFROM/)
  expect(sql).toContain(`AND "v" IS NOT NULL AND NOT ("id" = '7')`)
  expect(indexSql(detail, { ...v, size: 3000 }, 'cosine')).toBeNull()
  expect(indexSql(detail, { name: 'v', type: 'halfvec(3000)', size: 3000 }, 'product')).toContain('halfvec_ip_ops')
})
it('tells models for embeddings from the others', () => {
  expect(['text-embedding-3-small', 'nomic-embed-text:latest', 'bge-m3', 'BAAI/bge-small', 'all-minilm:l6'].every(isEmbedder)).toBe(true)
  expect(['gpt-5', 'qwen3-coder', 'llama3'].some(isEmbedder)).toBe(false)
})
