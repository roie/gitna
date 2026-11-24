import type { FileBlame, LineHistory } from '../../lib/types'

const lineHistoryDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

export function formatLineHistoryDate(value: string): string | null {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : lineHistoryDate.format(date)
}

export function lineHistoryFromBlame(blame: FileBlame, line: number): LineHistory {
  let low = 0
  let high = blame.ranges.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    const range = blame.ranges[middle]!
    if (line < range.start) high = middle - 1
    else if (line >= range.start + range.count) low = middle + 1
    else {
      const commit = blame.commits[range.oid]
      return {
        path: blame.path,
        commitPath: range.commitPath ?? blame.path,
        line,
        generation: blame.generation,
        oid: range.oid,
        shortOid: range.oid.slice(0, 7),
        author: commit?.author,
        authoredAt: commit?.authoredAt,
        summary: commit?.summary,
        uncommitted: false,
      }
    }
  }
  return { path: blame.path, line, generation: blame.generation, uncommitted: true }
}
