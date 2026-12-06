import type { DiffHunkView, DiffLineView } from '@/ipc/generated'
import { diffLines, type Edit } from './mergeModel'

export function normalizedText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** Include the terminator in the comparison. A final newline is an editable difference. */
function fileLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/** Patience diff leaves runs with only repeated lines unaligned. Pair matching
 * occurrences inside those runs so e.g. two edits separated by blank lines
 * still get independent restore buttons. */
function changedRuns(a: string[], b: string[]): Edit[] {
  const occurrences = (lines: string[]) => {
    const counts = new Map<string, number>()
    return lines.map(line => {
      const occurrence = (counts.get(line) ?? 0) + 1
      counts.set(line, occurrence)
      return occurrence + ':' + line
    })
  }
  return diffLines(a, b).flatMap(edit => {
    const { aFrom, aTo, bFrom, bTo } = edit
    if (aTo - aFrom < 2 || bTo - bFrom < 2) return [edit]
    const left = a.slice(aFrom, aTo), right = b.slice(bFrom, bTo)
    const common = new Set(left)
    if (!right.some(line => common.has(line))) return [edit]
    return diffLines(occurrences(left), occurrences(right)).map(run => ({
      aFrom: aFrom + run.aFrom, aTo: aFrom + run.aTo,
      bFrom: bFrom + run.bFrom, bTo: bFrom + run.bTo,
    }))
  })
}

/** Git supplies the saved hunks. Only the unsaved, unstaggable preview uses these hunks. */
export function bufferHunks(original: string, current: string): DiffHunkView[] {
  const a = fileLines(original), b = fileLines(current)
  return changedRuns(a, b).map(({ aFrom, aTo, bFrom, bTo }, index) => {
    const lines: DiffLineView[] = []
    function append(text: string, origin: 'addition' | 'deletion', n: number) {
      const noNewline = !text.endsWith('\n')
      lines.push({ origin, content: noNewline ? text : text.slice(0, -1), noNewline,
        oldLineno: origin === 'deletion' ? n : null, newLineno: origin === 'addition' ? n : null })
    }
    for (let i = aFrom; i < aTo; i++) append(a[i]!, 'deletion', i + 1)
    for (let i = bFrom; i < bTo; i++) append(b[i]!, 'addition', i + 1)
    return { index, header: '', lines, oldStart: aFrom + Number(aTo > aFrom),
      oldLines: aTo - aFrom, newStart: bFrom + Number(bTo > bFrom), newLines: bTo - bFrom }
  })
}

export interface RestoreRange { from: number; to: number; insert: string }

/** Wire hunk positions name rows, never character offsets. Resolve both sides once using
 * the complete documents, so zero-length sides and EOF use the same slicing rule. */
export function restoreRanges(hunks: readonly DiffHunkView[], original: string, current: string): Map<string, RestoreRange> {
  const starts = (text: string) => {
    const offsets = [0]
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) offsets.push(i + 1)
    if (offsets[offsets.length - 1] !== text.length) offsets.push(text.length)
    return offsets
  }
  const a = starts(original), b = starts(current)
  const ranges = new Map<string, RestoreRange>()
  for (const hunk of hunks) {
    let old = hunk.oldStart - Number(hunk.oldLines > 0)
    let now = hunk.newStart - Number(hunk.newLines > 0)
    for (let i = 0; i < hunk.lines.length;) {
      if (hunk.lines[i]!.origin === 'context') { old++; now++; i++; continue }
      const start = i, left = old, right = now
      while (hunk.lines[i]?.origin === 'deletion') { old++; i++ }
      while (hunk.lines[i]?.origin === 'addition') { now++; i++ }
      if (a[left] === undefined || a[old] === undefined || b[right] === undefined || b[now] === undefined) continue
      ranges.set(`${hunk.index}:${start}`, { from: b[right]!, to: b[now]!, insert: original.slice(a[left], a[old]) })
    }
  }
  return ranges
}
