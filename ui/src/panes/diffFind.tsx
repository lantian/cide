import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { centerDiffRow } from './diffEditorGeometry'
import { COUNT_CAP, countLabel } from '@/editor/findMatches'
import editor from '@/editor/EditorSurface.module.css'
import { Icon, type IconName } from '@/icons/Icon'
import type { DiffMatch, FindScope, SearchDocuments } from './diffSearch'
import type { FileSegment, RowLine } from './diffRows'
import type { DiffToken } from './diffTokens'
import styles from './GitDiffPane.module.css'

interface Span { from: number; to: number; active: boolean; side: 'old' | 'new' | 'both' }

type Engine = typeof import('./diffSearch')
type Side = Exclude<FindScope, 'both'>
interface FindForm { open: boolean; term: string; caseSensitive: boolean; regexp: boolean }
const initialForm: FindForm = { open: false, term: '', caseSensitive: false, regexp: false }
const labels = { old: 'Find in old version', new: 'Find in new version', both: 'Find in diff' }

interface FindContext {
  root: HTMLElement | null
  source: readonly FileSegment[]
  docs: SearchDocuments
  engine: Engine | null
  loadError: string
  split: boolean
  reveal: (match: DiffMatch) => void
  update: (scope: FindScope, patch: Partial<FindForm>) => void
}

