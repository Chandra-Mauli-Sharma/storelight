import { useEffect, useRef, useState, type ReactElement } from 'react'
import { INTERVALS, intervalName } from '../../shared/watch'
import { Icon } from './icons'
import { ContextMenu } from './menu'

/** Runs something again and again while `on`, and waits for each run to end before the next. */
export function useRepeat(every: number | null, on: boolean, run: () => Promise<unknown>, /** Also while the window is hidden. */ unseen = false): void {
  const latest = useRef(run)
  latest.current = run
  useEffect(() => {
    if (!every || !on) return
    let timer: ReturnType<typeof setTimeout>
    let ended = false
    const next = (): void => {
      timer = setTimeout(() => {
        // Nobody sees it when the window is hidden, so the server is left alone.
        if (document.hidden && !unseen) return next()
        void latest.current().finally(() => { if (!ended) next() })
      }, every * 1000)
    }
    next()
    return () => { ended = true; clearTimeout(timer) }
  }, [every, on, unseen])
}

export function RepeatButton({ every, setEvery, waits, disabled, title, below }: { below?: boolean; every: number | null; setEvery: (every: number | null) => void; waits?: string | null; disabled?: boolean; title: string }): ReactElement {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button ref={button} className="quiet repeat" aria-pressed={every !== null} aria-haspopup="menu" disabled={disabled} title={every !== null && waits ? waits : title}
        onClick={() => { const box = button.current!.getBoundingClientRect(); setAt({ x: box.left, y: below ? box.bottom + 4 : box.top - 230 }) }}>
        <Icon name="refresh" className={every !== null && !waits ? 'turning' : ''} />{every === null ? 'Repeat' : waits ? 'Paused' : `Every ${intervalName(every)}`}
      </button>
      {at && <ContextMenu x={at.x} y={at.y} close={() => setAt(null)} items={[
        { label: 'Off', checked: every === null, run: () => setEvery(null) }, 'line',
        ...INTERVALS.map((s) => ({ label: `Every ${s < 60 ? `${s} seconds` : s === 60 ? 'minute' : `${s / 60} minutes`}`, checked: every === s, run: () => setEvery(s) })),
      ]} />}
    </>
  )
}
