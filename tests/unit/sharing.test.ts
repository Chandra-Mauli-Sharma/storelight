import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Dashboard } from '../../src/shared/dashboard'
import type { Notebook } from '../../src/shared/notebook'
import { fileName, missingName, readDashboard, readNotebook, readQuery, writeDashboard, writeNotebook, writeQuery, type Place } from '../../src/shared/sharing'

vi.mock('../../src/main/log', () => ({ log: () => {} }))
const { SharedFolder } = await import('../../src/main/sharedFolder')

const MINE: Place[] = [{ id: 'a', name: 'Shop', engine: 'postgres' }, { id: 'm', name: 'Events', engine: 'mongodb' }]
const THEIRS: Place[] = [{ id: 'z', name: 'shop', engine: 'postgres' }]
const chart = { config: { type: 'bar' as const, x: 0, values: [1], split: null, combine: 'sum' as const }, columns: ['day', 'n'] }
const book: Notebook = { id: 'n', name: 'Sales', connectionId: 'a', database: 'shop', cells: [{ id: '1', kind: 'text', text: 'Why --> so' }, { id: '2', kind: 'query', text: 'SELECT 1', chart }] }
const board: Dashboard = { id: 'd', name: 'Today', every: 60, filters: { day: { kind: 'date', text: '2026-01-01' } }, cards: [{ id: 'c', title: 'Orders', connectionId: 'a', database: 'shop', sql: 'SELECT :day', show: 'number', width: 'half', alert: { when: 'above', limit: '5' } }] }

let folder: string
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'shared-')) })
afterEach(() => rm(folder, { recursive: true, force: true }))

it('finds the connection by its name on another computer', () => {
  const file = { path: 'queries/Top.sql', name: 'Top', extension: '.sql' }
  const query = { id: 'q', name: 'Top', sql: 'SELECT 1;\n-- end', connectionId: 'a', database: 'shop', short: 'top' }
  const text = writeQuery(query, '.sql', MINE)
  expect(text).toBe('-- storelight: {"id":"q","name":"Top","connection":"Shop","engine":"postgres","database":"shop","short":"top"}\nSELECT 1;\n-- end\n')
  expect(readQuery(text, file, THEIRS)).toEqual({ ...query, connectionId: 'z' })
  // One that is not here keeps its name, also when it is saved again.
  const lost = readQuery(text, file, [])
  expect(missingName(lost.connectionId)).toBe('Shop')
  expect(writeQuery(lost, '.sql', [])).toContain('"connection":"Shop"')
  expect(readQuery('\uFEFFSELECT 2\r\n', file, MINE)).toEqual({ id: 'file:queries/Top.sql', name: 'Top', sql: 'SELECT 2', connectionId: null, database: '' })
  expect(writeQuery({ ...query, connectionId: 'm' }, '.js', MINE)).toMatch(/^\/\/ storelight: /)
})

it('writes notebooks and dashboards that read back the same', () => {
  const text = writeNotebook(book, MINE)
  expect(text.split('\n')[0]).not.toMatch(/--.*--.*-->/)
  const back = readNotebook(text, { path: 'notebooks/Sales.md', name: 'Sales' }, THEIRS)
  expect({ ...back, cells: back.cells.map(({ id: _id, ...c }) => c) }).toEqual({ ...book, connectionId: 'z', cells: book.cells.map(({ id: _id, ...c }) => c) })
  expect(readDashboard(writeDashboard(board, MINE), { path: 'x', name: 'x' }, MINE)).toEqual(board)
  expect(readDashboard('{"cards":[]}', { path: 'x', name: 'x' }, MINE)).toBeNull()
  const odd = readDashboard('{"storelight":"dashboard","cards":[{"sql":"SELECT 1","show":"video","chart":{"columns":["a"],"config":{"type":"bar","x":9,"values":[]}}},{"title":"no query"}]}', { path: 'dashboards/Odd.json', name: 'Odd' }, MINE)!
  expect(odd).toMatchObject({ id: 'file:dashboards/Odd.json', name: 'Odd', every: null, cards: [{ show: 'table', title: 'Untitled' }] })
  expect(odd.cards[0]!.chart).toBeUndefined()
})

