import { useEffect, useRef, useState } from 'react'
import { IconButton } from '@/kit/components/Button'
import { useContextMenu, type MenuInvocation } from '@/menus/useContextMenu'
import type { MenuEntry } from '@/menus/model'
import { DiffNavigationSession } from './diffNavigation'
import { blurDiffTarget, focusDiffTarget, registerDiffTarget, type DiffAction } from './diffCommandTarget'
import { codeWord, focusDiffText, gitCodePosition, readDiffSelection, restoreDiffSelection, type DiffCodePosition, type DiffTextSelection } from './diffCodePosition'
import { cmDiffPosition } from './cmDiffPosition'
import { focusRenderedRow, revealGitLine, revealMergeLine } from './revealDiffCode'
import type { DiffDocuments } from './diffNavigationModel'
import styles from './DiffCodeNavigation.module.css'

const actions = [
  ['source', 'Open source at this line'],
  ['definition', 'Go to definition'],
  ['implementation', 'Go to implementation'],
  ['usages', 'Find usages'],
] as const

export interface DiffCodeNavigationProps {
  root: HTMLElement | null
  project: string
  documents: DiffDocuments
  visible?: boolean | undefined
  editorMenu?: boolean
  /** Expand the Git row. A changes-only patch can omit the destination entirely. */
  showSourceLine?: (side: DiffCodePosition['side'], line: number) => boolean
}

interface Excerpt {
  side: DiffCodePosition['side']
  path: string
  first: number
  lines: readonly string[]
}

