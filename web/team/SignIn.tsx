import { useEffect, useState, type FormEvent, type ReactElement } from 'react'

type Answer<T> = { ok: true; value: T } | { ok: false; error: { message: string } }
async function post<T>(path: string, body: Record<string, string>): Promise<Answer<T>> {
  try { return await (await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Answer<T> } catch { return { ok: false, error: { message: 'The server cannot be reached. Try again in a moment.' } } }
}

/** What went wrong with the account of the company, by the name that the server gives it. */
const CAME: Record<string, string> = {
  unknown: 'You are not in this team yet. Ask an administrator to invite the email address of that account.',
  off: 'You may not sign in here any more. Ask an administrator.',
  taken: 'Someone else here had this email address before. Ask an administrator to remove them first.',
  'no-email': 'That account has no email address that was checked, so it cannot be matched with someone in this team.',
  expired: 'That took too long. Try again.',
}
const FAILED = 'That did not work. Try again, or ask who runs this server to look at its log.'

/** Lets a person in with a password, or lets them choose one with the link they were given. */
export function SignIn({ invite, company, came }: { invite?: string; company: { name: string; only: boolean } | null; came?: string }): ReactElement {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [who, setWho] = useState<{ name: string; email: string } | null | undefined>(invite ? undefined : null)
  const [problem, setProblem] = useState(came ? CAME[came] ?? FAILED : '')
  const [withPassword, setWithPassword] = useState(!company?.only)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!invite) return
    void post<{ name: string; email: string } | null>('/api/invited', { token: invite }).then((a) => {
      setWho(a.ok ? a.value : null)
      if (!a.ok || !a.value) { setProblem(a.ok ? 'This link has been used, or is too old. Ask for a new one.' : a.error.message); history.replaceState(null, '', '/') }
    })
  }, [])
  const send = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    setBusy(true)
    const answer = who ? await post('/api/accept', { token: invite!, password }) : await post('/api/sign-in', { email, password })
    if (answer.ok) { history.replaceState(null, '', /^#form=/.test(location.hash) ? `/${location.hash}` : '/'); return location.reload() }
    setProblem(answer.error.message)
    setBusy(false)
  }
  if (who === undefined) return <main className="sign-in" />
  const button = company && <a className="button primary" href="/auth/start" onClick={() => { if (/^#form=/.test(location.hash)) sessionStorage.setItem('then', location.hash) }}>Sign in with {company.name}</a>
  if (!withPassword && !who?.email.endsWith('@localhost')) return (
    <main className="sign-in">
      <form onSubmit={(e) => e.preventDefault()}>
        <h1>{who ? `Welcome, ${who.name}` : 'Sign in to Storelight'}</h1>
        {who && <p className="muted">Use the account with the address {who.email}.</p>}
        {problem && <p className="bad" role="alert">{problem}</p>}
        {button}
        {!who && <button type="button" className="link small" onClick={() => setWithPassword(true)}>I started this server</button>}
      </form>
    </main>
  )
  return (
    <main className="sign-in">
      <form onSubmit={(e) => void send(e)}>
        <h1>{who ? `Welcome, ${who.name}` : 'Sign in to Storelight'}</h1>
        {button && !company.only && <>{button}<p className="or"><span>or</span></p></>}
        {who ? <p className="muted">Choose a password of at least 10 characters. You sign in with {who.email}.</p> : null}
        {who ? <input type="text" autoComplete="username" value={who.email} readOnly hidden />
          : <label className="field"><span>Email address</span><input autoFocus type="text" inputMode="email" autoComplete="username" spellCheck={false} autoCapitalize="off" value={email} onChange={(e) => setEmail(e.target.value)} /></label>}
        <label className="field"><span>Password</span><input autoFocus={who !== null} type="password" autoComplete={who ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {problem && <p className="bad" role="alert">{problem}</p>}
        <button className="primary" disabled={busy || (who ? password.length < 10 : !email || !password)}>{who ? 'Save and go in' : 'Sign in'}</button>
        {!who && <p className="muted small">Forgot your password? An administrator can give you a new link.</p>}
      </form>
    </main>
  )
}
