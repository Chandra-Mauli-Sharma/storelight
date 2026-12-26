// Letters and digits that are not mistaken for each other. 58 symbols, so bytes above the last full round are thrown away.
const SYMBOLS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz123456789'

/** Four groups of six. Servers often ask for a small and a large letter, a digit and a sign, so one that lacks any is not used. */
export function generatePassword(): string {
  for (;;) {
    let letters = ''
    while (letters.length < 24) for (const b of crypto.getRandomValues(new Uint8Array(32))) if (b < 232 && letters.length < 24) letters += SYMBOLS[b % 58]
    if (/[a-z]/.test(letters) && /[A-Z]/.test(letters) && /\d/.test(letters)) return letters.match(/.{6}/g)!.join('-')
  }
}