export default function DiffCodeNavigation({ root, project, documents, visible = true, editorMenu, showSourceLine }: DiffCodeNavigationProps) {
  const [message, report] = useState('')
  const [excerpt, setExcerpt] = useState<Excerpt | null>(null)
  const excerptRef = useRef<HTMLElement>(null)
  const showLine = useRef(showSourceLine)
  showLine.current = showSourceLine
  const onScreen = useRef(visible)
  onScreen.current = visible
  const live = useRef<DiffNavigationSession | null>(null)
  const savedSelection = useRef<DiffTextSelection | null>(null)
  const buildItems = useRef<(at: MenuInvocation) => readonly MenuEntry[]>(() => [])
  const menu = useContextMenu({ label: 'Diff code', items: at => buildItems.current(at) })
  const menuRef = useRef(menu)
  menuRef.current = menu

  useEffect(() => {
    const saved = savedSelection.current
    if (!visible || !root || !saved) return
    savedSelection.current = null
    const doc = root.ownerDocument
    // The returning column can replace its initial rows after layout or tokenization.
    // Restore again if that collapses the range, until the user's next interaction.
    const observer = new MutationObserver(() => {
      if (doc.getSelection()?.isCollapsed) restoreDiffSelection(root, saved)
    })
    const frame = requestAnimationFrame(() => {
      restoreDiffSelection(root, saved)
      observer.observe(root, { subtree: true, childList: true })
    })
    const stop = () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      doc.removeEventListener('pointerdown', stop, true)
      doc.removeEventListener('keydown', stop, true)
    }
    doc.addEventListener('pointerdown', stop, true)
    doc.addEventListener('keydown', stop, true)
    return stop
  }, [visible, root])
  useEffect(() => {
    if (!visible) {
      live.current?.cancel()
      report('')
    }
  }, [visible])

  useEffect(() => {
    if (!root) return
    const session = new DiffNavigationSession(project, report)
    setExcerpt(null)
    savedSelection.current = null
    live.current = session
    let selected: DiffCodePosition | null = null
    let preferSelected = false
    const active = () => onScreen.current && root.isConnected
    const hit = (target: Element, x: number, y: number) =>
      gitCodePosition(target, x, y) ?? cmDiffPosition(target, x, y)
    const caret = () => {
      const el = root.ownerDocument.activeElement
      if (!preferSelected && el?.matches('.cm-content') && root.contains(el)) {
        return cmDiffPosition(el) ?? selected
      }
      return selected
    }
    const run = (action: DiffAction, at: DiffCodePosition | null) => {
      if (!active()) return
      if (!at) { report('Select a location in the diff code first.'); return }
      const doc = documents(at)
      if (!doc) { report('This side has no available source version.'); return }
      savedSelection.current ??= readDiffSelection(root)
      void session.run(action, doc, at, active, async (target, lines, current) => {
        let shown: boolean
        if (showLine.current && !showLine.current(target.side, target.line)) {
          const first = Math.max(1, target.line - 3)
          setExcerpt({ side: target.side, path: doc.path, first, lines: lines.slice(first - 1, target.line + 3) })
          shown = await focusRenderedRow(current, () => {
            const code = excerptRef.current?.querySelector<HTMLElement>(`[data-line="${target.line}"]`)
            return !!code && focusDiffText(code, target)
          })
        } else {
          setExcerpt(null)
          shown = await (showLine.current ? revealGitLine : revealMergeLine)(root, target, current)
        }
        if (shown && current()) {
          savedSelection.current = null
          selected = target
          const el = root.ownerDocument.activeElement
          // Unified context can display original coordinates in the modified editor.
          preferSelected = !el?.matches('.cm-content') || cmDiffPosition(el)?.side !== target.side
        }
        return shown
      })
    }
    const items = (invocation: MenuInvocation): readonly MenuEntry[] => {
      const { target, x, y } = invocation
      // Keyboard-invoked menus anchor on the focusable content element.
      const at = target && target !== root && !target.matches('.cm-content')
        ? hit(target, x, y) : caret()
      if (!at) return []
      const word = codeWord(at.lineText, at.column)
      const documentAvailable = documents(at) !== null
      return actions.map(([action, label]) => ({
        id: action, label,
        command: action === 'source' ? undefined : `navigate.${action}`,
        disabledReason: !documentAvailable ? 'This side has no available source version.'
          : action !== 'source' && !word ? 'Select a symbol in the code.' : undefined,
        run: () => run(action, at),
      }))
    }
    buildItems.current = items
    const unregister = registerDiffTarget(root, { active, run: action => run(action, caret()), items })
    const focus = () => focusDiffTarget(root)
    const blur = (e: FocusEvent) => {
      if (!preferSelected && e.target instanceof Element && e.target.matches('.cm-content')) {
        selected = cmDiffPosition(e.target) ?? selected
      }
      blurDiffTarget(root, e.relatedTarget)
    }
    const down = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || e.button !== 0) return
      savedSelection.current = readDiffSelection(root)
      selected = hit(e.target, e.clientX, e.clientY)
      preferSelected = !!e.target.closest('.cm-deletedChunk, [data-diff-code]')
      if (!selected) return
      focus()
      if ((!e.ctrlKey && !e.metaKey) || e.shiftKey || e.altKey || !codeWord(selected.lineText, selected.column)) return
      // Claim the gesture before CodeMirror or the browser can move the selection.
      e.preventDefault()
      e.stopPropagation()
      const owner = e.target.closest<HTMLElement>('.cm-content') ?? root
      owner.focus({ preventScroll: true })
      run('follow', selected)
    }
    const context = (e: MouseEvent) => {
      if (!(e.target instanceof HTMLElement) || (editorMenu && e.target.closest('.cm-editor'))) return
      const keyboard = e.clientX === 0 && e.clientY === 0
      const at = keyboard ? caret() : hit(e.target, e.clientX, e.clientY)
      if (!at) return
      savedSelection.current = readDiffSelection(root)
      focus()
      selected = at
      e.preventDefault()
      e.stopPropagation()
      if (keyboard) menuRef.current.openFor(root)
      else menuRef.current.openAt(e.clientX, e.clientY, e.target)
    }
    const keydown = (e: KeyboardEvent) => {
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) preferSelected = false
    }
    const input = () => { preferSelected = false }
    report('')
    root.addEventListener('focusin', focus)
    root.addEventListener('focusout', blur)
    root.addEventListener('mousedown', down, true)
    root.addEventListener('contextmenu', context, true)
    root.addEventListener('input', input)
    root.addEventListener('keydown', keydown)
    return () => {
      unregister()
      session.dispose()
      live.current = null
      root.removeEventListener('focusin', focus)
      root.removeEventListener('focusout', blur)
      root.removeEventListener('mousedown', down, true)
      root.removeEventListener('contextmenu', context, true)
      root.removeEventListener('input', input)
      root.removeEventListener('keydown', keydown)
    }
  }, [root, project, documents, editorMenu])

  return <>{message && <div role="status">{message}</div>}
    {excerpt && <section ref={excerptRef} className={styles.excerpt} aria-label="Source excerpt">
      <header>{excerpt.side === 'old' ? 'Original' : 'Modified'} source · {excerpt.path}
        <IconButton icon="x" label="Close source excerpt" onClick={() => setExcerpt(null)} />
      </header>
      {excerpt.lines.map((text, i) => <div key={excerpt.first + i} className={styles.line}>
        <span aria-hidden="true">{excerpt.first + i}</span>
        <code className="selectable" data-diff-code={excerpt.side} data-line={excerpt.first + i}>{text}</code>
      </div>)}
    </section>}
    {menu.menu}</>
}
