import { expect, it } from 'vitest'
import { bytesOf, pictureIn, pictureUrl } from '../../src/shared/picture'

const PNG = '89504E470D0A1A0A0000000D49484452'

it('finds pictures in the ways that databases write bytes', () => {
  for (const text of [`0x${PNG}`, `\\x${PNG.toLowerCase()}`, PNG, '\\x89PNG\\x0D\\x0A\\x1A\\x0A\\x00\\x00\\x00\\x0DIHDR']) {
    expect(pictureIn(text)).toEqual({ type: 'image/png', extension: 'png' })
    expect(Buffer.from(bytesOf(text)!).toString('hex').toUpperCase()).toBe(PNG)
    expect(pictureUrl(text, pictureIn(text)!)).toBe(`data:image/png;base64,${Buffer.from(PNG, 'hex').toString('base64')}`)
  }
  expect(pictureIn(`0xFFD8FFE000104A4649460001${'00'.repeat(100_000)}`)?.extension).toBe('jpg')
  expect(pictureIn('data:image/jpeg;base64,/9j/4AAQ')).toEqual({ type: 'image/jpeg', extension: 'jpg' })
})

it('leaves everything else alone', () => {
  for (const text of ['', '919812345678', 'BMW', 'GIF8 is a format', '0x', '0x00FF', 'data:text/html;base64,PGI+', 'data:image/svg+xml;base64,PHN2Zz4=', 'C:\\x86\\tools']) expect(pictureIn(text)).toBeNull()
  expect(bytesOf('hello')).toBeNull()
  expect(bytesOf('0xABC')).toBeNull()
})
