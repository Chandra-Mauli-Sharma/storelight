import { useEffect, useState, type ReactElement } from 'react'
import { renderSVG } from 'uqr'
import { CODE_MINUTES, type PhoneCode, type PhoneStatus } from '../../shared/phone'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { api } from './request'
import { attempt, toast } from './state'

export function PhoneDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [status, setStatus] = useState<PhoneStatus | null>(null)
  const [code, setCode] = useState<PhoneCode | null>(null)
  const [busy, setBusy] = useState(false)
  const newCode = async (): Promise<void> => { const next = await attempt(() => api.newPhoneCode()); if (next) setCode(next) }
  const load = async (): Promise<void> => { const s = await attempt(() => api.phoneStatus()); if (s) { setStatus(s); if (s.address && !s.phones.length) await newCode() } }
  useEffect(() => {
    void load()
    return window.bridge.onPhoneChanged((name) => { if (name) toast(`${name} is paired`, 'good'); setCode(null); void api.phoneStatus().then(setStatus, () => {}) })
  }, [])
  useEffect(() => {
    if (!code) return
    const timer = setTimeout(() => setCode(null), code.until - Date.now())
    return () => clearTimeout(timer)
  }, [code])
  const turn = async (on: boolean): Promise<void> => {
    setBusy(true)
    const next = await attempt(() => api.setPhone(on))
    setBusy(false)
    if (!next) return
    setStatus(next)
    setCode(null)
    if (next.address) await newCode()
  }
  const remove = async (id: string, name: string): Promise<void> => {
    if (!(await ask({ title: `Remove ${name}?`, confirm: 'Remove', danger: true, body: <p>It can no longer see or do anything here.</p> }))) return
    const next = await attempt(() => api.removePhone(id))
    if (next) setStatus(next)
  }
  return (
    <Modal title="Your phone" width={520} onClose={onClose} footer={status?.on ? <><button disabled={busy} onClick={() => void turn(false)}>Turn off</button><span className="grow" /><button className="primary" onClick={onClose}>Done</button></> : <><span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !status} onClick={() => void turn(true)}>Turn on</button></>}>
      <p className="muted plugin-note">See your dashboards, run saved queries that only read, check how your servers are doing, and answer what AI tools ask, from a phone on the same Wi-Fi. It works while Storelight is open on this computer.</p>
      {!status?.on ? (
        <ul className="phone-facts">
          <li>A phone gets in only with a code from this screen, and you can remove it at any time.</li>
          <li>What goes over the Wi-Fi is locked with a key that only this computer and your phone have.</li>
          <li>Use it on a network you trust. Nothing is sent to the internet.</li>
        </ul>
      ) : <>
        {status.problem && <p className="outcome" role="alert">{status.problem}</p>}
        {code ? (
          <div className="phone-code">
            <div role="img" aria-label="Code to scan" data-url={code.url} dangerouslySetInnerHTML={{ __html: renderSVG(code.url, { ecc: 'M', border: 2 }) }} />
            <div><strong>Scan this with the camera of your phone</strong><p className="muted">It works once, for {CODE_MINUTES} minutes. Keep it to yourself: whoever scans it can see what you see.</p><p className="muted">If the page does not open, check that the phone is on the same Wi-Fi, and that the firewall of this computer lets Storelight in.</p></div>
          </div>
        ) : status.address && <button onClick={() => void newCode()}><Icon name="plus" />Add a phone</button>}
        {status.phones.length > 0 && <ul className="plugin-list phone-list">
          {status.phones.map((p) => (
            <li key={p.id} aria-label={p.name}>
              <div><strong>{p.name}</strong><span className="muted small">{p.seen ? `Last here at ${new Date(p.seen).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : `Added on ${new Date(p.added).toLocaleDateString()}`}</span></div>
              <button className="icon-button" aria-label={`Remove ${p.name}`} title="Remove" onClick={() => void remove(p.id, p.name)}><Icon name="trash" /></button>
            </li>
          ))}
        </ul>}
        {status.address && status.phones.length > 0 && <p className="muted small">The page is at {status.address}</p>}
      </>}
    </Modal>
  )
}
