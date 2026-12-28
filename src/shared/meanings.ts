/** What words mean to the person, such as "active customer". Every question to AI on that connection is told. */
export interface Meaning {
  word: string
  means: string
}
/** The words of one connection, as they are kept. */
export interface Meanings {
  connectionId: string
  words: Meaning[]
}

export const MOST_WORDS = 200
export const LONGEST_WORD = 80
export const LONGEST_MEANING = 600

const oneLine = (text: unknown): string => (typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '')

/** Leaves out empty lines. A word that is there twice, or that has no meaning yet, is a mistake to show. */
export function tidyMeanings(words: Meaning[]): { words: Meaning[]; problem: string | null } {
  const tidy = words.map((w) => ({ word: oneLine(w?.word), means: oneLine(w?.means) })).filter((w) => w.word || w.means)
  const seen = new Set<string>()
  for (const w of tidy) {
    if (!w.word) return { words: tidy, problem: `Write the word that means “${w.means.slice(0, 60)}”.` }
    if (!w.means) return { words: tidy, problem: `Write what “${w.word}” means.` }
    if (w.word.length > LONGEST_WORD) return { words: tidy, problem: `“${w.word.slice(0, 30)}…” is too long for a word. Use at most ${LONGEST_WORD} characters.` }
    if (w.means.length > LONGEST_MEANING) return { words: tidy, problem: `The meaning of “${w.word}” is too long. Use at most ${LONGEST_MEANING} characters.` }
    if (seen.has(w.word.toLowerCase())) return { words: tidy, problem: `“${w.word}” is there twice.` }
    seen.add(w.word.toLowerCase())
  }
  if (tidy.length > MOST_WORDS) return { words: tidy, problem: `There is room for ${MOST_WORDS} words.` }
  return { words: tidy, problem: null }
}

const letters = (text: string): string => ` ${text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()} `

/** The words that a question uses, also with an ending such as the s of "active customers". */
export function wordsIn(question: string, words: Meaning[]): Meaning[] {
  const text = letters(question)
  return words.filter((w) => {
    const word = letters(w.word).trimEnd()
    return word.trim() !== '' && (text.includes(`${word} `) || text.includes(`${word}s `) || text.includes(`${word}es `) || (word.endsWith('y') && text.includes(`${word.slice(0, -1)}ies `)))
  })
}

/** What is added to the instructions of the AI. */
export function tellMeanings(words: Meaning[]): string {
  if (!words.length) return ''
  return `

The person wrote down what these words mean in this database. When a question uses one of them, follow its meaning exactly, also when a table or a column suggests another one, and say in a few words that you did:
${words.map((w) => `- ${JSON.stringify(w.word)}: ${w.means}`).join('\n')}`
}
