import { EditorView } from '@codemirror/view'
import { getChunks, getOriginalDoc } from '@codemirror/merge'
import type { Text } from '@codemirror/state'
import { glyphAtPoint, type DiffCodePosition } from './diffCodePosition'

function position(view: EditorView, doc: Text, side: 'old' | 'new', offset: number, original = false): DiffCodePosition {
  const line = doc.lineAt(offset)
  return { side, document: doc, line: line.number, lineText: line.text, column: offset - line.from + 1,
    current: () => view.dom.isConnected && (original ? getOriginalDoc(view.state) : view.state.doc) === doc }
}

export function cmDiffPosition(target: Element, x?: number, y?: number): DiffCodePosition | null {
  const content = target.closest<HTMLElement>('.cm-content')
  if (!content) return null
  const view = EditorView.findFromDOM(content)
  if (!view) return null
  const side = view.dom.classList.contains('cm-merge-a') ? 'old' : 'new'
  if (x === undefined || y === undefined) return position(view, view.state.doc, side, view.state.selection.main.head)
  const deleted = target.closest<HTMLElement>('.cm-deletedChunk > .cm-deletedLine')
  if (deleted) {
    // Deletions in the unified layout are widgets anchored in document B.
    // CodeMirror's posAtCoords alone would return the first replacement line.
    const block = deleted.parentElement!
    const anchor = view.posAtDOM(block)
    const chunk = getChunks(view.state)?.chunks.find(c => c.fromB === anchor)
    const glyph = glyphAtPoint(deleted, x, y)
    if (!chunk || !glyph) return null
    const doc = getOriginalDoc(view.state)
    const row = Array.from(block.querySelectorAll(':scope > .cm-deletedLine')).indexOf(deleted)
    const line = doc.line(doc.lineAt(chunk.fromA).number + row)
    if (line.text !== deleted.textContent) return null
    return position(view, doc, 'old', line.from + glyph.column - 1, true)
  }
  const el = target.closest<HTMLElement>('.cm-line')
  if (!el) return null
  const widget = target.closest('[contenteditable=false]')
  if (widget && el.contains(widget)) return null
  const glyph = glyphAtPoint(el, x, y)
  // Working-tree diff rows also contain inline gutter widgets. Only CodeMirror
  // knows which DOM characters belong to the underlying file.
  return glyph && position(view, view.state.doc, side, view.posAtDOM(glyph.node, glyph.offset))
}
