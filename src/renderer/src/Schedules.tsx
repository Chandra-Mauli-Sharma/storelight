import { useEffect, useState, type ReactElement } from 'react'
import { grouped } from '../../shared/dashboard'
import { dueAt, EVERY_DAY, MINUTES, repeatText, scheduleProblem, tellText, WEEKDAYS, type Repeat, type SaveFormat, type Schedule, type Tell } from '../../shared/schedule'
import { hasSchemas } from '../../shared/types'
import { formatDuration } from './actions'
import { ask, Modal, Nothing } from './dialogs'
import { Icon } from './icons'
import { SendTo } from './Places'
import { api } from './request'
import { keepSheet, lastSheet, SheetFields } from './SheetDialog'
import { Sql } from './Sql'
import { attempt, newQuery, profileOf, setState, toast, useApp } from './state'

type Listed = Schedule & { running: boolean }
const DAY_LETTERS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']] as const
const FORMATS: [SaveFormat, string][] = [['xlsx', 'Excel'], ['csv', 'CSV'], ['json', 'JSON'], ['parquet', 'Parquet']]
const folderName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path

export const newSchedule = (query: Pick<Schedule, 'name' | 'connectionId' | 'database' | 'sql'>): Schedule => ({
  id: crypto.randomUUID(), ...query, repeat: { time: '09:00', days: WEEKDAYS }, tell: 'always', save: null, on: true, since: Date.now(),
})

/** Such as "today at 09:00". */
function dayAndTime(at: number): string {
  const d = new Date(at)
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000)
  const day = days === 0 ? 'today' : days === 1 ? 'tomorrow' : days === -1 ? 'yesterday' : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
  return `${day} at ${time}`
}

export function SchedulesDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [all, setAll] = useState<Listed[] | null>(null)
  const [editing, setEditing] = useState<Schedule | null>(null)
  const settings = useApp((s) => s.settings)
  const load = (): void => void attempt(() => api.schedules()).then((s) => s && setAll(s))
  useEffect(() => { load(); return window.bridge.onSchedulesChanged(load) }, [])
  const remove = async (s: Schedule): Promise<void> => {
    if (await ask({ title: `Remove ${s.name}?`, body: <p>It no longer runs. Files that it saved stay where they are.</p>, confirm: 'Remove', danger: true })) await attempt(() => api.removeSchedule(s.id))
  }
  const run = async (s: Schedule): Promise<void> => {
    const done = await attempt(() => api.runSchedule(s.id))
    if (done?.error) toast(`${s.name} did not run. ${done.error}`, 'bad')
  }
  const keepRunning = async (on: boolean): Promise<void> => {
    const next = { ...settings, keepRunning: on }
    if (await attempt(async () => { await api.saveSettings(next); return true })) setState({ settings: next })
  }
  const state = (s: Listed): ReactElement => {
    if (s.running) return <span>Running now</span>
    const next = dueAt(s)
    return <>
      {s.last && (s.last.error ? <span className="bad">Failed {dayAndTime(s.last.at)}. {s.last.error}</span> : <span>Ran {dayAndTime(s.last.at)}, {grouped(String(s.last.rows))} {s.last.rows === 1 ? 'row' : 'rows'} in {formatDuration(s.last.ms)}. </span>)}
      {s.on ? Number.isFinite(next) && <span> Next {next <= Date.now() ? 'in a moment' : dayAndTime(next)}.</span> : <span> Paused.</span>}
    </>
  }
  if (editing) return <ScheduleDialog schedule={editing} onClose={() => setEditing(null)} />
  return (
    <Modal title="Schedules" width={720} onClose={onClose} footer={<><label className="check"><input type="checkbox" checked={settings.keepRunning} onChange={(e) => void keepRunning(e.target.checked)} />Keep running in the {window.bridge.platform === 'darwin' ? 'menu bar' : 'tray'} when the window is closed</label><span className="grow" /><button onClick={onClose}>Close</button></>}>
      <div className="saved-list schedules">
        {all && !all.length && <Nothing icon="schedule" action={<button className="primary" onClick={() => { onClose(); newQuery() }}><Icon name="plus" />New query</button>}><p>Run a query every morning, save its rows to a file, or hear when a number is too high.<br />Run a query, then choose the alarm clock below its result.</p></Nothing>}
        {all?.map((s) => (
          <div key={s.id} data-off={s.on ? undefined : ''}>
            <button aria-label={`Change ${s.name}`} onClick={() => setEditing(s)}>
              <strong>{s.name}</strong>
              <span className="muted">{[repeatText(s.repeat), profileOf(s.connectionId)?.name ?? 'Connection removed', s.save && `saves ${FORMATS.find(([f]) => f === s.save!.format)![1]} to ${folderName(s.save.folder)}`, s.sheet && `sends rows to the tab ${s.sheet.tab}`, tellText(s)].filter(Boolean).join(', ')}</span>
              <span className="muted small">{state(s)}</span>
            </button>
            {s.last?.sheet && <button className="icon-button" aria-label={`Open the sheet of ${s.name}`} title="Open the sheet" onClick={() => void attempt(() => api.showScheduleFile(s.id))}><Icon name="open" /></button>}
            {s.last?.file && <button className="icon-button" aria-label={`Show the file of ${s.name}`} title="Show the file" onClick={() => void attempt(() => api.showScheduleFile(s.id))}><Icon name="open" /></button>}
            <button className="icon-button" aria-label={`Run ${s.name} now`} title="Run now" disabled={s.running} onClick={() => void run(s)}><Icon name="run" /></button>
            <button className="icon-button" aria-label={s.on ? `Pause ${s.name}` : `Turn on ${s.name}`} title={s.on ? 'Pause' : 'Turn on'} onClick={() => void attempt(() => api.saveSchedule({ ...s, on: !s.on }))}><Icon name={s.on ? 'pause' : 'schedule'} /></button>
            <button className="icon-button" aria-label={`Remove ${s.name}`} title="Remove" onClick={() => void remove(s)}><Icon name="trash" /></button>
          </div>
        ))}
      </div>
    </Modal>
  )
}