function useFindBar(scope: FindScope, { open, term, caseSensitive, regexp }: FindForm,
  { root, source, docs, engine, loadError, split, reveal, update }: FindContext) {
  const active = split ? scope !== 'both' : scope === 'both'
  const [at, setAt] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const focusOnOpen = useRef(false)
  const attachInput = useCallback((node: HTMLInputElement | null) => {
    input.current = node
    if (node && focusOnOpen.current) {
      focusOnOpen.current = false
      node.focus()
      node.select()
    }
  }, [])
  const query = useMemo(() => engine && new engine.SearchQuery({ search: term, caseSensitive, regexp }), [term, caseSensitive, regexp, engine])
  const matches = useMemo(() => {
    const first: DiffMatch[] = []
    if (active && open && term && engine && query?.valid) {
      for (const m of engine.diffMatches(docs, query, scope)) {
        first.push(m)
        if (first.length > COUNT_CAP) break
      }
    }
    return first
  }, [active, open, term, docs, query, engine, scope])
  const [extra, setExtra] = useState<DiffMatch | null>(null)
  const hit = at >= matches.length ? extra : matches[at]
  // The result list is parked with its layout. Its ordinal belongs to the query and source.
  useEffect(() => { setAt(-1); setExtra(null) }, [query, source, open])
  const spans = useMemo(() => {
    const rows = new Map<RowLine, Span[]>()
    if (!matches.length) return rows
    for (const m of extra && !matches.includes(extra) ? [...matches, extra] : matches) {
      for (const r of m.rows) {
        const list = rows.get(r.line) ?? []
        list.push({ from: r === m.first ? m.from : 0, to: r === m.last ? m.to : r.line.content.length,
          active: m === hit, side: m.shared ? 'both' : m.side })
        rows.set(r.line, list)
      }
    }
    return rows
  }, [matches, hit, extra])

  const show = useCallback(() => {
    if (!open) {
      const selection = root?.ownerDocument.getSelection()
      const codeRow = selection?.anchorNode?.parentElement?.closest('[data-diff-old], [data-diff-new]')
      const selectedHere = selection && !selection.isCollapsed && codeRow && root?.contains(codeRow) &&
        (scope === 'both' || codeRow.closest<HTMLElement>('[data-find-side]')?.dataset.findSide === scope)
      focusOnOpen.current = true
      update(scope, selectedHere ? { open: true, term: selection.toString().slice(0, 2048) } : { open: true })
    } else { input.current?.focus(); input.current?.select() }
  }, [open, root, scope, update])
  function close() {
    update(scope, { open: false })
    const column = scope === 'both' ? root : root?.querySelector<HTMLElement>(`[data-find-side="${scope}"]:not([role="search"])`)
    const code = column?.querySelector<HTMLElement>('.cm-content') ?? column ?? root
    code?.focus({ preventScroll: true })
  }
  function step(delta: number) {
    if (!matches.length || !engine || !query) return
    let index = at < 0 && delta < 0 ? -1 : at + delta
    let match = matches[index]
    if (!match && matches.length > COUNT_CAP) {
      // Navigation beyond the display cap remains available without retaining millions of spans.
      let ordinal = 0
      for (const m of engine.diffMatches(docs, query, scope)) {
        match = m
        if (ordinal++ === index) break
      }
      if (index < 0) index = ordinal - 1
      else if (index >= ordinal) { index = 0; match = matches[0] }
    } else if (!match) {
      index = index < 0 ? matches.length - 1 : 0
      match = matches[index]
    }
    if (!match) return
    setAt(index); setExtra(index >= matches.length ? match : null)
    reveal(match)
  }
  function keyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.altKey || e.defaultPrevented) return
    const target = e.target as HTMLElement
    const textInput = target.closest('textarea,input,[contenteditable="true"]')
    if (textInput && target !== input.current && !textInput.matches('.cm-content')) return
    const mod = e.metaKey || e.ctrlKey
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'f') {
      if (e.metaKey && target === input.current) step(1)
      else show()
    } else if (open && (e.key === 'F3' || (mod && e.key.toLowerCase() === 'g') || (e.key === 'Enter' && target === input.current))) {
      step(e.shiftKey ? -1 : 1)
    } else if (open && e.key === 'Escape') close()
    else return
    e.preventDefault(); e.stopPropagation()
  }
  const button = (icon: IconName, label: string, click: () => void, pressed?: boolean) =>
    <button type="button" className={editor.findButton} aria-label={label} title={label} data-on={pressed}
      aria-pressed={pressed} onMouseDown={e => e.preventDefault()} onClick={click}><Icon name={icon} size={1} /></button>
  const bar = open && <div role="search" aria-label={labels[scope]} data-find-side={scope} className={editor.findBar}>
    <input ref={attachInput} aria-label={labels[scope]} className={editor.findInput} placeholder="Find" value={term}
      spellCheck={false} data-invalid={!!term && query?.valid === false} onChange={e => update(scope, { term: e.target.value })} />
    <span className={editor.findCount} aria-live="polite">{loadError || (!term || !query ? '' : !query.valid ? 'bad pattern' :
      countLabel({ total: matches.length, capped: matches.length > COUNT_CAP, ordinal: at < 0 ? null : at + 1 }))}</span>
    {button('case-sensitive', 'Match case', () => update(scope, { caseSensitive: !caseSensitive }), caseSensitive)}
    {button('regex', 'Regular expression', () => update(scope, { regexp: !regexp }), regexp)}
    {button('chevron-up', 'Previous match (Shift+F3, Shift+Enter)', () => step(-1))}
    {button('chevron-down', 'Next match (F3, Enter)', () => step(1))}
    {button('x', 'Close (Escape)', close)}
  </div>
  return { bar, show, keyDown, spans }
}

