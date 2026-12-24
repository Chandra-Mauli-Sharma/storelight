import { useEffect, useState } from 'react'
import type { KnownTable } from '../../shared/entities'
import { hasSchemas, isRelational, mainSchema, type Engine } from '../../shared/types'
import { NOTHING_KNOWN, type Known } from './dialects'
import { api } from './request'
import { catalogDatabase, objectsKey, useApp } from './state'

/** The tables, columns, keys and routines that an editor for this place can suggest. */
export function useKnown(connectionId: string | null, chosen: string, engine: Engine): { schema: Record<string, string[]>; names: Known } {
  const info = useApp((s) => (connectionId ? s.connected[connectionId] : undefined))
  const database = chosen || info?.database || ''
  const [schema, setSchema] = useState<Record<string, string[]>>({})
  const [names, setNames] = useState<Known>(NOTHING_KNOWN)
  // A new or changed table in the sidebar is worth completing too.
  const known = useApp((s) => (connectionId ? s.objects[objectsKey(connectionId, database, hasSchemas(engine) ? mainSchema(engine, info?.schemas ?? []) : database)] : undefined))
  useEffect(() => {
    if (!info || !connectionId) return
    let stale = false
    const id = connectionId
    const at = catalogDatabase(id, database)
    const main = hasSchemas(engine) ? mainSchema(engine, info.schemas) : database
    const places = !hasSchemas(engine) ? (database ? [database] : []) : info.schemas.filter((s) => !['pg_catalog', 'information_schema', 'sys', 'INFORMATION_SCHEMA', 'SYS', 'SYSTEM'].includes(s)).slice(0, 5)
    const read = async (place: string): Promise<KnownTable[]> => {
      // The columns come from both, because only the first knows the views and only the second knows the types.
      const [columns, drawn] = await Promise.all([api.columns(id, at, place), isRelational(engine) ? api.diagram(id, at, place).catch(() => null) : null])
      const types = new Map(drawn?.tables.map((t) => [t.name, new Map(t.columns.map((c) => [c.name, c.type]))]))
      if (drawn && place === main) setNames((n) => (stale ? n : { ...n, keys: drawn.keys }))
      return Object.entries(columns).map(([name, list]) => ({
        schema: place, name, ...(place === main && known?.some((o) => o.name === name && o.kind.includes('view')) ? { view: true } : {}),
        columns: list.map((c) => { const type = types.get(name)?.get(c); return { name: c, ...(type ? { type } : {}) } }),
      }))
    }
    void Promise.all(places.map(read))
      .then((all) => {
        if (stale) return
        const tables = all.flat()
        // Tables of the main schema go last, because a later name takes the place of an earlier one.
        const merged: Record<string, string[]> = {}
        for (const t of tables.toReversed()) {
          const columns = t.columns.map((c) => c.name)
          merged[t.name] = columns
          if (hasSchemas(engine) && t.schema !== main) merged[`${t.schema}.${t.name}`] = columns
        }
        setSchema(merged)
        const routines = (known ?? []).filter((o) => o.kind === 'function' || o.kind === 'procedure').map((o) => ({ name: o.name, detail: o.kind, ...(o.rows ? { table: true } : {}) }))
        setNames((n) => ({ ...n, catalog: { main, schemas: hasSchemas(engine) ? info.schemas : engine === 'sqlite' ? [] : info.databases, tables, routines }, load: read }))
      })
      .catch(() => {}) // Completion is a convenience, so a failure is not worth a message.
    return () => { stale = true }
  }, [info, connectionId, database, engine, known])
  return { schema, names }
}
