/** Whether a version such as 1.25.0 is newer than another. A version that is not three numbers never is. */
export function isNewer(version: string, than: string): boolean {
  const parts = (v: string): number[] | null => (/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v) ? v.split('.').map(Number) : null)
  const [a, b] = [parts(version), parts(than)]
  if (!a || !b) return false
  const at = a.findIndex((n, i) => n !== b[i])
  return at >= 0 && a[at]! > b[at]!
}
