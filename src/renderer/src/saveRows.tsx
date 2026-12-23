import { changeSql } from '../../shared/rows'
import type { ProfileSummary, RowChange, TableDetail } from '../../shared/types'
import { ask } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { getState, toast } from './state'

/** Shows the SQL of row changes, and runs it when the person agrees. Returns whether they were saved. */
export async function saveRows(profile: ProfileSummary, tab: string, database: string, detail: TableDetail, changes: () => RowChange[], started: (saving: boolean) => void): Promise<boolean> {
  let list: RowChange[]
  let sql: string[]
  try {
    list = changes()
    sql = list.map((c) => changeSql(c, detail, profile.engine, true))
  } catch (e) {
    toast(errorInfo(e).message, 'bad')
    return false
  }
  const production = profile.environment === 'production'
  const yes = await ask({
    title: `Save ${list.length} ${list.length === 1 ? 'change' : 'changes'}?`, width: 680, danger: production,
    confirm: production ? 'Save to production' : 'Save',
    body: (
      <>
        <p>{production && <><strong>{profile.name}</strong> is marked as production. </>}{getState().connected[profile.id]?.atomic === false ? 'These run one after the other, because this MongoDB server has no replica set. If one fails, the ones before it stay.' : 'These run together. If one fails, none are saved.'}</p>
        <Sql className="block tall" engine={profile.engine} text={sql.slice(0, 200).map((s) => (profile.engine === 'redis' ? s : `${s};`)).join('\n') + (sql.length > 200 ? `\n${profile.engine === 'redis' ? '#' : '--'} and ${sql.length - 200} more` : '')} />
      </>
    ),
  })
  if (!yes) return false
  started(true)
  try {
    const count = await api.applyChanges(profile.id, tab, database, detail.schema, detail.name, list)
    toast(`Saved ${count} ${count === 1 ? 'change' : 'changes'}`, 'good')
    return true
  } catch (e) {
    const info = errorInfo(e)
    await ask({ title: 'Your changes were not saved', width: 560, confirm: 'OK', body: <ErrorPanel error={info} /> })
    return false
  } finally {
    started(false)
  }
}
