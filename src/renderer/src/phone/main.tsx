import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import '../styles.css'
import './phone.css'
import { createRoot } from 'react-dom/client'
import type { Bridge } from '../../../shared/api'

// The parts that are shared with the app ask for this. Nothing here ever uses it, because the phone has calls of its own.
window.bridge = { platform: 'linux', request: () => Promise.resolve({ ok: false, error: { message: 'This works only on the computer.' } }) } as unknown as Bridge
void import('./PhoneApp').then(({ PhoneApp }) => createRoot(document.getElementById('root')!).render(<PhoneApp />))
