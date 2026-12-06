/** Window controls, custom title-bar gestures and compositor resize grips. */
import { useSyncExternalStore } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { windows } from '@/ipc/client'
import { guardUnlisten } from '@/ipc/unlisten'
import { currentUserAgent, drawsOwnResizeGrips, isMacUserAgent } from './windowControls'
import styles from './WindowFrame.module.css'

/*
 * `ResizeDirection` is declared in the installed typings but not exported from the module,
 * so it is recovered from the method that consumes it. Derived rather than retyped by hand
 * so that a version bump which changes the union fails the typecheck instead of failing at
 * runtime with an unrecognised direction.
 */
type ResizeDirection = Parameters<ReturnType<typeof getCurrentWindow>['startResizeDragging']>[0]

/** CSS module lookups are `string | undefined` under `noUncheckedIndexedAccess`. */
function cls(name: string): string {
  return styles[name] ?? ''
}

interface Grip {
  direction: ResizeDirection
  /** Class name in the stylesheet, which owns the geometry and the cursor for each grip. */
  variant: string
  title: string
}

/*
 * Edges first, corners second: they are siblings in source order, and the corners carry the
 * higher z-index in the stylesheet. Without that a corner sits under the two edges that
 * cross it and the diagonal resize is unreachable — the 12x12 square would only ever
 * deliver `ns-resize` or `ew-resize`.
 */
const EDGES: readonly Grip[] = [
  { direction: 'North', variant: 'n', title: 'Resize top edge' },
  { direction: 'South', variant: 's', title: 'Resize bottom edge' },
  { direction: 'East', variant: 'e', title: 'Resize right edge' },
  { direction: 'West', variant: 'w', title: 'Resize left edge' },
]

const CORNERS: readonly Grip[] = [
  { direction: 'NorthWest', variant: 'nw', title: 'Resize top-left corner' },
  { direction: 'NorthEast', variant: 'ne', title: 'Resize top-right corner' },
  { direction: 'SouthWest', variant: 'sw', title: 'Resize bottom-left corner' },
  { direction: 'SouthEast', variant: 'se', title: 'Resize bottom-right corner' },
]

/* ------------------------------------------------------------------ maximized state --- */

/*
 * All controls in a window share the zoom state and its geometry listeners. StrictMode's
 * double-mount tears down the first subscription before attaching the next one.
 */
let maximized = false
const subscribers = new Set<() => void>()
const geometryListeners = new Set<() => void>()
let zoomRequest = 0
/* Bumped on every attach and detach so a slow `onResized` registration that lands after its
 * subscriber has gone can tell that it is stale and unlisten itself. */
let generation = 0

function publishZoom(request: number, next: boolean): void {
  if (request !== zoomRequest || next === maximized) return
  maximized = next
  for (const notify of subscribers) notify()
}

async function refresh(): Promise<void> {
  const request = ++zoomRequest
  const next = isMacUserAgent(currentUserAgent())
    ? await windows.isZoomed()
    : await getCurrentWindow().isMaximized()
  publishZoom(request, next)
}

/** The anchor is relative to the webview. AppKit converts it using the actual window
 * frame, including when a Retina window straddles a display with a different scale. */
export async function toggleMaximize(event?: MouseEvent): Promise<void> {
  if (isMacUserAgent(currentUserAgent())) {
    const anchor: [number, number] | null = event && event.detail > 0
      ? [event.clientX / window.innerWidth, event.clientY / window.innerHeight]
      : null
    const request = ++zoomRequest
    publishZoom(request, await windows.toggleZoom(anchor))
    return
  }
  await getCurrentWindow().toggleMaximize()
  await refresh()
}

