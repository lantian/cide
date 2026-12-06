import { Text } from '@codemirror/state'
import { SearchQuery } from '@codemirror/search'
export { SearchQuery }
import type { FileSegment, RowLine } from './diffRows'

interface SourceRow {
  line: RowLine
  order: number
  hunk: number | null
  gap: number | null
}

interface SideText {
  text: Text
  rows: SourceRow[]
  side: 'old' | 'new'
}

export type FindScope = SideText['side'] | 'both'
export type SearchDocuments = { old: SideText; new: SideText }[]

export interface DiffMatch {
  side: 'old' | 'new'
  shared: boolean
  first: SourceRow
  last: SourceRow
  from: number
  to: number
  rows: SourceRow[]
}

function sideDocument(rows: SourceRow[], side: SideText['side']): SideText {
  const source = rows.filter(r => (side === 'new' ? r.line.newLineno : r.line.oldLineno) !== null)
  return { side, rows: source, text: Text.of(source.length ? source.map(r => r.line.content) : ['']) }
}

export function searchDocuments(segments: readonly FileSegment[], whole: boolean): SearchDocuments {
  const groups: SourceRow[][] = []
  let order = 0
  for (const segment of segments) {
    if (!whole || !groups.length) groups.push([])
    const rows = groups[groups.length - 1]!
    const hunk = segment.kind === 'hunk' ? segment.hunk.index : null
    const gap = segment.kind === 'gap' ? segment.index : null
    for (const line of segment.kind === 'gap' ? segment.lines : segment.hunk.lines)
      rows.push({ line, hunk, gap, order: order++ })
  }
  return groups.map(rows => ({ old: sideDocument(rows, 'old'), new: sideDocument(rows, 'new') }))
}

function* sideMatches(doc: SideText, query: SearchQuery): Generator<DiffMatch> {
  if (!doc.rows.length) return
  const cursor = query.getCursor(doc.text)
  for (let it = cursor.next(); !it.done; it = cursor.next()) {
    const { from, to } = it.value
    const a = doc.text.lineAt(from)
    const b = doc.text.lineAt(to)
    const rows = doc.rows.slice(a.number - 1, b.number)
    yield { first: rows[0]!, last: rows[rows.length - 1]!, from: from - a.from, to: to - b.from, side: doc.side, shared: false, rows }
  }
}

function compare(a: DiffMatch, b: DiffMatch) {
  return a.first.order - b.first.order || a.from - b.from || a.last.order - b.last.order || a.to - b.to
}

/** Unified Find merges the two documents in reading order and counts shared context once. */
export function* diffMatches(groups: SearchDocuments, query: SearchQuery, scope: FindScope): Generator<DiffMatch> {
  if (!query.valid) return
  for (const group of groups) {
    if (scope !== 'both') {
      yield* sideMatches(group[scope], query)
      continue
    }
    const left = sideMatches(group.old, query), right = sideMatches(group.new, query)
    let a = left.next(), b = right.next()
    while (!a.done || !b.done) {
      if (!a.done && (b.done || compare(a.value, b.value) < 0)) {
        yield a.value
        a = left.next()
      } else if (!b.done) {
        if (!a.done && compare(a.value, b.value) === 0) {
          const shared = a.value.rows.length === b.value.rows.length && a.value.rows.every((row, i) => row === b.value.rows[i])
          if (shared) b.value.shared = true
          else yield a.value
          a = left.next()
        }
        yield b.value
        b = right.next()
      }
    }
  }
}