export function useDiffFind(root: HTMLElement | null, source: readonly FileSegment[], whole: boolean,
  collapsed: ReadonlySet<number>, onCollapse: (n: number) => void, expand: ((n: number) => void) | undefined,
  folds: ReadonlySet<number>, visible: boolean, split: boolean) {
  const [forms, setForms] = useState({ old: initialForm, new: initialForm, both: initialForm })
  const lastSide = useRef<Side>('new')
  const update = useCallback((scope: FindScope, patch: Partial<FindForm>) =>
    setForms(prev => ({ ...prev, [scope]: { ...prev[scope], ...patch } })), [])

  // Carry an open search into a fresh layout. Returning to a layout restores its own bars.
  const previousSplit = useRef(split)
  useLayoutEffect(() => {
    if (previousSplit.current === split) return
    previousSplit.current = split
    const side = lastSide.current
    setForms(prev => {
      if (split) return prev.both.open && !prev.old.open && !prev.new.open ? { ...prev, [side]: prev.both } : prev
      const from = prev[side].open ? prev[side] : (side === 'new' ? prev.old : prev.new)
      return !prev.both.open && from.open ? { ...prev, both: from } : prev
    })
  }, [split])

  const searching = visible && (split ? forms.old.open || forms.new.open : forms.both.open)
  const [engine, setEngine] = useState<Engine | null>(null)
  const [loadError, setLoadError] = useState('')
  useEffect(() => {
    if (searching && !engine) void import('./diffSearch').then(setEngine).catch(e => setLoadError(String(e)))
  }, [searching, engine])
  const docs = useMemo(() => searching && engine ? engine.searchDocuments(source, whole) : [], [source, whole, searching, engine])
  function reveal(match: DiffMatch) {
    const gaps = new Set<number>(), hunks = new Set<number>()
    for (const r of match.rows) {
      if (r.gap !== null && folds.has(r.gap)) gaps.add(r.gap)
      if (r.hunk !== null && collapsed.has(r.hunk)) hunks.add(r.hunk)
    }
    for (const hunk of hunks) onCollapse(hunk)
    for (const gap of gaps) expand?.(gap)
    const side = match.side, line = side === 'new' ? match.first.line.newLineno : match.first.line.oldLineno
    requestAnimationFrame(() => { if (root) centerDiffRow(root, `[data-diff-${side}="${line}"]`) })
  }
  const context = { root, source, engine, loadError, docs, split, reveal, update }
  const left = useFindBar('old', forms.old, context)
  const right = useFindBar('new', forms.new, context)
  const unified = useFindBar('both', forms.both, context)
  function trackSide(target: EventTarget | null) {
    const side = target instanceof Element ? target.closest<HTMLElement>('[data-find-side]')?.dataset.findSide : null
    if (split && (side === 'old' || side === 'new')) lastSide.current = side
  }
  const show = useCallback(() => {
    if (!split) unified.show()
    else if (lastSide.current === 'old') left.show()
    else right.show()
  }, [split, unified.show, left.show, right.show])
  function keyDown(e: KeyboardEvent<HTMLElement>) {
    if (!visible) return
    trackSide(e.target)
    const session = split ? (lastSide.current === 'old' ? left : right) : unified
    session.keyDown(e)
  }
  const bar = split ? (left.bar || right.bar) && <div className={styles.splitFind}>{left.bar}{right.bar}</div> : unified.bar
  return { bar, show, keyDown, trackSide, spans: { old: left.spans, new: right.spans, both: unified.spans } }
}

/** Split syntax tokens only where a match starts or ends, preserving the underlying text. */
export function markedLine(line: RowLine, tokens: readonly DiffToken[] | null, spans: Span[], side: 'old' | 'new' | 'both'): ReactNode {
  const parts: ReactNode[] = []
  const hits = spans.filter(s => s.side === 'both' || side === 'both' || s.side === side)
  let pos = 0, i = 0
  for (const token of tokens ?? [{ text: line.content, cls: null }]) {
    const end = pos + token.text.length
    while (pos < end) {
      while (i < hits.length && hits[i]!.to <= pos) i++
      const hit = hits[i], on = hit && hit.from <= pos
      const next = Math.min(end, hit ? (on ? hit.to : hit.from) : end)
      const text = line.content.slice(pos, next)
      parts.push(on ? <mark key={pos} className={token.cls ? `${styles.searchMatch} ${token.cls}` : styles.searchMatch} data-active={hit.active}>{text}</mark>
        : token.cls ? <span key={pos} className={token.cls}>{text}</span> : text)
      pos = next
    }
  }
  return parts
}
