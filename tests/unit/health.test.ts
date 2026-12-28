import { expect, it } from 'vitest'
import { gather, noticesOf, pointFrom, shrink, silent, type Look, type Point } from '../../src/shared/health'

const M = 60_000
const D = 24 * 60 * M
const look = (at: number, more: Partial<Look> = {}): Look => ({ at, ping: 2, connections: 5, running: 1, waiting: 0, size: null, queries: 1000, hits: 900, reads: 100, ...more })
const point = (at: number, more: Partial<Point> = {}): Point => ({ ...pointFrom(look(at), null), ...more })

it('counts what was added between two looks', () => {
  expect(pointFrom(look(M), null)).toMatchObject({ rate: null, cached: null, connections: 5 })
  expect(pointFrom(look(2 * M, { queries: 1600, hits: 990, reads: 110 }), look(M))).toMatchObject({ rate: 10, cached: 0.9 })
  // The server started again, or the computer slept.
  expect(pointFrom(look(2 * M, { queries: 5 }), look(M)).rate).toBeNull()
  expect(pointFrom(look(60 * M, { queries: 9999 }), look(M)).rate).toBeNull()
})
it('puts old points together without losing a wait or a silence', () => {
  const all = [point(0, { ping: 1, waiting: 0 }), point(M, { ping: 3, waiting: 4, size: 10 }), silent(2 * M), point(10 * M)]
  const [first, second] = gather(all, 10 * M)
  expect(first).toMatchObject({ at: 0, up: 2, down: 1, ping: 2, waiting: 4, size: 10 })
  expect(second).toBe(all[3])
})
it('stays small for months, and gives the same when it is done twice', () => {
  const now = 100 * D
  let points: Point[] = []
  for (let at = 0; at <= now; at += 5 * M) points.push(point(at))
  const once = shrink(points, now)
  expect(once.length).toBeLessThan(3500)
  expect(once[0]!.at).toBeGreaterThanOrEqual(10 * D)
  expect(shrink(once, now)).toEqual(once)
  expect(once.every((p, i) => i === 0 || p.at > once[i - 1]!.at)).toBe(true)
  // Done each minute, it ends the same as done once.
  points = []
  for (let at = 0; at <= 3 * D; at += 5 * M) points = shrink([...points, point(at, { ping: at / M })], at)
  const whole: Point[] = []
  for (let at = 0; at <= 3 * D; at += 5 * M) whole.push(point(at, { ping: at / M }))
  const direct = shrink(whole, 3 * D)
  expect(points.map((p) => [p.at, p.up])).toEqual(direct.map((p) => [p.at, p.up]))
  points.forEach((p, i) => expect(p.ping).toBeCloseTo(direct[i]!.ping!, 6))
})
it('points out what a person should see', () => {
  const calm = Array.from({ length: 60 }, (_, i) => point(i * M))
  expect(noticesOf(calm, 100)).toEqual([])
  const bad = [...calm.map((p, i) => ({ ...p, size: i ? null : 1e9 })), point(2 * D, { connections: 96, waiting: 3, size: 3e9 }), silent(2 * D + M)]
  expect(noticesOf(bad, 100).map((n) => [n.level, n.text.slice(0, 24)])).toEqual([['bad', 'It did not answer for 1 '], ['bad', 'Up to 96 of its 100 conn'], ['warn', 'Queries waited for locks'], ['warn', 'It grew by 1.9 GB in 2 d']])
  expect(noticesOf([...calm, ...Array.from({ length: 10 }, (_, i) => point((60 + i) * M, { ping: 80 }))], null)[0]!.text).toBe('It answers slower than usual: 80 ms now, and 2 ms before.')
})
