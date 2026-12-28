import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { bytes, gather, KEEP_DAYS, noticesOf, SPANS, type Health, type Point, type Span } from '../../shared/health'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { ask } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { useShown } from './shown'
import { attempt, toast, useApp, type ActivityTab as Tab } from './state'

type Key = 'ping' | 'connections' | 'running' | 'rate' | 'waiting' | 'cached' | 'size'
const round = (n: number): string => (n < 10 ? n.toFixed(1).replace(/\.0$/, '') : formatCount(Math.round(n)))
const LINES: { key: Key; name: string; about: string; show: (n: number) => string }[] = [
  { key: 'ping', name: 'Time to answer', about: 'How long the smallest question took, with the way there and back', show: (n) => `${round(n)} ms` },
  { key: 'rate', name: 'Queries in a second', about: 'From all programs', show: round },
  { key: 'connections', name: 'Connections', about: 'Open at that time', show: round },
  { key: 'running', name: 'Running queries', about: 'Busy at that time', show: round },
  { key: 'waiting', name: 'Waiting for a lock', about: 'The most at any one time', show: round },
  { key: 'cached', name: 'Read from memory', about: 'The rest came from the disk', show: (n) => `${(n * 100).toFixed(n > 0.99 && n < 1 ? 2 : 1).replace(/\.0+$/, '')}%` },
  { key: 'size', name: 'Size', about: 'Tables and indexes, counted once an hour', show: bytes },
]
const LOAD_MS = 20_000

/** How the server was doing since Storelight began to look at it once a minute. */
export function HealthView({ tab, active, choice }: { tab: Tab; active: boolean; choice: ReactElement | null }): ReactElement {
  const inSight = useShown()
  const name = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId)?.name) ?? ''
  const [health, setHealth] = useState<Health | null>(null)
  const [picked, setSpan] = useState<Span | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [hover, setHover] = useState<number | null>(null)

  const load = (): Promise<void> => api.health(tab.connectionId).then((h) => { setHealth(h); setProblem(null) }, (e: unknown) => setProblem(errorInfo(e).message))
  useEffect(() => {
    if (!inSight) return
    void load()
    const timer = setInterval(() => void load(), LOAD_MS)
    return () => clearInterval(timer)
  }, [tab.id, inSight])
  useCommands({ refresh: () => void load() }, active)

  const watch = async (on: boolean): Promise<void> => {
    if (!on && !(await ask({ title: `Stop watching ${name}?`, body: <p>What was measured until now is deleted.</p>, confirm: 'Stop and delete', danger: true }))) return
    setBusy(true)
    await attempt(async () => { await api.watchHealth(tab.connectionId, on); if (on) toast(`${name} is looked at once a minute now`, 'good') })
    await load()
    setBusy(false)
  }
  const now = Date.now()
  // A day of nearly nothing says less than the first hour.
  const span: Span = picked ?? (health?.since != null && now - health.since < 3 * SPANS.hour.ms ? 'hour' : 'day')
  const { ms, step } = SPANS[span]
  const recent = useMemo(() => (health?.points ?? []).filter((p) => p.at > now - ms), [health, span])
  const points = useMemo(() => (step === SPANS.hour.step ? recent : gather(recent, step)), [recent, step])
  const notices = useMemo(() => noticesOf(recent, health?.most ?? null), [recent, health])
  const from = Math.max(now - ms, points[0]?.at ?? now)
  const at = hover === null ? null : points.reduce<Point | null>((best, p) => (!best || Math.abs(p.at - hover) < Math.abs(best.at - hover) ? p : best), null)
  const up = recent.reduce((s, p) => s + p.up, 0)
  const all = up + recent.reduce((s, p) => s + p.down, 0)

  return (
    <div className="tab-body">
      <div className="toolbar">
        {choice}
        <span className="grow" />
        {health?.since != null && <>
          <div className="segments" role="group" aria-label="Time">{(Object.keys(SPANS) as Span[]).map((s) => <button key={s} aria-pressed={span === s} onClick={() => setSpan(s)}>{SPANS[s].name}</button>)}</div>
          <button className="quiet" disabled={busy} onClick={() => void watch(false)}><Icon name="stop" />Stop watching</button>
        </>}
      </div>
      <div className="health">
        {problem && <p className="outcome" role="alert">{problem}</p>}
        {!health ? null : health.since === null ? (
          <div className="empty">
            <p><strong>See how {name} is doing over days and weeks.</strong></p>
            <p>Storelight looks at it once a minute while the app is open: how fast it answers, how many queries and connections it has, what waits for a lock, and how it grows. It is kept on this computer for {KEEP_DAYS} days, and you are told when the server does not answer for three minutes.</p>
            <button className="primary" disabled={busy} onClick={() => void watch(true)}>{busy ? 'Looking' : 'Start watching'}</button>
          </div>
        ) : <>
          {health.problem && <p className="outcome" role="alert">The last look did not work: {health.problem}</p>}
          <ul className="health-notices" aria-label="What stands out">
            {all > 0 && <li><Icon name={up === all ? 'check' : 'warning'} size={14} />{up === all ? 'It answered every time.' : `It answered ${((up / all) * 100).toFixed(1)}% of the time.`}</li>}
            {notices.map((n) => <li key={n.text} data-level={n.level}><Icon name="warning" size={14} />{n.text}</li>)}
          </ul>
          {points.length < 2 ? <p className="empty">The lines begin after a few minutes.</p> : (
            <div className="health-lines">
              {LINES.map((l) => <Line key={l.key} line={l} points={points} from={from} to={now} step={step} at={at} onHover={setHover} most={l.key === 'connections' ? health.most : null} />)}
            </div>
          )}
        </>}
      </div>
    </div>
  )
}

