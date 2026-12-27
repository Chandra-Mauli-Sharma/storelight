import { expect, it } from 'vitest'
import { readingsOf } from '../../src/shared/readings'

const labels = (value: string, kind: 'number' | 'text' = 'text', name = ''): string[] => readingsOf(value, kind, name).map((r) => r.label)
const utc = (value: string, kind: 'number' | 'text' = 'text'): number => { const r = readingsOf(value, kind)[0]!.text; return Date.parse(r.replace(/ (?=UTC)/, '').replace(' ', 'T').replace(/UTC(.*)$/, (_, z: string) => z || 'Z')) }

it('finds the time in numbers and ids', () => {
  for (const v of ['1767225600', '1767225600000', '1767225600000000']) expect(utc(v, 'number'), v).toBe(Date.UTC(2026, 0, 1))
  expect(utc('019b76da-a800-7000-8000-000000000000')).toBe(Date.UTC(2026, 0, 1))
  expect(utc('6955b900aaaaaaaaaaaaaaaa')).toBe(Date.UTC(2026, 0, 1))
  expect(utc('c232ab00-9414-11ec-b3c8-9f6bdeced846')).toBe(Date.parse('2022-02-22T19:22:22Z'))
  for (const v of ['42', '9999999999', '1234567']) expect(labels(v, 'number'), v).toEqual([])
  expect(readingsOf('1610612736', 'number', 'file_size').at(-1)).toEqual({ label: 'Size', text: '1.5 GB' })
})

it('decodes text', () => {
  expect(readingsOf('SGVsbG8sIHdvcmxkIQ==', 'text')).toEqual([{ label: 'From Base64', text: 'Hello, world!' }])
  expect(readingsOf('a%20b%26c', 'text')).toEqual([{ label: 'Decoded', text: 'a b&c' }])
  expect(readingsOf('0x48656c6c6f', 'other')).toEqual([{ label: 'Text', text: 'Hello' }])
  const token = `${btoa('{"alg":"HS256"}')}.${btoa('{"sub":"1","exp":1767225600}').replaceAll('=', '')}.x-y`
  expect(labels(token)).toEqual(['Token (its signature was not checked)', 'Token ends', 'Token header'])
})

it('leaves ordinary words alone', () => {
  for (const v of ['Asha', 'customer', 'Bengaluru123', 'PostgreSQL12', '100% cotton', 'ABCDEFGH', '2026-01-02', '', 'internationalisation']) expect(labels(v), v).toEqual([])
})
