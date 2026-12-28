import { useState, type ReactElement } from 'react'
import { sheetProblem, type SheetPlace } from '../../shared/sheets'
import { Modal } from './dialogs'
import { api } from './request'
import { attempt } from './state'

const KEPT = 'google-sheet'
/** The spreadsheet that was used last. A path to a key file is kept, never what stands in it. */
export function lastSheet(tab: string): SheetPlace {
  try {
    const { link, key } = JSON.parse(localStorage.getItem(KEPT) ?? '{}') as Partial<SheetPlace>
    return { link: String(link ?? ''), key: String(key ?? ''), tab }
  } catch { return { link: '', key: '', tab } }
}
export const keepSheet = ({ link, key }: SheetPlace): void => localStorage.setItem(KEPT, JSON.stringify({ link, key }))

export function SheetFields({ place, set, focus }: { place: SheetPlace; set: (place: SheetPlace) => void; focus?: boolean }): ReactElement {
  return <>
    <label className="field"><span>Address of the spreadsheet</span><input autoFocus={focus} value={place.link} placeholder="https://docs.google.com/spreadsheets/d/…" onChange={(e) => set({ ...place, link: e.target.value })} /></label>
    <label className="field"><span>Name of the tab</span><input value={place.tab} onChange={(e) => set({ ...place, tab: e.target.value })} /></label>
    <label className="field"><span>Key file of a service account</span>
      <span className="with-button"><input value={place.key} placeholder="Empty for the Google sign-in of this computer" onChange={(e) => set({ ...place, key: e.target.value })} />
        <button type="button" onClick={() => void attempt(() => api.pickFile('key')).then((key) => key && set({ ...place, key }))}>Choose</button></span>
    </label>
    <p className="muted small">Share the spreadsheet with the email address of the service account, as an editor. The key file stays on this computer.</p>
  </>
}

export function SheetDialog({ name, onSend, onCopy, onClose }: { name: string; onSend: (place: SheetPlace, replace: boolean) => void; onCopy: () => Promise<void>; onClose: () => void }): ReactElement {
  const [place, setPlace] = useState(() => lastSheet(name))
  const [replace, setReplace] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const go = (): void => {
    const wrong = sheetProblem(place)
    if (wrong) return setProblem(wrong)
    keepSheet(place)
    onSend(place, replace)
    onClose()
  }
  return (
    <Modal title="Send to Google Sheets" width={560} onClose={onClose} footer={<>{problem && <span className="bad" role="alert">{problem}</span>}<span className="grow" /><button onClick={onClose}>Cancel</button><button className="primary" onClick={go}>Send rows</button></>}>
      <form className="pin-form" onSubmit={(e) => { e.preventDefault(); go() }}>
        <SheetFields focus place={place} set={(next) => { setPlace(next); setProblem(null) }} />
        <label className="check"><input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />Replace everything in this tab when it is there already</label>
        <p className="muted small">No key file? <button type="button" className="link" onClick={() => void onCopy().then(() => attempt(() => api.openSheet(null))).then(onClose)}>Copy the rows shown and open an empty spreadsheet</button>, then paste them there.</p>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