export function ScheduleDialog({ schedule: first, onClose }: { schedule: Schedule; onClose: () => void }): ReactElement {
  const [s, setS] = useState(first)
  const [problem, setProblem] = useState<string | null>(null)
  const profile = profileOf(s.connectionId)
  const set = (change: Partial<Schedule>): void => { setS({ ...s, ...change }); setProblem(null) }
  const { repeat, save, tell } = s
  const kind = 'minutes' in repeat ? 'minutes' : 'days'
  const pick = async (): Promise<void> => {
    const folder = await attempt(() => api.pickFolder())
    if (folder) set({ save: { format: 'xlsx', replace: false, ...save, folder } })
  }
  const done = async (): Promise<void> => {
    const wrong = !profile ? 'Its connection was removed.' : scheduleProblem(s, profile.engine)
    if (wrong) return setProblem(wrong)
    if (await attempt(async () => { await api.saveSchedule(s); return true })) {
      if (s.sheet) keepSheet(s.sheet)
      toast(`${s.name.trim()}: ${repeatText(repeat).toLowerCase().replace(/monday|tuesday|wednesday|thursday|friday|saturday|sunday/g, (d) => d[0]!.toUpperCase() + d.slice(1))}`, 'good')
      onClose()
    }
  }
  const setDays = (day: number): void => { if ('days' in repeat) set({ repeat: { ...repeat, days: repeat.days.includes(day) ? repeat.days.filter((d) => d !== day) : [...repeat.days, day].sort() } }) }
  return (
    <Modal title="Run on a schedule" width={560} onClose={onClose} footer={<>{problem && <span className="bad" role="alert">{problem}</span>}<span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => void done()}>Save schedule</button></>}>
      <form className="pin-form schedule-form" onSubmit={(e) => { e.preventDefault(); void done() }}>
        <label className="field"><span>Name</span><input autoFocus value={s.name} onFocus={(e) => e.target.select()} onChange={(e) => set({ name: e.target.value })} /></label>
        <div className="schedule-query"><Sql engine={profile?.engine} text={s.sql.replace(/\s+/g, ' ').slice(0, 300)} className="plain" /><span className="muted small">{[profile?.name, profile && hasSchemas(profile.engine) ? s.database : ''].filter(Boolean).join(', ')}</span></div>
        <div className="field"><span>Repeat</span>
          <div className="row">
            <div className="segments" role="group" aria-label="Repeat">
              <button type="button" aria-pressed={kind === 'days'} onClick={() => kind === 'days' || set({ repeat: { time: '09:00', days: WEEKDAYS } })}>On days</button>
              <button type="button" aria-pressed={kind === 'minutes'} onClick={() => kind === 'minutes' || set({ repeat: { minutes: 60 } })}>Every few minutes or hours</button>
            </div>
          </div>
        </div>
        {'minutes' in repeat
          ? <label className="field"><span>How often</span><select value={repeat.minutes} onChange={(e) => set({ repeat: { minutes: Number(e.target.value) } })}>{MINUTES.map((m) => <option key={m} value={m}>{repeatText({ minutes: m })}</option>)}</select></label>
          : <div className="when">
              <div className="days" role="group" aria-label="Days">{DAY_LETTERS.map(([d, label]) => <button key={d} type="button" aria-pressed={repeat.days.includes(d)} onClick={() => setDays(d)}>{label}</button>)}</div>
              <span className="muted">at</span>
              <input type="time" aria-label="Time" required value={repeat.time} onChange={(e) => set({ repeat: { ...repeat, time: e.target.value } as Repeat })} />
              {repeat.days.length < 7 && <button type="button" className="link" onClick={() => set({ repeat: { ...repeat, days: EVERY_DAY } })}>Every day</button>}
            </div>}
        <div className="field"><span>Notify me</span>
          <div className="row">
            <select aria-label="Notify me" value={tell} onChange={(e) => set({ tell: e.target.value as Tell })}>
              <option value="always">Each time it ran</option><option value="rows">When there are rows</option><option value="empty">When there are no rows</option>
              <option value="above">When the number is above</option><option value="below">When the number is below</option><option value="never">Only when it fails</option>
            </select>
            {(tell === 'above' || tell === 'below') && <input aria-label="Number to compare with" inputMode="decimal" value={s.limit ?? ''} onChange={(e) => set({ limit: e.target.value })} />}
          </div>
          {(tell === 'above' || tell === 'below') && <span className="muted small">Looks at the first number in the first row. You hear it when that starts, and once a day while it lasts.</span>}
        </div>
        <SendTo to={s.send} onChange={(send) => set({ send })} />
        <div className="field"><span>Save the rows</span>
          {save
            ? <>
                <div className="row">
                  <select aria-label="File type" value={save.format} onChange={(e) => set({ save: { ...save, format: e.target.value as SaveFormat } })}>{FORMATS.map(([f, label]) => <option key={f} value={f}>{label}</option>)}</select>
                  <button type="button" title={save.folder} onClick={() => void pick()}><Icon name="open" />{folderName(save.folder)}</button>
                  <button type="button" className="link" onClick={() => set({ save: null })}>Do not save</button>
                </div>
                <label className="check"><input type="checkbox" checked={save.replace} onChange={(e) => set({ save: { ...save, replace: e.target.checked } })} />Keep one file and replace it each time</label>
                {Boolean(s.send?.length) && <label className="check"><input type="checkbox" checked={Boolean(s.attach)} onChange={(e) => set({ attach: e.target.checked })} />Send the file along with an email</label>}
              </>
            : s.sheet
              ? <><SheetFields place={s.sheet} set={(sheet) => set({ sheet })} /><p className="muted small">Each run replaces everything in this tab.</p><div className="row"><button type="button" className="link" onClick={() => setS(({ sheet: _none, ...rest }) => rest)}>Do not send</button></div></>
              : <div className="row"><button type="button" onClick={() => void pick()}><Icon name="open" />Choose a folder…</button><button type="button" onClick={() => set({ sheet: lastSheet(s.name.trim()) })}>Google Sheets…</button></div>}
        </div>
        <p className="muted small">It runs while Storelight is open. One that was missed runs when you open it again. The query can only read.</p>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
