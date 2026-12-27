import type { Definition } from '../shared/lineage'
import type { DbSession } from './driver'

/** More than this would keep the server busy for a question that somebody waits for. */
const MOST = 400

/** The text of every view, routine and trigger of a schema. One that may not be read is left out. */
export async function readDefinitions(session: DbSession, schema: string): Promise<{ all: Definition[]; left: number }> {
  const objects = (await session.listObjects(schema)).filter((o) => !['table', 'event'].includes(o.kind))
  const all: Definition[] = []
  // Views first, because the others are only worth something with them.
  const order = objects.toSorted((a, b) => Number(!a.kind.includes('view')) - Number(!b.kind.includes('view')))
  for (const o of order.slice(0, MOST)) {
    const sql = await session.definition(schema, o).catch(() => null)
    if (sql) all.push({ schema, name: o.name, kind: o.kind, sql })
  }
  return { all, left: objects.length - all.length }
}
