import { expect, it } from 'vitest'
import { instructions, instructionsTogether } from '../../src/shared/assistant'
import { tellMeanings, tidyMeanings, wordsIn } from '../../src/shared/meanings'

const words = [{ word: 'Active customer', means: 'paid order in the last 90 days, in table orders' }, { word: 'GMV', means: 'sum of orders.total' }, { word: 'सक्रिय', means: 'active = 1' }, { word: 'Category', means: 'products.kind' }]

it('keeps words in one line, and says what is missing', () => {
  expect(tidyMeanings([{ word: ' GMV ', means: 'sum of\n total' }, { word: '', means: ' ' }])).toEqual({ words: [{ word: 'GMV', means: 'sum of total' }], problem: null })
  expect(tidyMeanings([{ word: 'GMV', means: '' }]).problem).toContain('Write what “GMV” means')
  expect(tidyMeanings([{ word: '', means: 'x' }]).problem).toContain('Write the word')
  expect(tidyMeanings([{ word: 'GMV', means: 'a' }, { word: 'gmv', means: 'b' }]).problem).toContain('twice')
  expect(tidyMeanings([{ word: 'x'.repeat(81), means: 'a' }]).problem).toContain('too long')
  expect(tidyMeanings(Array.from({ length: 201 }, (_, i) => ({ word: `w${i}`, means: 'a' }))).problem).toContain('200')
})
it('finds the words that a question uses', () => {
  const found = (q: string): string[] => wordsIn(q, words).map((w) => w.word)
  expect(found('How many active customers in Pune?')).toEqual(['Active customer'])
  expect(found('GMV by categories')).toEqual(['GMV', 'Category'])
  expect(found('inactive customers and gmvx')).toEqual([])
  expect(found('कितने सक्रिय ग्राहक?')).toEqual(['सक्रिय'])
})
it('tells AI the words of the right database', () => {
  expect(tellMeanings([])).toBe('')
  expect(instructions('mysql', 'MySQL 8', 'shop', 'orders (id)', false, false, words)).toContain('- "GMV": sum of orders.total\n')
  expect(instructions('mysql', 'MySQL 8', 'shop', 'orders (id)')).not.toContain('wrote down')
  const place = { engine: 'mysql' as const, version: 'MySQL 8', database: 'shop', schema: '' }
  const both = instructionsTogether([{ ...place, name: 'Shop', words: words.slice(1, 2) }, { ...place, name: 'Old' }], false)
  expect(both).toContain('For "Shop": The person wrote down')
  expect(both).not.toContain('For "Old": The person')
})
