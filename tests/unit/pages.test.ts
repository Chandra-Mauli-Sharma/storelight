import { expect, it, vi } from 'vitest'
import type { AboutPage } from '../../src/shared/api'

vi.mock('electron', () => ({ app: {}, net: {} }))
const { pageUrl } = await import('../../src/main/updates')

it('opens only its own pages', () => {
  expect(pageUrl('downloads')).toBe('https://chandra-mauli-sharma.github.io/storelight/download/')
  for (const page of ['https://example.com', 'toString', '__proto__']) expect(() => pageUrl(page as AboutPage)).toThrow('There is no such page')
})