it('makes names that every system takes for a file', () => {
  expect(['a/b: c?', '..', 'end. ', '\u0001'].map(fileName)).toEqual(['a-b- c-', 'Untitled', 'end', '-'])
})

it('never writes over what someone else changed', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  try {
    const mine = new SharedFolder(data, () => MINE)
    await mine.use(folder)
    await mine.write('notebooks', book)
    const path = join(folder, 'notebooks', 'Sales.md')
    // This tab had the notebook open before it was shared, so it knows no version.
    await mine.write('notebooks', { ...book, database: 'one' })
    const [opened] = (await mine.read()).notebooks
    // Saving again and again from the same tab works, although each save makes a new version.
    await mine.write('notebooks', { ...opened!, database: 'two' })
    await mine.write('notebooks', { ...opened!, database: 'three' })
    const theirs = (await readFile(path, 'utf8')).replace('SELECT 1', 'SELECT 2')
    await writeFile(path, theirs)
    // Reading the list, as other parts of the app do, does not make the open tab any newer.
    await mine.read()
    await expect(mine.write('notebooks', { ...opened!, database: 'four' })).rejects.toMatchObject({ info: { code: 'SHARED_CHANGED' } })
    await expect(mine.write('notebooks', { ...book, database: 'four' })).rejects.toThrow('was changed in the shared folder')
    expect(await readFile(path, 'utf8')).toBe(theirs)
    await mine.write('notebooks', { ...(await mine.read()).notebooks[0]!, database: 'five' })
    expect(await readFile(path, 'utf8')).toContain('"database":"five"')
    const [last] = mine.last.notebooks
    await rm(path)
    await mine.read()
    await expect(mine.write('notebooks', last!)).rejects.toThrow('was removed from the shared folder')
    expect(await readdir(join(folder, 'notebooks'))).toEqual([])
  } finally { await rm(data, { recursive: true, force: true }) }
})

it('keeps files of others, and follows a new name', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  try {
    await mkdir(join(folder, 'queries'))
    await writeFile(join(folder, 'queries', 'Top.sql'), 'SELECT 1')
    await writeFile(join(folder, 'queries', 'notes.txt'), 'not a query')
    const mine = new SharedFolder(data, () => MINE)
    await mine.use(folder)
    expect(mine.last.queries).toMatchObject([{ id: 'file:queries/Top.sql', name: 'Top', sql: 'SELECT 1' }])
    await mine.write('queries', { id: 'q', name: 'Top', sql: 'SELECT 2', connectionId: 'm', database: '' })
    await mine.write('queries', { id: 'r', name: 'Top', sql: 'SELECT 3', connectionId: 'a', database: '' })
    expect((await readdir(join(folder, 'queries'))).sort()).toEqual(['Top 2.sql', 'Top.js', 'Top.sql', 'notes.txt'])
    await mine.write('queries', { ...mine.last.queries.find((q) => q.id === 'r')!, name: 'Best' })
    expect((await readdir(join(folder, 'queries'))).sort()).toEqual(['Best.sql', 'Top.js', 'Top.sql', 'notes.txt'])
    await mine.remove('queries', 'q')
    expect((await readdir(join(folder, 'queries'))).sort()).toEqual(['Best.sql', 'Top.sql', 'notes.txt'])
    // The choice is kept for the next start.
    await mine.settled()
    const again = new SharedFolder(data, () => MINE)
    expect((await again.read()).queries.map((q) => q.name)).toEqual(['Best', 'Top'])
    await again.use(null)
    expect(again.last.queries).toEqual([])
    expect((await readdir(join(folder, 'queries'))).length).toBe(3)
  } finally { await rm(data, { recursive: true, force: true }) }
})
