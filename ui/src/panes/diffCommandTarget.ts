import type { MenuEntry } from '@/menus/model'
import type { MenuInvocation } from '@/menus/useContextMenu'

export type SymbolAction = 'definition' | 'implementation' | 'usages'
export type DiffAction = SymbolAction | 'source' | 'follow'

export interface DiffCommandTarget {
  active(): boolean
  run(action: SymbolAction): void
  items(at: MenuInvocation): readonly MenuEntry[]
}

const targets = new WeakMap<HTMLElement, DiffCommandTarget>()
let last: HTMLElement | null = null

export function registerDiffTarget(root: HTMLElement, target: DiffCommandTarget): () => void {
  targets.set(root, target)
  root.dataset.diffNavigation = ''
  return () => {
    targets.delete(root)
    delete root.dataset.diffNavigation
    if (last === root) last = null
  }
}

export function focusDiffTarget(root: HTMLElement): void { last = root }
export function blurDiffTarget(root: HTMLElement, next: EventTarget | null): void {
  if (last === root && next instanceof Element && !root.contains(next) && !next.closest('[role="dialog"], [role="menu"]')) last = null
}

export function diffTargetAt(el: Element | null): DiffCommandTarget | null {
  const root = el?.closest<HTMLElement>('[data-diff-navigation]')
  const target = root ? targets.get(root) : undefined
  return target?.active() ? target : null
}

export function focusedDiffTarget(): DiffCommandTarget | null {
  if (typeof document === 'undefined') return null
  const el = document.activeElement
  if (el?.closest('input, textarea, button, [contenteditable=true]:not(.cm-content), [role="textbox"]:not(.cm-content)') && !el.closest('[role="dialog"]')) return null
  const direct = diffTargetAt(el)
  if (direct) return direct
  // The palette takes DOM focus before dispatch. Retain the origin only while a
  // dialog owns focus and its diff still has a visible navigation controller.
  return last && el?.closest('[role="dialog"]') ? diffTargetAt(last) : null
}
