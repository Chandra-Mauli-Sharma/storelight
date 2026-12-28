import { expect, it } from 'vitest'
import { brokenCheck, checksIn, withoutBrackets } from '../../src/shared/checks'
import { blankTable, createTableSql, draftProblem } from '../../src/shared/ddl'

it('leaves out only brackets around the whole condition', () => {
  expect(withoutBrackets('((a > 0))', 'mssql')).toBe('a > 0')
  expect(withoutBrackets('(a > 0) OR (b > 0)', 'postgres')).toBe('(a > 0) OR (b > 0)')
  expect(withoutBrackets("(a <> ')')", 'postgres')).toBe("a <> ')'")
})

it('finds rules in a statement', () => {
  const sql = `CREATE TABLE "check" ( -- CHECK (no)
    a integer NOT NULL CHECK (a > 0 /* , */) DEFAULT 1, "check" text, note text DEFAULT 'CHECK (x)',
    CONSTRAINT "the ""rule""" CHECK (("check" <> ')') AND (a, 1) IN ((1, 1))), CHECK(a<9), FOREIGN KEY (a) REFERENCES other (a)
  ) STRICT`
  expect(checksIn(sql, 'sqlite')).toEqual([
    { name: null, column: 'a', sql: 'a > 0 /* , */' }, { name: 'the "rule"', column: null, sql: `("check" <> ')') AND (a, 1) IN ((1, 1))` }, { name: null, column: null, sql: 'a<9' },
  ])
  expect(checksIn('', 'sqlite')).toEqual([])
})

it('knows the rule that a message names', () => {
  const checks = [{ name: 'price', sql: 'price > 0' }, { name: 'price_fair', sql: 'price < 9' }]
  expect(brokenCheck('new row for relation "t" violates check constraint "price_fair"', checks)?.sql).toBe('price < 9')
  expect(brokenCheck('Column price cannot be null', checks)).toBeUndefined()
  expect(brokenCheck('Check constraint', undefined)).toBeUndefined()
})

it('asks for the condition of a rule that was only named', () => {
  const draft = { ...blankTable('postgres'), name: 't', checks: [{ id: 'a', from: null, name: '', sql: '' }] }
  expect(draftProblem(draft)).toBeNull()
  expect(createTableSql('public', draft, 'postgres')[0]).not.toContain('CHECK')
  expect(draftProblem({ ...draft, checks: [{ id: 'a', from: null, name: 'x', sql: '' }] })).toMatch(/condition/)
  expect(createTableSql('public', { ...draft, checks: [{ id: 'a', from: null, name: 'x', sql: '(id > 0)' }] }, 'postgres')[0]).toContain('  CONSTRAINT "x" CHECK (id > 0)')
})
