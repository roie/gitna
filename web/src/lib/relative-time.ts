const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })

export function formatRelativeTime(value: string, now = Date.now()): string | null {
  const timestamp = new Date(value).getTime()
  if (Number.isNaN(timestamp)) return null
  const elapsedMinutes = Math.round((timestamp - now) / 60_000)
  if (Math.abs(elapsedMinutes) < 60) return relativeTime.format(elapsedMinutes, 'minute')
  const elapsedHours = Math.round(elapsedMinutes / 60)
  if (Math.abs(elapsedHours) < 24) return relativeTime.format(elapsedHours, 'hour')
  const elapsedDays = Math.round(elapsedHours / 24)
  if (Math.abs(elapsedDays) < 30) return relativeTime.format(elapsedDays, 'day')
  const elapsedMonths = Math.round(elapsedDays / (365.25 / 12))
  if (Math.abs(elapsedMonths) < 12) return relativeTime.format(elapsedMonths, 'month')
  return relativeTime.format(Math.round(elapsedDays / 365.25), 'year')
}
