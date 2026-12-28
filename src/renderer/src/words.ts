import { Fragment, createElement, type ReactNode } from 'react'
import hi from './words/hi.json'

/** The words of the interface in other languages. The code is in English, and i18n/mark.ts puts its words through here while the app is built. */
const WORDS: Partial<Record<string, Record<string, string>>> = { hi }
/** Read before anything else, because words also stand in lists that are made once. */
const chosen = ((): string => { try { return localStorage.getItem('language') ?? 'en' } catch { return 'en' } })()
const words = WORDS[chosen]
if (words) document.documentElement.lang = chosen

/** Remembers the language for the next start. Returns whether it is another one than now. */
export function keepLanguage(language: string): boolean {
  try { localStorage.setItem('language', language); return localStorage.getItem('language') === language && language !== chosen } catch { return false }
}

/** The text in the language of the person, or as it is where nobody has translated it. */
function find(text: string): string {
  if (!words) return text
  const key = text.trim()
  const said = Object.hasOwn(words, key) ? words[key]! : null
  return said === null ? text : key === text ? said : text.replace(key, () => said)
}
export function t(text: string, ...holes: unknown[]): string {
  const said = find(text)
  return holes.length ? said.replace(/\{(\d+)\}/g, (_, i: string) => String(holes[Number(i)])) : said
}
/** The same for a sentence with something in it, such as a name in bold. */
export function m(text: string, ...holes: ReactNode[]): ReactNode {
  const said = find(text)
  if (!holes.length) return said
  const parts = said.split(/\{(\d+)\}/).map((part, i) => (i % 2 ? holes[Number(part)] : part))
  return parts.every((p) => p === null || p === undefined || typeof p !== 'object') ? parts.filter((p) => p !== null && p !== undefined && typeof p !== 'boolean').join('') : createElement(Fragment, null, ...parts)
}
