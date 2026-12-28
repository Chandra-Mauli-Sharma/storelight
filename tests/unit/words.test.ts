import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseSync } from 'vite'
import { describe, expect, it } from 'vitest'
import { LANGUAGES } from '../../src/shared/types'
import { isInterface, mark } from '../../i18n/mark'

const marked = (code: string): string => mark(code, '/x/src/renderer/src/A.tsx').code
const files = ['src/renderer/src', 'src/shared'].flatMap((d) => readdirSync(d).map((f) => resolve(d, f).replaceAll('\\', '/'))).filter(isInterface)
const all = files.map((f) => ({ f, ...mark(readFileSync(f, 'utf8'), f) }))
const holes = (text: string): string[] => (text.match(/\{\d+\}/g) ?? []).sort()

describe('marking the words of the interface', () => {
  it('makes one sentence of text with something in it', () => {
    expect(marked('const a = <p>Up to {n} rows of <b>{x}</b>.</p>')).toBe('const a = <p>{__m("Up to {0} rows of {1}.", (n), (<b>{x}</b>))}</p>')
    expect(marked('const a = <button><Icon name="copy" />Copy</button>')).toBe('const a = <button><Icon name="copy" />{__m("Copy")}</button>')
    expect(marked('const a = <p>\n  One line\n  and the next\n</p>')).toBe('const a = <p>{__m("One line and the next")}</p>')
    expect(marked('const a = <i title={busy ? "Busy" : `${n} left`} />')).toBe('const a = <i title={busy ? __t("Busy") : __t("{0} left", (n))} />')
  })
  it('leaves alone what is compared, looked for or shown from a database', () => {
    for (const code of ['if (x === "Any text here") go()', 'x.includes("Some text here")', 'const a = <p>{row.name}</p>', 'const a = <p className="wide big">{1}</p>', 'const s = "SELECT a FROM b"', 'import a from "Some thing"', 'type A = "One two"']) expect(marked(code)).toBe(code)
  })
  it('keeps every file as valid code', () => {
    for (const { f, code } of all) expect(parseSync(f, code, { lang: f.endsWith('x') ? 'tsx' : 'ts' }).errors, f).toEqual([])
  })
})

describe.each(Object.keys(LANGUAGES).filter((l) => l !== 'en'))('The language %s', (language) => {
  const words = JSON.parse(readFileSync(`src/renderer/src/words/${language}.json`, 'utf8')) as Record<string, string>
  it('has no text that is gone from the interface', () => {
    const known = new Set([...all.flatMap((a) => a.keys), ...[...readFileSync('src/main/index.ts', 'utf8').matchAll(/(?:label: |\[)['`]([^'`]+)['`]/g)].map((m) => m[1]!.replace('${APP_NAME}', 'Storelight'))])
    expect(Object.keys(words).filter((k) => !known.has(k))).toEqual([])
  })
  it('has the words that everyone sees', () => {
    for (const word of ['New connection', 'Save and connect', 'Run all', 'Settings', 'Language', 'Copy', 'Search…']) expect(words[word], word).toBeTruthy()
  })
  it('has the same places for names and numbers', () => {
    expect(Object.entries(words).filter(([k, v]) => !v || String(holes(k)) !== String(holes(v))).map(([k]) => k)).toEqual([])
  })
})
