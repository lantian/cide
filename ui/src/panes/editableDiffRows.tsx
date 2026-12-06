import { useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { StateEffect, StateField, type Range, type Text } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import type { DiffLineView } from '@/ipc/client'
import { virtualRows } from './diffEditorGeometry'
import type { DisplaySegment } from './diffRows'
import styles from './GitDiffPane.module.css'

const setRows = StateEffect.define<DecorationSet>()
const field = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(rows, tr) {
    for (const effect of tr.effects) if (effect.is(setRows)) return effect.value
    return tr.docChanged ? rows.map(tr.changes) : rows
  },
  provide: f => EditorView.decorations.from(f),
})

/** CodeMirror owns viewport and widget lifetimes. React owns the controls inside them,
 * including review composers whose focus and draft must survive a viewport update. */
class WidgetHosts {
  nodes = new Map<string, HTMLElement>()
  private revision = 0
  private pending = false
  private listeners = new Set<() => void>()
  snapshot = () => this.revision
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  changed() {
    if (this.pending) return
    this.pending = true
    queueMicrotask(() => {
      this.pending = false
      this.revision++
      for (const listener of this.listeners) listener()
    })
  }
}

type WidgetKind = 'block' | 'gutter' | 'inline'
class RowWidget extends WidgetType {
  constructor(readonly hosts: WidgetHosts, readonly id: string, readonly kind: WidgetKind) { super() }
  override eq(other: RowWidget) { return this.hosts === other.hosts && this.id === other.id }
  toDOM(view: EditorView) {
    const node = view.dom.ownerDocument.createElement(this.kind === 'block' ? 'div' : 'span')
    if (this.kind === 'block') node.className = styles.editBlock ?? ''
    if (this.kind === 'gutter') node.className = styles.editGutter ?? ''
    this.hosts.nodes.set(this.id, node)
    this.hosts.changed()
    return node
  }
  override destroy(node: HTMLElement) {
    if (this.hosts.nodes.get(this.id) === node) {
      this.hosts.nodes.delete(this.id)
      this.hosts.changed()
    }
  }
}

type Pieces = Map<string, () => ReactNode>
function Widgets({ hosts, pieces }: { hosts: WidgetHosts; pieces: Pieces }) {
  useSyncExternalStore(hosts.subscribe, hosts.snapshot, hosts.snapshot)
  return [...hosts.nodes].map(([key, el]) => createPortal(pieces.get(key)?.(), el, key))
}

interface RowProps {
  view: EditorView
  doc: Text
  segments: readonly DisplaySegment[]
  split: boolean
  selectable: boolean
  selected: ReadonlySet<string>
  current: ReadonlySet<string>
  spans: ReadonlyMap<DiffLineView, readonly { from: number; to: number; active: boolean; side: 'old' | 'new' | 'both' }[]>
  gutter: (hunk: number, at: number | null, line: DiffLineView) => ReactNode
  deletion: (hunk: number, at: number, line: DiffLineView) => ReactNode
  annotation: (old: number | null, next: number | null, side: 'both' | 'new') => ReactNode
  hunkBar: (hunk: number) => ReactNode
  fold: (gap: number, count: number) => ReactNode
}

/** Draw the diff around the actual current file. Deleted rows, folds, and hunk actions are
 * widgets, so a multiline edit can only ever replace real working-tree characters. */
