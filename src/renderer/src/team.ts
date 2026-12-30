import type { TeamCall, TeamCalls, TeamRequest, TeamStatus } from '../../shared/team'
import { isAction, type MenuItem } from './menu'
import { api } from './request'
import { attempt, getState, setState, toast, type TeamTab } from './state'

/** The page of a team server is the same app with people in it, and without what needs the computer of one person. */
export const inTeam = window.bridge.onTeam !== undefined
/** The page of a team also opens on a phone, where one thing is seen at a time. */
export const onPhone = (): boolean => inTeam && matchMedia('(max-width: 720px)').matches
export const teamApi = api as unknown as { [K in TeamCall]: (...args: Parameters<TeamCalls[K]>) => Promise<ReturnType<TeamCalls[K]>> }

/** This person has to ask someone else before anything changes here. */
export const mustAsk = (connection: string | null): boolean => connection !== null && getState().team?.access[connection]?.access === 'ask'

/** Opens the tab of the team, or one form or person in it. */
export function openTeam(look: TeamTab['look'] = getState().team?.waiting || !getState().team?.forms ? 'requests' : 'forms', one?: string): void {
  const [form, person] = look === 'people' ? [undefined, one] : [one, undefined]
  const existing = getState().tabs.find((t) => t.type === 'team')
  if (existing) return setState((s) => ({ activeTab: existing.id, tabs: s.tabs.map((t) => (t.id === existing.id ? { ...existing, look, form, person } as TeamTab : t)) }))
  const tab: TeamTab = { type: 'team', id: crypto.randomUUID(), title: 'Team', connectionId: null, database: '', look, ...(form ? { form } : {}), ...(person ? { person } : {}) }
  setState((s) => ({ tabs: [...s.tabs, tab], activeTab: tab.id }))
}

const ANSWERS: Partial<Record<TeamRequest['state'], string>> = { saved: 'saved your change to', declined: 'declined your change to', failed: 'said yes, but your change failed in' }
let mine: Map<string, TeamRequest['state']> | null = null

/** Reads again who this is, what they may do and what waits for them, and says what is new. */
export async function loadTeam(): Promise<TeamStatus | undefined> {
  return attempt(async () => {
    const [team, profiles, requests] = await Promise.all([teamApi.teamStatus(), api.listProfiles(), teamApi.teamRequests()])
    const before = getState().team
    setState({ team, profiles })
    if (!before) {
      // A link to a form opens it. Who has nothing but forms sees them first.
      const form = /^#form=([\w-]{1,100})$/.exec(location.hash)?.[1]
      if (form) { history.replaceState(null, '', location.pathname); openTeam('forms', form) } else if (!profiles.length && team.forms) openTeam('forms')
      else if (onPhone() && profiles.length) openTeam()
    }
    if (before && team.waiting > before.waiting) toast('A change waits for your answer', 'info', { label: 'Look', run: () => openTeam('requests') })
    for (const r of requests) if (mine?.get(r.id) === 'waiting' && r.mine && ANSWERS[r.state]) toast(`${r.byName} ${ANSWERS[r.state]} ${r.connectionName}`, r.state === 'saved' ? 'good' : 'bad', { label: 'Look', run: () => openTeam('requests') })
    mine = new Map(requests.filter((r) => r.mine).map((r) => [r.id, r.state]))
    return team
  })
}

/** What the server of a team offers in the menus of the sidebar. Anything else would only end in an error. */
const OFFERED = new Set(['Connect', 'Disconnect', 'New query', 'Open', 'Run…', 'Edit…', 'Unpin', 'Pin to the top', 'Copy name', 'Show definition', 'Rename…', 'Empty…', 'Drop…', 'Find…', 'Show diagram', 'Check up…', 'Compare with…', 'Refresh', 'New table…', 'Where it is used…', 'Copy as code…', 'Tables as code…'])
export const offered = (items: MenuItem[]): MenuItem[] => (inTeam
  ? items.filter((i) => !isAction(i) || OFFERED.has(i.label) || /^New (?:view|function|procedure|trigger|event)…$/.test(i.label))
  : items)
/** Actions of the app that a page cannot do, by their command. */
export const APP_ONLY = new Set<string>(['own-window', 'find-servers', 'bring-connections', 'move-out', 'move-in', 'open-file', 'query-files', 'schedules', 'phone', 'ai-access', 'ask-ai', 'write-query', 'sample'])
