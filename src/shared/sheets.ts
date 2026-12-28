/** Where rows go in Google Sheets. */
export interface SheetPlace {
  /** The address of the spreadsheet, as the browser shows it. */
  link: string
  /** The key file of a service account. Empty for the Google sign-in of this computer. */
  key: string
  tab: string
}
export interface SheetResult { rows: number; url: string; note?: string }

/** The id in the address of a spreadsheet, or null when it is not one. */
export function spreadsheetId(link: string): string | null {
  const text = link.trim()
  const id = /^(?:https:\/\/)?docs\.google\.com\/(?:a\/[^/]+\/)?spreadsheets\/(?:u\/\d+\/)?d\/([\w-]{20,100})(?:[/?#]|$)/.exec(text)?.[1] ?? /^[\w-]{30,100}$/.exec(text)?.[0]
  // An address with /d/e/ is a published copy, which nobody can write to.
  return id ?? null
}
export const sheetUrl = (id: string, tab: number): string => `https://docs.google.com/spreadsheets/d/${id}/edit#gid=${tab}`
export const isSheetUrl = (url: string): boolean => /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]{20,100}\/edit#gid=\d+$/.test(url)

/** What is wrong with a place, in words, or null. */
export function sheetProblem({ link, tab }: SheetPlace): string | null {
  if (!link.trim()) return 'Paste the address of a spreadsheet.'
  if (!spreadsheetId(link)) return 'This is not the address of a Google spreadsheet. Open it in the browser and copy the address from there.'
  if (!tab.trim()) return 'Enter a name for the tab.'
  return tab.trim().length > 100 ? 'The name of a tab can have up to 100 characters.' : null
}
