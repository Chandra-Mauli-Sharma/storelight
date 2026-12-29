/** Finds how the collections of two MongoDB databases differ, and writes the commands that make the second like the first. */
import type { SchemaShape, TableDiff } from './compare'
import { mongoCollection } from './mongo'

/** What an option goes back to when it is not there. Every other one is fixed when the collection is made. */
const CHANGED_LATER: Record<string, string> = {
  validator: '{}', validationLevel: '"strict"', validationAction: '"error"', expireAfterSeconds: '"off"', changeStreamPreAndPostImages: '{ enabled: false }',
}

export function mongoDiff(source: SchemaShape, target: SchemaShape): TableDiff[] {
  const out: TableDiff[] = []
  const add = (d: Pick<TableDiff, 'name' | 'status'> & Partial<TableDiff>): void => void out.push({ kind: 'table', notes: [], loses: false, first: [], main: [], last: [], ...d })
  const there = new Map(target.tables.map((t) => [t.name, t]))
  for (const want of source.tables) {
    const have = there.get(want.name)
    if (!have) { add({ name: want.name, status: 'missing', main: [want.options, ...want.parts.map((p) => p.sql)] }); continue }
    const notes: string[] = []
    const first: string[] = []
    const last: string[] = []
    const drop = (name: string): void => void first.push(`${mongoCollection(want.name)}.dropIndex(${JSON.stringify(name)})`)
    for (const p of want.parts) {
      const old = have.parts.find((x) => x.name === p.name)
      if (old?.sql === p.sql) continue
      notes.push(old ? `Index ${p.name} differs` : `Index ${p.name} is missing`)
      if (old) drop(p.name)
      last.push(p.sql)
    }
    for (const p of have.parts) if (!want.parts.some((x) => x.name === p.name)) { notes.push(`Index ${p.name} is extra`); drop(p.name) }
    const [now, then] = [have.mongo ?? {}, want.mongo ?? {}]
    const change: string[] = []
    for (const name of new Set([...Object.keys(then), ...Object.keys(now)])) {
      const later = CHANGED_LATER[name]
      // What is not there is as good as the value that the server takes for it.
      if ((now[name] ?? later) === (then[name] ?? later)) continue
      const missing = then[name] === undefined ? `Option ${name} is extra` : now[name] === undefined ? `Option ${name} is missing` : `Option ${name} differs`
      notes.push(later === undefined ? `${missing}, which is set when the collection is made, so it is left for you` : missing)
      if (later !== undefined) change.push(`${name}: ${then[name] ?? later}`)
    }
    if (notes.length) add({ name: want.name, status: 'different', notes, first, main: change.length ? [`db.runCommand({ collMod: ${JSON.stringify(want.name)}, ${change.join(', ')} })`] : [], last })
  }
  for (const have of target.tables) if (!source.tables.some((t) => t.name === have.name)) add({ name: have.name, status: 'extra', loses: true, main: [`${mongoCollection(have.name)}.drop()`] })

  const views = new Map((target.code ?? []).map((v) => [v.name, v]))
  const wanted = source.code ?? []
  // A view goes before a collection of its name is made, and comes after one has gone.
  for (const v of wanted) {
    const have = views.get(v.name)
    if (!have) add({ name: v.name, kind: 'view', status: 'missing', last: [v.parts![0]!] })
    else if (have.form !== v.form) add({ name: v.name, kind: 'view', status: 'different', last: [`db.runCommand({ collMod: ${JSON.stringify(v.name)}, ${v.form} })`] })
  }
  for (const v of views.values()) if (!wanted.some((w) => w.name === v.name)) add({ name: v.name, kind: 'view', status: 'extra', loses: true, first: [`${mongoCollection(v.name)}.drop()`] })
  return out
}
