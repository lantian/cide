import type { IDecoration, IMarker } from '@xterm/xterm'
import { concreteColor } from './xterm'
import type { UserInputIndex } from './userInputIndex'
import type { InputBlock } from './userInputModel'
import { useTerminalFind } from './findStore'
import styles from './userInputHighlight.module.css'

interface RowPaint { marker: IMarker; decoration?: IDecoration | undefined }
interface RailPaint { first: IMarker; last: IMarker; start: number; end: number; element: HTMLElement }

/** Markers carry cell decorations through native scrolling. The DOM renderer also needs
 * a ground behind trailing blank cells, and both renderers use our left-hand rail. */
export function highlightUserInputs(index: UserInputIndex, paneId: string) {
  const { term } = index
  let frame: number | null = null
  let rows: RowPaint[] = []
  let blocks: RailPaint[] = []
  let mutableMarkers: [line: number, marker: IMarker][] = []
  let rails: HTMLElement | null = null
  let visibleRails = new Set<RailPaint>()
  let grounds = new Set<HTMLElement>()
  let fill = '', colorToken: string | undefined, readColor = true
  let painted: readonly InputBlock[] | undefined
  let paintedFill: string | undefined, cols = 0, searching = false, lostMarker = false

  const removeRow = (row: RowPaint): void => { row.decoration?.dispose(); row.marker.dispose() }
  const clear = (): void => {
    rows.forEach(removeRow)
    rows = []
    blocks = []
    mutableMarkers = []
    painted = undefined
    rails?.remove()
    rails = null
    visibleRails.clear()
    grounds.forEach(row => row.style.removeProperty('background-color'))
    grounds.clear()
  }
  const position = (): void => {
    const screen = rails?.parentElement
    if (!index.visible || !screen) return
    const top = term.buffer.active.viewportY
    const bottom = top + term.rows
    // Matches are in buffer order. Only rails entering/leaving the viewport need DOM
    // writes. ED can retire a marker mid-redraw, so retain its last position until paint.
    let lo = 0, hi = blocks.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2), block = blocks[mid]!
      if ((block.last.isDisposed ? block.end : block.last.line) < top) lo = mid + 1
      else hi = mid
    }
    const first = blocks[lo]
    if ((!first || (first.first.isDisposed ? first.start : first.first.line) >= bottom)
      && !visibleRails.size && !grounds.size) return
    const height = screen.clientHeight / term.rows
    const domRows = screen.querySelector('.xterm-rows')?.children
    const nextRails = new Set<RailPaint>(), nextGrounds = new Set<HTMLElement>()
    for (let i = lo; i < blocks.length; i++) {
      const block = blocks[i]!
      const start = block.first.isDisposed ? block.start : block.first.line
      const end = block.last.isDisposed ? block.end : block.last.line
      if (start >= bottom) break
      nextRails.add(block)
      const railTop = `${(start - top) * height}px`
      const railHeight = `${(end - start + 1) * height}px`
      if (block.element.style.top !== railTop) block.element.style.top = railTop
      if (block.element.style.height !== railHeight) block.element.style.height = railHeight
      if (block.element.hidden) block.element.hidden = false
      if (!searching && domRows) {
        for (let line = Math.max(top, start); line <= Math.min(bottom - 1, end); line++) {
          const element = domRows[line - top]
          if (element instanceof HTMLElement) nextGrounds.add(element)
        }
      }
    }
    for (const block of visibleRails) if (!nextRails.has(block)) block.element.hidden = true
    for (const row of grounds) if (!nextGrounds.has(row)) row.style.removeProperty('background-color')
    for (const row of nextGrounds) if (!grounds.has(row)) row.style.backgroundColor = 'var(--user-input-bg)'
    visibleRails = nextRails
    grounds = nextGrounds
  }
  const paint = (): void => {
    if (frame !== null) { cancelAnimationFrame(frame); frame = null }
    if (!index.visible) return
    const matches = index.read().blocks
    const findOpen = useTerminalFind.getState().open[paneId] !== undefined
    if (readColor) {
      const token = getComputedStyle(document.documentElement).getPropertyValue('--user-input-bg').trim()
      if (token !== colorToken) { fill = concreteColor(token); colorToken = token }
      readColor = false
    }
    const restyle = paintedFill !== fill || cols !== term.cols || searching !== findOpen
    const screen = term.element?.querySelector<HTMLElement>('.xterm-screen')
    if (!screen) return
    if (rails?.parentElement !== screen) {
      rails?.remove()
      rails = document.createElement('div')
      rails.className = styles.rails ?? ''
      rails.dataset.userInputRails = 'true'
      rails.setAttribute('aria-hidden', 'true')
      screen.appendChild(rails)
      for (const block of blocks) rails.appendChild(block.element)
    } else if (painted === matches && !restyle && !lostMarker
      && mutableMarkers.every(([line, marker]) => marker.line === line)) return

    // IL/DL can move a live marker and then redraw identical text at its former row.
    // Only markers from the mutable screen need a position check on the next write.
    mutableMarkers = []

    const buffer = term.buffer.active
    const cursor = buffer.baseY + buffer.cursorY
    const previous = new Map(rows.filter(row => !row.marker.isDisposed).map(row => [row.marker.line, row]))
    const previousBlocks = new Map(blocks.map(block => [painted === matches || block.first.isDisposed ? block.start : block.first.line, block]))
    const nextRows = new Map<number, RowPaint>()
    const nextBlocks: RailPaint[] = []
    for (const block of matches) {
      for (let line = block.start; line <= block.end; line++) {
        if (nextRows.has(line)) continue
        let row = previous.get(line)
        if (!row) {
          const marker = term.registerMarker(line - cursor)
          if (!marker) continue
          marker.onDispose(() => { lostMarker = true })
          row = { marker }
        } else if (restyle) {
          row.decoration?.dispose()
          row.decoration = undefined
        }
        if (!findOpen && !row.decoration) {
          row.decoration = term.registerDecoration({ marker: row.marker, x: 0, width: term.cols, layer: 'bottom', backgroundColor: fill })
        }
        previous.delete(line)
        nextRows.set(line, row)
        if (line >= buffer.baseY) mutableMarkers.push([line, row.marker])
      }
      const first = nextRows.get(block.start)?.marker, last = nextRows.get(block.end)?.marker
      if (!first || !last) continue
      let rail = previousBlocks.get(block.start)
      if (rail) {
        previousBlocks.delete(block.start)
        rail.first = first; rail.last = last; rail.start = block.start; rail.end = block.end
      } else {
        const element = document.createElement('div')
        element.className = styles.rail ?? ''
        element.hidden = true
        rails.appendChild(element)
        rail = { first, last, start: block.start, end: block.end, element }
      }
      nextBlocks.push(rail)
    }
    previous.forEach(removeRow)
    previousBlocks.forEach(block => block.element.remove())
    rows = [...nextRows.values()]
    blocks = nextBlocks
    painted = matches
    paintedFill = fill
    cols = term.cols
    searching = findOpen
    lostMarker = false
    position()
  }
  const schedule = (): void => {
    if (index.visible && frame === null) frame = requestAnimationFrame(paint)
  }
  // Reconcile parsed writes before xterm renders. Render/scroll only position overlays.
  const stopIndex = index.subscribe(change => {
    if (change === 'buffer') clear()
    if (change === 'visibility') painted = undefined
    if (change === 'inputs' || change === 'visibility') schedule()
    else paint()
  })
  const subs = [term.onScroll(position), term.onRender(position)]
  const theme = new MutationObserver(() => { readColor = true; schedule() })
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-accent', 'style'] })
  const stopFind = useTerminalFind.subscribe((state, previous) => {
    if (state.open[paneId] !== previous.open[paneId]) schedule()
  })
  schedule()
  return {
    dispose(): void {
      if (frame !== null) cancelAnimationFrame(frame)
      stopIndex()
      subs.forEach(sub => sub.dispose())
      theme.disconnect()
      stopFind()
      clear()
    },
  }
}
