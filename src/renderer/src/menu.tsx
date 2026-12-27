import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'

export type MenuItem = { label: string; danger?: boolean; disabled?: boolean; checked?: boolean; run: () => void } | 'line'

/** About how high a menu will be, for one that opens upwards from a button. */
export const heightOf = (items: MenuItem[]): number => 14 + items.reduce((sum, i) => sum + (i === 'line' ? 7 : 30), 0)

export function ContextMenu({ x, y, items, close }: { x: number; y: number; items: MenuItem[]; close: () => void }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState({ left: x, top: y })
  useLayoutEffect(() => {
    const { width, height } = ref.current!.getBoundingClientRect()
    setAt({ left: Math.max(4, Math.min(x, window.innerWidth - width - 6)), top: Math.max(4, Math.min(y, window.innerHeight - height - 6)) })
  }, [x, y])
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const away = (e: Event): void => { if (!ref.current?.contains(e.target as Node)) close() }
    window.addEventListener('pointerdown', away)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', away)
      window.removeEventListener('blur', close)
      if (ref.current?.contains(document.activeElement)) before?.focus({ preventScroll: true })
    }
  }, [])
  return (
    <div className="menu context" role="menu" ref={ref} style={at}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') close()
        const buttons = [...ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
        if (step) {
          e.preventDefault()
          buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + step + buttons.length) % buttons.length]?.focus()
        }
      }}>
      {items.map((i, n) => (i === 'line'
        ? <hr key={n} />
        : <button key={n} role={i.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={i.checked} disabled={i.disabled} data-danger={i.danger ? '' : undefined} onClick={() => { close(); i.run() }}>{i.label}</button>))}
    </div>
  )
}
