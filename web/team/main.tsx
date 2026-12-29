import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import '../../src/renderer/src/styles.css'
import './signIn.css'
import { createRoot } from 'react-dom/client'
import { bridge } from './bridge'
import { SignIn } from './SignIn'

const invite = /^#invite=([\w-]{20,200})$/.exec(location.hash)?.[1]
const problem = /^#sign-in=([\w-]{1,20})$/.exec(location.hash)?.[1]
if (problem) history.replaceState(null, '', '/')
const { me, company } = await fetch('/api/me').then((r) => r.json() as Promise<{ me: unknown; company: { name: string; only: boolean } | null }>, () => ({ me: null, company: null }))
if (me && !invite) {
  // The way over the company does not keep what was opened first.
  const then = sessionStorage.getItem('then')
  sessionStorage.removeItem('then')
  if (then && !location.hash && /^#form=[\w-]{1,100}$/.test(then)) history.replaceState(null, '', `/${then}`)
  window.bridge = bridge
  document.documentElement.dataset['team'] = ''
  await import('../../src/renderer/src/main')
} else createRoot(document.getElementById('root')!).render(<SignIn company={company} {...(problem ? { came: problem } : {})} {...(invite ? { invite } : {})} />)
