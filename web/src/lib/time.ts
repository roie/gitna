const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'always' })
const exactTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const day = 86_400_000
const units = [
  ['year', 365 * day],
  ['month', 30 * day],
  ['day', day],
  ['hour', 3_600_000],
  ['minute', 60_000],
] as const

export function formatRelativeTime(value: string, now = Date.now()): string | null {
  const timestamp = new Date(value).getTime()
  if (Number.isNaN(timestamp)) return null
  const elapsed = timestamp - now
  for (const [unit, ms] of units) {
    if (Math.abs(elapsed) >= ms) return relativeTime.format(Math.trunc(elapsed / ms), unit)
  }
  return 'now'
}

export function formatExactTime(value: string): string {
  return exactTime.format(new Date(value))
}
