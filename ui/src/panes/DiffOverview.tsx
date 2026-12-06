import { useMemo } from 'react'
import { changeAnchors, columnRows, hunkSegments, type RowHunk } from './diffRows'
import styles from './GitDiffPane.module.css'

export interface OverviewStop { kind: 'add' | 'del' | 'pair'; hunk: number; at: number; fraction: number }

/** Use unfolded file positions. A deletion keeps its place even on an empty new side. */
export function overviewStops(hunks: readonly RowHunk[], totalLines: number): OverviewStop[] {
  const anchors = changeAnchors(columnRows(hunkSegments(hunks), { bars: false }))
  let deleted = 0
  const offsets = hunks.map(hunk => {
    const start = (hunk.newLines ? hunk.newStart - 1 : hunk.newStart) + deleted
    deleted += hunk.lines.reduce((n, line) => n + Number(line.origin === 'deletion'), 0)
    return start
  })
  const last = hunks.at(-1)
  const length = Math.max(totalLines, last ? last.newStart + Math.max(0, last.newLines - 1) : 0) + deleted
  return anchors.map(a => ({
    kind: a.kind, hunk: a.first.hunk, at: a.first.at,
    fraction: Math.min(1, Math.max(0, ((offsets[a.first.hunk] ?? 0) + a.first.at) / Math.max(1, length - 1))),
  }))
}

const label = { add: 'Addition', del: 'Deletion', pair: 'Replacement' }

export function DiffOverview({ hunks, lines, onReveal }: {
  hunks: readonly RowHunk[]; lines: number; onReveal: (stop: OverviewStop) => void
}) {
  const stops = useMemo(() => overviewStops(hunks, lines), [hunks, lines])
  if (!stops.length) return null
  return <div className={styles.overview} role="group" aria-label="Changes on scrollbar">
    {stops.map((stop, i) => {
      const name = `${label[stop.kind]} · change ${i + 1} of ${stops.length}`
      return <button key={`${stop.hunk}:${stop.at}`} type="button" className={styles.overviewMark}
        data-kind={stop.kind} aria-label={name} title={name} style={{ top: `calc((100% - 5px) * ${stop.fraction})` }}
        onClick={() => onReveal(stop)} />
    })}
  </div>
}
