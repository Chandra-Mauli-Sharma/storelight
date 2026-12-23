import { expect, it } from 'vitest'
import { optionsOf } from '../../src/shared/options'

it('reads the values that a type names', () => {
  expect(optionsOf("enum('new','paid','it''s, late')")).toEqual(['new', 'paid', "it's, late"])
  expect(optionsOf('boolean')).toEqual(['true', 'false'])
  expect(optionsOf('varchar(20)')).toBeNull()
  expect(optionsOf('enum')).toBeNull()
})
