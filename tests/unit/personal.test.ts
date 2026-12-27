import { describe, expect, it } from 'vitest'
import { cover, coverCell, personalColumns, standIn, standInCell, standInRows } from '../../src/shared/personal'
import type { ColumnKind } from '../../src/shared/types'

const kinds = (names: string[], rows: (string | null)[][] = [], table = '', kind: ColumnKind = 'text') => personalColumns(names.map((name) => ({ name, type: '', kind })), rows, undefined, table)
describe('personal data', () => {
  it('knows columns by their names', () => {
    expect(kinds(['email', 'userEmail', 'E-Mail', 'contact_email_address', 'first_name', 'LastName', 'customer_name', 'phone', 'mobile_no', 'homePhone', 'billing_address', 'address_line_1', 'street', 'zip', 'dob', 'date_of_birth', 'ssn', 'aadhaar_number', 'passport_no', 'card_number', 'iban', 'account_number', 'ip_address', 'last_ip', 'password_hash', 'api_key', 'username', 'latitude']))
      .toEqual(['email', 'email', 'email', 'email', 'first', 'last', 'name', 'phone', 'phone', 'phone', 'address', 'address', 'address', 'postal', 'born', 'born', 'id', 'id', 'id', 'card', 'account', 'account', 'ip', 'ip', 'secret', 'secret', 'user', 'place'])
    for (const name of ['id', 'name', 'title', 'email_verified', 'email_id', 'phone_type', 'address_id', 'is_mobile', 'last_login', 'email_sent_at', 'account_id', 'city', 'country', 'product_name', 'file_name', 'span', 'company', 'token_count', 'description', 'notes', 'status', 'hotel']) expect([name, kinds([name])]).toEqual([name, [null]])
    expect(kinds(['email', 'dob'], [], '', 'temporal')).toEqual([null, 'born'])
    expect(kinds(['phone', 'email', 'street'], [], '', 'number')).toEqual(['phone', null, null])
  })
  it('takes "name" for that of a person only among people', () => {
    expect(kinds(['id', 'name'], [], 'products')).toEqual([null, null])
    expect(kinds(['id', 'name'], [], 'Customers')).toEqual([null, 'name'])
    expect(kinds(['name', 'phone'])).toEqual(['name', 'phone'])
  })
  it('knows columns by their values, and what a person decided', () => {
    const rows = [['a@b.co', '+91 98765 43210', '10.0.0.1', '4242424242424242', 'x'], ['c@d.org', '+1 (555) 010-9999', '192.168.1.9', '5555555555554444', 'y'], [null, null, null, '4111111111111111', 'z'], ['e@f.in', '+442071234567', '8.8.8.8', '378282246310005', 'z']]
    expect(kinds(['a', 'b', 'c', 'd', 'e'], rows)).toEqual(['email', 'phone', 'ip', 'card', null])
    expect(personalColumns([{ name: 'Email' }, { name: 'salary' }], [], { hide: ['salary'], show: ['email'] })).toEqual([null, 'other'])
  })
  it('covers values without telling their length', () => {
    expect([cover('asha@example.com', 'email'), cover('Asha Rao', 'name'), cover('4242 4242 4242 4242', 'card'), cover('+91 98765 43210', 'phone'), cover('1990-02-03', 'born'), cover('hunter2', 'secret'), cover('123', 'id')])
      .toEqual(['a•••@e•••', 'A••• R•••', '•••• 4242', '•••••• 10', '1990-••-••', '••••••', '••••••'])
    expect(coverCell(null, 'email')).toBeNull()
    expect(coverCell('asha@example.com', null)).toBe('a•••@e•••')
    expect(coverCell('{"city":"Pune","contact":{"name":"Asha","email":"a@b.co","big":12345678901234567890}}', null)).toBe('{"city":"Pune","contact":{"name":"A•••","email":"a•••@b•••","big":12345678901234567890}}')
    expect(coverCell('{"city":"Pune"}', null)).toBe('{"city":"Pune"}')
    expect(coverCell({ preview: '{"email":"a@b', bytes: 99999 } as never, null)).toBe('••••••')
  })
  it('makes up values that fit, always the same for one person', () => {
    const at = (text: string, kind: Parameters<typeof standIn>[1], rules = {}) => standIn(text, kind, 'key', rules)
    expect(at('+91 98765-43210', 'phone')).toMatch(/^\+\d\d \d{5}-\d{5}$/)
    expect(at('9876543210', 'phone', { number: true })).toMatch(/^9\d{9}$/)
    expect(at('ABCDE1234F', 'id')).toMatch(/^[A-Z]{5}\d{4}[A-Z]$/)
    expect(at('Asha@Example.com', 'email')).toBe(at('asha@example.com', 'email'))
    expect(at('info@a.com', 'email')).not.toBe(at('info@b.com', 'email'))
    expect(at('asha@example.com', 'email', { most: 17 }).length).toBe(16)
    expect(at('1990-02-03 10:00:00', 'born')).toMatch(/^1990-(?:0[1-9]|1[0-2])-(?:[01]\d|2[0-8]) 10:00:00$/)
    expect(at('18.5204303', 'place')).toBe('18.5')
    expect(at('0b0e2f6c-6a0e-4a8e-9a43-1d1f0a2b3c4d', 'other')).toMatch(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/)
    expect(standIn('9876543210', 'phone', 'other key')).not.toBe(at('9876543210', 'phone'))
    expect(standInCell('{"phone":9876543210,"n":1}', null, 'key')).toMatch(/^\{"phone":\d+,"n":1\}$/)
  })
  it('never gives two values the same stand-in when it keeps their shape', () => {
    const phones = new Set(Array.from({ length: 10_000 }, (_, i) => standIn(String(i).padStart(4, '0'), 'phone', 'k')))
    expect(phones.size).toBe(10_000)
    const names = new Set(Array.from({ length: 17_576 }, (_, i) => standIn(`${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(65 + (Math.floor(i / 26) % 26))}${String.fromCharCode(97 + Math.floor(i / 676))}`, 'user', 'k')))
    expect(names.size).toBe(17_576)
    expect(new Set([...'0123456789'].map((d) => standIn(d, 'phone', 'k'))).size).toBe(10)
  })
  it('swaps a stream', () => {
    const swap = standInRows([{ name: 'id', kind: 'number' }, { name: 'contact', kind: 'text' }, { name: 'name', kind: 'text' }], 'k', { hide: [], show: [] })
    const [[id, contact, name]] = swap([['1', 'asha@example.com', 'Asha Rao']]) as [string[]]
    expect(id).toBe('1')
    expect(contact).toMatch(/@example\.com$/)
    expect(contact).not.toContain('asha')
    expect(name).not.toBe('Asha Rao')
    expect(swap([['2', 'not an address', 'Ravi']])[0]![1]).not.toBe('not an address')
  })
})