export function EditableDiffRows(props: RowProps) {
  const { view, doc, segments, split, selectable, selected, current, spans, gutter, deletion, annotation, hunkBar, fold } = props
  const hosts = useMemo(() => new WidgetHosts(), [view])
  const { pieces, decorations, positions } = useMemo(() => {
    const pieces: Pieces = new Map()
    const ranges: Range<Decoration>[] = []
    const positions = new Map<string, number>()
    const add = (pos: number, key: string, render: () => ReactNode, side: number, kind: WidgetKind, to?: number) => {
      pieces.set(key, render)
      const block = kind === 'block'
      const widget = new RowWidget(hosts, key, kind)
      ranges.push(to === undefined ? Decoration.widget({ widget, side, block }).range(pos)
        : Decoration.replace({ widget, block: true, inclusive: false }).range(pos, to))
    }
    const start = (line: number) => line > doc.lines ? doc.length : doc.line(Math.max(1, line)).from
    const which = split ? 'new' : 'both'
    let next = 1
    let before: ReactNode[] = []
    const flush = () => {
      if (!before.length) return
      const rows = before
      add(start(next), `before:${next}`, () => rows, -1, 'block')
      before = []
    }
    function row(line: DiffLineView, hunk: number, at: number | null) {
      const key = `${hunk}:${at}`, pos = start(next)
      if (!split || line.origin === 'addition') positions.set(`[data-at="${key}"]`, pos)
      if (!split && line.oldLineno !== null) positions.set(`[data-diff-old="${line.oldLineno}"]`, pos)
      if (line.origin === 'deletion') {
        if (!split) before.push(deletion(hunk, at!, line))
        return
      }
      flush()
      const n = line.newLineno!
      positions.set(`[data-diff-new="${n}"]`, pos)
      const attributes: Record<string, string> = { 'data-diff-new': String(n) }
      if (!split && line.oldLineno !== null) attributes['data-diff-old'] = String(line.oldLineno)
      const wire = split && line.origin === 'context' ? null : at
      if (wire !== null) Object.assign(attributes, { 'data-audit': 'gitDiffRow', 'data-at': key,
        'data-selected': String(selected.has(key)), 'data-current': String(current.has(key)) })
      ranges.push(Decoration.line({ class: line.origin === 'addition' ? styles.addition ?? '' : '', attributes }).range(pos))
      add(pos, `gutter:${n}`, () => gutter(hunk, wire, line), -1, 'gutter')
      if (line.noNewline) add(doc.line(n).to, `eof:${n}`, () =>
        <span className={styles.noNewline}> No newline at end of file</span>, 1, 'inline')
      for (const hit of spans.get(line) ?? []) {
        if (hit.from < hit.to && (!split || hit.side !== 'old')) {
          ranges.push(Decoration.mark({ class: styles.searchMatch ?? '', attributes: { 'data-active': String(hit.active) } })
            .range(pos + hit.from, pos + hit.to))
        }
      }
      const note = annotation(line.oldLineno, n, which)
      if (note) add(doc.line(n).to, `note:${n}`, () => note, 1, 'block')
      next++
    }
    for (const segment of segments) {
      if (segment.kind === 'fold') {
        flush()
        const last = segment.firstNew + segment.count - 1
        add(start(segment.firstNew), `fold:${segment.gap}`, () => fold(segment.gap, segment.count),
          -1, 'block', doc.line(last).to)
        next = last + 1
      } else if (segment.kind === 'gap') {
        for (const line of segment.lines) row(line, -1, null)
      } else {
        const { hunk } = segment
        if (!split && selectable) before.push(hunkBar(hunk.index))
        hunk.lines.forEach((line, at) => {
          row(line, hunk.index, at)
          const following = hunk.lines[at + 1]
          if (split && line.origin === 'deletion' && (!following || following.origin === 'context')) {
            before.push(<div key={`removed:${hunk.index}:${at}`} className={styles.insertMark}
              data-audit="gitDiffInsertMark" data-tone="del" aria-hidden="true" />)
          }
        })
      }
    }
    // A deletion after an unterminated last line belongs below the file, even though its
    // anchor is the last character position rather than the beginning of a new line.
    if (next > doc.lines && before.length) add(doc.length, 'after:eof', () => before, 1, 'block')
    else flush()
    return { pieces, decorations: Decoration.set(ranges, true), positions }
  }, [hosts, doc, segments, split, selectable, selected, current, spans, gutter, deletion, annotation, hunkBar, fold])

  useLayoutEffect(() => {
    // The editor outlives these rows across StrictMode effect replay and side switches.
    // Install the field once per view and remove its widgets when the rows unmount.
    if (!view.state.field(field, false)) view.dispatch({ effects: StateEffect.appendConfig.of(field) })
    return () => { view.dispatch({ effects: setRows.of(Decoration.none) }) }
  }, [view])
  useLayoutEffect(() => {
    // A peer or a second keypress may have advanced the document during this React render.
    if (!view.state.doc.eq(doc)) return
    view.dispatch({ effects: setRows.of(decorations) })
    const root = view.dom.closest<HTMLElement>('[data-audit="gitDiffPane"]')
    if (!root) return
    virtualRows.set(root, { view, positions })
    return () => { virtualRows.delete(root) }
  }, [decorations, positions, view, doc])
  return <Widgets pieces={pieces} hosts={hosts} />
}
