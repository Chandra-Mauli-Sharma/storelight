/** Where alerts and reports go besides a notification on this computer. */
export type PlaceKind = 'slack' | 'teams' | 'email'
export interface MailServer { /** Addresses with commas between them. */ to: string; from: string; host: string; port: number; /** Empty when the server asks for no name. */ user: string }
export interface Place {
  id: string
  name: string
  kind: PlaceKind
  mail?: MailServer
  /** Whether its address or password is known. It is lost when the app closes on a computer without a keychain. */
  ready: boolean
}
/** One to save. An empty `secret` keeps the one it has: the web address of Slack and Teams, or the password of the mail server. */
export type PlaceInput = Omit<Place, 'ready'> & { secret: string }
export interface PlaceMessage { title: string; body: string; /** A file that goes along with an email. */ file?: string }

export const PLACE_NAMES: Record<PlaceKind, string> = { slack: 'Slack', teams: 'Microsoft Teams', email: 'Email' }
export const MAX_PLACES = 30

const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+$/
export const addressesOf = (text: string): string[] => text.split(/[,;\s]+/).filter(Boolean)

export function hookProblem(kind: 'slack' | 'teams', text: string): string | null {
  let url: URL
  try { url = new URL(text) } catch { return `Paste the whole address that ${PLACE_NAMES[kind]} gave you. It starts with https://.` }
  if (url.protocol !== 'https:') return 'The address has to start with https://.'
  const slack = /^hooks\.slack(?:-gov)?\.com$/.test(url.hostname)
  if (kind === 'slack' && !(slack && url.pathname.startsWith('/services/'))) return 'The address of a Slack webhook starts with https://hooks.slack.com/services/.'
  if (kind === 'teams' && slack) return 'This is an address of Slack.'
  return null
}

export function placeProblem(p: PlaceInput): string | null {
  if (!p.name.trim()) return 'Enter a name.'
  if (p.kind !== 'email') return p.secret ? hookProblem(p.kind, p.secret) : null
  const { to, from, host, port } = p.mail ?? { to: '', from: '', host: '', port: 0 }
  const people = addressesOf(to)
  if (!people.length) return 'Enter who gets the email.'
  const wrong = people.find((a) => !ADDRESS.test(a))
  if (wrong) return `${wrong} is not an email address.`
  if (people.length > 50) return 'Up to 50 people can get the email.'
  if (!ADDRESS.test(from.trim())) return 'Enter the email address that it comes from.'
  if (!host.trim() || /[\s/@]/.test(host.trim())) return 'Enter the name of the mail server, such as smtp.gmail.com.'
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return 'Enter the port of the mail server, such as 587.'
  return null
}
