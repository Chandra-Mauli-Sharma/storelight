import { expect, it } from 'vitest'
import { cleanQuestion, join, mergesFrom, obvious, rowsOf, type Value } from '../../src/shared/clean'

const values: Value[] = [['Mumbai', 50], ['Bombay', 20], ['Pune', 9], ['mumbai ', 4], ['bombay', 3], ['N/A', 2], ['C', 1], ['C++', 1], ['  ', 1], ['MUMBAI', 1]].map(([text, count]) => ({ text, count }) as Value)
const named = (merges: { to: string | null; from: Value[] }[] | null) => merges?.map((m) => [m.to, m.from.map((v) => v.text)])

it('finds what differs only in capitals and spaces', () => {
  expect(named(obvious(values))).toEqual([['Mumbai', ['mumbai ', 'MUMBAI']], ['Bombay', ['bombay']]])
  // The most common spelling may never be there without its spaces.
  expect(named(obvious([{ text: 'Goa ', count: 5 }, { text: 'goa', count: 1 }]))).toEqual([['Goa', ['Goa ', 'goa']]])
})
it('reads an answer that names values by number, and nothing that is not there', () => {
  const answer = '```json\n[{"to":"Mumbai","from":[1,0,99,-1,"2"]},{"to":null,"from":[5]},{"to":"Pune","from":[1,2]},{"to":"","from":[6]},null]\n```'
  expect(named(mergesFrom(answer, values, true))).toEqual([['Mumbai', ['Bombay']], [null, ['N/A']]])
  expect(named(mergesFrom(answer, values, false))).toEqual([['Mumbai', ['Bombay']]])
  expect(mergesFrom('```json\n[]\n```', values, true)).toEqual([])
  expect(mergesFrom('I cannot do that.', values, true)).toBeNull()
})
it('gives each value one place to go', () => {
  const all = join(obvious(values), [{ to: 'Mumbai', from: [values[1]!] }])
  expect(named(all)).toEqual([['Mumbai', ['Bombay', 'mumbai ', 'MUMBAI', 'bombay']]])
  expect(rowsOf(all[0]!)).toBe(28)
})
it('asks with numbers, counts and the wish of the person', () => {
  const text = cleanQuestion('city', values, 'Use new names', true)
  expect(text).toContain('3: "mumbai " (4)')
  expect(text).toContain('What the person wants: Use new names')
  expect(cleanQuestion('city', values, '', false)).not.toContain('Use null')
})
