import { getChunks, getOriginalDoc, mergeViewSiblings, uncollapseUnchanged, type Chunk } from '@codemirror/merge'
import { BlockType, EditorView } from '@codemirror/view'
import { focusDiffText, type DiffCodeDestination } from './diffCodePosition'
import { centerDiffRow } from './diffEditorGeometry'

/** Expansion commits in React, and an off-screen editor widget is drawn on a later layout. */
export async function focusRenderedRow(current: () => boolean, focus: () => boolean): Promise<boolean> {
  const deadline = performance.now() + 2000
  do {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    if (!current()) return false
    if (focus()) return true
  } while (performance.now() < deadline)
  return false
}

/** Map unchanged text between A and B. Inside a change, the counterpart is its widget anchor. */
function counterpart(chunks: readonly Chunk[], pos: number, fromA: boolean) {
  let delta = 0
  for (const chunk of chunks) {
    const from = fromA ? chunk.fromA : chunk.fromB, to = fromA ? chunk.toA : chunk.toB
    if (pos < from) break
    if (pos < to) return { pos: fromA ? chunk.fromB : chunk.fromA, chunk }
    delta = fromA ? chunk.toB - chunk.toA : chunk.toA - chunk.toB
  }
  return { pos: pos + delta, chunk: null }
}

function expandMergeFold(view: EditorView, pos: number) {
  const merge = getChunks(view.state)
  if (!merge) return
  const line = view.lineBlockAt(pos)
  const blocks = typeof line.type === 'number' ? [line] : line.type
  const fold = blocks.find(b => b.type === BlockType.WidgetRange && b.from <= pos && pos <= b.to)
  if (!fold) return
  view.dispatch({ effects: uncollapseUnchanged.of(fold.from) })
  const pair = mergeViewSiblings(view)
  if (pair) {
    const fromA = pair.a === view
    const other = fromA ? pair.b : pair.a
    other.dispatch({ effects: uncollapseUnchanged.of(counterpart(merge.chunks, fold.from, fromA).pos) })
  }
}

function focusEditorLine(view: EditorView, lineNumber: number, target: DiffCodeDestination): boolean {
  if (lineNumber < 1 || lineNumber > view.state.doc.lines) return false
  const line = view.state.doc.line(lineNumber)
  if (line.text !== target.lineText) return false
  const start = line.from + target.column - 1
  expandMergeFold(view, start)
  // Keep the head on the first character so the next symbol command uses this occurrence.
  view.dispatch({ selection: { anchor: line.from + target.endColumn - 1, head: start },
    effects: EditorView.scrollIntoView(start, { y: 'center' }) })
  view.focus()
  return true
}

export function revealGitLine(root: HTMLElement, target: DiffCodeDestination, current: () => boolean) {
  return focusRenderedRow(current, () => {
    const row = centerDiffRow(root, `[data-diff-${target.side}="${target.line}"]`)
    if (!row) return false
    if (row.matches('.cm-line')) {
      const view = EditorView.findFromDOM(row)
      return !!view && focusEditorLine(view, Number(row.dataset.diffNew), target)
    }
    // Shared context in a unified diff carries both line numbers on one displayed row.
    const code = row.querySelector<HTMLElement>('[data-diff-code]')
    return !!code && focusDiffText(code, target)
  })
}

export async function revealMergeLine(root: HTMLElement, target: DiffCodeDestination, current: () => boolean) {
  const left = root.querySelector<HTMLElement>('.cm-merge-a')
  const original = target.side === 'old' && !left
  const el = (target.side === 'old' && left) || root.querySelector<HTMLElement>('.cm-editor:not(.cm-merge-a)')
  const view = el && EditorView.findFromDOM(el)
  if (!view || !current()) return false
  if (!original) return focusEditorLine(view, target.line, target)

  const merge = getChunks(view.state)
  if (!merge) return false
  const doc = getOriginalDoc(view.state)
  if (target.line > doc.lines) return false
  const line = doc.line(target.line)
  if (line.text !== target.lineText) return false
  const { pos, chunk } = counterpart(merge.chunks, line.from, true)
  if (!chunk) return focusEditorLine(view, view.state.doc.lineAt(pos).number, target)

  const row = target.line - doc.lineAt(chunk.fromA).number
  view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'center' }) })
  return focusRenderedRow(current, () => {
    const block = Array.from(view.contentDOM.querySelectorAll('.cm-deletedChunk')).find(el => view.posAtDOM(el) === pos)
    const code = block?.querySelectorAll<HTMLElement>(':scope > .cm-deletedLine')[row]
    return !!code && focusDiffText(code, target)
  })
}
