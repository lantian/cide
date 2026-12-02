/**
 * The wording and the decision behind the close confirmation.
 *
 * Split out of `CloseConfirm.tsx` because this half is where the mistakes are, and this half
 * can be tested. `ui/scripts/check-close-confirm.mjs` compiles this file on its own and
 * asserts the two rules that matter:
 *
 *  1. The dialog appears **only** when something is genuinely at risk. A confirmation the
 *     user sees on every close is one they learn to dismiss unread, and a guard that is
 *     dismissed unread has stopped being a guard. `atRisk` is the whole of that decision.
 *  2. It **names** what would be lost. "3 items" tells a user nothing they can act on;
 *     `main.rs`, `Cargo.toml`, `notes.md` tells them whether to stop.
 *
 * **`…Model` and not `closeConfirm.ts`, which is what this file was called.** A module whose
 * name differs from a component's only in case is one path on a case-insensitive filesystem, so
 * on macOS `import '@/chrome/CloseConfirm'` resolved *here* — TypeScript tries `.ts` before
 * `.tsx` — and reported the component missing from its own file. `ui/scripts/check-casing.mjs`
 * is the gate that now catches that from Linux; `branchModel.ts` and `menuModel.ts` are the
 * naming it follows.
 *
 * DOM-free and import-free, so the check script can compile it with nothing but `tsc` — the
 * same shape as `overlays/score.ts` and `store/statusFormat.ts`. The types below are
 * structural subsets of the generated `UnsavedTab` and `SessionSummary`, declared here
 * rather than imported for that reason; TypeScript checks the real ones against them at
 * every call site in `CloseConfirm.tsx`.
 */

/** The subset of the generated `UnsavedTab` this module needs. */
export interface UnsavedLike {
  /** Absolute path of the file. */
  path: string | null
  /** The basename, as the tab strip draws it. */
  title: string
  projectName: string
}

/**
 * The subset of the generated `SessionSummary` this module needs.
 *
 * `SessionState` is tagged `state`, not `kind` — the one enum in the wire format that is —
 * so `session.state.state` is correct and not a typo.
 */
export interface SessionLike {
  paneTitle: string
  projectName: string
  state: { state: string }
}

/**
 * What the user asked to close. Only the wording depends on it.
 *
 * `tabs` is the **bulk** close — *Close others*, *Close to the left*, *Close to the right* — and
 * it is a separate scope from `tab` for one reason: the sentence has to be true. Those three
 * gestures used to fire one `closeTab` per tab and get one refusal per dirty tab, which the
 * queue in `closeConfirmStore` then showed one after another — a dialog saying "Closing **this
 * tab** discards these edits" three times, each naming a different file, for a gesture the user
 * made once. Now they ask once in total, and the plural is what makes the heading and the body
 * agree with the list underneath them.
 */
export type CloseScope = 'pane' | 'tab' | 'tabs' | 'project' | 'window' | 'app'

/** Everything a close would cost, in the shape `app.quitRequested` answers. */
export interface CloseRisk {
  unsaved: UnsavedLike[]
  sessions: SessionLike[]
}

/**
 * Whether to put a dialog in front of this close.
 *
 * The negative case is the important one: with nothing unsaved and nothing mid-turn the
 * close must go straight through. Rust agrees independently — `close_tab` refuses only a
 * dirty tab — so a bug here that fired the dialog too often would be annoying, and a bug
 * that fired it too rarely would still be caught by the refusal. That asymmetry is the
 * design.
 */
export function atRisk(risk: CloseRisk): boolean {
  return risk.unsaved.length > 0 || risk.sessions.length > 0
}

/** The heading. Names the single file when there is exactly one, because that is clearest. */
export function confirmTitle(scope: CloseScope, risk: CloseRisk): string {
  // A pane close discards one editor's buffer, so it names the file for the same reason a
  // single-file tab close does: "1 file with unsaved changes" tells the user nothing they
  // can act on when they are looking straight at it.
  //
  // `tabs` is here too, and it is the case that most needs it: closing eight tabs of which one
  // is dirty is answered by a heading naming *that file*, which is the whole question the user
  // has. "1 file with unsaved changes" would make them open the list to find out which.
  if (risk.unsaved.length === 1 && (scope === 'tab' || scope === 'tabs' || scope === 'pane')) {
    return `${risk.unsaved[0]!.title} has unsaved changes`
  }
  if (risk.unsaved.length > 0) {
    return `${count(risk.unsaved.length, 'file')} with unsaved changes`
  }
  return `${count(risk.sessions.length, 'Harness session')} still working`
}

/**
 * The sentence under the heading.
 *
 * States the consequence in the two different registers the two risks deserve: unsaved
 * edits are *gone*, an interrupted turn *resumes*. Flattening both into "are you sure" is
 * what makes a dialog worth ignoring.
 */
