import { expect, it } from 'vitest'
import { cleanMotherDuck, motherDuckOf } from '../../src/shared/motherduck'
import { parseConnectionUrl } from '../../src/shared/url'

it('tells a database at MotherDuck from a file, and keeps no token', () => {
  expect(['md:shop', 'motherduck:shop', 'md:', '/data/md.duckdb', 'C:\\md\\x.duckdb', undefined].map(motherDuckOf)).toEqual(['shop', 'shop', '', null, null, null])
  expect(cleanMotherDuck('md:shop?motherduck_token=abc&attach_mode=single')).toBe('md:shop')
  expect(() => cleanMotherDuck('md:')).toThrow('Enter the name')
  expect(() => cleanMotherDuck('md:a/b')).toThrow('not the name')
  expect(parseConnectionUrl('md:shop?motherduck_token=a.b.c')).toMatchObject({ engine: 'duckdb', file: 'md:shop', password: 'a.b.c' })
  expect(parseConnectionUrl('jdbc:duckdb:md:shop')).toMatchObject({ engine: 'duckdb', file: 'md:shop' })
  expect(parseConnectionUrl('jdbc:duckdb:/data/shop.duckdb')).toMatchObject({ file: '/data/shop.duckdb' })
})