/*
 * Tauri's injected drag script toggles maximize on the second mousedown on Linux/Windows
 * and on the second mouseup on macOS (tauri 2.11.5, src/window/scripts/drag.js). These
 * helpers mirror its `isDragRegion` walk so the dblclick fallback does not toggle again.
 * On macOS we replace just that mouseup with the display-aware window action; dragging is still
 * owned by Tauri.
 *
 * The rule is narrower than "an ancestor has the attribute", which is why it is copied
 * rather than approximated with `closest()`: a bare or `"true"` region only fires for a
 * direct hit on the region element itself, and a clickable element between the target and
 * the region blocks the gesture outright. Both cases are ones Tauri declines and this
 * listener therefore has to take.
 */
const TAURI_CLICKABLE_TAGS = new Set([
  'A',
  'BUTTON',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'LABEL',
  'SUMMARY',
])
const TAURI_INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'menuitem',
  'tab',
  'checkbox',
  'radio',
  'switch',
  'option',
])

function isTauriClickable(el: HTMLElement): boolean {
  return (
    TAURI_CLICKABLE_TAGS.has(el.tagName) ||
    (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false') ||
    (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') ||
    TAURI_INTERACTIVE_ROLES.has(el.getAttribute('role') ?? '')
  )
}

function tauriOwnsDoubleClick(path: readonly EventTarget[]): boolean {
  const [innermost] = path
  for (const el of path) {
    if (!(el instanceof HTMLElement)) continue

    const attr = el.getAttribute('data-tauri-drag-region')
    if (attr === null) {
      if (isTauriClickable(el)) return false
      continue
    }
    if (attr === 'false') return false
    if (attr === 'deep') return true
    if (attr === '' || attr === 'true') return el === innermost
  }
  return false
}

/* Match Tauri's macOS release rule: the second press and release must have the same
 * coordinates and both must hit a drag region. Capture runs before Tauri's injected
 * document bubble listener, even though that listener was installed before ours. */
let macDoubleClickPress: { x: number; y: number } | null = null

function isWindowDragRegion(event: MouseEvent): boolean {
  return (
    event.target instanceof Element &&
    event.target.closest('[data-window-drag="true"]') !== null &&
    tauriOwnsDoubleClick(event.composedPath())
  )
}

function onMacHeaderMouseDown(event: MouseEvent): void {
  macDoubleClickPress =
    event.button === 0 && event.detail === 2 && isWindowDragRegion(event)
      ? { x: event.clientX, y: event.clientY }
      : null
}

function onMacHeaderMouseUp(event: MouseEvent): void {
  const press = macDoubleClickPress
  macDoubleClickPress = null
  if (event.button !== 0 || event.detail !== 2 || !isWindowDragRegion(event)) return
  // Tauri remembers its last press coordinates even after a canceled double click.
  // Consume the release in both cases so only this gesture can authorize a zoom.
  event.stopImmediatePropagation()
  if (press && event.clientX === press.x && event.clientY === press.y) {
    void toggleMaximize(event)
  }
}

function onDocumentDoubleClick(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return

  const handle = target.closest('[data-window-drag="true"]')
  if (handle === null) return

  // A control inside a drag surface owns its clicks, including the final dblclick event.
  for (const el of event.composedPath()) {
    if (el === handle) break
    if (el instanceof HTMLElement && isTauriClickable(el)) return
  }

  if (tauriOwnsDoubleClick(event.composedPath())) return

  void toggleMaximize(event)
}

/** Handles the window buttons in both the project and detached headers. */
function onDocumentClick(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return

  const button = target.closest('[data-window-button]')
  if (button === null) return

  const window = getCurrentWindow()
  switch (button.getAttribute('data-window-button')) {
    case 'close':
      void window.close()
      break
    case 'minimize':
      void window.minimize()
      break
    case 'zoom':
      void toggleMaximize(event)
      break
  }
}

function attach(): void {
  const mine = ++generation

  /*
   * Delegated on `document` rather than passed down as a prop: the drag filler belongs to
   * the header and the window belongs to this module, and neither should have to hold a
   * reference to the other to make a double-click work.
   */
  document.addEventListener('dblclick', onDocumentDoubleClick)
  document.addEventListener('click', onDocumentClick)
  if (isMacUserAgent(currentUserAgent())) {
    document.addEventListener('mousedown', onMacHeaderMouseDown, true)
    document.addEventListener('mouseup', onMacHeaderMouseUp, true)
  }

  const win = getCurrentWindow()
  const changed = () => { void refresh() }
  const listen = (registration: Promise<() => void>) => {
    void registration.then((fn) => {
      const unlisten = guardUnlisten(fn)
      if (mine === generation) geometryListeners.add(unlisten)
      else void unlisten()
    }).catch(() => { /* The window may already be closing. */ })
  }
  listen(win.onResized(changed))
  if (isMacUserAgent(currentUserAgent())) listen(win.onMoved(changed))
  void refresh()
}

function detach(): void {
  generation++
  document.removeEventListener('dblclick', onDocumentDoubleClick)
  document.removeEventListener('click', onDocumentClick)
  document.removeEventListener('mousedown', onMacHeaderMouseDown, true)
  document.removeEventListener('mouseup', onMacHeaderMouseUp, true)
  macDoubleClickPress = null
  ++zoomRequest
  for (const unlisten of geometryListeners) unlisten()
  geometryListeners.clear()
}

function subscribe(notify: () => void): () => void {
  subscribers.add(notify)
  if (subscribers.size === 1) attach()
  return () => {
    subscribers.delete(notify)
    if (subscribers.size === 0) detach()
  }
}

function getSnapshot(): boolean {
  return maximized
}

export interface WindowChrome {
  /** Whether the window currently fills its display's usable area. */
  isMaximized: boolean
  toggleMaximize: () => Promise<void>
}

/**
 * Window-level state and actions that are not commands: the maximized flag and the toggle.
 *
 * The header's zoom button reads `isMaximized` to render the right affordance.
 */
export function useWindowChrome(): WindowChrome {
  const isMaximized = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return { isMaximized, toggleMaximize }
}

/* ------------------------------------------------------------------------- the frame --- */

export interface WindowFrameProps {
  children: ReactNode
}

export function WindowFrame({ children }: WindowFrameProps) {
  const { isMaximized } = useWindowChrome()

  function beginResize(event: ReactPointerEvent<HTMLDivElement>, direction: ResizeDirection) {
    // Primary button only: a right-click on the border belongs to the window menu, not to a
    // resize the user cannot then cancel.
    if (event.button !== 0) return

    // Suppress the drag-to-select that would otherwise start under the compositor's grab.
    event.preventDefault()

    /*
     * Hand the gesture to the compositor and forget about it. Tracking pointermove and
     * calling `setSize` is the obvious alternative and it is wrong on Wayland: the client
     * does not own its surface geometry, so every frame arrives a configure late, which
     * reads as lag, and the compositor's own min/max and tiling constraints end up fighting
     * the numbers we send. Note that no pointerup follows — the grab leaves the webview —
     * which is exactly why nothing here holds per-gesture state.
     */
    void getCurrentWindow().startResizeDragging(direction)
  }

  // AppKit provides native resize borders. On other platforms a maximized window's
  // borders belong to the compositor until it has been restored.
  const platformResizes = !drawsOwnResizeGrips(currentUserAgent())
  const grips = isMaximized || platformResizes ? [] : [...EDGES, ...CORNERS]

  return (
    <div className={cls('frame')}>
      {children}
      {grips.map((grip) => (
        /*
         * Not a <button>, despite the rule for the rest of this chrome. A grip is a pointer
         * gesture handed straight to the compositor; there is no keyboard equivalent to
         * fire, so making it focusable would add eight invisible tab stops that do nothing
         * when activated. It carries a title for pointer users and is hidden from the
         * accessibility tree instead.
         */
        <div
          key={grip.direction}
          className={`${cls('grip')} ${cls(grip.variant)}`}
          title={grip.title}
          aria-hidden="true"
          onPointerDown={(event) => beginResize(event, grip.direction)}
        />
      ))}
    </div>
  )
}
