/** MotherDuck, which keeps DuckDB databases on the web. DuckDB itself connects to it, and a connection has md:name in place of the path of a file. */
const ADDRESS = /^(?:md|motherduck):(?:\/\/)?([^?]*)(?:\?(.*))?$/i

/** The name of the database that `file` stands for, or null when it is the path of a file. It is empty while none is typed. */
export const motherDuckOf = (file: string | undefined): string | null => ADDRESS.exec(file?.trim() ?? '')?.[1]?.trim() ?? null
/** The same address without a token, because it is kept and shown. Throws words for the person when it names no database. */
export function cleanMotherDuck(file: string): string {
  const name = motherDuckOf(file)
  if (!name) throw new Error('Enter the name of the database at MotherDuck, such as my_db.')
  if (/[\p{Cc}/\\#&]/u.test(name)) throw new Error(`"${name}" is not the name of a database at MotherDuck.`)
  return `md:${name}`
}
/** The token that an address was copied with. */
export const motherDuckToken = (file: string): string | undefined => new URLSearchParams(ADDRESS.exec(file.trim())?.[2] ?? '').get('motherduck_token') || undefined
