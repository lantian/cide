import type { EditorView } from '@codemirror/view'
import type { ColumnRow } from './diffRows'

/** Positions for rows outside CodeMirror's viewport, used by diff Find and change navigation. */
export const virtualRows = new WeakMap<HTMLElement, { view: EditorView; positions: Map<string, number> }>()

export function centerVirtualRow(root: HTMLElement, selector: string): boolean {
  const projection = virtualRows.get(root)
  const pos = projection?.positions.get(selector)
  if (!projection || pos === undefined || pos > projection.view.state.doc.length) return false
  const block = projection.view.lineBlockAt(pos)
  projection.view.scrollDOM.scrollTop = block.top - (projection.view.scrollDOM.clientHeight - block.height) / 2
  return true
}

/** Center inside the diff without moving the surrounding tab or tool window. */
export function centerDiffRow(root: HTMLElement, selector: string): HTMLElement | null {
  const row = root.querySelector<HTMLElement>(selector)
  if (!row) {
    centerVirtualRow(root, selector)
    return null
  }
  const scroller = row.closest<HTMLElement>('[data-audit="gitDiffScroller"]')
  if (scroller) scroller.scrollTop += row.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top - (scroller.clientHeight - row.offsetHeight) / 2
  return row
}

export function editorRowTops(view: EditorView, rows: readonly ColumnRow[]): number[] {
  let n = 1
  const tops = rows.map(row => {
    const pos = view.state.doc.line(Math.min(n, view.state.doc.lines)).from
    n += row.kind === 'fold' ? row.count : Number(row.kind === 'line')
    return view.lineBlockAt(pos).top + view.documentPadding.top
  })
  // A final newline gives the editor an extra blank line. It is after the last Git row.
  tops.push(n <= view.state.doc.lines ? view.lineBlockAt(view.state.doc.line(n).from).top : view.contentHeight)
  return tops
}

