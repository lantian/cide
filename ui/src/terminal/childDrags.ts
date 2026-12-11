import type { Terminal } from '@xterm/xterm'
import { isModifierKey } from '../keys/chords.js'

/**
 * Whether the last pointer gesture in this terminal was a drag handed to the child.
 *
 * Under mouse tracking xterm writes a plain drag to the pty as mouse reports instead of
 * selecting, so opencode's own selection is invisible to `getSelection()` and the Ctrl+C that
 * follows it would be an interrupt. `terminalClipboardAction` turns that Ctrl+C into nothing
 * when this says yes — `keys.ts` carries the argument.
 *
 * Listeners on `document` in capture, not on the pane's element: they must see the press
 * before xterm's own `mousedown` (which writes the report), they must never stop it — the child
 * is entitled to the drag — and `createTerminal` runs before `term.open()` gives the terminal
 * an element. They are removed with the terminal, through an addon's `dispose`.
 *
 * Shift is xterm's force-selection modifier on Linux, so a Shift+drag is a real xterm selection
 * and not the child's; a press that never moved is a click, not a selection.
 */
export function watchChildDrags(term: Terminal, doc = document) {
  let pressed: { x: number; y: number; moved: boolean } | null = null
  let dragged = false
  const inside = (ev: MouseEvent) =>
    term.element !== undefined && ev.composedPath().includes(term.element)
  const down = (ev: MouseEvent) => {
    dragged = false
    pressed =
      inside(ev) && ev.button === 0 && !ev.shiftKey && term.modes.mouseTrackingMode !== 'none'
        ? { x: ev.clientX, y: ev.clientY, moved: false }
        : null
  }
  const move = (ev: MouseEvent) => {
    if (pressed !== null && Math.hypot(ev.clientX - pressed.x, ev.clientY - pressed.y) >= 4) {
      pressed.moved = true
    }
  }
  const up = () => {
    dragged = pressed?.moved === true
    pressed = null
  }
  doc.addEventListener('mousedown', down, true)
  doc.addEventListener('mousemove', move, true)
  doc.addEventListener('mouseup', up, true)
  term.loadAddon({
    activate() {},
    dispose() {
      doc.removeEventListener('mousedown', down, true)
      doc.removeEventListener('mousemove', move, true)
      doc.removeEventListener('mouseup', up, true)
    },
  })
  return {
    take(ev: KeyboardEvent) {
      // The Control keydown starts Ctrl+C. Consume the drag when the letter arrives.
      if (ev.type !== 'keydown' || isModifierKey(ev.key)) return false
      const was = dragged
      dragged = false
      return was
    },
  }
}