const W = 420
const H = 90
function Line({ line, points, from, to, step, at, onHover, most }: { line: (typeof LINES)[number]; points: Point[]; from: number; to: number; step: number; at: Point | null; onHover: (at: number | null) => void; most: number | null }): ReactElement | null {
  const { key, name, about, show } = line
  const known = points.filter((p) => p[key] !== null)
  if (!known.length) return null
  const values = known.map((p) => p[key]!)
  const high = Math.max(...values)
  // A size or a share that hardly moves is drawn from near its lowest value, and everything else from zero.
  const least = Math.min(...values)
  const low = key !== 'size' && key !== 'cached' ? 0 : high === least ? least * 0.8 : least - (high - least) * 0.2
  const top = high > low ? high : low + 1
  const x = (t: number): number => ((t - from) / Math.max(1, to - from)) * W
  const y = (v: number): number => H - 4 - ((v - low) / (top - low)) * (H - 10)
  // The line has a gap where nothing was measured. The size comes only once an hour.
  const gap = Math.max(step * 2.5, key === 'size' ? 2.5 * 3_600_000 : 0)
  let path = ''
  known.forEach((p, i) => { path += `${i && p.at - known[i - 1]!.at <= gap ? 'L' : 'M'}${x(p.at).toFixed(1)} ${y(p[key]!).toFixed(1)}` })
  const shown = at ? at[key] : known.at(-1)![key]
  const label = (t: number): string => new Date(t).toLocaleString([], to - from > 36 * 3_600_000 ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' })
  return (
    <section aria-label={name} title={about}>
      <header><h3>{name}</h3><strong>{shown === null ? '–' : show(shown)}</strong><span className="muted">{at ? label(at.at) : most ? `of ${formatCount(most)}` : 'now'}</span></header>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${name}: from ${show(least)} to ${show(high)}`}
        onPointerMove={(e) => { const box = e.currentTarget.getBoundingClientRect(); onHover(from + ((e.clientX - box.left) / box.width) * (to - from)) }} onPointerLeave={() => onHover(null)}>
        {points.filter((p) => p.down > 0).map((p) => <rect key={p.at} className="health-down" x={x(p.at)} y={0} width={Math.max(2, x(p.at + step) - x(p.at))} height={H} />)}
        <path d={path} />
        {known.length === 1 && <circle cx={x(known[0]!.at)} cy={y(values[0]!)} r={2.5} />}
        {at && <line x1={x(at.at)} x2={x(at.at)} y1={0} y2={H} />}
      </svg>
      <footer className="muted"><span>{label(from)}</span><span>{show(least) === show(high) ? `always ${show(high)}` : `${show(least)} to ${show(high)}`}</span><span>{label(to)}</span></footer>
    </section>
  )
}
