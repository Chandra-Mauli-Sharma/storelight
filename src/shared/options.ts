/** The values that a column can have, when its type names them. */
export function optionsOf(type: string): string[] | null {
  const list = /^enum\((.*)\)$/is.exec(type)?.[1]
  if (list) return [...list.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replaceAll("''", "'"))
  return /^bool(?:ean)?$/i.test(type) ? ['true', 'false'] : null
}
