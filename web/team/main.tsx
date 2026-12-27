import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import '../../src/renderer/src/styles.css'
import './signIn.css'
import { createRoot } from 'react-dom/client'
import { bridge } from './bridge'
import { SignIn } from './SignIn'

const invite = /^#invite=([\w-]{20,200})$/.exec(location.hash)?.[1]
const { me } = await fetch('/api/me').then((r) => r.json() as Promise<{ me: unknown }>, () => ({ me: null }))
if (me && !invite) {
  window.bridge = bridge
  document.documentElement.dataset['team'] = ''
  await import('../../src/renderer/src/main')
} else createRoot(document.getElementById('root')!).render(<SignIn {...(invite ? { invite } : {})} />)
