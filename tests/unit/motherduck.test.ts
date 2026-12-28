import { expect, it } from 'vitest'
import { friendly } from '../../src/core/duckdb'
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

it('says why MotherDuck did not open, in the words of DuckDB 2.0.1 when it cannot be reached', () => {
  expect(friendly({ message: 'IO Error: Failed to download extension "motherduck" at URL "http://extensions.duckdb.org/v2.0.1/linux_amd64/motherduck.duckdb_extension.gz"\nExtension "motherduck" is an existing extension.' }).message).toContain('cannot be reached')
  expect(friendly({ message: 'Invalid Input Error: Initialization function "motherduck_duckdb_cpp_init" from file "/x" threw an exception: "Failed to download "http://api.motherduck.com/extension_version" (attempt 5): Could not establish connection"' }).message).toContain('cannot be reached')
  // These words are a guess, because a token could not be tried.
  expect(friendly({ message: 'Invalid Input Error: Your MotherDuck token is not valid' }).info.code).toBe('AUTHENTICATION_FAILED')
})
