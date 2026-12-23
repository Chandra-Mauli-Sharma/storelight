import { expect, it } from 'vitest'
import { guessPlan, random, rowMaker, type TestDataContext } from '../../src/shared/testData'
import type { TableColumn } from '../../src/shared/types'

const column = (name: string, type: string, rest: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind: /int|dec/.test(type) ? 'number' : /date/.test(type) ? 'temporal' : 'text', nullable: false, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...rest })
const context = (columns: TableColumn[], rest: Partial<TestDataContext> = {}): TestDataContext => ({
  detail: { schema: 's', name: 't', kind: 'table', columns, indexes: [], foreignKeys: [], referencedBy: [], rowKey: [] }, enums: {}, links: [], taken: [], highest: {}, json: [], ...rest,
})

it('guesses from names and types', () => {
  const plan = guessPlan(context([
    column('id', 'int', { autoIncrement: true }), column('firstName', 'varchar(50)'), column('contact_email', 'varchar(100)'), column('status', "enum('a','it''s')"), column('price', 'decimal(5,2)'),
    column('active', 'tinyint(1)'), column('birth_date', 'date'), column('notes', 'text', { nullable: true }), column('x', 'varchar(3)'),
  ]), 'mysql')
  expect(plan.map((p) => p.maker)).toEqual(['auto', 'first', 'email', 'choice', 'decimal', 'boolean', 'date', 'paragraph', 'code'])
  expect(plan[3]!.choices).toEqual(['a', "it's"])
  expect(plan[4]).toMatchObject({ min: '0', max: '999' })
})

it('keeps to limits, and makes unique values that are not there yet', () => {
  const c = context([column('email', 'varchar(24)'), column('city', 'varchar(3)'), column('n', 'int'), column('at', 'date')], { taken: [{ columns: ['email'], rows: [] }, { columns: ['n'], rows: [['3']] }] })
  const plan = guessPlan(c, 'mysql').map((p) => (p.column === 'n' ? { ...p, maker: 'integer' as const, min: '-1', max: '3' } : p.column === 'at' ? { ...p, min: '2024-02-29', max: '2024-02-29' } : p))
  const maker = rowMaker(c, plan, 'mysql', random(1))
  const rows = [1, 2, 3, 4].map(() => maker.row())
  expect(rows.map((r) => Number(r[2])).sort((a, b) => a - b)).toEqual([-1, 0, 1, 2])
  expect(rows.every((r) => r[0]!.length <= 24 && r[0]!.endsWith('@example.com') && r[1]!.length <= 3 && r[3] === '2024-02-29')).toBe(true)
  expect(() => maker.row()).toThrow('n must be unique, and there are not enough different values')
})

it('says what is wrong with a plan', () => {
  const c = context([column('a', 'int')])
  const [p] = guessPlan(c, 'mysql')
  expect(() => rowMaker(c, [{ ...p!, maker: 'auto' }], 'mysql', random(1))).toThrow('Choose what to fill in')
  expect(() => rowMaker(c, [{ ...p!, min: '5', max: '1' }], 'mysql', random(1))).toThrow('The lowest value of a is above the highest')
  expect(() => rowMaker(c, [{ ...p!, maker: 'date', min: '2024-02-30' }], 'mysql', random(1))).toThrow('is not a day')
})
