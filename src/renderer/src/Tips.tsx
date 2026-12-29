import { useEffect, useRef, type ReactElement } from 'react'

const WAIT = 250

/** Says what a button without words does, soon after the pointer rests on it. The system takes a second or more. */
export function Tips(): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const tip = ref.current!
    let at: { button: HTMLElement; title: string } | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const leave = (): void => {
      clearTimeout(timer)
      if (tip.matches(':popover-open')) tip.hidePopover()
      // The words may have changed in the meantime, and the newer ones stay.
      if (at && !at.button.title) at.button.title = at.title
      at = null
    }
    const show = (): void => {
      if (!at?.button.isConnected) return leave()
      tip.textContent = at.button.title || at.title
      // Without a title, the system does not show the same words a second time.
      at.title = tip.textContent
      at.button.title = ''
      tip.showPopover()
      const button = at.button.getBoundingClientRect()
      const { width, height } = tip.getBoundingClientRect()
      const below = button.bottom + 6
      tip.style.left = `${Math.max(6, Math.min(innerWidth - width - 6, button.left + (button.width - width) / 2))}px`
      tip.style.top = `${below + height > innerHeight - 6 ? button.top - height - 6 : below}px`
    }
    const over = (e: PointerEvent): void => {
      const button = e.pointerType === 'mouse' && e.target instanceof Element ? e.target.closest<HTMLElement>('.icon-button, .rail > button') : null
      if (button === at?.button) return
      // From one button to the next, the words follow at once.
      const follows = tip.matches(':popover-open')
      leave()
      if (!button?.title) return
      at = { button, title: button.title }
      timer = setTimeout(show, follows ? 0 : WAIT)
    }
    const out = (e: PointerEvent): void => { if (!e.relatedTarget) leave() }
    document.addEventListener('pointerover', over)
    document.addEventListener('pointerout', out)
    document.addEventListener('pointerdown', leave, true)
    document.addEventListener('keydown', leave, true)
    return () => {
      leave()
      document.removeEventListener('pointerover', over)
      document.removeEventListener('pointerout', out)
      document.removeEventListener('pointerdown', leave, true)
      document.removeEventListener('keydown', leave, true)
    }
  }, [])
  return <div ref={ref} className="tip" popover="manual" aria-hidden />
}