export function confirmBody(scope: CloseScope, risk: CloseRisk): string {
  const what = subject(scope)
  if (risk.unsaved.length > 0 && risk.sessions.length > 0) {
    return `Closing ${what} discards these edits — they exist nowhere else. The listed sessions lose their current turn; their conversations resume next time.`
  }
  if (risk.unsaved.length > 0) {
    return `Closing ${what} discards these edits. They exist nowhere else.`
  }
  return `Closing ${what} ends the current turn. The conversations themselves are kept and resume next time.`
}

/** The destructive button. Says what it destroys, never just "OK". */
export function confirmLabel(risk: CloseRisk): string {
  return risk.unsaved.length > 0 ? 'Discard changes and close' : 'Close anyway'
}

/**
 * One row per unsaved file: the name the tab strip shows, and the directory holding it.
 *
 * The directory is not decoration. Two tabs called `mod.rs` are the normal case in a Rust
 * tree, and a dialog that lists `mod.rs` twice has told the user nothing.
 */
export function unsavedRow(tab: UnsavedLike): { name: string; where: string } {
  return { name: tab.title, where: tab.path === null ? tab.projectName : dirname(tab.path) }
}

/** One row per interrupted session: the pane's title, and what it is doing. */
export function sessionRow(session: SessionLike): { name: string; where: string } {
  return { name: session.paneTitle, where: stateLabel(session.state.state) }
}

/**
 * `busy` / `awaitingPermission` as the status bar words them.
 *
 * An unknown tag falls back to the raw string rather than to "unknown": a state added to
 * `SessionState` in Rust and not here should still show *something* true.
 */
export function stateLabel(state: string): string {
  if (state === 'busy') return 'working'
  if (state === 'awaitingPermission') return 'waiting for permission'
  // Distinct from `idle`, and the distinction is the point: this session has DONE something and
  // is holding the result for the user. `idle` is a session that has not been asked anything.
  if (state === 'awaitingInput') return 'finished, waiting for you'
  if (state === 'idle') return 'idle'
  // Frozen with `SIGSTOP` by the user's own Pause. It counts as live — `SessionState::is_live`
  // returns true for it, because a paused session has an unfinished turn by definition or it
  // would not have been worth pausing — so it reaches this dialog, and the word has to say that
  // quitting now discards work that is merely stopped rather than gone. "paused" alone would
  // read as harmless.
  if (state === 'paused') return 'paused mid-turn'
  return state
}

/** The directory part of an absolute POSIX path; `/` for a file at the root. */
export function dirname(path: string): string {
  const cut = path.lastIndexOf('/')
  if (cut < 0) return ''
  return cut === 0 ? '/' : path.slice(0, cut)
}

/** `1 file` / `3 files`. Written out because "1 files" in a dialog is unforgivable. */
export function count(n: number, noun: string): string {
  return n === 1 ? `1 ${noun}` : `${n} ${noun}s`
}

// --- how several refusals share one dialog ---------------------------------------------
//
// Generic over the payload so they stay import-free and the check script can compile this
// file alone; `closeConfirmStore.ts` instantiates both at `PendingClose`.

/**
 * Park a refusal: it becomes the dialog if none is up, and joins the tail if one is.
 *
 * The rule it replaces was "a second request replaces the first", which was right while every
 * close was one tab — two requests could only be the same gesture asked twice. The tab and
 * project context menus broke that: **Close others** issued one close per tab, they ran
 * concurrently, and two could be refused for unsaved changes in the same tick. Replacing meant
 * the user answered about one file and the other tab quietly stayed open with nothing said — a
 * gesture that half-works, which is the failure this whole surface exists to remove.
 *
 * **That gesture no longer works that way.** The three bulk items ask once, through the [`tabs`
 * scope](CloseScope) and the store's `closeTabs`, so the queue is not what makes *them* correct
 * any more. It stays because concurrent refusals are still reachable by other routes — a quit
 * racing a tab close, two shell windows over one project, a file that turns dirty mid-batch —
 * and because the alternative is silence, which is strictly worse than a second dialog.
 *
 * Still only ever one dialog on screen. Stacking them was the other option and lost: two modals
 * over each other is how a user loses track of which Discard belongs to which file.
 */
export function parkClose<T>(
  pending: T | null,
  queued: readonly T[],
  next: T,
): { pending: T | null; queued: T[] } {
  return pending === null
    ? { pending: next, queued: [...queued] }
    : { pending, queued: [...queued, next] }
}

/** Promote the next refusal once the current one has been answered. */
export function advanceClose<T>(queued: readonly T[]): { pending: T | null; queued: T[] } {
  return { pending: queued[0] ?? null, queued: queued.slice(1) }
}

/** What the sentence is about: the thing being closed. */
function subject(scope: CloseScope): string {
  switch (scope) {
    case 'pane':
      return 'this pane'
    case 'tab':
      return 'this tab'
    case 'tabs':
      return 'these tabs'
    case 'project':
      return 'this project'
    case 'window':
      return 'this window'
    case 'app':
      return 'cide'
  }
}
