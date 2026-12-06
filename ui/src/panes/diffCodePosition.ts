/** Offsets on the wire and in DOM text nodes are both UTF-16. A syntax token, a search
 * highlight, or a wrapped visual line must never reset the column to zero. */
export interface DiffCodePosition {
  side: 'old' | 'new'
  line: number
  column: number
  lineText: string
  /** The CodeMirror document at invocation. Proposal edits can invalidate an in-flight lookup. */
  document?: { toString(): string } | undefined
  current?: (() => boolean) | undefined
}

export interface DiffCodeDestination extends DiffCodePosition {
  endColumn: number
}

export function codeWord(line: string, column: number): { text: string; column: number } | null {
  for (const match of line.matchAll(/[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*/gu)) {
    if (match.index > column - 1) break
    if (column - 1 < match.index + match[0].length) return { text: match[0], column: match.index + 1 }
  }
  return null
}

type CaretDocument = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
  caretRangeFromPoint?: (x: number, y: number) => Range | null
}

/** WebKit returns the nearest insertion boundary even over empty space after EOL.
 * Check both neighbouring glyph rectangles to disambiguate their left/right halves. */
export function glyphAtPoint(line: HTMLElement, x: number, y: number) {
  const doc = line.ownerDocument as CaretDocument
  const caret = doc.caretPositionFromPoint?.(x, y)
  const range = caret ? null : doc.caretRangeFromPoint?.(x, y)
  const node = caret?.offsetNode ?? range?.startContainer
  if (!node || !line.contains(node)) return null
  const offset = caret?.offset ?? range!.startOffset
  const r = doc.createRange()
  r.selectNodeContents(line)
  r.setEnd(node, offset)
  const boundary = r.toString().length
  const walker = doc.createTreeWalker(line, NodeFilter.SHOW_TEXT)
  let start = 0
  for (let text = walker.nextNode(); text && start <= boundary; text = walker.nextNode()) {
    const length = text.textContent?.length ?? 0
    // At a highlight boundary the browser can return either token, including an
    // element offset between the two spans. Check the glyph on each side.
    for (const col of [boundary, boundary - 1]) {
      const index = col - start
      if (index < 0 || index >= length) continue
      r.setStart(text, index)
      r.setEnd(text, index + 1)
      if (Array.from(r.getClientRects()).some(b => x >= b.left && x < b.right && y >= b.top && y < b.bottom)) {
        return { node: text, offset: index, column: col + 1 }
      }
    }
    start += length
  }
  return null
}

export function gitCodePosition(target: Element, x: number, y: number): DiffCodePosition | null {
  const code = target.closest<HTMLElement>('[data-diff-code]')
  if (!code) return null
  const side = code.dataset.diffCode
  const line = Number(code.dataset.line)
  if ((side !== 'old' && side !== 'new') || !line) return null
  const glyph = glyphAtPoint(code, x, y)
  return glyph && { side, line, column: glyph.column, lineText: code.textContent ?? '' }
}

interface Endpoint { side: string; line: string; offset: number }
export interface DiffTextSelection { anchor: Endpoint; focus: Endpoint }

/** Git parks the row DOM while another tab is in front. Keep text selection in
 * source coordinates so a new set of syntax spans can receive it on return. */
export function readDiffSelection(root: HTMLElement): DiffTextSelection | null {
  const selection = root.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed) return null
  const endpoint = (node: Node | null, offset: number): Endpoint | null => {
    const el = node instanceof Element ? node : node?.parentElement
    const code = el?.closest<HTMLElement>('[data-diff-code]')
    if (!node || !code?.dataset.line || !code.dataset.diffCode || !root.contains(code)) return null
    const r = root.ownerDocument.createRange()
    r.selectNodeContents(code)
    r.setEnd(node, offset)
    return { side: code.dataset.diffCode, line: code.dataset.line, offset: r.toString().length }
  }
  const anchor = endpoint(selection.anchorNode, selection.anchorOffset)
  const focus = endpoint(selection.focusNode, selection.focusOffset)
  return anchor && focus ? { anchor, focus } : null
}

function textEndpoint(code: Element, offset: number): { node: Node; offset: number } | null {
  const walker = code.ownerDocument.createTreeWalker(code, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0
    if (offset <= length) return { node, offset }
    offset -= length
  }
  return offset === 0 ? { node: code, offset: 0 } : null
}

export function focusDiffText(code: HTMLElement, target: DiffCodeDestination): boolean {
  if (code.textContent !== target.lineText) return false
  const start = textEndpoint(code, target.column - 1), end = textEndpoint(code, target.endColumn - 1)
  if (!start || !end) return false
  code.tabIndex = -1
  code.focus({ preventScroll: true })
  code.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  code.ownerDocument.getSelection()?.setBaseAndExtent(end.node, end.offset, start.node, start.offset)
  return true
}

export function restoreDiffSelection(root: HTMLElement, saved: DiffTextSelection): void {
  const endpoint = ({ side, line, offset }: Endpoint) => {
    const code = root.querySelector(`[data-diff-code="${side}"][data-line="${line}"]`)
    return code && textEndpoint(code, offset)
  }
  const anchor = endpoint(saved.anchor), focus = endpoint(saved.focus)
  if (anchor && focus) root.ownerDocument.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset)
}
