import { clearToolSelection } from '@/toolwindow/selection'
import { dropCoordinateScale } from '@/files/dropPosition'
/**
 * The single seam between the frontend and the Rust core.
 *
 * This is the ONLY file permitted to import from `@tauri-apps/api`. Everything else goes
 * through the namespaced objects below, which is what keeps the command surface greppable
 * and lets `cargo xtask contract-check` reason about it. An eslint `no-restricted-imports`
 * rule enforces this once linting lands.
 *
 * Rust handlers are snake_case (`session_attach`) because Tauri derives the command name
 * from the function name; the dotted names here are the vocabulary the rest of the app
 * uses.
 */
import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core'
import { listen as tauriListen, type Event as TauriEvent } from '@tauri-apps/api/event'
import { guardUnlisten } from './unlisten'
import type {
  Axis,
  Bootstrap,
  Capabilities,
  ColorScheme,
  ConsoleHarness,
  CompletionAnswer,
  CompletionResolveAnswer,
  DefinitionAnswer,
  DocsAnswer,
  DocsSubject,
  DiagnosticSourceId,
  DiagnosticsSnapshot,
  DiffAnswer,
  Direction,
  FileOutline,
  FormatAnswer,
  FormatRange,
  FsChange,
  FsStatus,
  FsIndexDiagnostics,
  GraphicsStatus,
  HarnessSession,
  HeadlessRequest,
  HeadlessResult,
  KeymapEdit,
  KeymapEditResult,
  KeymapReport,
  LogLineDetail,
  ResolvedBinding,
  DirSummary,
  BufferBackup,
  BufferBackupWrite,
  FileBytesHead,
  FileBytesWrite,
  FileDoc,
  FileProperties,
  FilePropertiesGit,
  ImageDoc,
  FileStamp,
  PaneId,
  PaneRestore,
  PickerFrame,
  PickerItem,
  ProbeAnswer,
  SymbolFrame,
  SymbolIndexStatus,
  ProjectId,
  QuitDecision,
  ReopenedFile,
  SearchFrame,
  SearchQuery,
  SessionExit,
  SessionState,
  Settings as SettingsDto,
  SettingsPatch,
  SettingsSection,
  Side,
  SplitId,
  SplitIntent,
  SplitOutcome,
  TabId,
  TreeMatches,
  TreeRow,
  TreeRowKind,
  UnsavedTab,
  UsagesAnswer,
  ViewPosition,
  WindowMode,
  Workspace,
} from './generated'

import type {
  BranchInfo,
  ChangesTree,
  CommitOutcome,
  CommitRequest,
  DiffSide,
  FileDiff,
  LineRef,
  PathSelection,
  PushOutcome,
  PushPreview,
  PairingProgress,
  PairingInvite,
  PushRequest,
  RemoteDevice,
  RemoteStatus,
  RepoId,
  RepoInfo,
  ShelfEntry,
  StashEntry,
  TreeStatusMap,
  WorktreeInfo,
} from './generated'

export type * from './generated'

/**
 * `listen`, with an unsubscribe that survives the registration race.
 *
 * Every subscription below goes through this rather than through `@tauri-apps/api/event`
 * directly, and the shadowing name is the point: a call site cannot opt out by forgetting
 * that there is something to opt into. `ipc/unlisten.ts` has the whole account — the short
 * version is that Tauri answers `listen()` over the `ipc://` fetch while it registers the
 * listener over a *queued eval*, so the id can arrive before the entry it names exists, and
 * unsubscribing in that window throws a `TypeError` that `chrome/Failures.tsx` then puts on
 * screen as a red toast about `handlerId`.
 *
 * The handle handed back is idempotent and never rejects, which is what a `return () =>
 * unlisten?.()` in an effect cleanup has always assumed.
 */
function listen<T>(
  event: string,
  handler: (event: TauriEvent<T>) => void,
): Promise<() => void> {
  return tauriListen<T>(event, handler).then((fn) => guardUnlisten(fn))
}

export type SessionId = string

export interface IpcHealth {
  customProtocol: boolean
  mibPerSec: number
  webkitVersion: string
}

export interface Geometry {
  cols: number
  rows: number
  cellWidth: number
  cellHeight: number
}

export const app = {
  /** Report first paint. Also logs the window's real geometry on the Rust side. */
  ready: () => invoke<void>('app_ready'),

  /**
   * Everything this window needs to paint, in one round trip.
   *
   * One call rather than four: asking separately for the role, the workspace, the keymap
   * and the command list would render three intermediate states on the way, which on a
   * degraded IPC path is visible as flicker.
   */
  getBootstrap: () => invoke<Bootstrap>('app_get_bootstrap'),

  /**
   * The current workspace revision — one lock, one number.
   *
   * For `synced()` in the workspace store: a mutation whose command answers with no `rev`
   * of its own still needs a target revision to wait for, and this is that target at the
   * cost of a `u64` rather than a whole `Bootstrap`.
   */
  workspaceRev: () => invoke<number>('workspace_rev'),

  /**
   * What each pane should become when its project appears: resume its conversation, or
   * start clean.
   *
   * Advice, not instruction — spawning stays with the frontend because only it knows a
   * pane's size. Only entries marked `eager` spawn without being asked; the rest wait behind
   * a resume affordance, so reopening a six-pane project does not start six agents at once.
   *
   * Asked per project rather than once per window: a project reopened during the run comes
   * back out of `closed.json` with conversations to resume, and a plan read at boot has no
   * entry for it. Omit `project` for the whole workspace.
   */
  restorePlan: (project?: ProjectId) =>
    invoke<PaneRestore[]>('app_restore_plan', { project: project ?? null }),

  /**
   * Resize until the webview viewport is exactly `width` x `height`.
   *
   * The window's size and its viewport differ by the compositor's invisible border, so the
   * current viewport is reported and Rust corrects by the difference.
   */
  setViewport: (width: number, height: number) =>
    invoke<void>('window_set_viewport', {
      width,
      height,
      currentWidth: window.innerWidth,
      currentHeight: window.innerHeight,
    }),

  /**
   * What closing would cost: unsaved file tabs, and Claude turns it would interrupt.
   *
   * Ask before closing anything wider than a tab — a project, a window, the app — and show
   * `CloseConfirm` only when the answer is not `clear`. `project` narrows it to one project;
   * omit it for the whole application.
   *
   * The unsaved half is always reported. The session half is governed by the
   * `confirmCloseWithLiveSession` setting, because a lost turn is recoverable
   * (`claude --resume`) and a lost buffer is not.
   */
  quitRequested: (projectId?: ProjectId) =>
    invoke<QuitDecision>('app_quit_requested', { project: projectId ?? null }),

  /**
   * Open an `http(s)` link in the user's default browser — never in this webview.
   *
   * Rust refuses every other scheme and rejects with the sentence to show. The one door for
   * terminal links, OSC 8 hyperlinks and markdown/OpenSpec links alike; see `ui/src/chrome/webLinks.ts`.
   */
  openUrl: (url: string) => invoke<void>('app_open_url', { url }),
}

export const project = {
  /** Open a project over one or more roots. Returns the new project's id. */
  open: (paths: string[], name?: string) =>
    invoke<ProjectId>('project_open', { paths, name: name ?? null }),
  /**
   * Close a project, its tabs and its windows.
   *
   * Rejected with `unsavedChanges` when any of its file tabs is dirty, unless `force` —
   * see `unsavedChanges()` below for reading the refusal.
   */
  close: (id: ProjectId, force = false) =>
    invoke<{ rev: number }>('project_close', { project: id, force }),
  /** Bring a project to the front. What the header's project tabs do. */
  activate: (id: ProjectId) => invoke<{ rev: number }>('project_activate', { project: id }),
  reorder: (from: number, to: number) => invoke<{ rev: number }>('project_reorder', { from, to }),
}

export const tab = {
  /** Open a closable full-screen Claude tab. Splitting it creates new sessions. */
  newClaude: (projectId: ProjectId, title?: string) =>
    invoke<TabId>('tab_new_claude', { project: projectId, title: title ?? null }),

  /**
   * A closable tab whose one pane shows an existing run — `mirror` or `continue` only. (M85)
   * Answers a `SplitOutcome` for `addRow`'s reason: the caller records the intent as the pane's
   * spawn plan before the pane renders. Go through `useWorkspace().newRunTab`, which does.
   */
  newRun: (projectId: ProjectId, title: string, intent: SplitIntent) =>
    invoke<SplitOutcome>('tab_new_run', { project: projectId, title, intent }),
  /** Open or reveal a read-only saved conversation tab. */
  openConversation: (projectId: ProjectId, id: string, title: string) =>
    invoke<TabId>('tab_open_conversation', { project: projectId, id, title }),

  activate: (projectId: ProjectId, id: TabId) =>
    invoke<{ rev: number }>('tab_activate', { project: projectId, tab: id }),

  /**
   * Close a tab. Both refusals live in Rust, and both are enforcement rather than courtesy:
   *
   * * `tabPinned` for the project console.
   * * `unsavedChanges` for a file tab with unsaved edits, unless `force` is passed.
   *
   * `force` defaults to false so that no call site loses a buffer by omission. Pass true
   * only after the user has seen `CloseConfirm` naming the file and chosen to discard.
   */
  close: (projectId: ProjectId, id: TabId, force = false) =>
    invoke<{ rev: number }>('tab_close', { project: projectId, tab: id, force }),

  /**
   * Move a tab within its strip — what a tab drag commits on `pointerup`.
   *
   * `before` is the tab the dragged one lands **in front of**; `null` drops it at the end. A
   * boundary rather than a destination index, and **ids rather than indices**, both deliberate:
   * the drop position is computed in the webview at pointer-move time against a snapshot, and
   * between that move and the release an agent's `openDiff` or another window can insert or
   * remove a tab. An index would then move whichever tab now sits there — silently, and
   * somewhere nobody aimed. Rust resolves both ids to indices under the workspace lock.
   *
   * Refuses with `tabPinned` for the console — moving it, or dropping anything ahead of it. The
   * frontend does not let a user reach either (`chrome/tabDrag.ts` refuses the grab and clamps
   * the caret to boundary 1), but that is the courtesy; this is the enforcement.
   */
  reorder: (projectId: ProjectId, id: TabId, before: TabId | null) =>
    invoke<{ rev: number }>('tab_reorder', { project: projectId, tab: id, before }),

  /**
   * Put back the last tab this project closed. Ctrl+Shift+T.
   *
   * `null` — not a rejection — when there is nothing to reopen, or when every record on the
   * stack turned out to be stale (the file was deleted, the tab is already the active one).
   * "Nothing to reopen" is a precondition that failed, not a failure, so it reports through
   * `unmet` rather than the failure toast; see the Rust handler for the full rule.
   */
  reopenClosed: (projectId: ProjectId) =>
    invoke<TabId | null>('tab_reopen_closed', { project: projectId }),
}

/**
 * Was this rejection the write precondition refusing — "something else changed this file"?
 *
 * A **tag**, never the message. `CoreError::FileChanged` exists as its own variant precisely so
 * this question can be answered without matching on prose: the caller has to tell "the file
 * moved under you, here is the conflict bar" from "the disk is full, here is a failure toast",
 * and a reworded sentence turning one into the other is a silent regression in the direction
 * that loses work.
 *
 * Structural rather than `as`: the payload comes from another process. Same shape and same
 * argument as `unsavedChanges` below.
 */
export function fileChanged(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  return (error as { kind?: unknown }).kind === 'fileChanged'
}

/**
 * Read a rejected command as the domain's unsaved-work refusal.
 *
 * Returns the tabs that would have been lost, or `null` for every other failure. This is the
 * one place that knows the shape `CoreError` serialises to — `{ kind, detail }` — because
 * `CoreError` lives in `cide-core` and `generated.ts` carries only the `cide-ipc` DTOs, so
 * there is no generated type to narrow against. Structural, not `as`: the payload comes
 * from another process and a cast would assert rather than check.
 */
export function unsavedChanges(error: unknown): UnsavedTab[] | null {
  if (typeof error !== 'object' || error === null) return null
  const { kind, detail } = error as { kind?: unknown; detail?: unknown }
  if (kind !== 'unsavedChanges') return null
  if (typeof detail !== 'object' || detail === null) return null
  const { tabs } = detail as { tabs?: unknown }
  return Array.isArray(tabs) ? (tabs as UnsavedTab[]) : null
}

/**
 * The split tree.
 *
 * `split` creates the pane and leaves it session-less on purpose: only the frontend knows
 * how big the pane is, and a child spawned before its slot has been laid out gets the
 * fallback 80x24. So the pane appears, the terminal measures it, spawns, and calls
 * `bindSession`.
 */
export const pane = {
  /** `intent: null` asks for the tab's default — shell sideways, new session downwards. */
  split: (
    projectId: ProjectId,
    tabId: TabId,
    paneId: PaneId,
    axis: Axis,
    side: Side,
    intent: SplitIntent | null = null,
  ) =>
    invoke<SplitOutcome>('pane_split', {
      project: projectId,
      tab: tabId,
      pane: paneId,
      axis,
      side,
      intent,
    }),

  /**
   * Rejected for the console's primary pane, for a tab's last pane, and — without `force` —
   * for an editor pane holding unsaved edits. That last one is the same refusal `tab.close`
   * makes: closing the pane inside a file tab discards exactly as much as closing the tab.
   */
  close: (projectId: ProjectId, tabId: TabId, paneId: PaneId, force = false) =>
    invoke<{ rev: number }>('pane_close', {
      project: projectId,
      tab: tabId,
      pane: paneId,
      force,
    }),

  focus: (projectId: ProjectId, tabId: TabId, paneId: PaneId) =>
    invoke<{ rev: number }>('pane_focus', { project: projectId, tab: tabId, pane: paneId }),

  /** `null` clears the flag. Maximizing also focuses — the renderer hides the rest. */
  maximize: (projectId: ProjectId, tabId: TabId, paneId: PaneId | null) =>
    invoke<{ rev: number }>('pane_maximize', { project: projectId, tab: tabId, pane: paneId }),

  /**
   * Give every tile of a pane's row the same width — the row it is a tile of, and no other
   * chain: the rows above and below keep their heights exactly.
   *
   * `axis: 'row'` is the tiles beside the pane, `'col'` the rows of the tab. Only the row
   * form has a gesture today (the pane menu's *Even out this row*, and `pane.evenRow`).
   * A pane with no chain of that axis above it is a row of one and this does nothing.
   */
  distribute: (projectId: ProjectId, tabId: TabId, paneId: PaneId, axis: Axis) =>
    invoke<{ rev: number }>('pane_distribute', {
      project: projectId,
      tab: tabId,
      pane: paneId,
      axis,
    }),

  /**
   * Move a divider. `ratio` is the **pair share** — the first of the two tiles this divider
   * separates within its row, not the split node's `a`-share. The two are the same number
   * for every two-pane tab and for the shipped console, which is why this signature did not
   * move. Returns the value actually stored, which may be clamped to [0.1, 0.9].
   */
  setRatio: (projectId: ProjectId, tabId: TabId, split: SplitId, ratio: number) =>
    invoke<number>('pane_set_ratio', { project: projectId, tab: tabId, split, ratio }),

  /** Where focus would go. Read-only; follow with `focus`. */
  navigate: (projectId: ProjectId, tabId: TabId, paneId: PaneId, direction: Direction) =>
    invoke<PaneId | null>('pane_navigate', {
      project: projectId,
      tab: tabId,
      pane: paneId,
      direction,
    }),

  /**
   * Move a pane already in this tab to a new home in it, beside `target`.
   *
   * `axis`/`side` mean what they mean for `split`. Distinct from `swap`, which only exchanges
   * two panes' positions: this one re-parents the pane and collapses the row it left.
   */
  move: (
    projectId: ProjectId,
    tabId: TabId,
    paneId: PaneId,
    target: PaneId,
    axis: Axis,
    side: Side,
  ) =>
    invoke<{ rev: number }>('pane_move', {
      project: projectId,
      tab: tabId,
      pane: paneId,
      target,
      axis,
      side,
    }),

  swap: (projectId: ProjectId, tabId: TabId, a: PaneId, b: PaneId) =>
    invoke<{ rev: number }>('pane_swap', { project: projectId, tab: tabId, a, b }),

  /** Record which session a pane is showing, once it has been spawned at the right size. */
  bindSession: (projectId: ProjectId, tabId: TabId, paneId: PaneId, session: SessionId, harnessChoice?: ConsoleHarness) =>
    invoke<{ rev: number }>('pane_bind_session', {
      project: projectId,
      tab: tabId,
      pane: paneId,
      session,
      harnessChoice: harnessChoice ?? null,
    }),

  /**
   * A new full-width row holding one pane.
   *
   * `after: null` appends at the bottom; otherwise the row lands on `side` of the row that
   * currently holds `after`. `intent: null` asks for the tab's default — the same one
   * splitting downwards has always used, a new Claude session in the console.
   */
  addRow: (
    projectId: ProjectId,
    tabId: TabId,
    after: PaneId | null = null,
    side: Side = 'after',
    intent: SplitIntent | null = null,
  ) =>
    invoke<SplitOutcome>('pane_add_row', {
      project: projectId,
      tab: tabId,
      after,
      side,
      intent,
    }),
}

/**
 * Windows: detach, re-dock, and the stacked-vs-per-project mode.
 *
 * All three are the same underlying operation — rearranging which panes are shown where —
 * and none of them touches a session. That is the point of the registry owning sessions
 * rather than the tree owning them.
 */
// Named `windows`, not `window`: the singular would shadow the global inside this module,
// and `setViewport` above genuinely needs `window.innerWidth`.
export const windows = {
  toggleZoom: (anchor: [number, number] | null) => invoke<boolean>('window_toggle_zoom', { anchor }),
  isZoomed: () => invoke<boolean>('window_is_zoomed'),

  /**
   * `rect` is the pane's current pixel size, so the new window opens at the size the pane
   * already had rather than a fixed default — a wide terminal that reopens narrow reflows
   * its whole transcript on arrival.
   */
  detachPane: (
    projectId: ProjectId,
    tabId: TabId,
    paneId: PaneId,
    rect?: { width: number; height: number },
  ) =>
    invoke<string>('window_detach_pane', {
      project: projectId,
      tab: tabId,
      pane: paneId,
      rect: rect ?? null,
    }),

  /** Puts the pane back in its home tab and closes the window it was in. */
  redockPane: (label: string) => invoke<{ rev: number }>('window_redock_pane', { label }),

  /**
   * Tear a whole tab out into a window of its own — the road a *file* takes, because an
   * editor's buffer is registered per tab and a lone editor pane cannot leave its tab.
   * `rect` follows `detachPane`'s reasoning: the tab reopens at the size it already was.
   */
  detachTab: (
    projectId: ProjectId,
    tabId: TabId,
    rect?: { width: number; height: number },
  ) =>
    invoke<string>('window_detach_tab', {
      project: projectId,
      tab: tabId,
      rect: rect ?? null,
    }),

  /** Puts the tab back in its shell's strip and closes the window it was in. */
  redockTab: (label: string) => invoke<{ rev: number }>('window_redock_tab', { label }),

  setMode: (mode: WindowMode) => invoke<{ rev: number }>('window_set_mode', { mode }),

  /**
   * Close a window, which means whatever the window is showing.
   *
   * In per-project mode the window *is* the project, so this can discard unsaved edits and
   * is rejected with `unsavedChanges` without `force`. Re-docking a detached pane loses
   * nothing and never consults it.
   */
  close: (label: string, force = false) =>
    invoke<{ rev: number }>('window_close', { label, force }),
}

/**
 * Claude Code's IDE integration.
 *
 * `openDiff` blocks the agent's turn, so a tab opened by `diffContent` is one the model is
 * sitting still waiting on. Every route out of that tab has to end in `answer` or in the
 * Rust-side cancellation the close paths perform — an unanswered diff is a conversation
 * that never resumes, with nothing on screen to say why.
 */
export const claude = {
  /**
   * The two documents for a pending diff.
   *
   * Fetched rather than carried on the tab: `DiffSpec` is persisted to `workspace.json`, and
   * proposed file contents have no business in a saved layout.
   */
  diffContent: (projectId: ProjectId, requestId: string) =>
    invoke<{ original: string; proposed: string }>('claude_diff_content', {
      project: projectId,
      requestId,
    }),

  /*
   * `selectionChanged` used to live here, wrapping a `claude_selection_changed` command that
   * `EditorPane` called on an 80 ms debounce from every caret move in every open file. Rust
   * broadcast it to every `claude` in the project, and the CLI shows a received selection as
   * `⧉ Selected N lines from <file>` in its prompt and sends the text with the next message —
   * so glancing at a file typed it into every conversation at once, with nothing in the editor
   * to say so. Removed with the command. The deliberate gesture is `claudeSend.lines` at the
   * bottom of this file: a context-menu row naming one session, which now carries the
   * selection *and* the mention to that pane and to no other.
   */

  /*
   * `mentionFile` used to live here, wrapping a `claude_mention_file` command that no longer
   * exists. Both were dead: this wrapper ended in `.catch(() => {})` and had **no call site**,
   * because Ctrl+P's ⌥⏎ deliberately went to `claudeSend.lines` at the bottom of this file
   * instead — a call that swallows its own failure is indistinguishable from a control wired
   * to nothing, which is what the whole `ClaudeSendError` type exists to fix. Removed with the
   * Rust command rather than left as a quieter second route into the same server.
   */

  /** Answer a diff. `acceptedEdited` carries the buffer the user actually has on screen. */
  answer: (projectId: ProjectId, requestId: string, outcome: DiffAnswer) =>
    invoke<void>('claude_diff_result', { project: projectId, requestId, outcome }),
}

/**
 * The file tree, the watcher and file operations. (M8)
 *
 * The tree is a **windowed row list**, not a tree: `count()` sizes the scroller and
 * `rows(offset, len)` fills the viewport. Expansion state lives in Rust, because it is what
 * decides the flattening — a frontend that owned it would have to send it back on every
 * window request.
 *
 * `index` is deliberately not part of `project.open`. A large repository takes seconds to
 * walk, and a project that appears instantly with a tree that fills in beats one that hangs
 * before it appears. Call it after opening, and `close` when the project closes.
 */
export const fs = {
  /** Walk the project's roots and start watching. Safe to call twice; the second is a no-op. */
  index: (projectId: ProjectId) => invoke<FsStatus>('fs_index', { project: projectId }),

  /** Drop the index and stop watching. Call on project close. */
  close: (projectId: ProjectId) => invoke<boolean>('fs_close', { project: projectId }),

  /**
   * `worktree` scopes this — and every tree call below that takes one — to an agent checkout
   * under `.cide/worktrees/`, as `git.worktrees` reported it in `repo.root`: the Explorer's
   * selector (M207). `null` is the project's own tree, which is every caller that predates it.
   * Rust refuses a path that is not one of this project's checkouts.
   */
  status: (projectId: ProjectId, worktree: string | null = null) =>
    invoke<FsStatus>('fs_status', { project: projectId, worktree }),
  indexDiagnostics: (projectId: ProjectId) => invoke<FsIndexDiagnostics>('fs_index_diagnostics', { project: projectId }),
  browsePage: (project: ProjectId, path: string, direction: number, worktree: string | null = null) =>
    invoke<number>('fs_browse_page', { project, path, direction, worktree }),
  restartIndex: (projectId: ProjectId, generation: number) => invoke<FsStatus>('fs_restart_index', { project: projectId, generation }),

  /** Total visible rows — the virtual scroller's range. */
  treeCount: (projectId: ProjectId, worktree: string | null = null) =>
    invoke<number>('fs_tree_count', { project: projectId, worktree }),

  /** The rows in `[offset, offset + len)`. Clamped in Rust; past the end is `[]`, not an error. */
  treeRows: (projectId: ProjectId, offset: number, len: number, worktree: string | null = null) =>
    invoke<TreeRow[]>('fs_tree_rows', { project: projectId, offset, len, worktree }),

  /**
   * Which visible rows a speed-search query matches, and where in each row's name.
   *
   * One round trip per keystroke, like `picker.query`, and for the same reason: these rows are
   * not in the webview. The explorer holds 200-row chunks of a flattening Rust owns, so
   * matching here would silently miss everything outside the cache — and *which* matches exist
   * would depend on where the user last scrolled.
   *
   * The frame echoes the query and carries the row count it was computed against; see
   * `sidebar/useSpeedSearch.ts` for what is done with both.
   */
  treeMatch: (projectId: ProjectId, query: string, worktree: string | null = null) =>
    invoke<TreeMatches>('fs_tree_match', { project: projectId, query, worktree }),

  /** Returns the new row count, so the scroller can resize without a second call. */
  expand: (projectId: ProjectId, path: string, worktree: string | null = null) =>
    invoke<number>('fs_expand', { project: projectId, path, worktree }),

  collapse: (projectId: ProjectId, path: string, worktree: string | null = null) =>
    invoke<number>('fs_collapse', { project: projectId, path, worktree }),

  /** *Expand all*: every walked directory the watcher would watch, so never `target/`. (M96) */
  expandAll: (projectId: ProjectId, worktree: string | null = null) =>
    invoke<number>('fs_expand_all', { project: projectId, worktree }),

  /** *Collapse all*: every directory and group, the roots excepted. (M96) */
  collapseAll: (projectId: ProjectId, worktree: string | null = null) =>
    invoke<number>('fs_collapse_all', { project: projectId, worktree }),

  /**
   * Re-scan everything under one folder against the disk. The tree's *Refresh* menu item,
   * and the manual answer to the corner the watcher deliberately leaves dark: an ignored
   * directory is never watched, so external churn under `target/` is invisible until
   * somebody asks. Returns the new row count, on `expand`'s argument.
   */
  refresh: (projectId: ProjectId, path: string, worktree: string | null = null) =>
    invoke<number>('fs_refresh', { project: projectId, path, worktree }),

  /**
   * Expand everything above a path and return the row it now sits on.
   *
   * `null` when the path has no row — gitignored, or deleted. Scroll to the number; show
   * nothing on `null` rather than guessing a position.
   */
  reveal: (projectId: ProjectId, path: string, worktree: string | null = null) =>
    invoke<number | null>('fs_reveal', { project: projectId, path, worktree }),

  /**
   * What the index holds at each path: `'file'`, `'dir'`, or `null` for nothing.
   *
   * The oracle behind terminal file links, and a batch because it is asked from a mouse hover:
   * one call answers every candidate on the line the pointer just entered. It touches no disk —
   * the answer is a hash lookup against the walked tree — so a hover costs one round trip and
   * no `stat`s.
   *
   * `null` means "not in the index", which is a stronger statement than "not on disk": the
   * index is gitignore-filtered and does not descend through symlinked directories. Terminal
   * links use `statPaths` for misses, including ignored worktree screenshots. Rejects while
   * the project has no index yet; terminal links can still fall back to disk.
   */
  pathsExist: (projectId: ProjectId, paths: string[]) =>
    invoke<Array<TreeRowKind | null>>('fs_paths_exist', { project: projectId, paths }),

  /**
   * The same question, answered from **disk** instead of from the index.
   *
   * Used for index misses and absolute outside-project paths. One `stat` per path, clamped
   * to the same 128. Index hits avoid disk work on hover; activation refreshes disk answers.
   *
   * Not project-scoped, because the answer is not: it stats what it is given. A FIFO, a socket
   * and a device node all answer `null` rather than `'file'`, so the shape that would park a
   * blocking-pool worker in `read_to_end` for ever never gets an underline in the first place.
   */
  statPaths: (paths: string[]) => invoke<Array<TreeRowKind | null>>('fs_stat_paths', { paths }),

  readFile: (projectId: ProjectId, path: string) =>
    invoke<string>('fs_read_file', { project: projectId, path }),

  /** Atomic: written to a temporary file in the same directory and renamed over. */
  writeFile: (projectId: ProjectId, path: string, contents: string) =>
    invoke<void>('fs_write_file', { project: projectId, path, contents }),

  create: (projectId: ProjectId, path: string, directory = false) =>
    invoke<void>('fs_create', { project: projectId, path, directory }),

  rename: (projectId: ProjectId, from: string, to: string) =>
    invoke<void>('fs_rename', { project: projectId, from, to }),

  /** Moves to the desktop trash — never `unlink`. Returns where each path landed. */
  delete: (projectId: ProjectId, paths: string[]) =>
    invoke<string[]>('fs_delete', { project: projectId, paths }),

  /**
   * Create a scratch file of this type and answer where it landed.
   *
   * `ext` is a bare extension without the dot — `'rs'`, `'json'` — taken from `SCRATCH_TYPES`
   * in `editor/languages.ts`, which is the same table that decides which grammar the resulting
   * buffer loads. Rust validates the *shape* and not the membership, deliberately: shipping the
   * offered list across the wire would make it a DTO that has to stay in step with a TypeScript
   * record, and `check:editor` pins the agreement on this side instead.
   *
   * The file is created empty and immediately, and the tree's *Scratches* group is re-listed
   * before this resolves — so the caller may open the tab and reveal the row with no wait and
   * no watcher.
   */
  scratchNew: (projectId: ProjectId, ext: string) =>
    invoke<string>('fs_scratch_new', { project: projectId, ext }),

  /**
   * Make sure this project's notes file exists, and answer its absolute path.
   *
   * The whole wire surface of *Project Notes*. The caller hands the answer straight to
   * `file.open`, so what appears is an **ordinary** file tab — save, the dirty marker, undo,
   * find-in-file and the markdown grammar all work with no special case, which is the reason
   * the feature is one command and not a new tab kind.
   *
   * Idempotent and **never truncating**: the first call creates the file and its directory, and
   * every call after that answers the same path with the contents untouched. The path is a
   * blake3 of the project's canonicalised primary root under `$XDG_STATE_HOME/cide/notes`, which
   * is why it comes from Rust rather than being assembled here — a second copy of the keying
   * rule is a second copy that can drift, and the one it would drift from decides where the
   * user's writing is.
   *
   * A multi-root project has one notes file, keyed by `roots[0]`.
   */
  notesEnsure: (projectId: ProjectId) => invoke<string>('fs_notes_ensure', { project: projectId }),

  /**
   * Every directory the file tree's disk-changing verbs may act inside.
   *
   * The project's roots **plus** the scratch drawer, which is outside all of them. Asked once
   * per attach, because the answer only moves when a project's roots do. It is what
   * `sidebar/rowPaths.ts::mutationRefusal` greys *Rename…*, *Cut* and *Move to Trash* from, and
   * the reason it comes from Rust rather than being derived here is that the drawer's path is a
   * blake3 of a canonicalised root under `$XDG_STATE_HOME` — a fact only Rust can compute, and
   * the same list `cide_fs::ops::check_within` is given.
   */
  writableRoots: (projectId: ProjectId, worktree: string | null = null) =>
    invoke<string[]>('fs_writable_roots', { project: projectId, worktree }),

  /**
   * Every path the file tree can hang a row from: the project's roots **plus** each synthetic
   * group's top-level children — the package directories under *External Libraries*, and each
   * file in the *Scratches* drawer. (M16)
   *
   * The containment question, not the writability one above, and the two lists disagree in both
   * directions: a dependency source is revealable and never writable, the scratch *drawer* is
   * writable and draws no row. What asks is `sidebar/rowPaths.ts::crumbTargets`, which decides
   * before the click whether a segment of the status bar's path trail leads anywhere — an
   * affordance that looks the same and does nothing being the defect this project keeps
   * producing.
   *
   * Asked once per attach and re-asked whenever the tree self-heals, because the answer moves
   * twice: when a project's roots move, and when *External Libraries* finishes resolving. It is
   * deliberately I/O-free on the Rust side and never triggers a resolution, so an unresolved
   * group answers with the roots alone and the library crumbs light up on the `cide://fs-status`
   * the resolver emits.
   */
  revealRoots: (projectId: ProjectId, worktree: string | null = null) =>
    invoke<string[]>('fs_reveal_roots', { project: projectId, worktree }),

  /**
   * The same speed-search rule over a list the caller supplies — the git panel's changes tree.
   *
   * The `picker.rank` shape, and the same argument: two sidebar trees that answer one query
   * differently reads as a bug even when both answers are defensible on their own. The changes
   * tree holds its rows in the webview and could match them in a loop; that loop would be a
   * second implementation of `cide_fs::speed`, agreeing with the first only until somebody
   * edited either.
   */
  matchLabels: (query: string, labels: readonly string[]) =>
    invoke<TreeMatches>('tree_match_labels', { query, labels }),
}

/**
 * The fuzzy pickers.
 *
 * `query` is a poll, not a subscription: the index is still filling while the user types, so
 * the frame carries `running` and the overlay asks again while it is true. `matched` and
 * `total` are the two numbers in the `6 of 2,418` counter, and they climb during a walk.
 */
export const picker = {
  /**
   * Query a project's file index. Usable before `fs.index` has finished.
   *
   * `libraries` widens the answer to the project's resolved dependency packages — never to a
   * dependency *cache*. See `ProjectFs::index_libraries`. Off by default and off costs nothing:
   * with it false Rust takes one frame from one matcher, exactly as it did before the parameter
   * existed.
   *
   * Passed explicitly rather than defaulted in Rust: `picker_query`'s parameter is
   * `Option<bool>` because Tauri rejects a missing key for a plain `bool`, and a default living
   * only here is one the next caller forgets. Both sides answer `false`.
   */
  query: (projectId: ProjectId, query: string, limit?: number, libraries = false) =>
    invoke<PickerFrame>('picker_query', {
      project: projectId,
      query,
      limit: limit ?? null,
      libraries,
    }),

  /**
   * Start the dependency walk behind `query`'s `libraries` scope, if one has not run.
   *
   * Returns as soon as the walk is claimed; the overlay watches it fill through `query`'s
   * `running` flag and its climbing counter, the same way it watches the project walk. Calling
   * it twice is free — the second finds the walk running or finished and starts nothing — which
   * is what lets the caller be "the toggle went on" rather than a piece of bookkeeping.
   */
  indexLibraries: (projectId: ProjectId) =>
    invoke<void>('picker_index_libraries', { project: projectId }),

  /**
   * Rank a list supplied here — the command palette.
   *
   * Same scoring as the file picker on purpose: two overlays that rank one query differently
   * reads as a bug even when both answers are defensible.
   */
  rank: (query: string, items: PickerItem[], limit?: number) =>
    invoke<PickerFrame>('picker_rank', { query, items, limit: limit ?? null }),
}

/**
 * Code structure: one file's outline, and the project-wide symbol picker. (M12)
 *
 * A namespace of its own rather than more of `picker`, because its rows are not `PickerRow`s. A
 * `PickerRow` carries one `text` that is both matched and drawn; a symbol row draws four things —
 * kind glyph, name, dimmed container, dimmed file — of which exactly one is matched. Sharing the
 * type would put the file path into the fuzzy score and make the highlight offsets meaningless.
 */
export const symbols = {
  /**
   * One file's structure.
   *
   * `text` is the **live buffer**, and passing it is not optional in spirit: the breadcrumb and
   * the member walk are positional, so an outline of on-disk content names the wrong function
   * for as long as the buffer is dirty.
   */
  outline: (projectId: ProjectId, path: string, text?: string) =>
    invoke<FileOutline>('symbols_outline', { project: projectId, path, text: text ?? null }),

  /** Build the project's symbol index. Idempotent — safe to call whenever the overlay opens. */
  index: (projectId: ProjectId) =>
    invoke<SymbolIndexStatus>('symbols_index', { project: projectId }),

  /** Rank the project's symbols. Rejects with `{kind:'notIndexed'}` until `index` has run. */
  query: (projectId: ProjectId, query: string, limit?: number) =>
    invoke<SymbolFrame>('symbol_query', { project: projectId, query, limit: limit ?? null }),
}

/**
 * Problems: the merged view over the language servers, tree-sitter and Claude. (M12)
 *
 * There is no `onChanged` here — see `events.onDiagnostics`. The event carries only a project id
 * and the frontend answers with `get`, because the snapshot depends on settings the emitter would
 * have to read and the receiver already has.
 */
export const diagnostics = {
  /**
   * The snapshot as it stands, projected through the current inspection settings.
   *
   * Never rejects. A project with no language server is `{kind:'unavailable'}` carrying a
   * sentence, because "nothing is analysing this" is an answer and a rejected promise is not.
   */
  get: (projectId: ProjectId) =>
    invoke<DiagnosticsSnapshot>('diagnostics_get', { project: projectId }),

  didOpen: (projectId: ProjectId, path: string, version: number, text: string) =>
    invoke<void>('diagnostics_did_open', { project: projectId, path, version, text }),

  /**
   * The buffer changed.
   *
   * **Debounce this.** A command per keystroke is an IPC round trip per keystroke, and the whole
   * text goes with it — the same rule `claude.selectionChanged` states for a selection drag.
   */
  didChange: (projectId: ProjectId, path: string, version: number, text: string) =>
    invoke<void>('diagnostics_did_change', { project: projectId, path, version, text }),

  didSave: (projectId: ProjectId, path: string) =>
    invoke<void>('diagnostics_did_save', { project: projectId, path }),

  didClose: (projectId: ProjectId, path: string) =>
    invoke<void>('diagnostics_did_close', { project: projectId, path }),

  /**
   * Where the thing at `line`/`column` is declared.
   *
   * Never rejects: "still indexing", "no server for this language" and "no declaration here" are
   * all *answers*, and each is a different `DefinitionAnswer` variant carrying its own sentence.
   * Collapsing them into a rejection — or into `null` — is what would make a busy analyser look
   * like an empty one.
   *
   * `line` and `column` are 1-based and `column` is UTF-16, the same units as `RevealTarget`.
   * It may block for up to five seconds server-side; the command runs on the blocking pool.
   */
  definition: (projectId: ProjectId, path: string, line: number, column: number) =>
    invoke<DefinitionAnswer>('diagnostics_definition', { project: projectId, path, line, column }),

  /**
   * Which action a Ctrl+click at this position would take: jump, or list usages.
   *
   * The discriminator behind the Ctrl gesture, and the *only* thing the Ctrl-hover underline has
   * to ask. It runs `textDocument/definition` and compares the answer against the position it was
   * asked about — so on a reference it costs exactly what Go to definition already cost, and on a
   * declaration it says so **without** searching for any references. A hover that could start a
   * whole-workspace search would be a hover that can wedge the language server.
   *
   * `timeoutMs` is clamped server-side to `[100 ms, 5 s]`. The hover passes 600 and means it: an
   * underline that arrives five seconds after the pointer stopped has been wrong for four of them.
   * Absent, it waits as long as Go to definition does.
   *
   * Never rejects, for the reason `definition` above states.
   */
  probe: (
    projectId: ProjectId,
    path: string,
    line: number,
    column: number,
    timeoutMs?: number,
  ) =>
    invoke<ProbeAnswer>('diagnostics_probe', {
      project: projectId,
      path,
      line,
      column,
      timeoutMs: timeoutMs ?? null,
    }),

  /**
   * Every place the symbol at this position is used.
   *
   * Waits up to **twenty** seconds, which is four times what the definition path allows and is
   * about the gesture rather than the plumbing: a references search on a widely-used trait method
   * against a cold rust-analyzer legitimately takes tens of seconds, and the user has a popup in
   * front of them saying so. Cancel it with [`usagesCancel`] rather than letting it run.
   *
   * `Found { rows: [] }` and `notFound` are different answers and the caller must keep them apart:
   * the first is "used nowhere", the second is "there is no symbol here".
   */
  usages: (projectId: ProjectId, path: string, line: number, column: number) =>
    invoke<UsagesAnswer>('diagnostics_usages', { project: projectId, path, line, column }),

  /**
   * Withdraw the outstanding Find usages for this project.
   *
   * Genuinely cancels: it releases the blocked thread *and* sends `$/cancelRequest`, so the server
   * stops searching. Without the second half, "Escape cancelled it" and "Escape stopped showing
   * it" would be indistinguishable on screen and only the second would be true.
   *
   * A no-op when nothing is outstanding, which is most calls — the popup cancels on unmount
   * without checking whether the answer already landed.
   */
  usagesCancel: (projectId: ProjectId) =>
    invoke<void>('diagnostics_usages_cancel', { project: projectId }),

  /**
   * The completion list at a position. (M25)
   *
   * Waits **two** seconds server-side, the shortest deadline of any of these, and the reason is
   * the gesture: this popup opens by itself while the user is still typing, so a list computed
   * for a prefix from two seconds ago is not late — it is wrong, and drawing it would move the
   * selection under somebody mid-keystroke.
   *
   * `before` is the character immediately left of the caret, or `null` at the start of a line.
   * Rust compares it against what the server declared as a trigger character and shapes the LSP
   * `context` accordingly; the trigger list never crosses this seam.
   *
   * **Sync the document first.** The server's copy is up to 300 ms behind the buffer
   * (`editor/docSync.ts`), and completing against text that does not contain the caret is
   * meaningless. `editor/completion.ts` awaits `syncNow` before calling this and is the only
   * caller.
   *
   * Never rejects. An `unavailable` answer is usually shown to nobody at all — see
   * `CompletionAnswer`.
   */
  completion: (
    projectId: ProjectId,
    path: string,
    line: number,
    column: number,
    before: string | null,
  ) =>
    invoke<CompletionAnswer>('diagnostics_completion', {
      project: projectId,
      path,
      line,
      column,
      before,
    }),

  /**
   * The deferred edits of one completion item — the `use` line, the `import` block. (M25)
   *
   * Only for a row that arrived with a non-null `resolve`, which is the minority: rust-analyzer
   * offers **no auto-import candidates at all** unless the client can fetch their edits lazily,
   * so for those rows the edit genuinely does not exist until this is called. Every other accept
   * skips it and is instant.
   *
   * `token` names the reply the row came from and `index` the row within it. An `unavailable`
   * answer is **not** "no edits": accepting a symbol without its import leaves the file not
   * compiling, so the caller must refuse the accept rather than do half of it.
   */
  completionResolve: (projectId: ProjectId, token: number, index: number) =>
    invoke<CompletionResolveAnswer>('diagnostics_completion_resolve', {
      project: projectId,
      token,
      index,
    }),

  /**
   * Withdraw the outstanding completion for this project.
   *
   * Releases the blocked thread *and* sends `$/cancelRequest`, for [`usagesCancel`]'s reason with
   * the volume argument on top: a user typing at speed supersedes a request per keystroke, and
   * without the protocol half each one leaves the server computing a list nobody will read.
   *
   * A no-op when nothing is outstanding, which is most calls.
   */
  completionCancel: (projectId: ProjectId) =>
    invoke<void>('diagnostics_completion_cancel', { project: projectId }),

  /**
   * Every place the symbol at this position is *implemented*. (M18)
   *
   * The answer to "goto in Go lands on the interface". `textDocument/definition` resolving a call
   * through an interface to the interface's method is gopls being correct; the concrete one is a
   * different protocol request, and this is it.
   *
   * Same shape, same twenty-second budget and the same [`usagesCancel`] as [`usages`], because it
   * shares the popup with it — one list on screen means one outstanding request, and the webview
   * never has to name which.
   *
   * `notFound` here means "no symbol at this position", and the caller falls back to
   * [`definition`] on it rather than saying nothing.
   */
  implementations: (projectId: ProjectId, path: string, line: number, column: number) =>
    invoke<UsagesAnswer>('diagnostics_implementations', {
      project: projectId,
      path,
      line,
      column,
    }),

  /**
   * Re-run every analyser for this project. (M18)
   *
   * The Problems panel's *Re-run analysis* button and the `problems.refresh` command. Resolves
   * with the sentence to show — a control whose whole effect happens in another process over the
   * next few seconds is otherwise indistinguishable from one that is wired to nothing.
   *
   * Cheap on purpose, and distinct from [`restart`]: this re-runs the checks (`cargo check`
   * again, gopls re-reads the files it has findings for) and takes seconds, where a restart
   * replaces the process and costs minutes of re-indexing on a large workspace.
   */
  refresh: (projectId: ProjectId) => invoke<string>('diagnostics_refresh', { project: projectId }),

  /** Restart one analyser after it gave up. The panel's only recovery gesture. */
  restart: (projectId: ProjectId, source: DiagnosticSourceId) =>
    invoke<void>('diagnostics_restart', { project: projectId, source }),

  /**
   * Stop every analyser, delete every server's on-disk cache, start them all again — the
   * palette's "Invalidate index caches". Global, not per project: the caches are per
   * server, and a survivor in another project would re-save what was just deleted.
   */
  invalidateCaches: () => invoke<void>('diagnostics_invalidate_caches', {}),

  /**
   * Reformat a buffer — Ctrl+Alt+F. (M26)
   *
   * On this object because one of its two roads is `textDocument/formatting` against the same
   * language server everything else here asks; the other spawns a filter the user configured,
   * and Rust decides which, so the webview never learns the difference.
   *
   * `text` is sent rather than read from disk, and the caller must have **awaited**
   * `flushDoc(path)` first, or the server is holding text up to 300 ms old. `range` is the
   * selection when there is one; it is honoured only by a server advertising
   * `documentRangeFormattingProvider` and ignored on the filter road.
   *
   * Never rejects for a user-facing outcome: every answer is a `FormatAnswer` arm carrying a
   * sentence, including "no formatter for this language".
   */
  format: (
    projectId: ProjectId,
    path: string,
    languageId: string,
    text: string,
    range: FormatRange | null,
  ) =>
    invoke<FormatAnswer>('format_document', {
      project: projectId,
      path,
      languageId,
      text,
      range,
    }),
}

/** The effective default console's configured binary and raw --version output. */
export interface HarnessCliVersion {
  harness: ConsoleHarness
  binary: string
  version: string | null
}

/**
 * The Settings tab's surface.
 *
 * `set` takes a patch rather than the whole struct: two windows can have Settings open, and
 * "the user did not touch this" has to be distinguishable from "the user set this to false"
 * or whichever saved last would overwrite the other's fields.
 *
 * There is no `settings.onChanged` listener. Settings live inside the workspace, so a write
 * arrives in every window through `cide://workspace-changed` like any other mutation — a
 * second event would give two windows two orderings of one change.
 *
 * Note what is *not* here: the window mode. Changing it opens and closes real OS windows, so
 * it stays `windows.setMode`; see `SettingsPatch` in the Rust DTOs.
 */
export const settings = {
  projectIndexing: (project: ProjectId) => invoke<string[] | null>('project_indexing_get', { project }),
  setProjectIndexing: (project: ProjectId, exclusions: string[] | null) => invoke<string[] | null>('project_indexing_set', { project, exclusions }),
  get: () => invoke<SettingsDto>('settings_get'),
  projectHarness: (project: ProjectId) => invoke<import('./generated').ProjectHarnessSettings>('project_harness_get', { project }),
  setProjectHarness: (project: ProjectId, edit: import('./generated').ProjectHarnessEdit) => invoke<import('./generated').ProjectHarnessSettings>('project_harness_set', { project, edit }),
  effective: (project: ProjectId) => invoke<SettingsDto>('project_harness_effective', { project }),
  harnessVersion: (project: ProjectId | null = null) => invoke<HarnessCliVersion>('harness_cli_version', { project }),
  opencodeSupport: (project: ProjectId | null = null) => invoke<CodexCliSupport>('opencode_cli_support', { project }),

  /** `Settings::default()` — what Settings' Reset puts back. (M133) */
  defaults: () => invoke<SettingsDto>('settings_defaults'),

  /** Apply a partial update and get the settings as they now stand. */
  set: (patch: SettingsPatch) => invoke<SettingsDto>('settings_set', { patch }),

  /** Open the project's Settings tab, or activate the one it already has. */
  openTab: (projectId: ProjectId, section: SettingsSection | null = null) =>
    invoke<TabId>('tab_open_settings', { project: projectId, section }),

  /** The resolved keymap, its conflicts, and anything wrong in the user's overrides file. */
  keymap: () => invoke<KeymapReport>('keymap_report'),

  /**
   * Change `keymap.json` and get the keymap as it now stands.
   *
   * A **list** of edits because one gesture on the screen is often two of them — bind this
   * chord, and take it off the command that had it — and those must be one file write, or a
   * failure between them leaves a keymap with the chord bound twice. See `KeymapEdit` for why
   * the wire carries the change rather than the file.
   *
   * Every window is told through `cide://keymap-changed`, this one included, so the answer is
   * for drawing the screen and not for installing the new bindings.
   */
  keymapEdit: (edits: readonly KeymapEdit[]) =>
    invoke<KeymapEditResult>('keymap_edit', { edits }),

  /**
   * The Linux graphics ladder: what is stored, and what this process actually got.
   *
   * The two can differ, and saying so is the point. These variables are read while the
   * webview is being created, so a change made here takes effect on the next launch and
   * never on this one.
   */
  graphics: () => invoke<GraphicsStatus>('graphics_status'),

  /**
   * Pick a `.vsix` or a theme `.json` and import every colour theme in it.
   *
   * **A list, because a `.vsix` normally carries a light/dark pair** — and the setting is keyed
   * by polarity, so importing one of a pair would leave the other theme on the builtin.
   *
   * Empty means the user cancelled, which is not an error and must not be reported as one;
   * `project.pick` answers the same gesture the same way. A file that is not a theme rejects.
   *
   * The Rust side opens the dialog, because a picker with no transient parent stacks behind the
   * window on KDE Wayland; see `cmd::project::show_picker`.
   *
   * It does **not** select what it imported. Selecting is a settings patch, and the polarity of
   * an imported theme may not be the one this window is showing — which is a sentence the screen
   * can say and a command cannot.
   */
  importScheme: () => invoke<ColorScheme[]>('scheme_import'),

  /** Forget an imported colour scheme. Removing one that is already gone is not an error. */
  removeScheme: (id: string) => invoke<void>('scheme_remove', { id }),
}

/**
 * The non-interactive console lane: one prompt in, one answer out (Claude or Codex).
 *
 * Not a session — no pane, no PTY, no hooks, and no entry in the user's `/resume` picker.
 * Used for commit-message generation, "explain this selection" and palette one-shots.
 */
export const headless = {
  run: (projectId: ProjectId, request: HeadlessRequest) =>
    invoke<HeadlessResult>('claude_headless', { project: projectId, request }),
}

export const diag = {
  /** Pull `len` bytes as raw octets — the fast custom-protocol path. */
  echoBytes: async (len: number): Promise<ArrayBuffer> => {
    const bytes = await invoke<ArrayBuffer>('diag_echo_bytes', { len })
    return bytes
  },

  /** Push `count` frames of `len` bytes down a channel, mirroring how PTY output arrives. */
  pushBytes: (len: number, count: number, onFrame: (data: ArrayBuffer) => void) => {
    const sink = new Channel<ArrayBuffer>()
    sink.onmessage = onFrame
    return invoke<void>('diag_push_bytes', { len, count, sink })
  },

  reportIpc: (health: IpcHealth) => invoke<void>('diag_report_ipc', { health }),

  /** Print a finished benchmark report to the app's stdout. */
  benchReport: (report: string) => invoke<void>('diag_bench_report', { report }),

  /** Forward a diagnostic line to the app's stderr, next to the Rust log. */
  log: (message: string) => invoke<void>('diag_log', { message }),
}

/** True when the app was started with `CIDE_BENCH=1`, i.e. run the gate and exit. */
export function benchMode(): boolean {
  return new URLSearchParams(location.search).get('bench') === '1'
}

export const session = {
  /**
   * Spawn a child.
   *
   * `project` is what puts `CLAUDE_CODE_SSE_PORT` in the child's environment. Omitting it
   * does not merely skip a nicety: without that variable a `claude` started here falls back
   * to picking among every lockfile in the shared `~/.claude/ide` directory and can bind to
   * another editor entirely.
   */
  spawn: (opts: {
    program: string
    args: string[]
    cwd: string
    geometry: Geometry
    project?: string | undefined
    /** A one-pane choice for a fresh console; absent follows the project default. */
    harness?: ConsoleHarness | undefined
    /** Continue an existing conversation. With `fork`, the parent to branch from. */
    resume?: SessionId | undefined
    /** Open Codex's session picker when a saved pane lost its thread id. */
    resumePicker?: boolean | undefined
    /**
     * Branch instead of continuing: the new session shares history up to this point and
     * then diverges, leaving the parent's transcript intact. Verified against the real CLI
     * — the id we pass is honoured and both sessions stay independently resumable.
     */
    fork?: boolean | undefined
    /**
     * Put the **real harness** back on a conversation whose run child has ended. (M42)
     *
     * Overrides `program`, `args`, `cwd` and `resume`: the harness spells the command in
     * Rust — `claude` with the id handed to `--resume`, or `opencode --session <ses_…>` —
     * and the conversation carries the directory it was filed under, which is the run's
     * worktree. The caller passes `program: ''` and whatever cwd it has; neither is read.
     * See `SplitIntent::Continue` and `Pane::continues`.
     */
    continues?: HarnessSession | undefined
    /** Stable shell panel identity, so Bash history survives a new PTY process. */
    pane?: string | undefined
  }) => invoke<SessionId>('session_spawn', opts),

  /**
   * Attach a sink to a session.
   *
   * Sinks are a list on the Rust side, so attaching a second one before detaching the
   * first is how detach-into-a-window stays gapless.
   */
  attach: (id: SessionId, geo: Geometry, onData: (data: ArrayBuffer) => void) => {
    const sink = new Channel<ArrayBuffer>()
    sink.onmessage = onData
    return invoke<ArrayBuffer>('session_attach', { session: id, sink, geometry: geo })
  },

  detach: (id: SessionId) => invoke<void>('session_detach', { session: id }),

  /**
   * Report that this window has finished processing `bytes` of output.
   *
   * Must be called from `term.write`'s completion callback and not from the channel
   * handler. The channel handler only proves the bytes *arrived*; the completion callback
   * is the point at which xterm has parsed them, which is the thing worth reporting. Acking
   * on arrival would report a rate the renderer cannot sustain and defeat the mechanism.
   *
   * Deliberately fire-and-forget: an ack that fails because the pane closed underneath it
   * is ordinary, and awaiting one on every frame would put an IPC round-trip in the render
   * path.
   */
  ack: (id: SessionId, bytes: number) => {
    void invoke<void>('session_ack', { session: id, bytes }).catch(ackFailed)
  },

  /** The byte sequence that reconstructs the current screen. Send this before live bytes. */
  scrollback: (id: SessionId) => invoke<ArrayBuffer>('session_scrollback', { session: id }),

  /**
   * Where this pane's child is **now**, or `null`.
   *
   * `null` covers every uninteresting case at once — no such session, no pid, no `/proc`, a
   * deleted directory, and a cwd outside the project's roots. The last of those is a refusal
   * and not an absence: the child chooses its own cwd and is not trusted, so one that has
   * `chdir`-ed out of the project must not become a base for resolving that same child's
   * output. See `cmd/session.rs`.
   *
   * Asked while hovering a path in a terminal, so the caller caches it briefly rather than
   * asking per line; it is a `read_link`, not a walk, but a hover is not a place for a round
   * trip per row.
   */
  cwd: (project: ProjectId, id: SessionId) =>
    invoke<string | null>('session_cwd', { project, session: id }),

  inAlternateScreen: (id: SessionId) =>
    invoke<boolean>('session_in_alternate_screen', { session: id }),

  /**
   * Send bytes to the child.
   *
   * `seq` is not bookkeeping — it is what makes a keystroke arrive **once**. Tauri's
   * `ipc-protocol.js` attaches its rejection handler as the second argument of the second
   * `.then`, so it also catches a failure of `response.json()`/`arrayBuffer()` — a rejection
   * that happens *after* the Rust command has already run. It then flips
   * `customProtocolIpcFailed` permanently and re-sends the identical message over
   * `postMessage`. At-least-once delivery for a command whose whole effect is a side effect.
   * The retry carries the same `seq`, and `session_write` drops anything it has already
   * applied, which is the only way to be sure that path cannot double a character.
   *
   * `epoch` says *which* counter the number is from, and without it the guard eats input.
   * The counter restarts at 1 whenever this module is loaded, and a load is not the same
   * event as a window being created: Vite full-reloads the page on any edit with no HMR
   * boundary, and WebKit reloads a webview it recovers. The child, and the watermark, live
   * in Rust and survive it — so the reloaded page's writes arrived under a watermark in the
   * hundreds and were every one of them dropped as replays. That is the frozen console.
   */
  write: (id: SessionId, data: string) =>
    invoke<void>('session_write', {
      session: id,
      data,
      seq: nextWriteSeq(id),
      epoch: writerEpoch,
    }),

  resize: (id: SessionId, geo: Geometry) =>
    invoke<void>('session_resize', { session: id, geometry: geo }),

  hasExited: (id: SessionId) => invoke<boolean>('session_has_exited', { session: id }),

  /**
   * The same question as `hasExited`, answered with the exit code instead of a boolean.
   *
   * Used by the rehydration path in `TerminalPane` — a pane host evicted and re-created after
   * its child had already gone, so the `cide://session-state` event carrying the code fired
   * before anything was listening. `hasExited` stays for the window audit, which genuinely
   * wants a predicate; this one is for the caller that is about to print the number.
   *
   * Never rejects for an unknown session: that is `{ kind: 'unknown' }`, the one case where no
   * code exists anywhere, and it is a routine answer after a workspace restore rather than a
   * failure. See `SessionExit` in the generated bindings.
   */
  exit: (id: SessionId) => invoke<SessionExit>('session_exit', { session: id }),

  kill: (id: SessionId) => invoke<void>('session_kill', { session: id }),

  /**
   * Every session the Rust registry holds a child for.
   *
   * The registry rather than the tree: a session outlives the pane's position, its tab and
   * its window, so this is the only honest answer to "what is still running".
   */
  list: () => invoke<SessionId[]>('session_list'),
}

/**
 * Events pushed from Rust.
 *
 * Every payload carries `rev`. Two windows can now mutate one workspace, so a snapshot can
 * arrive out of order and the receiver drops anything older than what it already holds.
 */
/**
 * The remote listener, for the Settings screen that turns it on. (M72)
 *
 * Deliberately no `setEnabled`: turning the feature on is a settings change like any other and
 * goes through `settings.set`, which reconciles the listener the way it re-walks an index when
 * the explorer's toggles move. Two doors onto one switch is the split `push` already paid for.
 */
export const remote = {
  /** What the listener is doing, including how many devices are connected right now. */
  status: () => invoke<RemoteStatus>('remote_status'),
  /** The paired devices. No token and no hash — the type cannot carry one. */
  devices: () => invoke<RemoteDevice[]>('remote_devices'),
  /**
   * Open a pairing window, and bind a socket for it to be redeemed on.
   *
   * The second half is what makes the first pairing possible: the listener only binds when there
   * is somebody to serve, and until a device exists an open window is the only somebody.
   */
  pairingStart: () => invoke<PairingInvite>('remote_pairing_start'),
  pairingCancel: () => invoke<void>('remote_pairing_cancel'),
  /**
   * The device at the pairing step, or `null` while nothing has connected.
   *
   * Polled off `cide://remote-changed` rather than pushed, because neither half survives being
   * cached. The six digits are only correct for the connection holding them right now — a device
   * that replaced an earlier one carries different digits, and a stale number is the one value
   * here worse than none, because it is the one somebody would accept. And `open` closes the
   * modal: a code stops being usable by being redeemed, guessed wrong or simply running out, and
   * only the first of those is anywhere near an event.
   */
  pairingProgress: () => invoke<PairingProgress>('remote_pairing_progress'),
  deviceForget: (device: string) => invoke<void>('remote_device_forget', { device }),
  deviceRename: (device: string, name: string) =>
    invoke<void>('remote_device_rename', { device, name }),
}

export const events = {
  onUserRequestsChanged: (handler: (payload: { project: ProjectId; view: import("./generated").UserRequestsView }) => void) =>
    listen<{ project: ProjectId; view: import("./generated").UserRequestsView }>("cide://user-requests-changed", (event) => handler(event.payload)),
  /**
   * The remote listener's state or its device list moved. **No payload** — the panel asks.
   *
   * A pushed device list would be a copy of that list in every window, and the live half of the
   * readout is a property of a socket rather than a stored value, so a snapshot would be stale
   * the moment it arrived.
   */
  onRemoteChanged: (handler: () => void) =>
    listen<null>('cide://remote-changed', () => handler()),
  /** The shared IDE openFile tool asks the owning window to reveal a file range. */
  onEditorReveal: (
    handler: (request: { project: ProjectId; path: string; startLine: number | null; endLine: number | null }) => void,
  ) =>
    listen<{ window: string; project: ProjectId; path: string; startLine: number | null; endLine: number | null }>(
      'cide://editor-reveal',
      (e) => { if (e.payload.window === windowLabel()) handler(e.payload) },
    ),
  /**
   * Run one palette command in this shell window, filtered by its label. `project` is the
   * console's project (`cide_command_run`), or `null` from the macOS menu bar, which belongs to
   * no project and means "whatever this window is showing".
   */
  onCommandRequested: (
    handler: (request: { project: string | null; command: string; args: unknown }) => void,
  ) =>
    listen<{ window: string; project: string | null; command: string; args: unknown }>(
      'cide://command-requested',
      (e) => {
        if (e.payload.window === windowLabel()) handler(e.payload)
      },
    ),
  /** Fires in every window after any accepted mutation, whichever window caused it. */
  onWorkspaceChanged: (handler: (workspace: Workspace) => void) =>
    listen<{ rev: number; workspace: Workspace }>('cide://workspace-changed', (e) =>
      handler(e.payload.workspace),
    ),

  /**
   * The user's keybindings changed, in this window or in another one.
   *
   * Needed *because* `onWorkspaceChanged` exists and does not carry it: the keymap is not part
   * of the workspace, and `applySnapshot` rebuilds `boot` around a new `workspace` while
   * keeping the old `keymap` array. So the one thing already broadcast to every window is
   * exactly the path that cannot refresh a binding.
   */
  onKeymapChanged: (handler: (keymap: ResolvedBinding[]) => void) =>
    listen<{ keymap: ResolvedBinding[] }>('cide://keymap-changed', (e) =>
      handler(e.payload.keymap),
    ),

  /**
   * The set of imported colour schemes changed, in this window or in another one. (M24)
   *
   * `onKeymapChanged`'s reason, one field along: the schemes ride `Bootstrap`, and
   * `applySnapshot` rebuilds `boot` around a new `workspace` while keeping the old `schemes`
   * array — so the event that carries the *setting* naming a scheme is exactly the one that
   * cannot carry the scheme.
   */
  onSchemesChanged: (handler: (schemes: ColorScheme[]) => void) =>
    listen<{ schemes: ColorScheme[] }>('cide://schemes-changed', (e) =>
      handler(e.payload.schemes),
    ),

  /**
   * The configured Claude CLI changed, so what this build can do changed with it.
   *
   * `onKeymapChanged`'s reason again: capabilities ride `Bootstrap` and no workspace
   * snapshot carries them, and the per-gesture hydrates that used to refresh them
   * opportunistically are gone — this event is the only road a binary change has into the
   * headers of the other windows.
   */
  onCapabilitiesChanged: (handler: (capabilities: Capabilities) => void) =>
    listen<{ capabilities: Capabilities }>('cide://capabilities-changed', (e) =>
      handler(e.payload.capabilities),
    ),

  /**
   * A session moved between idle, busy, awaiting permission or exited.
   *
   * Carries no `rev`, deliberately: a session going busy does not move a pane, and
   * re-hydrating the whole workspace on every tool call would repaint the tree several
   * times a second during a turn.
   */
  onSessionState: (handler: (session: string, state: SessionState) => void) =>
    listen<{ session: string; state: SessionState }>('cide://session-state', (e) =>
      handler(e.payload.session, e.payload.state),
    ),

  /** Live model, token and cost figures from the statusline. */
  onSessionStatus: (handler: (session: string, status: unknown) => void) =>
    listen<{ session: string; status: unknown }>('cide://session-status', (e) =>
      handler(e.payload.session, e.payload.status),
    ),

  /**
   * A paired device pressed PgUp/PgDn on a session showing the normal screen. (M91)
   *
   * The pane holding that session scrolls its own scrollback by `pages` — xterm's scroll
   * position lives here and nowhere else, so this is the only way a phone's page can move the
   * desk's view with it. See `emit::REMOTE_SCROLL`.
   */
  onRemoteScroll: (handler: (session: string, pages: number) => void) =>
    listen<{ session: string; pages: number }>('cide://remote-scroll', (e) =>
      handler(e.payload.session, e.payload.pages),
    ),

  /**
   * A window-manager close was refused because it would discard unsaved work.
   *
   * The only refusal that arrives as an event rather than an `Err`: Alt+F4 and the
   * compositor's own close button never reach a command, so there is no call whose
   * rejection the caller could catch.
   */
  onCloseBlocked: (handler: (window: string, unsaved: UnsavedTab[]) => void) =>
    listen<{ window: string; unsaved: UnsavedTab[] }>('cide://close-blocked', (e) =>
      handler(e.payload.window, e.payload.unsaved),
    ),

  /**
   * A thumb button (mouse back / forward) was pressed in **this** window. (M12)
   *
   * From Rust rather than from a DOM listener, and that is not a preference: WebKitGTK maps only
   * GDK buttons 1–3 and turns everything else into `WebMouseEventButton::None`, which
   * `MouseEvent`'s constructor then reports as `button === 0`. Both thumb buttons arrive in the
   * DOM as an ordinary left click, so they cannot be told apart here at all. A GTK handler in
   * `windows.rs` reads the raw button, swallows the press so it never becomes a phantom click,
   * and sends this.
   *
   * `button` is a **key token**, not a command: `mouseback` / `mouseforward` are bound in
   * `cide_core::keymap::defaults` and resolved by the key gate's third entry point, so the user
   * can rebind or unbind them from `keymap.json` like any other chord. `emit_to` one window, not
   * a broadcast — two windows walking their own history from one press is a Back that sometimes
   * goes back twice.
   */
  onMouseNav: (
    handler: (
      button: string,
      modifiers: { ctrl: boolean; alt: boolean; shift: boolean; meta: boolean },
    ) => void,
  ) =>
    listen<{
      window: string
      button: string
      ctrl: boolean
      alt: boolean
      shift: boolean
      meta: boolean
    }>('cide://mouse-nav', (e) => {
      /*
       * The window filter, and it is load-bearing rather than defensive.
       *
       * Rust sends this with `emit_to(label, ..)`, which reads as "only that window" and is
       * not: Tauri filters by `EventTarget`, `listen()` above registers `EventTarget::Any`,
       * and the `Any` arm short-circuits past every filter. So the event reaches every
       * webview. With two shell windows open, one press of the thumb button ran Back in
       * both — each walking its own history, opening its own file and taking focus — and the
       * window the user was not pointing at moved for no visible reason.
       *
       * `windowLabel()` is what this webview is; the payload says where the press happened.
       */
      if (e.payload.window !== windowLabel()) return
      handler(e.payload.button, {
        ctrl: e.payload.ctrl,
        alt: e.payload.alt,
        shift: e.payload.shift,
        meta: e.payload.meta,
      })
    }),

  /**
   * A tool touched files.
   *
   * The fast path for reloading an open buffer — it arrives sooner than the watcher and
   * names the file exactly. It does *not* replace the watcher: a `sed -i` in a shell pane
   * or a `cargo fmt` never goes through a Claude Code tool.
   */
  onSessionTool: (handler: (session: string, paths: string[]) => void) =>
    listen<{ session: string; paths: string[] }>('cide://session-tool', (e) =>
      handler(e.payload.session, e.payload.paths),
    ),

  /**
   * One coalesced burst of filesystem change, already ignore-filtered. (M8)
   *
   * A whole `cargo build` is one of these. `truncated` means the burst was larger than the
   * watcher holds, so the paths are a prefix and anything you care about should be re-read.
   * `git` means `HEAD`, the index or a ref moved — the branch readout and the git panel.
   *
   * `worktree` is the agent checkout whose watcher saw the burst — the Explorer is showing it
   * (M207) — or `null` for the project's own index. A listener that mirrors the *project* (its
   * tree, branch or change count) skips a tagged burst; a path-keyed one (blame, the change
   * column, terminal links) wants a checkout file's edits like any other file's.
   */
  onFsChanged: (handler: (project: ProjectId, change: FsChange, worktree: string | null) => void) =>
    listen<{ project: ProjectId; change: FsChange; worktree?: string | null }>('cide://fs-changed', (e) =>
      handler(e.payload.project, e.payload.change, e.payload.worktree ?? null),
    ),

  /**
   * Indexing started or finished, or the watcher degraded.
   *
   * `watch.backend === 'polling'` is the degraded mode: `watch.reason` is a sentence written
   * for a banner, and it names the sysctl that fixes it.
   *
   * `worktree` as on `onFsChanged`: a checkout view's walk or watcher, not the project's.
   */
  onFsStatus: (handler: (project: ProjectId, status: FsStatus, worktree: string | null) => void) =>
    listen<{ project: ProjectId; status: FsStatus; worktree?: string | null }>('cide://fs-status', (e) =>
      handler(e.payload.project, e.payload.status, e.payload.worktree ?? null),
    ),

  /**
   * A project's changes tree was recomputed.
   *
   * Fires after any git mutation cide made, in every window, and carries the new tree — so a
   * subscriber pays no round trip. `cmd/git.rs::refreshed` is its only emitter.
   *
   * Changes made *outside* cide — a `git add` in a bash pane, a `git pull`, a formatter — do not
   * fire it. Those arrive as `cide://fs-changed`, and **a surface that wants both has to
   * subscribe to both.** The final clause of this comment used to say the git panel's refresh
   * was wired to the watcher; it was not, and had not been for several milestones, so the panel
   * went stale on every change cide did not make while the badge in its own header — which
   * *was* wired to it — stayed correct and disagreed. Both subscribe now, as do the file tree,
   * its status tags, the log, blame, the diff pane and the branch readout.
   */
  /*
   * `worktree` is the agent checkout the tree describes, or `null` for the project's own repos.
   * A mutation made while the Git panel looks at a `.cide/worktrees/` checkout broadcasts *that*
   * checkout's tree, so a listener mirroring the project — the header's change count above all —
   * must skip a non-null one, or a commit in an agent's checkout repaints the project's count.
   */
  onGitStatus: (
    handler: (project: ProjectId, tree: ChangesTree, worktree: string | null) => void,
  ) =>
    listen<{ project: ProjectId; tree: ChangesTree; worktree?: string | null }>(
      'cide://git-status',
      (e) => handler(e.payload.project, e.payload.tree, e.payload.worktree ?? null),
    ),

  /**
   * A project's merged diagnostics changed. (M12)
   *
   * Carries **only** the project id: the snapshot depends on the user's inspection settings, and
   * the receiver already has those where the emitter would have to read them. So this is a
   * "something moved" ping and the handler answers with `diagnostics.get`.
   *
   * Already coalesced in Rust — rust-analyzer publishes per file, and a workspace check is
   * hundreds of publishes in a burst. Do not add a second debounce here; a throttle on the
   * *refresh* is a different thing and is what `diagnosticsStore` does.
   */
  onDiagnostics: (handler: (project: ProjectId) => void) =>
    listen<{ project: ProjectId }>('cide://diagnostics', (e) => handler(e.payload.project)),
}

/**
 * The commit tool window's whole surface.
 *
 * Every mutation answers with the new `ChangesTree` rather than an acknowledgement. The panel
 * is a tri-state tree in which moving one file changes the state of every group above it, so
 * a call that returned `{ok: true}` would be followed at once by a second asking what
 * happened — and the frame in between shows a tree that is visibly wrong.
 *
 * `repo` is always required, even for a single-root project: a project can hold several roots
 * and each root its submodules, and every one of them is a repository with its own index.
 */
export const git = {
  /** `includeIgnored` walks ignored files, which on a repo with a big `target/` is slow. */
  /*
   * `worktree` walks one agent checkout under `.cide/worktrees/` instead of the project — its
   * path, as `worktrees()` reported it in `repo.root`. Rust refuses a path that is not one of
   * this project's checkouts rather than walking whatever the caller sent.
   */
  status: (project: ProjectId, includeIgnored = false, worktree: string | null = null) =>
    invoke<ChangesTree>('git_status', { project, includeIgnored, worktree }),

  /**
   * The agent checkouts under `.cide/worktrees/` — what the Git panel's header and the Log's
   * filter bar offer beside the project's own checkout. Each carries its checkout as a
   * `RepoInfo`, and every `(project, repo)` command in here resolves that id, so choosing one is
   * all it takes for stage, commit, diff and the log to act on it and on nothing else.
   */
  worktrees: (project: ProjectId) => invoke<WorktreeInfo[]>('git_worktrees', { project }),

  /**
   * Per-path status for the **file tree**, keyed by the absolute path a `TreeRow` carries.
   *
   * Not `status()` in a different shape: that returns the commit panel's tri-state tree, both
   * sides of the index per path, repo-relative. This returns one letter per path, already
   * rebased onto the project's roots and already rolled up into the directories above each
   * change.
   *
   * There is no `paths` argument and it is not called per scroll. The map is bounded by the
   * number of *changed* paths rather than by the size of the repository, so it is read once
   * per invalidation — `git.onGitStatus` and `events.onFsChanged` — and looked up locally.
   * Every project it is asked about is answered: a root with no repository above it simply
   * has an empty map.
   */
  treeStatus: (project: ProjectId, worktree: string | null = null) =>
    invoke<TreeStatusMap>('git_tree_status', { project, worktree }),

  /**
   * Which repositories the project actually contains, roots before their submodules.
   *
   * The cheapest git question there is — `Repository::discover` per root plus a `submodules()`
   * walk, no working-tree walk anywhere — which is what makes it callable from a command
   * handler on the keystroke that runs the command.
   *
   * Asked over the wire rather than read off the workspace mirror, and that is the point.
   * `ProjectRoot` used to carry a `repo` field; Rust never filled it, `keys/target.ts` believed
   * it, and the resulting `repoOpen` context flag was false for every project ever opened —
   * which hid the whole Git group from the command palette. Whether a project has a repository
   * is a fact about the disk that a `git init` in a bash pane changes, so it is asked at the
   * moment it is needed and never cached.
   */
  repos: (project: ProjectId) => invoke<RepoInfo[]>('git_repos', { project }),

  branchInfo: (project: ProjectId, repo: RepoId) =>
    invoke<BranchInfo>('git_branch_info', { project, repo }),

  /**
   * One file's diff. `side` picks the pair: `staged` is HEAD→index, `unstaged` is
   * index→working tree, `combined` is HEAD→working tree and is what the changelist panel
   * shows.
   *
   * Carry the returned `rev` back on any `PathSelection` built from this diff. Staging
   * refuses a mismatch, which is what stops a selection made while Claude was editing from
   * being applied to lines that have since moved.
   */
  diffDocument: (project: ProjectId, repo: RepoId, tab: TabId, path: string, workingPath: string) =>
    invoke<string>('git_diff_document', { project, repo, tab, path, workingPath }),
  diffFile: (project: ProjectId, repo: RepoId, path: string, side: DiffSide) =>
    invoke<FileDiff>('git_diff_file', { project, repo, path, side }),

  /** Which lines a selection resolves to, without applying it — for the tri-state boxes. */
  resolveSelection: (
    project: ProjectId,
    repo: RepoId,
    side: DiffSide,
    selection: PathSelection,
  ) => invoke<LineRef[]>('git_resolve_selection', { project, repo, side, selection }),

  stage: (project: ProjectId, repo: RepoId, selections: PathSelection[]) =>
    invoke<ChangesTree>('git_stage', { project, repo, selections }),

  unstage: (project: ProjectId, repo: RepoId, selections: PathSelection[]) =>
    invoke<ChangesTree>('git_unstage', { project, repo, selections }),

  /** **Destroys uncommitted work.** Confirm before calling; Rust will not ask. */
  rollback: (project: ProjectId, repo: RepoId, selections: PathSelection[]) =>
    invoke<ChangesTree>('git_rollback', { project, repo, selections }),

  /**
   * Rejected with `indexChangedExternally` when someone ran `git add` outside cide. That is
   * the guard bar, not a failure: offer `adoptIndex` (reload) or re-send with
   * `request.force` (overwrite).
   */
  commit: (project: ProjectId, repo: RepoId, request: CommitRequest) =>
    invoke<CommitOutcome>('git_commit', { project, repo, request }),

  /**
   * Shells out to `git push` when a credential helper is configured or the remote is HTTPS.
   *
   * Answers with the counts as well as the transport's text since M20 — `pushNote` is what
   * turns them into a sentence, and they are read from the object database before the push
   * rather than parsed out of git's output, which on the binary route is the remote server's.
   */
  push: (project: ProjectId, repo: RepoId, request: PushRequest = { setUpstream: false, force: false }) =>
    invoke<PushOutcome>('git_push', { project, repo, request }),

  /**
   * What a push would send, for every repository in the project — the push dialog's payload.
   *
   * Reads only; nothing is sent and nothing is written. A repository that cannot be opened is
   * absent from the answer rather than failing it, and one that has nothing to push is *present*
   * with `blocked` set — see `PushPreview`.
   */
  pushPlan: (project: ProjectId) => invoke<PushPreview[]>('git_push_plan', { project }),

  /** The "reload" half of the guard bar: accept the index as it now stands. */
  adoptIndex: (project: ProjectId, repo: RepoId) =>
    invoke<ChangesTree>('git_adopt_index', { project, repo }),

  /** IDEA's "use Git staging area instead". In this mode cide never rebuilds the index. */
  setUseStagingArea: (project: ProjectId, repo: RepoId, enabled: boolean) =>
    invoke<ChangesTree>('git_set_use_staging_area', { project, repo, enabled }),

  changelist: {
    create: (project: ProjectId, repo: RepoId, name: string, comment = '') =>
      invoke<ChangesTree>('git_changelist_create', { project, repo, name, comment }),
    rename: (project: ProjectId, repo: RepoId, id: string, name: string, comment = '') =>
      invoke<ChangesTree>('git_changelist_rename', { project, repo, id, name, comment }),
    /** Its paths fall back to the default list; the default list itself cannot be deleted. */
    delete: (project: ProjectId, repo: RepoId, id: string) =>
      invoke<ChangesTree>('git_changelist_delete', { project, repo, id }),
    movePaths: (project: ProjectId, repo: RepoId, id: string, paths: string[]) =>
      invoke<ChangesTree>('git_changelist_move_paths', { project, repo, id, paths }),
    /** Only *new* changes join the newly active list; existing ones stay where they are. */
    setActive: (project: ProjectId, repo: RepoId, id: string) =>
      invoke<ChangesTree>('git_changelist_set_active', { project, repo, id }),
  },

  /** cide's own patch files. Separate from the stash, which is git's — see `git.stash`. */
  shelf: {
    list: (project: ProjectId, repo: RepoId) =>
      invoke<ShelfEntry[]>('git_shelf_list', { project, repo }),
    shelve: (project: ProjectId, repo: RepoId, name: string, selections: PathSelection[]) =>
      invoke<ShelfEntry>('git_shelve', { project, repo, name, selections }),
    /** `keep` leaves the patch on the shelf — IDEA's "unshelve and keep". */
    unshelve: (project: ProjectId, repo: RepoId, id: string, keep = false) =>
      invoke<ChangesTree>('git_unshelve', { project, repo, id, keep }),
    patch: (project: ProjectId, repo: RepoId, id: string) =>
      invoke<string>('git_shelf_patch', { project, repo, id }),
    drop: (project: ProjectId, repo: RepoId, id: string) =>
      invoke<ShelfEntry[]>('git_shelf_drop', { project, repo, id }),
  },

  /** Real `git stash` entries, which a terminal can also see. */
  stash: {
    list: (project: ProjectId, repo: RepoId) =>
      invoke<StashEntry[]>('git_stash_list', { project, repo }),
    save: (project: ProjectId, repo: RepoId, message: string, includeUntracked = false) =>
      invoke<ChangesTree>('git_stash_save', { project, repo, message, includeUntracked }),
    pop: (project: ProjectId, repo: RepoId, index: number) =>
      invoke<ChangesTree>('git_stash_pop', { project, repo, index }),
    apply: (project: ProjectId, repo: RepoId, index: number) =>
      invoke<ChangesTree>('git_stash_apply', { project, repo, index }),
    drop: (project: ProjectId, repo: RepoId, index: number) =>
      invoke<StashEntry[]>('git_stash_drop', { project, repo, index }),
  },
}

/** The window label this webview was opened with, e.g. `shell:<uuid>`. */
export function windowLabel(): string {
  return new URLSearchParams(location.search).get('window') ?? 'shell:unknown'
}

/** `shell` | `pane` | `tab` — which role this window plays. */
export function windowRole(): 'shell' | 'pane' | 'tab' {
  const prefix = windowLabel().split(':')[0]
  return prefix === 'pane' || prefix === 'tab' ? prefix : 'shell'
}

/**
 * Files and file tabs. (M9)
 *
 * `read` and `write` are the only commands in the app that do arbitrary blocking IO on a
 * path the user chose, and they are `async` on the Rust side for exactly that reason — a
 * project on a stalled network mount would otherwise take the event loop, and with it every
 * terminal in the window.
 *
 * The text crosses in both directions exactly as it sits on disk, line endings included.
 * Normalising at this boundary would be convenient and would also destroy the only record
 * of what a CRLF file's endings were; see `editor/lineEndings.ts`.
 */
export const file = {
  openUntitled: (project: ProjectId) => invoke<TabId>('tab_open_untitled', { project }),
  setUntitledType: (project: ProjectId, tab: TabId, fileType: import('./generated').UntitledFileType) =>
    invoke<void>('tab_set_untitled_type', { project, tab, fileType }),
  saveUntitled: (project: ProjectId, tab: TabId, text: string) =>
    invoke<string | null>('tab_save_untitled', { project, tab, text }),

  /** Open a file tab, or activate the one already showing this path. */
  open: (projectId: ProjectId, path: string) =>
    invoke<TabId>('tab_open_file', { project: projectId, path }),

  /**
   * Reopen a file the **navigation history** remembers. What Back and Forward walk into.
   *
   * Not `open`, and the difference is two things `open` cannot do. It consults the closed-tab
   * stack, so a Back into a file that was closed while split brings the *split* back — pane ids
   * and live Claude sessions included — instead of minting a fresh single-pane editor and
   * leaving the record behind to poison the next Ctrl+Shift+T. And it stats first, so a Back
   * into a deleted file or a discarded scratch answers `gone` instead of creating a permanent
   * tab reading "This file could not be opened".
   *
   * Answers rather than rejects, because none of the three outcomes is a failure: `restored`
   * and `opened` both just need a hydrate, and `gone` is an informational notice — the same
   * division `tab.reopenClosed` makes for the same reason.
   */
  reopen: (projectId: ProjectId, path: string) =>
    invoke<ReopenedFile>('tab_reopen_file', { project: projectId, path }),

  /**
   * Open a file a **terminal pane** named. Same tab list, entirely different trust.
   *
   * A separate command rather than an argument to `open`, because the difference is not a flag
   * — it is who chose the path. Every caller of `open` hands back a path the backend itself
   * produced (the tree, the picker, the git panel), and `tab_open_file` enforces nothing at
   * all. This one's argument was parsed out of a pane's bytes, which are a repository's build
   * output, a file some tool printed, a tool result — attacker-influenced by definition.
   *
   * So Rust checks, on every call: absolute and free of `..`, canonicalised, a regular file (not
   * a directory, not a device, and above all not a FIFO), under the editor's size limit *before*
   * a tab exists, and inside a project root. It rejects with a typed
   * `{kind, message, path, real}` the notice stack shows verbatim — a refusal the user cannot
   * see is indistinguishable from a link wired to nothing.
   *
   * `approvedTarget` is the answer to the one refusal a user may overrule. Absent — every first
   * click, and every click on a path the project contains — nothing has changed. Present, it is
   * the **canonical path the confirmation named**, and Rust re-canonicalises and compares, so an
   * approval is an approval of a file rather than of a string. The rules for when that dialog
   * may be offered at all are in `terminal/outsideOpen.ts`; `OutsideOpenGate` draws it.
   *
   * There is no line argument: the caret is `editor/revealRequest.ts`'s job and is requested
   * on this side, before this call, for the reason written there.
   */
  openFromTerminal: (projectId: ProjectId, path: string, approvedTarget?: string | undefined) =>
    invoke<TabId>('terminal_open_path', {
      project: projectId,
      path,
      approvedTarget: approvedTarget ?? null,
    }),

  /** Record whether a file tab has unsaved edits. This is what draws the tab's dirty dot. */
  setDirty: (projectId: ProjectId, id: TabId, dirty: boolean, expectedPath?: string) =>
    invoke<{ rev: number }>('tab_set_dirty', { project: projectId, tab: id, dirty, expectedPath }),

  /**
   * Open the three-pane conflict resolver for one path, or activate the tab already on it. (M20)
   *
   * On `file` rather than on `branch` because it opens a **tab**, which is what every other
   * `tab_open_*` here does; the conflict *verbs* live on `branch` beside `pull`, which is what
   * lands the conflict in the first place.
   */
  openMergeTab: (projectId: ProjectId, repo: string, path: string) =>
    invoke<TabId>('tab_open_merge', { project: projectId, repo, path }),

  read: (path: string) => invoke<FileDoc>('file_read', { path }),

  /**
   * Write a buffer back, optionally only if the file on disk has not moved.
   *
   * `ifUnchanged: null` writes unconditionally — what Ctrl+S passes, because that is the user
   * deciding. **Autosave** passes the stamp `FileDoc` came back with, and a mismatch rejects
   * with `CoreError::FileChanged`, which `fileChanged()` above recognises and `EditorPane` turns
   * into the conflict bar. See `cide_ipc::FileStamp` for why this is a precondition rather than
   * a watcher subscription.
   *
   * Returns the file's new stamp, so the caller's token moves with the write.
   */
  write: (path: string, text: string, ifUnchanged: FileStamp | null = null) =>
    invoke<FileStamp | null>('file_write', { path, text, ifUnchanged }),

  /**
   * Remember where the user is in a file. (M12)
   *
   * **Not a workspace mutation, and that is the whole design.** `setDirty` above goes through
   * `WorkspaceState::update`, which bumps `rev` and broadcasts the entire tree to every window;
   * that is right for a dirty dot and ruinous for something the editor reports as the user
   * scrolls. This one lands in a separate store with its own two-second debounce and no event
   * at all — `crates/cide-app/src/positions_state.rs` has the four-stage ladder that keeps a
   * scroll gesture from becoming a disk write.
   *
   * `touchedAt` is filled in by Rust whatever is sent: it is the eviction key of a 256-entry
   * LRU, and a renderer's clock is not what should order it. Zero is the honest thing to send.
   *
   * Fire-and-forget, like `setDirty`: the authoritative answer to "where am I in this file" is
   * the buffer on screen, so nothing waits for the round trip and a failure costs a position
   * rather than interrupting a scroll.
   */
  notePosition: (at: Omit<ViewPosition, 'touchedAt'>) =>
    invoke<void>('file_note_position', { at: { ...at, touchedAt: 0 } }),

  /** Where the user last was in `path`, or `null`. */
  position: (path: string) => invoke<ViewPosition | null>('file_position', { path }),

  /**
   * The file's stamp right now, for a pane that follows the disk without re-reading it. (M63)
   *
   * `null` is a filesystem that would not answer, and means what it means to `write`: no
   * precondition. Compare by **value** — `mtimeNanos` is a string and two answers are two
   * objects — which is what `panes/excalidrawKinds.ts`'s `sameStamp` is for.
   */
  stat: (path: string) => invoke<FileStamp | null>('file_stat', { path }),

  /**
   * Everything the properties card's first block shows about a path. (M70)
   *
   * One `symlink_metadata` and, for a plausible text file, one bounded read — fast enough that
   * the card opens on it. The directory walk (`propertiesDir`) and the git walk
   * (`history.pathProperties`) are separate calls that fill their rows in afterwards, so a
   * right-click on `node_modules/` costs a pending row rather than a card that does not appear.
   *
   * Every stat here is the **link's own** for a symlink, never its target's — `files.stat`
   * above cannot be reused for this because `document::stamp_at` canonicalises first, which
   * would put another file's size, mode and mtime under this one's name with no symptom at all.
   */
  properties: (path: string) => invoke<FileProperties>('file_properties', { path }),

  /**
   * What a directory contains: entry counts and the bytes they add up to. (M70)
   *
   * The slow half, and its own call for that reason. The walk is bounded and says so —
   * `DirSummary.truncated` means every count in the answer is a lower bound, and the card is
   * obliged to render *at least …* rather than a number that looks exact.
   */
  propertiesDir: (path: string) => invoke<DirSummary>('file_properties_dir', { path }),

  /**
   * A file's bytes, with the stamp they were read under. (M63)
   *
   * The one `invoke` in this file whose answer is not JSON. `file_read_bytes` answers a raw
   * `tauri::ipc::Response` — `application/octet-stream` over the same custom protocol the
   * terminal's scrollback takes, one round trip, no `eval` — and Tauri hands it back as an
   * `ArrayBuffer`. Inside it is `cide_ipc::frame`'s envelope: four bytes of little-endian
   * length, that many bytes of JSON (`FileBytesHead`), then the file. `image.read` below
   * explains why bytes never travel as JSON or base64; this is the road for the one pane that
   * needs the bytes *in JavaScript* rather than in an `<img>`.
   */
  readBytes: async (path: string): Promise<{ head: FileBytesHead; bytes: Uint8Array<ArrayBuffer> }> =>
    unpackFrame<FileBytesHead>(await invoke<ArrayBuffer>('file_read_bytes', { path })),

  /**
   * Write a file's bytes back, optionally only if the file on disk has not moved. (M63)
   *
   * `write`'s twin for bytes: the same `ifUnchanged` precondition, the same `FileChanged`
   * rejection, the same returned stamp. The arguments are not JSON either — the `Uint8Array`
   * *is* the request body, framed with `FileBytesWrite` as its head, and `file_write_bytes`
   * reads it as `InvokeBody::Raw`. The path rides in the head and not in a request header
   * because a header value is visible ASCII and a path is not.
   */
  writeBytes: (path: string, bytes: Uint8Array, ifUnchanged: FileStamp | null = null) => {
    const head: FileBytesWrite = { path, ifUnchanged }
    return invoke<FileStamp | null>('file_write_bytes', packFrame(JSON.stringify(head), bytes))
  },

  /**
   * Keep an unsaved buffer's text across a crash or a power cut. (M117)
   *
   * Framed like `writeBytes`, so a multi-megabyte buffer is not JSON-escaped on the way: the head
   * is a `BufferBackupWrite`, the payload the text as UTF-8. `baseStamp` is what the file was when
   * the buffer last agreed with it — a restored buffer autosaves against it, so a file that moved
   * while cide was down raises the conflict bar rather than being overwritten. When to call this
   * is `editor/hotExit.ts`'s decision, never per keystroke.
   */
  backupWrite: (path: string, text: string, baseStamp: FileStamp | null) => {
    const head: BufferBackupWrite = { path, baseStamp }
    return invoke<null>(
      'file_backup_write',
      packFrame(JSON.stringify(head), new TextEncoder().encode(text)),
    )
  },
  /** The unsaved text an earlier run kept for `path`, if any. (M117) */
  backupRead: (path: string) => invoke<BufferBackup | null>('file_backup_read', { path }),
  /** Forget `path`'s kept text: saved, reverted or discarded. (M117) */
  backupClear: (path: string) => invoke<null>('file_backup_clear', { path }),
}

/**
 * `cide_ipc::frame`, mirrored: `u32 LE n | n bytes of JSON head | payload`.
 *
 * Four lines each way, kept beside the two commands that use them so the wire shape has
 * exactly two spellings — the Rust module and this — and `check:excalidraw` pins the
 * little-endian `DataView` calls that make them agree.
 */
const FRAME_PREFIX = 4

function packFrame(head: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const headBytes = new TextEncoder().encode(head)
  const frame = new Uint8Array(FRAME_PREFIX + headBytes.length + payload.length)
  new DataView(frame.buffer).setUint32(0, headBytes.length, true)
  frame.set(headBytes, FRAME_PREFIX)
  frame.set(payload, FRAME_PREFIX + headBytes.length)
  return frame
}

function unpackFrame<Head>(frame: ArrayBuffer): { head: Head; bytes: Uint8Array<ArrayBuffer> } {
  if (frame.byteLength < FRAME_PREFIX) {
    throw new Error(`the frame is truncated: ${frame.byteLength} bytes where at least 4 were promised`)
  }
  const length = new DataView(frame).getUint32(0, true)
  const end = FRAME_PREFIX + length
  if (frame.byteLength < end) {
    throw new Error(`the frame is truncated: ${frame.byteLength} bytes where at least ${end} were promised`)
  }
  const head = JSON.parse(
    new TextDecoder().decode(new Uint8Array(frame, FRAME_PREFIX, length)),
  ) as Head
  return { head, bytes: new Uint8Array(frame, end) }
}

/**
 * Images. Two calls, and the second one is not an `invoke` at all. (M18)
 *
 * The split matters, so it is stated here rather than left to be discovered:
 *
 * * `read` is an ordinary command. It answers **identity** — format, byte size, mtime, and the
 *   canonical path — and it grants this webview permission to fetch that one file over the
 *   asset protocol. It rejects with a `CoreError` whose message is a sentence: too large, not
 *   a regular file, empty, or the headline case, a name that promised a PNG over bytes that
 *   are not one.
 * * `srcUrl` builds the URL the `<img>` actually loads. **No pixels ever cross the IPC.**
 *   See `crates/cide-app/src/cmd/file.rs::image_read` for why — in one line, Tauri's IPC is
 *   JSON, and a 40 MB PNG base64'd into a JSON string is over 100 MB of peak footprint on the
 *   thread that draws every terminal in the window.
 */
export const image = {
  read: (path: string) => invoke<ImageDoc>('image_read', { path }),

  /**
   * The URL for an image `read` has already vouched for.
   *
   * `convertFileSrc` is the fourth import from `@tauri-apps/api` in this file and it is the
   * one that is neither `invoke` nor `listen`. It belongs here anyway, for the reason the
   * header gives about the whole module: it is a seam onto Tauri, and a seam that lives in a
   * component is a seam nobody can grep for. It is also not a call — it reads
   * `window.__TAURI_INTERNALS__` and returns a string — so it costs nothing to route through
   * a function.
   *
   * Built from `doc.path`, which is **canonical**, because that is what Tauri's asset scope
   * matches against; see `ImageDoc::path`.
   *
   * The query string is a cache-buster and not decoration. The asset protocol serves a
   * cacheable HTTP-shaped response keyed by URL, so an image an agent has just rewritten would
   * otherwise keep showing yesterday's pixels for the life of the tab. Tauri's handler reads
   * `request.uri().path()`, which excludes the query, so this is invisible to the Rust side.
   * A doc with no stamp — a filesystem that would not answer — simply gets no buster, which is
   * the behaviour cide had before and not worth a failure.
   */
  srcUrl: (doc: ImageDoc): string => {
    const base = convertFileSrc(doc.path)
    return doc.stamp === null ? base : `${base}?v=${doc.stamp.mtimeNanos}-${doc.stamp.len}`
  },
}

/* --------------------------------------------------------------------------------------
 * Removed at integration: the provisional `git`, `fs` and `picker` namespaces and their
 * hand-written `TreeRow` / `PickerFrame` / `TreeStatus` types.
 *
 * Two agents built each of these in parallel — one the Rust half with real DTOs in
 * `cide-ipc`, one the frontend half against guessed command names and `invoke<unknown>`.
 * Both landed. The generated-DTO versions above are the real ones; these were scaffolding
 * that existed only so the panels could be built and reviewed before their backend did.
 * Keeping both would have left two `export const git` in one module and a `TreeRow` that
 * shadows the generated type it was standing in for.
 * ------------------------------------------------------------------------------------ */
export const fsEvents = {
  /*
   * `onChanged` used to live here and is deliberately gone. It listened to `cide://fs-changed`
   * and read `e.payload.paths`, but `emit::FsChanged` puts them at `payload.change.paths`, so
   * its `paths` argument was `undefined` for every burst. `events.onFsChanged` above is the
   * one that matches the wire.
   *
   * It survived a long time because nothing called it. The moment something did — the terminal
   * link cache — the destructuring threw inside the listener, and because `listen()`'s promise
   * had already resolved, the `.catch` guarding that call site never ran and the failure was
   * silent for the life of the window. `Explorer.tsx` had found the trap earlier and chose to
   * document it rather than remove it; a comment on the *correct* helper cannot stop someone
   * reaching for the wrong one by name, and one caller later that is exactly what happened.
   */

  /** Walk progress, for the picker's `Indexing…` state and the explorer's meta counter. */
  onIndexProgress: (handler: (project: ProjectId, indexed: number, total: number) => void) =>
    listen<{ project: ProjectId; indexed: number; total: number }>(
      'cide://fs-index-progress',
      (e) => handler(e.payload.project, e.payload.indexed, e.payload.total),
    ),
}

/**
 * Run a command that may not exist in this build yet.
 *
 * Tauri answers an unregistered command with a rejected promise naming it, and an unhandled
 * rejection inside a `useEffect` is a blank sidebar plus a console line nobody reads. This
 * turns that into a value: `fallback` on failure, and one `diag.log` line the Rust log
 * carries — at most once per command name, so a virtualizer scrolling over a missing
 * `fs_tree_rows` does not write a thousand of them.
 *
 * Deliberately swallows *every* rejection, not only "command not found": Tauri does not
 * distinguish the two on the wire, and a picker that throws on an unreadable path is no more
 * useful to the user than one that returns nothing.
 */
export async function pendingCommand<T>(
  name: string,
  call: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await call()
  } catch (e) {
    if (!degraded.has(name)) {
      degraded.add(name)
      void diag.log(`[cide] ${name} unavailable, degrading: ${String(e)}`)
    }
    return fallback
  }
}

const degraded = new Set<string>()

/** True once `pendingCommand` has seen this command fail. Drives the sidebar's dim notice. */
export function isDegraded(name: string): boolean {
  return degraded.has(name)
}

/**
 * The three session calls that have to name a pane. (M7)
 *
 * A sink used to be keyed `(session, window)`, so two panes mirroring one session in one
 * window were one attachment and the second silently detached the first — the one case
 * mirroring exists for. The pane id is part of that key now, which means `attach`, `ack` and
 * `detach` all have to carry it: an ack that names no pane credits a different sink, and a
 * detach that names no pane drops a different pane's view.
 *
 * These supersede `session.attach` / `session.ack` / `session.detach` for anything that
 * lives in a pane, which today is `TerminalPane` and nothing else. The originals still work
 * — `pane` is optional on the Rust side, and omitting it means the old window-wide slot — so
 * a caller outside a pane is not broken by this. New pane callers use these.
 */
export const paneSession = {
  /**
   * The whole event behind one rendered JSON log line, by the handle its hyperlink carries.
   *
   * `null` when the line has aged out of the session's ring — a couple of thousand lines deep,
   * per session — which the card reports as *no longer kept* rather than as a failure. The
   * pretty-printing is Rust's, deliberately: a detached pane is a separate JavaScript realm,
   * and two realms formatting the same event are two answers to one question.
   */
  logDetail: (session: string, handle: number) =>
    invoke<LogLineDetail | null>('session_log_detail', { session, handle }),

  /**
   * Attach this pane's sink, and receive the screen it should start from.
   *
   * The returned bytes are the screen **as of the moment this sink was registered**, taken on
   * the coalescer thread so the two cannot disagree. Asking `session.scrollback` first and
   * attaching second is the shape this replaces: the mirror runs ahead of the sinks by up to
   * a flush interval, so anything that arrived in between was painted from the snapshot and
   * then delivered again as live output.
   *
   * The caller must write these bytes before any bytes the channel delivers. See
   * `TerminalPane`, which queues channel frames until it has.
   */
  attach: (
    pane: PaneId,
    id: SessionId,
    geo: Geometry,
    onData: (data: ArrayBuffer) => void,
    // The mirror's retained scrollback in front of the screen, for a host that holds no
    // transcript of its own (M42). `attachModel.historyRequest` is the rule; omitted, Rust
    // answers the one screen it always did.
    history = false,
  ) => {
    const sink = new Channel<ArrayBuffer>()
    sink.onmessage = onData
    return invoke<ArrayBuffer>('session_attach', {
      session: id,
      pane,
      sink,
      geometry: geo,
      history,
    })
  },

  /**
   * Report that this pane has parsed `bytes`. Fire-and-forget for the same reason
   * `session.ack` is: it runs in `term.write`'s completion callback, once per frame.
   */
  ack: (pane: PaneId, id: SessionId, bytes: number) => {
    void invoke<void>('session_ack', { session: id, pane, bytes }).catch(ackFailed)
  },

  /** Drop this pane's sink. The child keeps running; only this view of it ends. */
  detach: (pane: PaneId, id: SessionId) => invoke<void>('session_detach', { session: id, pane }),
}

/* --------------------------------------------------------------------------------------
 * M11: the two named uses of the headless lane, the CLI version verdict, and the log
 * directory. Appended as one block, per the house rule about this file.
 * ------------------------------------------------------------------------------------ */

/**
 * Whether the installed `claude` is one this build's IDE protocol was checked against.
 *
 * The verdict is computed in Rust and the range is never mirrored here: it lives in
 * `cide_ide_mcp::protocol::SUPPORTED_CLI`, and a copy in TypeScript would be a second place
 * to update on the next CLI release — which is precisely the drift this exists to notice.
 */
export interface ClaudeCliSupport {
  /** The parsed version, or null when nothing answered `--version`. */
  version: string | null
  /** The versions the protocol was verified against, already formatted for a human. */
  verifiedRange: string
  /** One sentence, or null when there is nothing worth saying. */
  warning: string | null
  /**
   * The last `claude` to complete the IDE handshake **on this machine**, or null if none has.
   *
   * A different question from the three fields above, which are all a property of the source
   * tree measured against a probe of `PATH`. This is a per-machine observation: a real CLI
   * read our lockfile, chose the WebSocket transport, presented the auth header and had its
   * `initialize` reply accepted, here. It is the only thing on the Settings screen that is
   * evidence rather than a record of what somebody typed into a constant.
   *
   * Mirrors `cide_core::handshake::Handshake`. Hand-mirrored like the rest of this interface,
   * because `ClaudeCliSupport` is a plain `serde::Serialize` local to `cmd/settings.rs` rather
   * than a `cide-ipc` ts-rs DTO — so nothing generates it and it moves with the Rust by hand.
   */
  handshake: {
    /** What the CLI called itself in `initialize`; null when it named no version. */
    version: string | null
    /** Unix milliseconds. */
    atUnixMs: number
    /** The verified range as it stood when this was recorded, so a stale record reads stale. */
    verifiedRange: string
  } | null
  /**
   * The configured binary this whole verdict is about, echoed back. (M16)
   *
   * Echoed rather than assumed, because `version` and `warning` describe *this* value: a screen
   * that captioned them with whatever is currently in the input would label one binary's
   * version with another's name for as long as a probe was in flight.
   */
  binary: string
  /** The absolute path it resolves to, or null when it cannot be run. Shown, never spawned. */
  resolved: string | null
  /**
   * Why it cannot be run at all — the only hard verdict on this screen. Null when it can.
   *
   * A wrapper script, a `--version` that prints nothing parseable, a version past the verified
   * range: all warnings, none of them this. `mise`, `asdf` and `direnv` are legitimate ways to
   * name a `claude` and none of them answers `--version` in a shape worth refusing over.
   */
  problem: string | null
  /**
   * Every refusal and warning sentence, keyed by the flag or variable it belongs to.
   *
   * The names are matched in `settings/claudeCli.ts` for instant feedback with no round trip;
   * only the PROSE comes from Rust, because a sentence written twice is a sentence that will say
   * two things. Before this existed the screen struck a token out and never said why —
   * `Verdict::note()` had one caller and it was a `tracing` line.
   */
  argReasons: { name: string; reason: string }[]
  envReasons: { name: string; reason: string }[]
  /**
   * Why a rename typed into *What cide adds to the command line* was thrown away, keyed by the
   * injection's wire name (`sessionId`, `resume`, `forkSession`, `settings`).
   *
   * Keyed by the injection and not by the text, because the text is exactly what was discarded
   * — and the same string may appear as a user argument elsewhere on the screen, where it means
   * something else and has a different sentence. Empty in the common case: a rename that
   * survived says nothing.
   */
  injectReasons: { name: string; reason: string }[]
}

/**
 * One-shot console tasks that build their own prompt in Rust.
 *
 * Deliberately not `headless.run` with a prompt assembled here. The prompts have rules in
 * them — no preamble, a bounded diff, "say when you cannot see the rest of the file" — and
 * every one of those failures is silent and lands in the user's commit box. They are tested
 * functions in `cide_claude::prompt`; this is the seam that reaches them.
 */
export const claudeTasks = {
  /**
   * Draft one commit message covering the same repository selections as Commit.
   *
   * Rejects with `{kind: 'nothingToDescribe'}` when there is no diff, which is a disabled
   * button rather than an error toast.
   */
  commitMessage: (projectId: ProjectId, scopes: import('./generated').CommitMessageScope[], requestId?: string) =>
    invoke<HeadlessResult>('claude_commit_message', { project: projectId, scopes, requestId }),
  cancelCommitMessage: (requestId: string) =>
    invoke<boolean>('claude_commit_message_cancel', { requestId }),
  onCommitMessageProgress: (handler: (progress: { requestId: string; phase: string; done: number; total: number }) => void) =>
    listen<{ requestId: string; phase: string; done: number; total: number }>('cide://commit-message-progress', e => handler(e.payload)),

  /**
   * Explain a selection. The *text* travels, not a path and a range: the buffer on screen may
   * be dirty, and explaining what is on disk when the user asked about what they can see is
   * the kind of wrong answer nobody catches.
   */
  explainSelection: (
    projectId: ProjectId,
    path: string,
    startLine: number,
    endLine: number,
    text: string,
    language: string | null = null,
  ) =>
    invoke<HeadlessResult>('claude_explain_selection', {
      project: projectId,
      path,
      startLine,
      endLine,
      text,
      language,
    }),

  /**
   * The CLI-version verdict. Degrades to "nothing to report" rather than throwing, because
   * it renders inside a settings section that must still draw without it.
   */
  cliSupport: (project: ProjectId | null = null): Promise<ClaudeCliSupport> =>
    pendingCommand<ClaudeCliSupport>(
      'claude_cli_support',
      () => invoke<ClaudeCliSupport>('claude_cli_support', { project }),
      {
        version: null,
        verifiedRange: 'unknown',
        warning: null,
        handshake: null,
        // Empty rather than absent: the screen looks a sentence up by name and an empty table
        // simply finds none, which is the same degraded-but-drawable shape every other field
        // here takes. A missing key would be a crash in the one path that exists so the section
        // still renders when the command is unavailable.
        argReasons: [],
        envReasons: [],
        injectReasons: [],
        // Not `null` and not the default `'claude'`: an empty string is what the screen reads
        // as "no answer yet", and inventing a binary name here would caption the fallback with
        // a claim about a program nothing probed.
        binary: '',
        resolved: null,
        problem: null,
      },
    ),
}

/**
 * Open the directory `tauri-plugin-log` writes to, and return its path.
 *
 * Rust does the opening: the `opener` plugin's JS command is capability-gated per window and
 * a detached-pane window deliberately has none, so going through it would make this work in
 * some windows and not others for reasons no user could guess.
 */
export function openLogDir(): Promise<string> {
  return invoke<string>('app_open_log_dir')
}

/* --------------------------------------------------------------------------------------
 * Content search — the sidebar's ⌕ panel. (M11)
 *
 * Not the picker. `picker.query` ranks *paths* by a fuzzy score; this greps file *contents*
 * and returns every matching line in walk order. They share the word and nothing else.
 * ------------------------------------------------------------------------------------ */

/**
 * Ask for a page of a content search, starting one if this query is not the one running.
 *
 * A poll, like `picker.query`, and for the same reason: the walk produces results for
 * seconds and the panel has to draw the first ones immediately. Call it again while
 * `frame.running` is true, with `offset` advanced past the hits already appended — a poll
 * during a search that has found 4 000 hits then carries the few found since the last one,
 * not 4 000 rows a second time.
 *
 * The whole `query` is echoed back on the frame. Compare it before painting: a frame for the
 * query the user has already typed past must be dropped, and the toggles are part of the
 * identity (`case sensitive` off and on are two different searches over one pattern).
 *
 * Rejects with `NoIndex` for a project whose file walk has not started; that is the
 * "opening…" state, not an error. See `store/fileIndex.ts`'s `isNoIndex`.
 */
/** Independent Search Everywhere jobs. Pins live in Rust until their project closes. */
export const searchSessions = {
  suggestScopes: (project: ProjectId, input: string, limit = 20) =>
    invoke<string[]>('search_scope_suggest', { project, input, limit }),
  start: (project: ProjectId, descriptor: import('./generated').SearchDescriptor) =>
    invoke<import('./generated').SearchSession>('search_session_start', { project, descriptor }),
  page: (project: ProjectId, session: string, offset = 0) =>
    invoke<import('./generated').SearchSessionFrame>('search_session_page', { project, session, offset }),
  pin: (project: ProjectId, session: string) =>
    invoke<import('./generated').SearchSession>('search_session_pin', { project, session }),
  list: (project: ProjectId) => invoke<import('./generated').SearchSession[]>('search_session_list', { project }),
  rerun: (project: ProjectId, session: string) =>
    invoke<import('./generated').SearchSession>('search_session_rerun', { project, session }),
  cancel: (project: ProjectId, session: string) => invoke<void>('search_session_cancel', { project, session }),
  close: (project: ProjectId, session: string) => invoke<void>('search_session_close', { project, session }),
}

export const search = {
  query: (projectId: ProjectId, query: SearchQuery, offset = 0, limit?: number) =>
    invoke<SearchFrame>('search_query', {
      project: projectId,
      query,
      offset,
      limit: limit ?? null,
    }),

  /**
   * Stop the project's search and forget its results.
   *
   * Idempotent, and safe on a project that never searched — `false` simply means there was
   * nothing to stop. The panel calls it when it unmounts or its input is emptied, so that a
   * walk of a large repository does not keep running for a panel nobody can see.
   */
  cancel: (projectId: ProjectId) => invoke<boolean>('search_cancel', { project: projectId }),
}

/* ------------------------------------------------------------------------------------
 * The git diff tab. (M11)
 *
 * Appended as one block per the house rule about this file. It is separate from the `git`
 * namespace above because it is not a git command at all: `tab_open_diff` mutates the
 * workspace, the way `file.open` does, and the diff itself still comes from `git.diffFile`.
 * ------------------------------------------------------------------------------------ */
export const gitDiff = {
  /**
   * Open a diff tab for one file, or activate the one already showing it.
   *
   * Takes a *key*, not a diff. The caller usually has a `FileDiff` in hand and it is
   * deliberately not accepted: `DiffSpec` is persisted to `workspace.json`, so a diff passed
   * here would be a diff written to disk and stale by the time anything read it back. The
   * pane re-reads through `git.diffFile` with this key — the same arrangement as a Claude
   * diff and `claude.diffContent`.
   *
   * `side` is the side the tab *opens* on; the pane can switch afterwards. It matters
   * because a selection is only valid for the operation whose side it was made against —
   * `git.stage` re-derives with `unstaged`, `git.unstage` with `staged`, `git.commit` with
   * `combined`.
   *
   * `oldPath` is git's pre-image path, for a rename. Display only.
   *
   * No `hydrate()` afterwards, unlike `file.open`'s call sites. `tab_open_diff` goes through
   * `WorkspaceState::update`, which broadcasts `cide://workspace-changed` with the new
   * snapshot to every window, and `store/workspace` applies it — so the tab appears on its
   * own. Calling `hydrate()` as well would only add a round trip that answers with what has
   * already arrived.
   */
  openTab: (
    project: ProjectId,
    repo: RepoId,
    path: string,
    side: DiffSide,
    oldPath: string | null = null,
  ) => invoke<TabId>('tab_open_diff', { project, repo, path, side, oldPath }),

  /**
   * Point the diff the user is reading at another file — a *single* click on a changelist
   * row while a diff is already open.
   *
   * > *"Only when diff is already opened one click should change current diff to selected
   * > file."*
   *
   * Same arguments as {@link openTab} and a different operation, which is the whole point:
   * `openTab` reuses a tab only when the repo **and** the path match, so routing a single
   * click there gave a new tab per file and clicking down a 30-file changelist produced 30
   * tabs. This retargets one tab instead.
   *
   * Which tab, and what happens to one the user meant to keep, is decided in Rust —
   * `cmd::file::tab_retarget_diff` — because it is a workspace question and a second window
   * asks it too. In short: the tab already showing this file wins, then the preview tab, then
   * a new preview tab. Double-click (`openTab`) marks a tab kept, and a kept tab is never
   * retargeted.
   *
   * Answers with the tab that ended up showing the file, and needs no `hydrate()` for the
   * same reason `openTab` does not: the mutation broadcasts `cide://workspace-changed`.
   */
  retargetTab: (
    project: ProjectId,
    repo: RepoId,
    path: string,
    side: DiffSide,
    oldPath: string | null = null,
  ) => invoke<TabId>('tab_retarget_diff', { project, repo, path, side, oldPath }),
}

/* --------------------------------------------------------------------------------------
 * Input-path integrity. Appended as one block, per the house rule about this file.
 *
 * Two things that were previously invisible: a write that may be delivered twice, and an ack
 * that failed and told nobody.
 * ------------------------------------------------------------------------------------ */

/**
 * The IPC transport has degraded to `postMessage`. (M11)
 *
 * Not on the `events` object above only because of the house rule about this file; it is an
 * ordinary event listener and behaves like the ones there.
 *
 * Fires whenever `diag.reportIpc` is told the custom protocol is not in use — at boot, and
 * again from `watchTransport`'s re-probe if it fails later. It is the one thing that turns "the
 * app feels slow" into a fact, so it belongs in front of the user and not only in the log.
 */
export const onIpcDegraded = (handler: (health: IpcHealth) => void) =>
  listen<{ health: IpcHealth }>('cide://ipc-degraded', (e) => handler(e.payload.health))

/** The last sequence number handed to `session.write`, per session. */
const writeSeq = new Map<SessionId, number>()

/**
 * Identifies this load of this module to `session_write`'s replay guard.
 *
 * It is minted beside `writeSeq` and shares its lifetime exactly, which is the whole content
 * of the value: the guard needs to tell "the number after 706" from "1 again, from a counter
 * that has never been seen", and those are indistinguishable from the number alone. Anything
 * unique per module evaluation does — `crypto.randomUUID` is here because it is available in
 * both the webview and the SSR passes the `check:*` scripts run, where `Math.random` would
 * also do but a UUID reads as an identity in a log line.
 *
 * Not persisted, deliberately. A page that came back from a reload *must* look new to the
 * guard; remembering the old epoch would restore the bug it exists to fix.
 */
const writerEpoch = crypto.randomUUID()

/**
 * The next write sequence number for this session.
 *
 * Monotonic per session and never reset while the window lives. Keyed on the *session*
 * because that is what the Rust side dedupes against: two mirrored panes write into one
 * child, and a per-pane counter would give them colliding numbers, so the second pane's
 * first keystroke would be dropped as an already-applied retry.
 *
 * A finished session leaves its entry behind. That is one number per session ever typed
 * into, which is not a size worth managing, and clearing it would be worse: a late retry of
 * the last write from a session being torn down would find the counter gone and start again
 * from 1, which is the duplicate this exists to prevent.
 */
function nextWriteSeq(id: SessionId): number {
  const next = (writeSeq.get(id) ?? 0) + 1
  writeSeq.set(id, next)
  return next
}

/** Whether a failed ack has already been reported, so the render path cannot flood the log. */
let ackFailureReported = false

/**
 * Report an ack that did not land.
 *
 * This used to be `.catch(() => {})` on the one call that keeps credit flowing. An ack that
 * never arrives leaves its bytes outstanding for ever; once they pass `CreditPolicy.high` the
 * sink is choked and the pane stops receiving raw output until the watchdog forgives it,
 * over and over. The symptom is a terminal that feels slow with nothing anywhere saying why —
 * which is exactly the kind of report this block was written for.
 *
 * Still fire-and-forget, and still tolerant: an ack racing a pane close is ordinary. Once per
 * window, because it runs in `term.write`'s completion callback and a per-frame log line
 * would be its own slowdown.
 */
function ackFailed(error: unknown): void {
  if (ackFailureReported) return
  ackFailureReported = true
  const line = `session ack failed — this pane's flow control is now one-sided: ${String(error)}`
  console.error(`[cide] ${line}`)
  void diag.log(line).catch(() => {})
}

/**
 * The system clipboard, for the code pane's Cut / Copy / Paste.
 *
 * These are **not cide commands** — they are `tauri-plugin-clipboard-manager`'s, invoked
 * directly rather than through `@tauri-apps/plugin-clipboard-manager`. The plugin is already
 * a dependency of `cide-app` and registered in `lib.rs`; its JS package is not a dependency
 * of `ui`, and its whole content is the two `invoke` lines below. Adding a package to fetch
 * a wrapper this thin, in a repo that pins every version exactly, lost to writing it out —
 * and writing it out is also what keeps the rule at the top of this file true, that this is
 * the only file reaching for `@tauri-apps`.
 *
 * They do not appear in `contract/commands.json` for the same reason: `contract-check`
 * reflects over the commands *this workspace* registers, and a plugin's are not ours to pin.
 * What does have to be granted is the permission — `clipboard-manager:default` deliberately
 * enables nothing at all ("we believe the clipboard can be inherently dangerous"), so
 * `clipboard-manager:allow-read-text` and `allow-write-text` are named explicitly in both
 * files under `crates/cide-app/capabilities/`. Without them these two reject, which is why
 * `editor/clipboard.ts` probes rather than assuming.
 *
 * `read_text` **rejects** on an empty or non-text clipboard rather than answering `null`, so
 * every caller has to handle a rejection anyway; none of this is wrapped in a swallowing
 * `.catch` here, because a Paste that silently does nothing is precisely the dead control
 * this feature exists to avoid.
 */
export const clipboard = {
  /** The clipboard's text. Rejects when it holds none, and when the permission is missing. */
  readText: () => invoke<string>('plugin:clipboard-manager|read_text'),
  /** Replace the clipboard's text. `label` is a Linux-only clipboard selector; we want the default. */
  writeText: (text: string) =>
    invoke<void>('plugin:clipboard-manager|write_text', { text, label: null }),
}

/* --------------------------------------------------------------------------------------
 * The sidebar's context menus. (M12)
 *
 * Appended as one contiguous block, per the house rule about this file. One entry, and it is
 * down here rather than on the `fs` namespace above only because of that rule — it is an
 * ordinary `fs_*` handler and belongs beside `fs.reveal` in every other sense.
 * ------------------------------------------------------------------------------------ */

/**
 * Show a path in the desktop file manager, and answer with the directory that opened.
 *
 * Not `fs.reveal`, which is the other kind of reveal entirely: that one expands the file
 * tree's own ancestors and scrolls to a row, inside this window. This one leaves the app.
 *
 * The **containing** directory is what opens for a file row, because no "open this folder and
 * select this entry" flag is portable across Linux file managers. See
 * `cmd::fs::fs_show_in_manager`.
 */
export const fsReveal = {
  showInManager: (projectId: ProjectId, path: string) =>
    invoke<string>('fs_show_in_manager', { project: projectId, path }),
  /** Open the saved file using the desktop's default application for its type. */
  openExternal: (projectId: ProjectId, path: string) =>
    invoke<void>('fs_open_external', { project: projectId, path }),
}

// -------------------------------------------------------------------------------------------
// Choosing a project: the parented folder picker, and the projects opened before this one.
//
// One contiguous block, appended rather than folded into `project` above, per the house rule.
// The five commands are grouped by the surfaces that call them — the header's `+`/`▾` menu and
// the project tab's context menu — which is also why `reveal` sits beside them rather than in
// `fs`: it names a *project*, not a path a webview chose.
// -------------------------------------------------------------------------------------------

/**
 * Imported here, at the bottom, so this block stays contiguous. ES module imports are hoisted,
 * so its position is a matter of where the diff lands and nothing else.
 */
import type { RecentEntry } from './generated'
import type {
  BranchList,
  CheckoutMode,
  CheckoutOutcome,
  ConflictFile,
  ConflictSide,
  ContinueOutcome,
  FetchOutcome,
  MergeOutcome,
  MergeState,
  PullRequest,
  RepoId as BranchRepoId,
} from './generated'


export const projectMenu = {
  /**
   * Ask the user for project folders. `[]` means cancelled.
   *
   * **Use this, not `@tauri-apps/plugin-dialog`'s `open()`.** The plugin's JS command sets a
   * parent window only on Windows and macOS — on Linux it never does, and no option it accepts
   * can — which is why the picker opened *behind* the app on KDE Wayland. `project_pick` builds
   * the dialog against the window's real GTK toplevel instead. See `cmd::project::project_pick`.
   */
  browse: () => invoke<string[]>('project_pick'),

  /** Projects opened before, most recent first, each tagged with whether it is still there. */
  recent: () => invoke<RecentEntry[]>('project_recent'),

  /**
   * Reopen a remembered project. Rejects when the directory has gone.
   *
   * Not `project.open`: that one never touches the filesystem, so a stale entry would open a
   * project over a path that is not there — empty tree, empty picker, a `claude` spawned into
   * nothing, and no error anywhere near the cause.
   */
  reopen: (path: string) => invoke<ProjectId>('project_open_recent', { path }),

  /** Forget one remembered project, or all of them with `null`. Answers with what is left. */
  forget: (path: string | null) => invoke<RecentEntry[]>('project_forget_recent', { path }),

  /** Show a project's primary root in the desktop's file manager. Answers with the path. */
  reveal: (projectId: ProjectId) => invoke<string>('project_reveal', { project: projectId }),
}

/* --------------------------------------------------------------------------------------
 * M12 — "Awaiting: X", and the clipboard the terminal's own menu needs.
 *
 * One contiguous block, appended rather than folded into the namespaces above, per the
 * house rule for this file.
 * ------------------------------------------------------------------------------------ */

/**
 * Sessions that have finished processing and are waiting for the user.
 *
 * The *decision* is `panes/awaitingRule.ts` — it needs one bit of history that `SessionState`
 * does not carry, so it cannot be made from a single event on either side. The *aggregation*
 * is Rust's, because only Rust knows which pane is shown in which OS window and only Rust can
 * rename an OS window: a webview has no access to its own title bar.
 *
 * Reports are per session and idempotent. Every window observes the same
 * `cide://session-state` broadcasts and will report the same answer, which costs a command
 * and changes nothing; a window that has only just opened has observed nothing and therefore
 * reports nothing, which is exactly right — a whole-set report from a fresh window would
 * clear every marker in the app.
 */
export const awaiting = {
  /**
   * Record whether `session` is waiting on the user. Rust retitles every affected window and
   * broadcasts the new set on `cide://session-awaiting`.
   */
  set: (session: SessionId, isAwaiting: boolean) =>
    invoke<void>('window_set_awaiting', { session, awaiting: isAwaiting }),

  /**
   * The set as Rust currently holds it, asked once per window.
   *
   * `cide://session-awaiting` below is a *change* notification, so a window that opens
   * between two changes hears nothing — and a window built by a detach is exactly that. Rust
   * has already put `Awaiting: 1` in its OS title by the time its pane renders, so without
   * this ask the title bar and the pane's own marker disagree in the window the user tore out
   * *because* it was waiting.
   */
  current: () => invoke<SessionId[]>('window_awaiting_sessions'),
}

/**
 * The authoritative waiting set, after any window's report.
 *
 * Broadcast rather than answered to the caller so a window that opened *after* a session
 * started waiting still paints its marker — it has no history of its own to derive that from.
 *
 * A standalone listener rather than a member of `events`, matching `onIpcDegraded` above: the
 * append-only rule for this file means a new event cannot reach inside an existing object
 * literal.
 */
export const onSessionAwaiting = (handler: (sessions: SessionId[]) => void) =>
  listen<{ sessions: SessionId[] }>('cide://session-awaiting', (e) => handler(e.payload.sessions))

/* --------------------------------------------------------------------------------------
 * Creating a file or a folder from the file tree's context menu.
 *
 * One contiguous block, appended rather than folded into `fs` above, per the house rule for
 * this file.
 * ------------------------------------------------------------------------------------ */

/**
 * *New File…* and *New Folder…*, as the tree's context menu means them.
 *
 * Deliberately **not** `fs.create` with a joined path, and the difference is three behaviours
 * the tree depends on:
 *
 * * `fs.create` reaches `ops::create`, which calls `create_dir_all` on the way to the path it
 *   was given. The row this gesture starts from was drawn some time ago, so the folder it
 *   names may have been deleted since — and a *New File* that silently puts a deleted folder
 *   back is worse than one that refuses. This command requires the parent to already be a
 *   directory.
 * * The name is checked *as a name*. `src/main.rs` typed into the box is refused with a
 *   reason rather than obeyed as two components or mangled into `src_main.rs`. The same rules
 *   run in `sidebar/newEntry.ts` so the user is told while typing; this is the copy that is
 *   load-bearing.
 * * The path is folded into the file index before the command returns, so the tree can show
 *   the row **now** instead of waiting out the watcher's debounce.
 *
 * Answers with the absolute path it created, so the caller selects that row rather than
 * re-deriving the same string a second time in a second language.
 *
 * Note what this does **not** do: open the file. Creating is not opening — that is the
 * single-click rule the tree already follows, applied to creation.
 */
export const fsCreate = {
  entry: (projectId: ProjectId, parent: string, name: string, directory: boolean) =>
    invoke<string>('fs_create_in', { project: projectId, parent, name, directory }),
}

/**
 * *Send lines to Claude* — the one gesture in this app that reports when it cannot send.
 *
 * # Why this is a second namespace rather than a member of `claude` above
 *
 * Two reasons, and the second is the load-bearing one.
 *
 * This file is **append-only** by house rule: it has conflicted in three consecutive rounds, so
 * a new capability arrives as a block at the end rather than as a field reaching inside an
 * existing object literal. `onSessionAwaiting` directly above says the same thing about events.
 *
 * And the `claude.mentionFile` this replaced **swallowed its result** — `.catch(() => {})` —
 * which is fatal for what this is. The point of this call is the rejection:
 * `claude_send_lines` answers `{kind: 'noServer'}` or `{kind: 'notConnected'}` when nothing is
 * listening, and the call sites deliberately do **not** catch it, so `chrome/Failures.tsx`'s
 * `unhandledrejection` listener puts the reason on screen. A silent no-op is indistinguishable
 * from a control wired to nothing, which is precisely how this feature was reported. That
 * command and its wrapper are now deleted; this is the only route.
 */
export const claudeSend = {
  /**
   * Broadcast the selection to the project, then `@`-mention the range into one pane's prompt.
   *
   * Both notifications leave Rust in that order and from the same numbers, so the range Claude
   * highlights and the range it is told about cannot disagree. See `cmd::file::claude_send_lines`
   * for why this mentions a range rather than pasting the text.
   *
   * `lineStart`/`lineEnd` are **1-based**, like everything a user reads, and are converted to
   * the protocol's 0-based numbering once at the Rust boundary. Omit both to send the whole
   * file, which is what a caret with no selection means.
   *
   * # `paneId` is a preference, and the answer says what was actually used
   *
   * Rust tries `paneId` first and, when that pane's `claude` is not on the IDE server, walks
   * the project's other Claude panes in `cmd::file::mention_candidates` order. That is not a
   * detail a caller may ignore: **reveal `result.pane`, never the pane you asked for**, and say
   * something when `result.fallback` is set. Taking the user to an empty prompt while their
   * lines sit in a different conversation is worse than the plain error this replaced.
   *
   * Rejects on purpose when nothing at all could receive. Call it as `void claudeSend.lines(…)`
   * and let `Failures` explain.
   *
   * # `exact` turns the preference into an address
   *
   * Pass it when the *user* named the pane — the code menu's `2: git-details` rows — rather than
   * when the app guessed one. Rust then tries that pane and only that pane, and a pane with no
   * connected `claude` is a rejection instead of a reroute. The fallback exists because ⌥⏎ has
   * to guess; a stated choice is not a guess, and quietly delivering it elsewhere would answer a
   * question nobody asked. `result.fallback` can never be true for an `exact` send.
   */
  lines: (
    projectId: ProjectId,
    paneId: PaneId,
    path: string,
    text: string,
    lineStart?: number,
    lineEnd?: number,
    exact = false,
  ) =>
    invoke<ClaudeSendTarget>('claude_send_lines', {
      project: projectId,
      pane: paneId,
      path,
      text,
      lineStart: lineStart ?? null,
      lineEnd: lineEnd ?? null,
      exact,
    }),

  /**
   * What the user has called each running conversation — `/rename`'s name, by session id.
   *
   * Keyed by the id cide addresses a session under, so a pane is looked up as
   * `names[pane.conversation ?? pane.session]`. A conversation nobody has named is **absent**
   * rather than empty, which is what lets the caller fall back to the pane's own title without
   * having to guess whether `''` was meant.
   *
   * Resolves to `{}` rather than rejecting when there is nothing to read — no `~/.claude`, a
   * relocated `CLAUDE_CONFIG_DIR`, a machine where `claude` has never run. Every one of those
   * costs a menu row its label and nothing else, so none of them is a failure worth a toast.
   * See `cmd::file::claude_session_names`, and `editor/claudeNames.ts` for when it is called.
   */
  names: () => invoke<Record<string, string>>('claude_session_names', {}),
}

// Appended here rather than reached into the import list at the top of the file, for the reason
// the `PasteCollision` import below states at length: this file is append-only by house rule.
// Not re-exported: `export type * from './generated'` near the top already gives every caller
// `ClaudeSendTarget`, and a second export of the same name is a redeclaration waiting to happen.
import type { ClaudeSendTarget } from './generated'

// The two generated types this block needs, imported here rather than added to the list at the
// top of the file. This file is **append-only** by house rule — it has conflicted in five
// consecutive rounds, once as a redeclaration that would not compile — and reaching up into an
// existing import specifier is exactly the edit that conflicts. An `import` is legal anywhere at
// a module's top level and is hoisted either way.
import type { PasteCollision, PasteDecision, PasteMode, PastedEntry } from './generated'

/**
 * The file tree's own clipboard: copying, cutting and pasting **the files**, not their paths.
 *
 * A separate namespace from `fs` above for the same reason `fsCreate` is one — this file is
 * appended to, never reached into — and the split is not arbitrary: `fs` is the tree's *read*
 * surface (count, rows, expand, reveal) plus the single-path edits, and this is the one gesture
 * that moves bytes between two places on disk.
 *
 * Every rule lives in `cide_fs::copy`, and the ones a user meets are worth naming at the call
 * site because they are not what the words "copy" and "paste" promise on their own:
 *
 * * **A collision is asked about first.** `plan` answers which names are taken *without
 *   writing anything*; the dialog collects an answer for each and `paste` carries them. A
 *   source with no decision is renamed to `main copy.rs`, exactly as before — so `paste` can
 *   only ever overwrite what it was explicitly told to, and a caller that drops its answers on
 *   the floor renames rather than destroys.
 * * **`cut` moves nothing until this call.** The mode travels with the paste, so a cut the user
 *   changed their mind about costs exactly nothing.
 * * **A directory is copied recursively**, and refused into itself or into anything inside it.
 * * **A symlink is copied as a symlink.** Its target is not followed and not duplicated.
 *
 * Rejects, and the rejection matters: `OutsideProject`, `IsRoot`, `IntoItself`, `CannotReplace`
 * and `PartialPaste` are all things the user needs to read. The file tree catches it and puts
 * the reason in its own strip; a call site with no such surface should let it reach `Failures`.
 */
export const fsClipboard = {
  /**
   * Which names this paste would land on that are already taken. Writes nothing.
   *
   * Called before `paste`, so a confirmation can be a decision rather than an apology: an empty
   * answer means the paste goes straight through, and anything in it is a question. Cancelling
   * after this call has cost the user nothing, because nothing has happened yet.
   *
   * Rejects with the same refusals `paste` does — a folder pasted into itself is refused here
   * *instead of* being asked about, which is the point of running the same checks twice.
   */
  plan: (
    projectId: ProjectId,
    sources: readonly string[],
    destDir: string,
    mode: PasteMode,
    sourceProject: ProjectId | null = null,
    clipId: string | null = null,
  ) =>
    invoke<PasteCollision[]>('fs_paste_plan', {
      project: projectId,
      // The project the sources were copied in, when it is not `projectId` — see `paste`.
      sourceProject,
      clipId,
      sources: [...sources],
      destDir,
      mode,
    }),

  /**
   * Paste `sources` into `destDir`, answering collisions with `decisions`.
   *
   * `destDir` is a *directory*, always — the tree resolves a file row to its parent before
   * calling, exactly as *New File…* does (`sidebar/clipboardModel.ts`). Answers one entry per
   * source, in the order they were given, saying where each one actually landed.
   *
   * `decisions` is the dialog's answers and the only way anything here overwrites a file. An
   * empty list is the safe call and is what a paste with no collisions sends.
   *
   * `sourceProject` is the project the clip was taken in, when that is not `projectId`: Rust
   * then checks the sources against its roots and the destination against `projectId`'s. `null`
   * — a drag, or a paste in the project it was copied in — checks both ends against `projectId`.
   */
  paste: (
    projectId: ProjectId,
    sources: readonly string[],
    destDir: string,
    mode: PasteMode,
    decisions: readonly PasteDecision[],
    sourceProject: ProjectId | null = null,
    clipId: string | null = null,
  ) =>
    invoke<PastedEntry[]>('fs_paste', {
      project: projectId,
      sourceProject,
      clipId,
      // A fresh array: `invoke` serialises what it is handed, and a `readonly string[]` from a
      // zustand store is the store's own array.
      sources: [...sources],
      destDir,
      mode,
      decisions: [...decisions],
    }),

  /**
   * Write whatever image is on the **system** clipboard into `destDir`, as a PNG.
   *
   * The other paste. `paste` above moves files between two places on disk; this one turns a
   * screenshot into a file that did not exist, named after the moment it was pasted
   * (`Pasted image 2026-08-31 at 22.41.07.png`) and de-duplicated with the same ` copy` suffix
   * a pasted file gets. Answers the path it wrote, so the caller can select the row or insert
   * a link to it without building the same string a second time.
   *
   * **No pixels cross this call in either direction.** The clipboard is read, encoded and
   * written entirely in Rust — see `cmd::fs::fs_paste_image`, which also explains why the
   * plugin's webview-facing `read_image` (a `ResourceId` into this window's resource table,
   * behind a capability this app does not grant) is not what is used.
   *
   * **Rejects with `NoClipboardImage` whenever there is no image**, including the entirely
   * ordinary cases of a clipboard holding text or holding nothing. A caller that reached here
   * from a bare Ctrl+V must swallow that one silently; a caller that reached here from a menu
   * item the user pointed at should show it. Everything else — a full disk, a folder that has
   * been deleted since the tree drew it — is a real failure and reads as one.
   */
  pasteImage: (projectId: ProjectId, destDir: string) =>
    invoke<string>('fs_paste_image', { project: projectId, destDir }),
}

/**
 * Branches: the status bar's selector, and the git half of the command palette.
 *
 * # Why a namespace of its own rather than fields on `git`
 *
 * The house rule for this file is append-only — it has conflicted in five consecutive rounds
 * — so a new capability arrives as a block at the end rather than as fields reaching inside
 * an existing object literal. `claudeSend` above says the same thing at length.
 *
 * It also happens to be the right seam. `git` is the commit tool window's surface: everything
 * on it takes a `RepoId` and answers with a `ChangesTree`, because every one of those calls
 * moves a tri-state checkbox. Nothing here does. `list` answers for the whole project at once
 * (a superproject has several repositories and the selector has one slot), and the mutations
 * answer with the new branch lists, or with an outcome carrying something a list cannot
 * express — which files a refusal named, whether a stash was made and survived.
 *
 * # None of these swallow their rejection
 *
 * Every call rejects with a `GitError` and every call site is expected to let it. A checkout
 * that cannot be made rejects with `{kind: 'checkoutWouldOverwrite', detail: {branch, paths}}`
 * — and `paths` is the whole feature: it is what the popup turns into *stash* or *stash and
 * bring them along*. A `.catch(() => {})` here would reduce that to a menu item that appears
 * to do nothing, which is the class of bug this round exists to remove.
 */
export const branch = {
  /**
   * Every repository in the project, each with its local and remote branches.
   *
   * The whole project in one round trip, because the popup has to be able to say which
   * repository a branch belongs to when there is more than one — and because the status bar
   * widget wants the same answer for its one line. Repositories that cannot be read are
   * skipped, so an unmounted root does not empty the list.
   */
  list: (project: ProjectId) => invoke<BranchList[]>('git_branch_list', { project }),

  /**
   * Create a branch, optionally switching to it.
   *
   * Never stashes and never overwrites: when `checkout` is asked for and `startPoint` is not
   * `HEAD`, Rust computes the blockers *before* creating anything, so a refusal leaves no
   * stray branch behind. To switch with a stash, `checkout` afterwards with a mode.
   */
  create: (
    project: ProjectId,
    repo: BranchRepoId,
    name: string,
    startPoint: string | null = null,
    checkout = false,
  ) => invoke<BranchList[]>('git_branch_create', { project, repo, name, startPoint, checkout }),

  /**
   * Switch branches. `name` may be a remote-tracking branch (`origin/feature`), which creates
   * and tracks a local one.
   *
   * `mode` is `'refuse'` on the first attempt, always. The rejection carries the paths that
   * stand in the way; `'stash'` and `'stashAndRestore'` are what the user's answer to that
   * sends back. There is no force — see `cide_git::branch` for why.
   */
  checkout: (project: ProjectId, repo: BranchRepoId, name: string, mode: CheckoutMode = 'refuse') =>
    invoke<CheckoutOutcome>('git_branch_checkout', { project, repo, name, mode }),

  /** Which paths a switch would overwrite, without switching. Empty means it is safe. */
  blockers: (project: ProjectId, repo: BranchRepoId, name: string) =>
    invoke<string[]>('git_branch_blockers', { project, repo, name }),

  rename: (project: ProjectId, repo: BranchRepoId, from: string, to: string) =>
    invoke<BranchList[]>('git_branch_rename', { project, repo, from, to }),

  /** `force` is the answer to `branchNotMerged`, and the UI must have said what would be lost. */
  delete: (project: ProjectId, repo: BranchRepoId, name: string, force = false) =>
    invoke<BranchList[]>('git_branch_delete', { project, repo, name, force }),

  /** `git fetch`. Shells out when a credential helper is configured, like `git.push`. */
  fetch: (project: ProjectId, repo: BranchRepoId, remote: string | null = null) =>
    invoke<FetchOutcome>('git_fetch', { project, repo, remote }),

  /**
   * Fetch, then integrate — fast-forward, merge or rebase. (M20)
   *
   * `request` carries the whole decision: the remote, the strategy the user chose (or `null`
   * to let git config and the cide default decide), whether to skip the fetch because the refs
   * are already the ones a `pullNeedsStrategy` described, and whether to remember the answer in
   * the repository's own `pull.rebase`.
   *
   * Three answers rather than two. It resolves with a `FetchOutcome` whose **`conflicts` may be
   * non-empty** — the merge or rebase landed and is waiting to be resolved, which is a success
   * and not a failure — and it rejects with `pullNeedsStrategy` when nothing has said how to
   * reconcile, which is a question rather than an error. `chrome/pullStrategyModel.ts` unpacks
   * that one; everything else goes through `explain`.
   *
   * Defaulted so the existing one-line call sites (`branchApi.pull(p, r)`) still mean *pull,
   * decide everything from configuration*.
   */
  pull: (
    project: ProjectId,
    repo: BranchRepoId,
    // Spelled out rather than `{}`: `skipFetch` and `remember` are plain booleans on the wire,
    // and these two defaults are the ones that must never be assumed — a first-click Pull
    // always fetches, and never rewrites the repository's config behind the user.
    request: PullRequest = { skipFetch: false, remember: false },
  ) =>
    invoke<FetchOutcome>('git_pull', { project, repo, request }),

  /**
   * The merge or rebase in progress and its conflicted paths, or `null` when the tree is clean.
   *
   * Read on demand rather than mirrored into the workspace store, because it is *git's* state:
   * a `git merge` typed into a terminal pane changes it, and a mirror of something git owns is
   * stale with no upper bound on how long it stays that way. `cide://git-status` is what says
   * to ask again.
   */
  conflicts: (project: ProjectId, repo: BranchRepoId) =>
    invoke<MergeState | null>('git_conflicts', { project, repo }),

  /** The three sides of one conflicted file, for the resolver. */
  conflictRead: (project: ProjectId, repo: BranchRepoId, path: string) =>
    invoke<ConflictFile>('git_conflict_read', { project, repo, path }),

  /** Write the resolved text and collapse the path's conflict stages. */
  conflictResolve: (project: ProjectId, repo: BranchRepoId, path: string, content: string) =>
    invoke<MergeState | null>('git_conflict_resolve', { project, repo, path, content }),

  /**
   * Resolve a path by taking one side whole.
   *
   * **`ours` and `theirs` are the index's stages, not the panel's words.** During a *rebase*
   * git swaps them — stage 2 is the branch being rebased onto and stage 3 is your own commit —
   * so a caller must take the side the labels in `ConflictFile` name, never the one the button
   * would be called in a merge. `cide_git::conflict::side_labels` is where that is decided.
   */
  conflictTake: (project: ProjectId, repo: BranchRepoId, path: string, side: ConflictSide) =>
    invoke<MergeState | null>('git_conflict_take', { project, repo, path, side }),

  /** Put a resolved path back into conflict. Only possible while its stages can be rebuilt. */
  conflictUnresolve: (project: ProjectId, repo: BranchRepoId, path: string) =>
    invoke<MergeState | null>('git_conflict_unresolve', { project, repo, path }),

  /**
   * Conclude the merge, or advance the rebase to its next stop.
   *
   * Resolves with `state: null` when the operation is over and with a fresh `MergeState` when a
   * rebase stopped again — which is why the button says *Continue* and not *Finish*.
   */
  mergeContinue: (project: ProjectId, repo: BranchRepoId, message: string | null = null) =>
    invoke<ContinueOutcome>('git_merge_continue', { project, repo, message }),

  /** `git merge --abort` / `git rebase --abort`. Puts the tree back where it was. */
  mergeAbort: (project: ProjectId, repo: BranchRepoId) =>
    invoke<void>('git_merge_abort', { project, repo }),

  /**
   * Merge a branch — local or remote-tracking, exactly as named — into the checked-out one.
   *
   * Fast-forwards when it can, writes a real merge commit otherwise. Resolves with a
   * `MergeOutcome` whose **`conflicts` may be non-empty**: real `MERGE_HEAD` state is on disk
   * and the resolver takes over — a success with work attached, `git.pull`'s contract. See
   * `cide_git::merge` for the refusal ladder.
   */
  merge: (project: ProjectId, repo: BranchRepoId, name: string) =>
    invoke<MergeOutcome>('git_merge', { project, repo, name }),
}

/**
 * The one step of *take me to the pane my mention landed in* that a webview cannot take.
 *
 * Everything else about that reveal is a workspace mutation — activate the tab, drop a
 * maximize, move the focused pane — and those already have commands. What is left is raising
 * an **OS window**, which no amount of JavaScript can do: the target pane may be torn out into
 * a window of its own, or may be the shell's console while the gesture was made from a
 * detached editor. See `editor/revealPane.ts` for the order the two halves run in.
 *
 * Appended as its own namespace rather than added to `windows` above, per this file's
 * append-only rule — it has conflicted in five consecutive rounds, once as a redeclaration
 * that would not compile.
 */
export const sendFocus = {
  /**
   * Raise the window showing a pane, and answer which window that was.
   *
   * `null` — not a rejection — when nothing is showing the pane, which happens when it closed
   * between the send and the reveal. The mention still landed: it went to a *session*, and a
   * session outlives the pane that was drawing it. Rust reserves an error for something the
   * caller could act on, and there is nothing to act on here; the caller words the `null`.
   *
   * Rejects only if the command is genuinely missing (a frontend hot-reloaded past its
   * binary). `revealPane` catches that and folds it into its own sentence, so the user is told
   * the send worked and the switch did not, rather than being shown a bare failure for a
   * gesture that half succeeded.
   */
  // `string`, not `WindowLabel`, and that is this file's append-only rule rather than a
  // preference: importing the alias means editing the import block at the top, which is the
  // exact hunk that has conflicted every round. `windows.detachPane` above returns a label as
  // `string` for the same reason, and `WindowLabel` *is* `string` in `generated.ts`.
  revealPane: (projectId: ProjectId, paneId: PaneId) =>
    invoke<string | null>('window_reveal_pane', { project: projectId, pane: paneId }),
}

/**
 * Whether a pane could resume the conversation it was showing.
 *
 * Appended as its own namespace rather than added to `session` above, per this file's
 * append-only rule — that block has conflicted in five consecutive rounds.
 *
 * The question is asked by a pane whose child has just died, once, so the bar it puts over the
 * dead terminal can offer *Resume this conversation* beside *Start a new session*. It is not a
 * registry lookup: a transcript is a file under `~/.claude/projects` and outlives the process
 * that wrote it, which is exactly why the answer cannot be derived on this side of the wire.
 *
 * `cwd` is the directory the session was spawned in — the project's primary root, the same one
 * `session.spawn` was given. Never rejects for an unknown session; the answer is simply `false`.
 */
export const claudeSession = {
  resumable: (cwd: string, id: SessionId) =>
    invoke<boolean>('session_resumable', { cwd, session: id }),
}

/* -----------------------------------------------------------------------------------------
 * The git tool window's own state — open, height, which tabs. (M18)
 *
 * Appended as its own block, with its own `import type` inside it, per this file's append-only
 * rule: the import header at the top is the exact hunk that has conflicted every round.
 *
 * A namespace of its own rather than fields on `git` above, and the seam is real rather than
 * bureaucratic. Everything on `git` takes a `RepoId` and answers with a `ChangesTree`, because
 * every one of those calls moves a tri-state checkbox in the commit panel. Nothing here touches a
 * repository at all: these four move a strip of chrome, and they answer with nothing, because the
 * result arrives the way every other workspace mutation does — as a `cide://workspace-changed`
 * snapshot that `store/workspace.ts` mirrors. The only thing the two share is the word "git" in
 * the feature's name.
 *
 * **Fire-and-forget from a drag, deliberately.** `setLayout` is called once on `pointerup`, never
 * during the gesture: the splitter writes `--h-toolwindow` on `<html>` and commits when the
 * pointer is released, because routing pointer moves through the store would re-render `App` —
 * the tab strip, the pane tree, every `PaneSlot` — on every move, and each `PaneSlot` resize calls
 * `fit()`, which reflows xterm and sends a SIGWINCH to a live `claude`. That argument is
 * `SidebarSplitter.tsx`'s, and it is stronger here: this splitter changes every pane's *rows*.
 * --------------------------------------------------------------------------------------- */
import type { HistoryTabId } from './generated'

export const toolWindow = {
  /**
   * Geometry and visibility. Every argument is optional so one gesture writes one thing.
   *
   * `height` is CSS pixels and `logSplit` is per mille (0–1000); Rust clamps both where the patch
   * lands, so a value out of band is corrected once in the stored document rather than being
   * re-corrected on every read. A call that changes nothing does not bump `rev` and broadcasts
   * nothing, which is what lets a splitter commit unconditionally on `pointerup` without
   * flooding every window for a drag that ended where it started.
   */
  setLayout: (
    /**
     * Whose panel. `null` is the **projectless shell's own** — the empty frame with a `+` in
     * its header has a tool window since M74, and its state is `Workspace.toolWindow` rather
     * than any project's. See `cide_core::toolwindow` for why one global field cannot bleed
     * between windows here.
     */
    project: ProjectId | null,
    layout: { open?: boolean; height?: number; logSplit?: number; filesAsTree?: boolean },
  ) =>
    invoke<void>('tool_window_set_layout', {
      project,
      open: layout.open ?? null,
      height: layout.height ?? null,
      logSplit: layout.logSplit ?? null,
      // `?? null` and not `?? true`: omitting the key means *do not touch it*, and the field's
      // own default is `true`. Defaulting here would make every height commit also assert a
      // grouping, so dragging the divider would silently undo the toggle.
      filesAsTree: layout.filesAsTree ?? null,
    }),

  /**
   * Bring a tab to the front, revealing the panel. `null` is the Log tab, which always exists.
   *
   * `project` of `null` is the projectless shell's panel, exactly as in [`setLayout`] — and
   * `null`/`null` is the only pair it can be asked for, since that panel holds no history.
   */
  activate: (project: ProjectId | null, tab: HistoryTabId | null) => {
    clearToolSelection(project)
    return invoke<void>('tool_window_activate', { project, tab })
  },

  /**
   * Show a file's history, keyed on the repository and the **repo-relative** path.
   *
   * Open-or-activate: a file whose history is already up re-activates that tab and answers with
   * the id it already had. Four menus reach this for the same file often — the tab strip, the file
   * tree, the git changes tree and the editor's own menu — and three right-clicks must not give
   * three identical tabs. The id is minted in Rust, so a webview cannot hand in one that collides
   * with a tab it cannot see.
   */
  openHistory: (project: ProjectId, repo: RepoId, path: string) => {
    clearToolSelection(project)
    return invoke<HistoryTabId>('tool_window_open_history', { project, repo, path })
  },

  /** Close one history tab. The Log tab has no id and cannot be closed. */
  closeHistory: (project: ProjectId, tab: HistoryTabId) =>
    invoke<void>('tool_window_close_history', { project, tab }),
}

/* -----------------------------------------------------------------------------------------
 * Reading history: where a path lives, and who wrote each line. (M18)
 *
 * Its own block at the end of the file, with its own `import type`, per the append-only rule.
 * Separate from `git` above because that namespace is the *commit tool window*'s surface — every
 * one of its calls takes a `RepoId` and answers with a `ChangesTree`, because every one of them
 * moves a tri-state checkbox. Nothing here mutates anything: this is the read-only half of the
 * repository, and the only part of the git surface that answers about commits rather than about
 * the working tree.
 *
 * None of these swallows its rejection. A `GitError` is `{kind, detail}`, so a caller that
 * catches and prints gets `[object Object]`; `chrome/branchModel.ts::explain` is the sentence and
 * `chrome/Failures.tsx` is the surface. That is the bug `check:branches` exists for.
 * --------------------------------------------------------------------------------------- */
import type { BlameFile, BlameParent, BlameRequest, RepoPath } from './generated'

/** The default blame: libgit2's own, which follows whole-file renames and cannot be told not to. */
export const BLAME_DEFAULT: BlameRequest = {
  follow: 'renames',
  ignoreWhitespace: false,
  firstParent: false,
  newest: null,
}

export const history = {
  /**
   * Which repository an absolute path belongs to, and its path inside it.
   *
   * `null` is an answer, not a failure: a scratch file, a dependency source opened by
   * go-to-definition, or a tab from another project is in none of this project's repositories,
   * and the caller's job is then to say so rather than to report an error.
   *
   * Asked over IPC rather than derived from `RepoInfo.root` in TypeScript, because `canonical`
   * resolves symlinks and the webview cannot: a symlinked root compares unequal to the work tree
   * it is actually inside, so a prefix test here is correct until the first symlinked checkout
   * and silently wrong after it. The innermost repository wins, so a file in a submodule
   * resolves to the submodule.
   */
  locate: (project: ProjectId, path: string) =>
    invoke<RepoPath | null>('git_locate', { project, path }),

  /**
   * The properties card's Git block for one path. (M70)
   *
   * `null` means the path is in no repository this project holds — a file under `/tmp`, or a
   * project that was never `git init`ed. The card then draws **no Git block at all**, rather
   * than an empty one making claims about a file git has never heard of.
   *
   * Deliberately not `logWalk.page`. That command keys its cancellation by `(project, tab)` and
   * a modal has no tool tab; borrowing the Log tab's id would cancel that tab's in-flight page
   * every time somebody opened a properties card — and a cancelled page is explicitly *not* an
   * error, so the Log tab would just go quiet with nothing reported anywhere. Rust walks
   * `cide_git::log` directly instead, bounded small enough that there is nothing to cancel.
   */
  pathProperties: (project: ProjectId, path: string) =>
    invoke<FilePropertiesGit | null>('file_properties_git', { project, path }),

  /**
   * Annotate one file.
   *
   * `contents` is the editor's buffer and is sent **only when the tab is dirty** — passing it
   * costs a copy of the file over the wire, and omitting it on a dirty tab attributes every line
   * after an unsaved insertion to the wrong commit, which in a gutter beside live text is a
   * per-line falsehood rather than a stale view. `null` lets Rust read the file it can already
   * see.
   */
  blame: (
    project: ProjectId,
    repo: RepoId,
    path: string,
    contents: string | null = null,
    request: BlameRequest = BLAME_DEFAULT,
  ) => invoke<BlameFile>('git_blame', { project, repo, path, contents, request }),

  /** The parent of `rev` as it touched `path`. `null` is the end of the walk, not a failure. */
  blameParent: (project: ProjectId, repo: RepoId, path: string, rev: string) =>
    invoke<BlameParent | null>('git_blame_parent', { project, repo, path, rev }),
}

/* -----------------------------------------------------------------------------------------
 * The task tracker: `.cide/tasks.json`, and the event that says it moved. (M18)
 *
 * Its own contiguous block at the foot of the file with its own `import type`, per the
 * append-only house rule — and the listener is its own exported object rather than a member of
 * `events` for the reason stated on `onSessionAwaiting`: appending cannot reach inside an
 * object literal that was closed hundreds of lines ago, so a new event either sits beside
 * `events` or the rule breaks. `fsEvents` is the precedent.
 *
 * `tasks` and not `task`, and deliberately not folded into `claudeTasks` above — that
 * namespace is the *headless one-shot* surface (`claude -p`), which shares nothing with this
 * but four letters.
 *
 * **Every mutation answers with the whole board**, which is `git`'s argument in this file
 * restated: a call answering `{ok: true}` would be followed at once by a second asking what
 * happened, and the frame in between shows a list that is visibly wrong. It also means a
 * mutation needs no `hydrate()` follow-up and no wait for the broadcast to come back round.
 * --------------------------------------------------------------------------------------- */
import type { TaskBoard, TaskDetail, TaskEdit, TaskId, TaskNew, TaskResponse, TaskProposalCreated, TaskDispatchStatus } from './generated'

export const tasks = {
  dispatchStatus: (project: ProjectId, task: TaskId, agent: string | null = null) =>
    pendingCommand('task_dispatch_status', () => invoke<TaskDispatchStatus | null>('task_dispatch_status', { project, task, agent }), null),
  /**
   * The board as it stands, or `null` in a build whose backend has no such handler.
   *
   * **Through `pendingCommand`, and that is not defensive habit.** This is called from a render
   * effect (`tasksStore.attach`, which `App.tsx` runs on every project switch). Tauri answers an
   * unregistered command with a *rejected promise*, an unhandled rejection out of an effect
   * unmounts the whole tree under React 19, and the user's window goes blank — not the sidebar,
   * the window. `useDiagnostics.refresh` is wired exactly this way and for exactly this reason.
   *
   * `null` is therefore "this build cannot answer", which the store turns into `BOARD_UNKNOWN`
   * — *nobody has looked* — and never into `absent`, which is a claim about the user's project
   * that nothing checked.
   */
  board: (project: ProjectId) =>
    pendingCommand('tasks_board', () => invoke<TaskBoard>('tasks_board', { project }), null),

  /**
   * One whole task: the row joined to its body, log, history and files. (M68)
   *
   * The board carries rows, so this is how the card gets the rest. `null` is an **ordinary**
   * answer — the task has gone, which happens when another window deletes the one you have open —
   * and it is also what a build with no such handler answers, for `board`'s reason: this is called
   * from a render effect and a rejection out of one blanks the window under React 19. Both mean
   * *nothing to draw content from*, and `TaskDetailHost` keeps the pending card up rather than
   * claiming the task is empty.
   */
  get: (project: ProjectId, task: TaskId) =>
    pendingCommand(
      'task_get',
      () => invoke<TaskDetail | null>('task_get', { project, task }),
      null,
    ),

  /**
   * Which task ids match the search box. (M68)
   *
   * In Rust because the text is: a query runs over the id, the title **and the body**, and the
   * body left the board when the board stopped being two megabytes of JavaScript source per
   * window per mutation. `cide_tasks::search` is the one definition of a hit.
   *
   * `null` in a build that cannot answer, which the panel reads as *no query* — showing everything
   * rather than narrowing to nothing. A search box that silently matched no task would draw
   * `No tasks match "…"` over a board that contains it, which is the confident false negative the
   * panel's three separate empty screens exist to prevent.
   */
  search: (project: ProjectId, query: string) =>
    pendingCommand(
      'task_search',
      () => invoke<readonly TaskId[]>('task_search', { project, query }),
      null,
    ),

  /*
   * The three mutations are **not** wrapped, and the asymmetry is the design.
   *
   * They are user gestures — a click on New task, a status segment, a comment — and a gesture
   * that silently does nothing is the failure this project has paid for repeatedly. A rejection
   * here reaches the caller, which is where it can be shown; swallowing it would leave the panel
   * painting the pre-click board with no way for anyone to find out why.
   */

  /** Create a task, and with it `.cide/tasks.json` if the project has none. */
  create: (req: TaskNew) => invoke<TaskBoard>('task_new', { req }),
  createWithProposal: (req: TaskNew) => invoke<TaskProposalCreated>('task_new_with_proposal', { req }),
  /** Propose a change for an existing task, in a run tab; the agent links it back. */
  propose: (project: ProjectId, task: TaskId, planMode: boolean | null) =>
    invoke<import('./generated').RunId>('task_propose', { project, task, planMode }),

  /** One mutation of one task. `TaskEdit` is an enum, not a patch — see its Rust doc. */
  edit: (project: ProjectId, task: TaskId, edit: TaskEdit) =>
    invoke<TaskBoard>('task_edit', { project, task, edit }),

  remove: (project: ProjectId, task: TaskId) => invoke<TaskBoard>('task_delete', { project, task }),

  /*
   * The user answering a task that waits for them (M132): accept, send back with a note, or
   * answer its open question. Not `edit`, because it is more than a mutation — send back and
   * answer continue the role's own run (`hand_back_to_run`), and accept is the one road by
   * which a user-accepted task becomes done. Unwrapped, for the mutations' reason above.
   */
  respond: (project: ProjectId, task: TaskId, response: TaskResponse) =>
    invoke<TaskBoard>('task_respond', { project, task, response }),
}

/**
 * The tracker changed — for anyone: this window, another window, or an agent through the
 * orchestration MCP server.
 *
 * Carries the **whole board plus a `rev`**, which is `workspace_changed`'s arrangement and it
 * is here for `workspace_changed`'s reason: `.cide/tasks.json` genuinely has several writers, so
 * two snapshots can arrive out of order and a receiver that painted the last one to land would
 * show a board behind the click that changed it. `TasksPanel/model.ts`'s `newerBoard` is the
 * drop rule; the `rev` on the envelope duplicates the one inside a `ready` board, and the store
 * reads the board's own.
 *
 * A standalone object rather than a member of `events`, per the block header.
 */
export const taskEvents = {
  onDispatchFeedback: (handler: (status: TaskDispatchStatus) => void) =>
    listen<TaskDispatchStatus>('cide://task-dispatch-feedback', (e) => handler(e.payload)),
  onApplyStarted: (handler: (project: ProjectId, change: string, run: import('./generated').RunId | null, error: string | null) => void) =>
    listen<{ project: ProjectId; change: string; run: import('./generated').RunId | null; error: string | null }>('cide://task-apply-started', (e) =>
      handler(e.payload.project, e.payload.change, e.payload.run, e.payload.error),
    ),
  onChanged: (handler: (project: ProjectId, board: TaskBoard, rev: bigint) => void) =>
    listen<{ project: ProjectId; rev: bigint; board: TaskBoard }>('cide://tasks-changed', (e) =>
      handler(e.payload.project, e.payload.board, e.payload.rev),
    ),
}

/* -----------------------------------------------------------------------------------------
 * The commit log, one commit's contents, and diffs between revisions. (M18)
 *
 * Appended as its own block with its own `import type`, per the append-only rule at the top of
 * this file.
 *
 * `page` is one command for both the Log tab and a per-file History tab, because the two differ
 * by exactly one field of the query — `path`. Keeping them one call is what stops the two lists
 * drifting into two answers for "which commits touched this".
 * --------------------------------------------------------------------------------------- */
import type {
  CommitDetail,
  CommitLineCounts,
  CommitPage,
  LogQuery,
  LogScope,
  ResolvedRev,
  RevSide,
  RevisionBlob,
  RevisionDiff,
  RevisionRange,
} from './generated'

/**
 * A query over one repository's HEAD, newest first, with no filters.
 *
 * Spread and overridden rather than built field by field at each call site: `LogQuery` has
 * thirteen fields and `deny_unknown_fields` on the Rust side, so a caller that forgets one gets a
 * deserialisation failure rather than a default. One place to add the fourteenth.
 */
export function logQuery(scope: LogScope, over: Partial<LogQuery> = {}): LogQuery {
  return {
    scope,
    refs: { kind: 'head' },
    cursor: { kind: 'newest' },
    path: null,
    follow: false,
    simplify: 'default',
    firstParent: false,
    author: null,
    text: null,
    // Zero asks Rust for its own default rather than pinning one here: `log::LIMIT_DEFAULT` and
    // `SCAN_DEFAULT` are the authority, and a second copy on this side would be the one that
    // goes stale.
    limit: 0,
    scanLimit: 0,
    graph: true,
    graphLanes: 16,
    ...over,
  }
}

export const gitLog = {
  /* `page` lived here until the walk became cancellable and needed the tool tab it belongs to.
   * It is `logWalk.page` now, at the foot of this file — one call, not two wrapping one command,
   * because `git_log` grew a required argument and a second entry point without it could only
   * ever send `undefined`. Its doc comment moved with it. */

  /** One commit's message and changed files. `parent` picks which parent a merge diffs against. */
  detail: (project: ProjectId, repo: RepoId, rev: string, parent: number | null = null) =>
    invoke<CommitDetail>('git_commit_detail', { project, repo, rev, parent }),

  /** The `+`/`-` counts a capped detail left uncounted. See `show::MAX_COUNT_FILES`. */
  lineCounts: (
    project: ProjectId,
    repo: RepoId,
    rev: string,
    paths: string[],
    parent: number | null = null,
  ) => invoke<CommitLineCounts>('git_commit_line_counts', { project, repo, rev, parent, paths }),

  /** One file's diff between two revisions. */
  diff: (project: ProjectId, repo: RepoId, path: string, next: RevSide, prev: RevSide) =>
    invoke<RevisionDiff>('git_diff_revision', { project, repo, path, new: next, old: prev }),

  /** The changed-file list for an arbitrary pair. Not a `ChangesTree` — see the command. */
  diffFiles: (project: ProjectId, repo: RepoId, next: RevSide, prev: RevSide) =>
    invoke<RevisionRange>('git_diff_revision_files', { project, repo, new: next, old: prev }),

  /** One file's bytes as one commit left them. */
  fileAt: (project: ProjectId, repo: RepoId, path: string, rev: string) =>
    invoke<RevisionBlob>('git_file_at_revision', { project, repo, path, rev }),

  /**
   * Resolve anything `git rev-parse` accepts.
   *
   * Called before a name is persisted into a tab, so the tab stores the oid it resolved to: a
   * tab holding `main` would name a different tree tomorrow, which is exactly the staleness
   * `DiffSpec` refuses to carry.
   */
  resolve: (project: ProjectId, repo: RepoId, spec: string) =>
    invoke<ResolvedRev>('git_resolve_rev', { project, repo, spec }),
}

/* -----------------------------------------------------------------------------------------
 * Subagents: the roster, the per-project switch, and the event that says either moved. (M18)
 *
 * Its own contiguous block at the foot of the file with its own `import type`, per the
 * append-only house rule — and the listener is its own exported object rather than a member of
 * `events`, for the reason stated on `onSessionAwaiting`: appending cannot reach inside an
 * object literal that was closed a thousand lines ago, so a new event either sits beside
 * `events` or the rule breaks. `taskEvents` directly above is the precedent this mirrors.
 *
 * `agents` and not `agent`, and deliberately not folded into `session` above: a run *is* a
 * session once it has a child, but this namespace is about the roles a project defines and the
 * switch that lets any of them start, which is a per-project file rather than a process.
 * --------------------------------------------------------------------------------------- */
import type { AgentRoster, OrchestrationConfig, OrchestrationPatch } from './generated'

export const agents = {
  /**
   * What cide knows about this project's subagents, or `null` in a build with no such handler.
   *
   * **Through `pendingCommand`, and that is not defensive habit** — it is the same reason
   * `tasks.board` gives one block up. This is called from a render effect (`agentsStore.attach`,
   * which `App.tsx` runs on every project switch). Tauri answers an unregistered command with a
   * *rejected* promise naming it, an unhandled rejection out of an effect unmounts the whole
   * tree under React 19, and what the user gets is a blank window rather than a blank sidebar.
   *
   * `null` is therefore "this build cannot answer", which the store turns into `ROSTER_UNKNOWN`
   * — *nobody has looked* — and never into `disabled`, which is a claim about the user's project
   * that nothing checked, printed above a button that commits a file.
   */
  roster: (project: ProjectId) =>
    pendingCommand('agents_roster', () => invoke<AgentRoster>('agents_roster', { project }), null),

  /** The project's `.cide/config.json`, defaults and all. `null` for `roster`'s reason. */
  config: (project: ProjectId) =>
    pendingCommand(
      'agents_config_get',
      () => invoke<OrchestrationConfig>('agents_config_get', { project }),
      null,
    ),

  /**
   * Write a patch into `.cide/config.json`, creating it. Answers the config as it now stands.
   *
   * **Awaited by the caller and deliberately not wrapped**, which is the exact opposite of how
   * `settings.set` a few hundred lines up is called: every caller of that one spells it
   * `void settingsApi.set(patch).catch(() => {})`, and it can afford to, because a
   * `cide://workspace-changed` snapshot follows every settings write — a switch whose write
   * failed flicks back on its own, one round trip later, with no code needed to make it. There
   * is no such snapshot for a per-project file, so nothing in the window would ever contradict
   * a write that did not happen.
   *
   * It also writes a **tracked file into the user's repository** — the one gesture in this
   * feature that changes what their next commit contains — so a silent failure here is a user
   * pressing *Enable subagents* and being told nothing at all. The rejection reaches the store,
   * which reaches `notifyFailure`.
   */
  setConfig: (project: ProjectId, patch: OrchestrationPatch) =>
    invoke<OrchestrationConfig>('agents_config_set', { project, patch }),
}

/**
 * The roster moved — a role file was edited, a run started, a phase changed, the switch flipped.
 *
 * Carries the **whole roster** and, unlike `cide://tasks-changed`, **no `rev`** — and it needs
 * none. The registry is one in-process writer behind one lock, so emits leave in the order the
 * state took, and the last one to arrive is by construction the newest. `.cide/tasks.json` has
 * several writers (two windows, and every agent through the MCP server), which is why that
 * board carries a counter and `newerBoard` drops what is not strictly newer; there is nothing
 * here for such a rule to compare.
 *
 * Because the payload is whole, the store `adopt`s it rather than scheduling a re-ask:
 * answering an event that just told you the answer with a round trip asking for it is a
 * question with a known answer. `cide://diagnostics` is a *hint* and coalesces for that reason;
 * this is not one.
 *
 * A standalone object rather than a member of `events`, per the block header.
 */
export const agentEvents = {
  onChanged: (handler: (project: ProjectId, roster: AgentRoster) => void) =>
    listen<{ project: ProjectId; roster: AgentRoster }>('cide://agents-changed', (e) =>
      handler(e.payload.project, e.payload.roster),
    ),
}

/* -----------------------------------------------------------------------------------------
 * Opening a historical diff as a tab. (M18)
 *
 * Its own block at the end, per the append-only rule.
 *
 * Separate from `gitDiff` above — which opens a *working-tree* diff — because the two live in
 * different preview slots and must not share one. The git changes tree and the log's changed-file
 * list are on screen at the same time, so a single slot would mean clicking a file in the log
 * throwing away the working diff the user was staging from: the mirror image of the thirty-tab
 * report `tab_retarget_diff` was written to fix. `cide_core::workspace::PreviewSlot` derives which
 * slot a tab is in from its origin, and `retarget_diff` refuses to move a tab across families —
 * re-pointing a working diff at a revision would put a Stage button over a diff of two commits.
 * --------------------------------------------------------------------------------------- */
import type { RevSide as RevSideArg } from './generated'

export const revisionDiff = {
  /**
   * Double-click in a commit's changed-file list: a **kept** tab, titled `main.rs @ a1b2c3d`.
   *
   * Keyed on all four of `(repo, path, new, old)`, unlike `gitDiff.openTab`, which deliberately
   * omits the side. A working-tree tab *switches sides in place*, so the side is a mode of one
   * tab; a revision pair **is** the tab's identity, and two comparisons of one file are two
   * different documents.
   */
  openTab: (
    project: ProjectId,
    repo: RepoId,
    path: string,
    next: RevSideArg,
    prev: RevSideArg,
    oldPath: string | null = null,
  ) =>
    invoke<TabId>('tab_open_revision_diff', {
      project,
      repo,
      path,
      new: next,
      old: prev,
      oldPath,
    }),

  /** Single click while a revision diff is already up: reuse the revision preview slot. */
  retargetTab: (
    project: ProjectId,
    repo: RepoId,
    path: string,
    next: RevSideArg,
    prev: RevSideArg,
    oldPath: string | null = null,
  ) =>
    invoke<TabId>('tab_retarget_revision_diff', {
      project,
      repo,
      path,
      new: next,
      old: prev,
      oldPath,
    }),
}

/* -----------------------------------------------------------------------------------------
 * The commit actions: revert, cherry-pick, reset, tag, and checking out a commit. (M18)
 *
 * One appended block at the very end with its own `import type`, per the append-only rule
 * stated four times at the top of this file — it has conflicted in five consecutive rounds.
 *
 * # Why a namespace of its own and not fields on `git`
 *
 * Everything in `git` answers with a `ChangesTree`, because every one of those calls moves a
 * tri-state checkbox in the commit panel and a caller that got `{ok: true}` would have to ask
 * a second time — with a visibly wrong tree on screen in between. **These answer with an
 * outcome instead**: the interesting result of a reset is *what it dropped*, of a replay
 * *which commit it made*, of a tag *whether it moved one that already existed*, and none of
 * that survives being flattened into a status walk. The panel is not left stale — Rust
 * broadcasts `cide://git-status` after each of the five mutating ones, which is the channel
 * the panel, the file tree and the activity rail's badge already listen on. So the two
 * namespaces are two different questions, and mixing them would make the return type of a
 * `git.*` call something a caller has to look up.
 *
 * `resetPreview` is the exception that proves it: a read, no broadcast, and its own call
 * rather than a field of the request, because the dialog's Hard row says *"DISCARD 3 changed
 * files"* and has to **name all three** before the user commits to anything.
 *
 * # Nothing here may swallow a rejection
 *
 * A `GitError` is `{kind, detail}` with no `message`, so `String(error)` is `[object Object]`
 * and `error.message` is `undefined` — which is how an action that refused for a good, stated
 * reason ends up looking like a button wired to nothing. That is the bug `check:branches`
 * exists for. `chrome/branchModel.ts::explain` turns the tagged object into the sentence
 * (`replayWouldConflict` names the paths, `tagExists` names where the tag points *now*,
 * `mergeNeedsMainline` is the question the dialog has to ask), and `chrome/Failures.tsx` is
 * the surface. Every caller either catches and `explain`s, or rethrows an `Error` carrying
 * that sentence so the one `unhandledrejection` listener reports it.
 *
 * `ProjectId`, `RepoId` and `CheckoutMode` are already in scope from the blocks above — ES
 * imports are module-wide — so only the types new to this block are imported here.
 * --------------------------------------------------------------------------------------- */
import type {
  DetachOutcome,
  RenameCommitPreview,
  ReplayOutcome,
  ReplayRequest,
  ResetOutcome,
  ResetPreview,
  ResetRequest,
  TagOutcome,
  TagRequest,
} from './generated'

export const commitActions = {
  renameCommitPreview: (project: ProjectId, repo: RepoId, target: string) =>
    invoke<RenameCommitPreview>('git_rename_commit_preview', { project, repo, target }),

  renameCommit: (
    project: ProjectId,
    repo: RepoId,
    target: string,
    subject: string,
    expected: RenameCommitPreview,
  ) => invoke<string>('git_rename_commit', { project, repo, target, subject, expected }),

  /**
   * Apply a commit's patch **inverted** onto HEAD — the log's *Revert*.
   *
   * Not the Git panel's *Rollback*, which throws uncommitted work away. `request.mode` chooses
   * between committing straight away and leaving the inverse in the working tree for the user
   * to read first, which is IDEA's default and the safer one for a revert.
   *
   * `request.mainline` is required for a merge and refused for anything else, and it is
   * deliberately not defaulted: *revert this merge* without saying which side to keep reverts
   * either an entire feature branch or none of it, with no way to tell which you got until you
   * read the diff. The refusal (`mergeNeedsMainline`) carries the parents, so the dialog can ask.
   */
  revert: (project: ProjectId, repo: RepoId, request: ReplayRequest) =>
    invoke<ReplayOutcome>('git_revert', { project, repo, request }),

  /**
   * Apply a commit's patch **as it stands** onto HEAD — the log's *Cherry-pick*.
   *
   * Its own call rather than an op argument shared with `revert`, even though Rust runs both
   * through one implementation: a caller that passed the wrong enum would revert where it meant
   * to cherry-pick, and there is no undo for that.
   */
  cherryPick: (project: ProjectId, repo: RepoId, request: ReplayRequest) =>
    invoke<ReplayOutcome>('git_cherry_pick', { project, repo, request }),

  /**
   * What each kind of reset would discard. **Touches nothing, and broadcasts nothing.**
   *
   * Call this before opening the confirmation, not while closing it. It carries the dropped
   * commits (capped in Rust at ten, with `moreDropped` for the rest), the `staged` list a Mixed
   * reset costs, the `dirty` list a Hard one destroys, `commitsGained` so a reset *forward* is
   * described as what it is, and `useStagingArea` — which is what makes a mixed reset cost a
   * hand-built `git add -p` selection rather than a derived index.
   *
   * `target` is a full oid from a log row. It is the only member here that takes a bare string
   * rather than a request object, because it is the only one with nothing else to decide.
   */
  resetPreview: (project: ProjectId, repo: RepoId, target: string) =>
    invoke<ResetPreview>('git_reset_preview', { project, repo, target }),

  /**
   * Move HEAD — and, per `request.kind`, the index and the working tree.
   *
   * **`hard` destroys uncommitted work and Rust will not ask.** `request.shelveFirst` is the
   * offer that belongs beside the red button: name a shelf and the working tree is captured
   * into it *before* the reset, with the whole `ShelfEntry` coming back on the outcome so the
   * toast can offer *Unshelve* without a second round trip.
   *
   * `force` is the second click, after a dialog has listed what is at stake: it proceeds past
   * the external-staging guard (which fires for `mixed` and `hard` and not for `soft`) and past
   * a dirty tree. It does **not** proceed past a rebase or merge in progress, and no flag does.
   */
  reset: (project: ProjectId, repo: RepoId, request: ResetRequest) =>
    invoke<ResetOutcome>('git_reset', { project, repo, request }),

  /**
   * Create — or, with `request.force`, move — a tag.
   *
   * `request.message` is `null` for a lightweight tag and a string for an annotated one. Which
   * field is present *is* the choice, so the two cannot disagree; it is not cosmetic, because
   * `git describe` and most release tooling ignore lightweight tags.
   *
   * Rejects with `tagExists`, which carries **where that tag points now** and not merely that
   * the name is taken — that oid is the whole of the question the user is being asked, and
   * `force` is what they send back after reading it. Pushing the tag is not part of this, on
   * purpose: a `git push refs/tags/<name>` is not undoable by the person who ran it.
   */
  tag: (project: ProjectId, repo: RepoId, request: TagRequest) =>
    invoke<TagOutcome>('git_tag_create', { project, repo, request }),

  /**
   * Check out a commit, which necessarily detaches HEAD.
   *
   * Separate from `branch.checkout` and answering a `DetachOutcome`, because `CheckoutOutcome`'s
   * `branch` field is *the branch you are now on* and `branchModel.checkoutNote` puts it
   * straight into "Switched to {branch}" — a short oid there reads as a branch name, and a
   * detached HEAD mistaken for a branch is how a day's commits end up on no ref. What comes
   * back instead carries `previous`: the way back, which is the thing a detached user least
   * often works out for themselves and the one the toast should offer.
   *
   * `mode` is `'refuse'` on the first attempt, always — the same three-state answer a branch
   * switch takes. The rejection carries the paths in the way; `'stash'` and `'stashAndRestore'`
   * are what the user's answer to that sends back.
   */
  checkoutDetached: (
    project: ProjectId,
    repo: RepoId,
    revision: string,
    mode: CheckoutMode = 'refuse',
  ) => invoke<DetachOutcome>('git_checkout_detached', { project, repo, revision, mode }),
}

/* -----------------------------------------------------------------------------------------
 * Running a subagent: dispatch, stop, pause, resume, and open one into a pane. (M18)
 *
 * Its own contiguous block at the foot of the file with its own `import type`, per the
 * append-only house rule stated at the top — appending cannot reach inside the `agents` object
 * literal several hundred lines above, and that literal is the exact hunk that conflicts when
 * two rounds land in the same week.
 *
 * # Why a second namespace rather than three more fields on `agents`
 *
 * `agents` answers questions about **files in the project**: the roster derived from
 * `.cide/agents/*.md`, and the switch in `.cide/config.json`. These act on the **run
 * registry** — a process-global thing that outlives the panel, the window and the project tab
 * — and `cmd/agents.rs` splits its own ten commands along exactly that line. Keeping the two
 * apart on this side means the answer to "does this call touch the user's repository" is
 * visible at the call site.
 *
 * # None of them goes through `pendingCommand`, and that is the design
 *
 * `agents.roster` and `agents.config` are wrapped because they are called from a render effect,
 * where a rejected promise unmounts the tree under React 19. These are **user gestures** — a
 * click on Dispatch, on ⏹, on ⏸, on ▶, on Open, on *Retry turn* — and a gesture that silently
 * does nothing is the failure this project has paid for most often. `tasks.create`/`edit`/
 * `remove` state the same asymmetry one block up. The rejection reaches `agentsStore`, which
 * reaches `notifyFailure`.
 * --------------------------------------------------------------------------------------- */
import type { DispatchRequest, RunId, RunOpen } from './generated'

export const agentRuns = {
  /**
   * Put a run on its role's queue, and answer the id it was given.
   *
   * **It returns as soon as the run is enqueued and does not wait for it** — not even for the
   * spawn, let alone the turn. That is `cmd::agents::agents_dispatch`'s stated rule and it is
   * this application's `openDiff` invariant restated: a dispatch is reachable from inside the
   * orchestrator's own turn, so a call that waited would let one subagent stuck in a permission
   * prompt freeze the session that dispatched it.
   *
   * The consequence for the panel is that **there is nothing here to hang a spinner on**. The
   * resolved promise means "the queue has it", which is a fact already on screen one
   * `cide://agents-changed` later as a Queued row; a progress indicator tied to this call would
   * finish while the run had not started, which is a worse lie than no indicator at all.
   *
   * `request.task` is optional on the wire and the panel nonetheless always fills it — see
   * `DispatchRequest::task`'s Rust doc: a run with no task is a run the Tasks panel cannot
   * account for. The orchestrator's `cide_agent_dispatch` may omit it (M40), and such a run
   * stands in the project root rather than a worktree. `request.notify` is left unset here,
   * which Rust reads as the primary pane: a click has no session of its own to name.
   */
  dispatch: (request: DispatchRequest) => invoke<import('./generated').DispatchResult>('agents_dispatch', { request }),

  /**
   * End a run **now**: cancel it if it is still queued, kill its child if it has one.
   *
   * # This is the outright kill, and `cide_agent_stop` is not — on purpose
   *
   * Since M67 the MCP tool an orchestrator calls *asks* a run to wind down first: it interrupts
   * the turn, tells the run why it is being stopped, and gives it the project's
   * `agents.stopGraceSecs` to write what it finished and what it was part-way through onto its
   * task before killing it. This button does none of that. Two routes to one word meaning two
   * things is normally the split `openPushDialog` exists to prevent, and it is deliberate here:
   * a person pressing Stop on a run they are watching wants it stopped, and has the row in
   * front of them to see that it was.
   *
   * If this ever grows a wind-down, the way to force is a **second press** on an
   * already-stopping row — `stop_route` in `cide_app::agents` already answers `Kill` for that —
   * and not a modifier, which would be an undiscoverable gesture for a destructive act.
   *
   * Answers nothing, unlike every mutation in `tasks` — there is no roster to hand back,
   * because a stop is not the only writer of one: the registry broadcasts
   * `cide://agents-changed` when the state actually takes, which is after the child has died
   * rather than when the request was accepted. A roster returned from here would be the one
   * from *before* the kill landed.
   */
  stop: (project: ProjectId, run: RunId) => invoke<void>('agents_stop', { project, run }),

  /**
   * Close this project's dispatch queue and freeze its children — or freeze one run.
   *
   * # One command with a nullable `run`, not two named ones
   *
   * `run` omitted (or `null`) is the **project scope**: the queue is shut *and* every live run
   * is frozen, along with the project's own console session. A run id freezes that one child.
   * They are one command because the two scopes share a queue, a signal ladder and a refusal
   * path, and splitting them would put two implementations of one refusal on the wire —
   * `cmd::agents::agents_pause` makes the argument in full, and `agents_stop` already makes the
   * same one about covering a queued run and a live one.
   *
   * The consequence the caller has to know about: **the project scope freezes the pane the user
   * is typing in.** Resume therefore has to be reachable from somewhere that is not that pane —
   * the Agents panel, and the `agents.resume` palette row — or the user has frozen their own
   * console with no way back. See `AgentRegistry::pause`.
   *
   * `null` is sent explicitly rather than omitted, because serde's `Option<RunId>` reads a
   * missing key and a `null` the same way and an explicit one keeps the two scopes visible at
   * the call site.
   */
  pause: (project: ProjectId, run: RunId | null = null) =>
    invoke<void>('agents_pause', { project, run }),

  /**
   * `SIGCONT`, reopen the queue, drain it. The mirror of `pause`, including its scope rule.
   *
   * A run frozen long enough that its turn may have died is watched for a few seconds afterwards
   * and, if nothing stirs, offered a retry through `AgentRun.staleTurn` — a field on the run and
   * not an event, so a window opened after the resume shows the same warning as the one that
   * asked for it. That offer is a *suspicion*, never a re-dispatch; `retryTurn` is how it is
   * taken.
   */
  resume: (project: ProjectId, run: RunId | null = null) =>
    invoke<void>('agents_resume', { project, run }),

  /**
   * Take the stale-turn offer and re-send the run's last dispatched prompt.
   *
   * **This spends a turn.** That is the whole reason it is a wrapper of its own rather than a
   * boolean on `ackStaleTurn`: a boolean between the user and a call that costs them money is
   * the wrong shape, and it makes the two answers to one question — *retry* and *leave it* —
   * indistinguishable at every call site, in the palette and in a log. `cmd/agents.rs` carries
   * the same paragraph, and the two are deliberately two commands on the wire as well.
   *
   * Refused with a sentence when the run carries no offer, so a double press sends one prompt
   * and is told about the second.
   */
  retryTurn: (project: ProjectId, run: RunId) =>
    invoke<void>('agents_retry_turn', { project, run }),

  /** Take the stale-turn offer off a run and do nothing else. The *leave it* answer. */
  ackStaleTurn: (project: ProjectId, run: RunId) =>
    invoke<void>('agents_ack_stale_turn', { project, run }),

  /**
   * The Tasks panel's **Plan tasks**: open the planning tab the quiet-project timer opens, now.
   * (M88) **This spends a turn.**
   *
   * Not through `pendingCommand`, `integrate`'s reason: a click that silently does nothing is
   * the failure this feature has paid for most. Rust refuses with a sentence — subagents off, or
   * the active milestone already met and waiting on the user — for `notifyFailure`. Resolves once
   * the tab is open, which can be minutes when a stale milestone gate has to run first.
   */
  planNow: (project: ProjectId) => invoke<void>('agents_plan_now', { project }),

  /**
   * What pressing **Open** on a run should do — a *question*, never a pane. (M42)
   *
   * Rust answers from the two facts only it has: whether the registry still holds a live child
   * for the run (mirror it), and whether the harness can put itself back on the conversation
   * from the run's directory (`claude --resume` in the worktree, or the opencode TUI on its
   * `ses_…` — `continue`). The pane itself is still built by the gesture in
   * `ui/src/sidebar/AgentsPanel/openRun.ts`, through `addRow` with the intent this names,
   * because `addRow` calls `rememberSpawnPlan` before `hydrate()` and that is what makes
   * `TerminalPane` set `PaneHost.mirrored` for a mirror and leave it unset for a continuation.
   * A pane built by a *command* arrives over `cide://workspace-changed` with no spawn plan, the
   * flag stays unset, and `closePane` kills the agent's child on the way out — which is why
   * there is no `openPane` wrapper here and never will be. See `cmd/agents.rs`, which carries
   * the long version beside the deleted `agent_open_pane`.
   */
  open: (project: ProjectId, run: RunId) => invoke<RunOpen>('agents_run_open', { project, run }),
}

/* -----------------------------------------------------------------------------------------
 * A file as one commit left it: `TabKind::Revision`. (M18)
 *
 * One appended block at the very end with no `import type` of its own — `ProjectId`, `RepoId`
 * and `TabId` are already in scope from the header and a second import of them would be a
 * duplicate identifier — per the append-only house rule stated four times at the top of this
 * file. It has conflicted in five consecutive rounds.
 *
 * # Why this is not a member of `revisionDiff`
 *
 * That namespace is *comparisons*: `(repo, path, new, old)`, a pair of trees, a tab whose whole
 * subject is what changed. This one names a single point — `(repo, path, rev)` — and produces a
 * read-only **buffer**, not a patch. Folding it in would put two different tab kinds behind one
 * object and invite the first reader to assume `revisionDiff.*` all answer with diffs.
 *
 * There is deliberately **no `retargetTab`**. A revision tab has no preview slot and no
 * single-click gesture that mints one: the only ways to open one are the blame popup's
 * *Annotate previous revision* and a crumb in a revision pane's own trail, and both are
 * deliberate. `cide_core::workspace::PreviewSlot` is derived from a `DiffOrigin`, which this
 * kind does not have — so a scratch revision tab is not merely unimplemented, it is
 * unrepresentable, and that is the right answer rather than a gap.
 * --------------------------------------------------------------------------------------- */

export const revisionFile = {
  /**
   * Open a read-only tab for `path` as `rev` left it, or activate the one already showing it.
   *
   * `rev` must already be a **full oid**. `HEAD~3` resolves to a different commit tomorrow and
   * this value is persisted into the tab; `gitLog.resolveRev` is what goes in front of anything
   * a user typed. Every caller today hands over an oid Rust produced (`BlameParent.rev`, or a
   * crumb read back off the tab), so nothing resolves at this call site.
   *
   * `from` is the walk that led here — newest **last**, `rev` itself excluded, which is the
   * order `TabKind::Revision::from` documents and the order the pane's crumb strip draws left to
   * right. Rust normalises it (`cide_core::workspace::revision_chain`) rather than trusting it:
   * a walk that goes back through a merge and down the other parent rejoins, and an un-deduped
   * chain grows by one entry per lap in a file that is written to disk.
   *
   * Open-or-activate is keyed on `(repo, path, rev)` and **not** on `from` — two routes to one
   * commit are one document — and the chain of the tab that already exists wins. So passing a
   * longer walk here never lengthens an open tab's trail, and calling this with the tab's own
   * `(rev, from)` is exactly "activate me", which is what the current crumb does.
   */
  openTab: (
    project: ProjectId,
    repo: RepoId,
    path: string,
    rev: string,
    from: readonly string[] = [],
  ) => invoke<TabId>('tab_open_revision', { project, repo, path, rev, from }),
}

/* -----------------------------------------------------------------------------------------
 * Taking a role's finished work into your own branch. (M18)
 *
 * Its own contiguous block at the foot of the file with its own `import type`, per the
 * append-only house rule stated at the top — the two agent namespaces above were both closed
 * hundreds of lines ago and appending cannot reach inside either literal.
 *
 * # Why it is neither `agents` nor `agentRuns`
 *
 * `agents` answers questions about **files in the project**; `agentRuns` acts on the **run
 * registry**. This does neither: it merges a git branch into the branch the user has checked
 * out, which is the one gesture in this feature that rewrites their working tree and adds a
 * commit to their history. Putting it beside `dispatch` and `stop` would hide, at the call
 * site, that this is the call which touches the repository — and that distinction is the
 * reason `agents` and `agentRuns` were split in the first place.
 *
 * # Why the outcome type is written out here by hand
 *
 * `cide_git::worktree::Integration` is not a wire type and `cide-ipc` does not carry a copy, so
 * `cmd/agents.rs` declares a plain `serde::Serialize` local to itself — the pattern
 * `ClaudeCliSupport` established and documents further up this file. Nothing generates this
 * TypeScript; it moves with the Rust by hand, and `agents_integrate`'s own
 * `serialising_keeps_the_three_answers_apart` test pins the JSON these three arms mirror.
 *
 * The three arms must stay three arms. "Nothing to do", "merged, here is the commit" and
 * "refused, and here are the conflicting paths" are three different sentences with three
 * different next actions, and any collapse of two of them — a boolean, an empty `paths` meaning
 * success — reaches the user as a refusal that looks like a no-op.
 * --------------------------------------------------------------------------------------- */
import type { AgentId } from './generated'

/** What `agentWorktree.integrate` did, or refused to do. Mirrors `cmd::agents::AgentIntegration`. */
export type AgentIntegration =
  /** The role's branch holds nothing this checkout lacks. Nothing was merged, and nothing needed to be. */
  | { kind: 'upToDate' }
  /** It landed. `commit` is the full oid — a merge commit, or the tip a fast-forward moved to. */
  | { kind: 'merged'; commit: string; files: number }
  /**
   * Refused, **having changed nothing at all**.
   *
   * `cide_git::worktree::integrate` computes the merge in memory and asks `has_conflicts` before
   * a byte is written, so the user's checkout is exactly as it was. `paths` is the entire value
   * of that refusal: a conflict reported without them is a dead end, which is why every caller
   * of this is expected to put them in front of the user rather than count them.
   */
  | { kind: 'conflicts'; paths: string[] }

export const agentWorktree = {
  /**
   * Merge one of the role's worktree branches into the branch this project's root has checked
   * out: `cide/<agent>-<task>` when `task` names one — worktrees are per (role, task), so a
   * task's work lives on its own branch — or `cide/<agent>` when it does not: the base branch
   * task-less dispatches committed to before M40. Since then a run with no task stands in the
   * project root and mints no branch, so that arm only reaches work an older cide left there.
   *
   * **Not through `pendingCommand`**, like every other user gesture in this feature and unlike
   * `agents.roster`: this is a click, and a click that silently does nothing is the failure this
   * project has paid for most often. Rust refuses with a sentence — the project is not a
   * repository, `HEAD` is detached, a rebase is in progress, the branch has never been minted —
   * and the rejection is meant to reach `notifyFailure`.
   *
   * It resolves only when the merge is **finished**, unlike `agentRuns.dispatch`: there is
   * nothing asynchronous behind it, the work happens on Rust's blocking pool, and the answer is
   * the whole point of the call.
   */
  integrate: (project: ProjectId, agent: AgentId, task?: string) =>
    invoke<AgentIntegration>('agents_integrate', { project, agent, task: task ?? null }),
}

/* ---------------------------------------------------------------------------------------
 * The cancellable log walk. (M20)
 *
 * Its own block at the end of the file, with its own `import type`, per the append-only house
 * rule — `gitLog` was closed hundreds of lines ago and appending cannot reach inside that
 * literal.
 *
 * # This supersedes `gitLog.page`
 *
 * `git_log` now takes a `tab` as well as a project, so **`gitLog.page` above no longer matches
 * the command** and every call to it rejects with a deserialization error from Rust. Use
 * `logWalk.page`. `gitLog`'s other members — `detail`, `lineCounts`, `diff`, `diffFiles`,
 * `fileAt`, `resolve` — are untouched and stay where they are; only the paging call moved.
 *
 * # Why a page needs to name its tab
 *
 * So that it can be **stopped**. Rust keys a cancellation flag by `(project, tab)` and
 * `cide_git::log` polls it once per commit, so a walk that a newer query has superseded stops
 * within one commit instead of scanning to its budget for a page nobody will draw. Per *tab* and
 * not per project because the Log tab and N History tabs are live at once in the same panel:
 * keyed by project, opening a History tab would cancel the Log's walk mid-page. See
 * `crates/cide-app/src/cmd/log.rs`, which argues the whole shape.
 *
 * The tab id is the tool tab's, not the `HistoryTabId` of a row inside it — two levels of the
 * same panel, and `cide_ipc::ids` says at length why they are two id spaces.
 *
 * # A cancelled page is not an error
 *
 * The promise **resolves**, with `CommitPage.cancelled` true and whatever rows the walk had
 * reached. That is what typing in the filter box produces, several times per word. Drop the page
 * — the better answer is already in flight — and do not paint a failure: the rows in it are
 * correct as far as they go, and there is nothing for the user to act on.
 *
 * The generation counter a caller already keeps is still the authority on *which* answer to
 * paint. `cancelled` is the backend saying it agrees, and it is what makes the abandoned walk
 * stop costing anything; it is not a replacement for the counter, because a page can also be
 * superseded in the moments after it returns and before it is awaited.
 * --------------------------------------------------------------------------------------- */
import type { ToolTabId } from './generated'

export const logWalk = {
  /**
   * One page for one tool tab. Feed [`CommitPage.resume`] back as `{ kind: 'resume', token }` for
   * the next.
   *
   * A cursor and not an offset: a `skip` re-walks the prefix on every page, and a page that
   * stopped on the scan budget with three rows would ask for `skip: 3` and re-scan the same
   * commits for ever. It is also why `resume` being `null` is the only honest way to read "there
   * is no more" — `stop` can say `budget` or `page` and still leave a frontier.
   *
   * Asking again with an *identical* query — two windows showing the same tab — joins the walk
   * already running rather than restarting it. Asking with any other query cancels the standing
   * walk first, which is the whole point: the superseded page comes back `cancelled` and the
   * repository stops being read for it.
   */
  page: (project: ProjectId, tab: ToolTabId, query: LogQuery) =>
    invoke<CommitPage>('git_log', { project, tab, query }),

  /**
   * Stop the walk this tab has running, if it has one.
   *
   * Call it when the tab closes and when the panel unmounts. Idempotent, and `false` — meaning
   * there was nothing to stop — is the ordinary answer rather than a problem: a caller that had
   * to know whether a walk was in flight before it could stop one would need the state this call
   * exists to save it keeping.
   *
   * Not needed merely to supersede a query. Issuing the next `page` already cancels the standing
   * walk, and doing both is one extra round trip for no change in behaviour.
   */
  cancel: (project: ProjectId, tab: ToolTabId) =>
    invoke<boolean>('git_log_cancel', { project, tab }),
}

/* ---------------------------------------------------------------------------------------
 * Editing a role definition: the three commands behind Settings → Agents. (M18)
 *
 * `agents` a few hundred lines up *reads* a project's subagents and flips the per-project
 * switch. These three **write `.cide/agents/<name>.md`** — and its global twin beside
 * `keymap.json` — which until now could only be done with a text editor and a correct guess at
 * the front-matter grammar. `cmd::agents`' own section header calls them "the answer to the only
 * way there used to be of defining a role".
 *
 * # Why they are here at all, which is not a rhetorical question
 *
 * All three were registered in `generate_handler!`, listed in `contract/commands.json`,
 * unit-tested and clippy-clean, and **invocable from nothing**: no wrapper here meant no caller
 * anywhere, because this file is the frontend's only seam to `invoke`. That is this repository's
 * most-repeated defect — the M18 tally is four commands in one milestone — and
 * `ui/scripts/check-agents.mjs` fails on exactly that shape, by requiring every `agents_*` and
 * `tasks_*` command in the contract to be spelled somewhere in this file. These three lines are
 * what turn that gate green, and the gate is what stops them from rotting back out.
 *
 * # Raw `invoke`, awaited, not `pendingCommand`
 *
 * The opposite of `agents.roster`, and for the reason `agents.setConfig` states one block up:
 * `pendingCommand` exists for calls made from a *render effect*, where an unhandled rejection
 * unmounts the tree and a `null` fallback is an honest "this build cannot answer". Every call
 * here that *writes* follows a deliberate click and writes a file in the user's repository, so
 * none of them may swallow a rejection: that would be a user pressing Save and being told
 * nothing at all.
 *
 * `models` is the one exception and states why on itself: it is read-only, it is called from an
 * effect, and it decorates a field that must still work when it answers nothing. It is the only
 * member of this namespace that goes through `pendingCommand`, and a second one appearing is a
 * sign that a write has been mis-filed rather than that the rule has moved.
 *
 * # A refusal is not a rejection
 *
 * `agents_save` answers `AgentSaveOutcome`, whose `rejected` arm carries one problem per field
 * in the **`Ok`** channel. `AgentSaveOutcome`'s doc argues the shape in full: `CoreError` has one
 * string per variant and a form needs eleven, so a rejection routed through the error channel
 * would arrive as one sentence with the field names inlined into prose — "says invalid without
 * saying where", which is the state the whole `AgentField` enum exists to make unrepresentable.
 * So `.catch` here is for a disk that would not take the write, and the `rejected` arm is for the
 * form.
 * --------------------------------------------------------------------------------------- */
import type {
  AgentDraft,
  AgentModels,
  AgentSaveOutcome,
  AgentScope,
  Harness,
  LlmLimitsProbe,
  LlmModelTest,
  OverrideProfileOp,
  OverrideProfilesState,
  ProjectOverrides,
} from './generated'

export const agentDefs = {
  /**
   * One definition file, as the form that edits it is populated — read **fresh**, at the moment
   * the form opens.
   *
   * `scope` is required rather than searched for, and that is `AgentScope`'s own argument: one
   * roster row can be backed by two files (a project role shadows a global one of the same name,
   * whole-file), so a call that guessed would populate the form from the file the user is not
   * looking at and save over the one they are.
   *
   * Rejects when there is no such file, which is how this screen discovers *where* a role lives:
   * nothing on the wire carries a definition's scope — `AgentDef` is the roster row and
   * deliberately does not — so the only honest answer to "is there a global `qa` as well" is to
   * ask for it. See `AgentsSection`'s `listRoles`.
   */
  draft: (project: ProjectId, agent: AgentId, scope: AgentScope) =>
    invoke<AgentDraft>('agents_draft', { project, agent, scope }),

  /**
   * What the form's **Model** box may offer for one harness — a menu, never a rule.
   *
   * For opencode this runs `opencode models` on the user's machine, because that is the only
   * place the answer exists: the ids are `provider/model` over whichever providers they have
   * configured, and a list cide compiled in would offer models they cannot reach while omitting
   * every local one they can. Claude Code has no such command and answers with its aliases.
   *
   * `harness` is asked for rather than derived from the draft, because the draft's own value is
   * nullable — "project default" is a real state — and resolving it is `effectiveHarness`'s job
   * in `agentsDraft.ts`, where a check script can drive it.
   *
   * # The one `pendingCommand` in this namespace
   *
   * Called from a render effect, so an unhandled rejection would unmount the settings tree; and
   * `null` is a *drawable* answer here in a way it is not for `draft` or `save` — the box beside
   * the menu is free text and stays typable, which is the whole reason `model` is not a closed
   * vocabulary. A build without the handler therefore degrades to exactly the field that shipped
   * before this existed.
   *
   * Note that a *missing* `opencode` is **not** this `null`: that comes back as an ordinary
   * answer with `problem` set, so the form can say which of the two happened.
   *
   * `project` of `null` runs the probe in the user's own directory rather than a project's,
   * which is what the Settings screen asks for when it is open with no project. The root only
   * ever contributed a project-local `opencode.json`; the providers and keys it is really about
   * are global.
   */
  models: (project: ProjectId | null, harness: Harness) =>
    pendingCommand<AgentModels | null>(
      'agents_models',
      () => invoke<AgentModels>('agents_models', { project, harness }),
      null,
    ),

  /**
   * Does this `provider/model` actually answer? One very small real turn. (M45)
   *
   * **It spends quota**, so it is only ever called from a button the user pressed, never on
   * mount and never on a keystroke. Listing a model id proves only that opencode resolved it —
   * a wrong key, an endpoint that refuses completions, a retired model and an expired plugin
   * OAuth all list perfectly and fail on the first token.
   *
   * Answers a verdict rather than rejecting, so both outcomes are one sentence beside the row;
   * `null` is only a build with no such handler, exactly as `models` above.
   */
  /**
   * Read one custom model's context and output limits off its provider's own server. (M88)
   *
   * Free — a `GET` of the server's model list, never a completion — so unlike `testModel` the
   * screen may call it by itself when a model id is entered. A verdict either way; `null` only on
   * a build with no such handler.
   */
  probeLimits: (provider: string, model: string) =>
    pendingCommand<LlmLimitsProbe | null>(
      'llm_probe_limits',
      () => invoke<LlmLimitsProbe>('llm_probe_limits', { provider, model }),
      null,
    ),

  /**
   * One real turn against one model. `project` of `null` for `models`' reason above. `variant` is
   * a pool entry's effort, joined the way a run's argv joins it; absent tests the model's default.
   */
  testModel: (project: ProjectId | null, model: string, variant?: string) =>
    pendingCommand<LlmModelTest | null>(
      'llm_test_model',
      () =>
        invoke<LlmModelTest>('llm_test_model', {
          project,
          model,
          variant: variant === undefined || variant.trim() === '' ? null : variant,
        }),
      null,
    ),

  /**
   * This project's local, uncommitted role redirections — harness, pool, model. (M45)
   *
   * `null` on a build with no such handler; an *absent* override file is not that, it is an
   * ordinary empty answer, so the screen can tell "this cide cannot do overrides" from "this
   * project has none".
   */
  overrides: (project: ProjectId) =>
    pendingCommand<ProjectOverrides | null>(
      'agent_overrides_get',
      () => invoke<ProjectOverrides>('agent_overrides_get', { project }),
      null,
    ),

  /**
   * Replace this project's overrides, and answer what was stored.
   *
   * Whole-table, not per row — see the command's own doc. Rejects only when the file could not be
   * written, which the screen shows as a sentence rather than swallowing: an override that
   * silently did not save is a role that runs somewhere else than the screen says.
   */
  setOverrides: (project: ProjectId, overrides: ProjectOverrides) =>
    invoke<ProjectOverrides>('agent_overrides_set', { project, overrides }),

  /**
   * This project's named override profiles and which is active. (M123)
   *
   * `null` on a build with no such handler, for [`overrides`]' reason: the screen then simply
   * draws no profile bar.
   */
  overrideProfiles: (project: ProjectId) =>
    pendingCommand<OverrideProfilesState | null>(
      'agent_override_profiles',
      () =>
        invoke<OverrideProfilesState>('agent_override_profiles', {
          project,
          op: { op: 'list' } satisfies OverrideProfileOp,
        }),
      null,
    ),

  /**
   * Switch, save, rename or delete one override profile, and answer the live table and the
   * profiles as they now stand — a switch rewrites every row, so the screen redraws from this
   * rather than from what it sent. Rejects with a sentence for a blank or unknown name.
   */
  overrideProfileOp: (project: ProjectId, op: OverrideProfileOp) =>
    invoke<OverrideProfilesState>('agent_override_profiles', { project, op }),

  /**
   * Write one role's definition file. Creates, edits, renames and moves between scopes — all
   * four are this one call, because all four are "here is what this role should be, and here is
   * the file it is today", and `AgentDraft.original` is what distinguishes them.
   *
   * Answers `{ kind: 'saved', path, roster }` — `path` because a save may have *moved* the
   * definition, so the file the user edits next is not necessarily the one they opened — or
   * `{ kind: 'rejected', problems }`, in which case **nothing was written**.
   */
  save: (project: ProjectId, draft: AgentDraft) =>
    invoke<AgentSaveOutcome>('agents_save', { project, draft }),

  /**
   * Remove one role's definition file, and answer with the roster that is left.
   *
   * Scoped, and it matters more here than on `draft`: a project definition shadowing a global
   * one draws one row, and a delete that guessed would take the **global** file — which is in no
   * repository's history, is shared by every project the user opens, and has nothing to be
   * restored from.
   *
   * There is no confirmation in Rust, deliberately (`agents_delete`'s doc: a modal in the domain
   * would also have to be a modal in the MCP vocabulary and in every other door onto the same
   * act). The confirmation belongs to the button, and this screen's is the confirm-on-second-
   * click the agents and tasks panels already use.
   */
  delete: (project: ProjectId, agent: AgentId, scope: AgentScope) =>
    invoke<AgentRoster>('agents_delete', { project, agent, scope }),
}

// ---------------------------------------------------------------------------------------
// M22: extensions and their marketplaces.
//
// Appended in its own block with its own imports, on this file's house rule: appending cannot
// reach inside an object literal that was closed a thousand lines ago, and a feature whose seam
// is contiguous is a feature whose seam is greppable.
// ---------------------------------------------------------------------------------------

import { extAssetUrlFor } from '@/ext/assetUrl'
import type {
  Capability,
  Diagnostic,
  ExtensionPage,
  ExtensionRef,
  ExtensionSnapshot,
  MarketplaceId,
} from './generated'

/**
 * The extension registry.
 *
 * Every mutation answers with the **whole snapshot**, so nothing here is followed by a read. That
 * is `tasks`' rule and the argument is stronger here: installing an extension changes the language
 * registry, and a panel that re-asked would draw "not installed" for a frame beside a `.sql` file
 * that has already changed colour.
 */
/**
 * Narrow anything that identifies an extension down to the two fields the wire accepts.
 *
 * `cide_ipc::ExtensionRef` is `#[serde(deny_unknown_fields)]`, so a payload carrying one extra
 * key is not ignored — it is *rejected*, and the whole command fails with
 * `unknown field \`name\`, expected \`marketplace\` or \`extension\``. That is a rejection the
 * user meets as a settings toggle that springs back with an error about serde.
 *
 * TypeScript cannot catch the caller that causes it. An `InstalledExtension` *structurally
 * satisfies* `ExtensionRef` — it has both fields, plus `name`, `version` and the rest — and
 * excess-property checking only ever applies to object literals written at the call site, never
 * to a variable passed along. So `onRailIcon(extension, …)` with the whole installed row
 * type-checked, compiled, shipped, and failed at the border. Doing the narrowing here rather
 * than at each call site is the fix that cannot be forgotten by the next caller.
 */
const extRef = (id: ExtensionRef): ExtensionRef => ({
  marketplace: id.marketplace,
  extension: id.extension,
})

export const ext = {
  /** Everything the Extensions panel draws. */
  snapshot: () => invoke<ExtensionSnapshot>('ext_snapshot'),

  /**
   * Re-read `extensions.json`, every clone and every installed tree.
   *
   * Cheap and called freely — the store reads the disk on every ask for `cide-agents`' reason: a
   * clone directory is one the user can `git pull` by hand, so a cached answer is wrong for as
   * long as nobody happens to invalidate it.
   */
  reload: () => invoke<ExtensionSnapshot>('ext_reload'),

  /**
   * Connect a marketplace by git URL or local path, and clone it.
   *
   * Slow — a clone over a network — and deliberately not given a progress channel: the marketplace
   * row carries a `Working` state for exactly this, and a second mechanism for saying "something
   * is happening" would be a second thing that can be left switched on.
   */
  connect: (source: string) => invoke<ExtensionSnapshot>('ext_connect', { req: { source } }),

  /** Forget a marketplace, and uninstall everything that came from it. */
  disconnect: (marketplace: MarketplaceId) =>
    invoke<ExtensionSnapshot>('ext_disconnect', { marketplace }),

  /** Fetch a marketplace and re-read its index. Never rejects; a failure is a row in the list. */
  refresh: (marketplace: MarketplaceId) =>
    invoke<ExtensionSnapshot>('ext_refresh', { marketplace }),

  /**
   * Install or update one extension.
   *
   * `granted` is what the user was **shown**, echoed back. Rust refuses the install if the
   * manifest has since changed, which is the whole of the consent mechanism: without it a
   * marketplace could add `process:spawn` between the sheet being drawn and the button being
   * pressed, and the user would have approved a different extension from the one that installed.
   */
  install: (id: ExtensionRef, granted: readonly Capability[]) =>
    invoke<ExtensionSnapshot>('ext_install', { req: { ...extRef(id), granted } }),

  /** Remove an installed extension. Its marketplace stays connected. */
  uninstall: (extension: ExtensionRef) =>
    invoke<ExtensionSnapshot>('ext_uninstall', { extension: extRef(extension) }),

  /** Switch one on or off. A disabled extension keeps its row, its files and its reason. */
  setEnabled: (extension: ExtensionRef, enabled: boolean) =>
    invoke<ExtensionSnapshot>('ext_set_enabled', { extension: extRef(extension), enabled }),
  /**
   * Show or hide an extension's button on the activity rail, without disabling the extension.
   *
   * Its own command and not a second argument to `setEnabled`, because the two mean different
   * things and one of them stops a worker — see `cide_ext::config::Installed::rail_icon`.
   */
  setRailIcon: (extension: ExtensionRef, railIcon: boolean) =>
    invoke<ExtensionSnapshot>('ext_set_rail_icon', { extension: extRef(extension), railIcon }),

  /**
   * Fold an extension's findings for one file into the project's diagnostics.
   *
   * The same store the language servers publish into — `DiagnosticStore` is where the source
   * filter, the staleness marks and the cap are applied, and a second path around it would be a
   * second answer to "how many errors are there", which is the number on the activity rail.
   *
   * The source id is derived in Rust from `extension`, never taken from the payload: an extension
   * publishing under `rustAnalyzer` would have its findings filtered, grouped and restarted as
   * somebody else's.
   */
  /**
   * Change one of an extension's settings.
   *
   * The value is coerced against the declared kind **in Rust** — clamped to a number's band,
   * refused if it names a choice that does not exist — so the answer this resolves with is the
   * value that was actually stored, not the one that was sent. The Settings page re-renders from
   * it for exactly that reason.
   */
  setSetting: (extension: ExtensionRef, key: string, value: boolean | string | number) =>
    invoke<ExtensionSnapshot>('ext_set_setting', { extension: extRef(extension), key, value }),

  /** One extension's page: its catalog row, its installed row, and its README. */
  page: (extension: ExtensionRef) => invoke<ExtensionPage>('ext_page', { extension: extRef(extension) }),

  /**
   * Open this extension's page as a workspace tab, or activate the one it already has.
   *
   * `name` is the caption, stored on the tab kind so a restored tab has one before any snapshot
   * arrives — `TabKind::Extension` says why at length.
   */
  openTab: (project: ProjectId, extension: ExtensionRef, name: string) =>
    invoke<TabId>('tab_open_extension', { project, extension: extRef(extension), name }),

  /**
   * Open a link from an extension's README in the user's browser.
   *
   * `http` and `https` only, and **Rust decides that**, not this file: a README is markdown
   * somebody else wrote, and a scheme check that lived in the component rendering the link would
   * be one `invoke` away from being bypassed.
   */
  openLink: (url: string) => invoke<void>('ext_open_link', { url }),

  publishDiagnostics: (
    project: ProjectId,
    extension: ExtensionRef,
    absPath: string,
    items: readonly Diagnostic[],
  ) =>
    invoke<void>('ext_publish_diagnostics', { project, extension: extRef(extension), absPath, items }),
}

/**
 * The registry changed, in this window or another.
 *
 * Its own exported object rather than a member of `events`, on this file's append-only rule.
 */
export const extEvents = {
  onChanged: (handler: (snapshot: ExtensionSnapshot) => void) =>
    listen<{ snapshot: ExtensionSnapshot }>('cide://ext-changed', (event) =>
      handler(event.payload.snapshot),
    ),
}

/**
 * The URL an installed extension's file is served from.
 *
 * A scheme registered in `cide-app`, jailed to the installed directory and refused outright for a
 * disabled extension. Exported from here rather than from the worker host, so the one place a path
 * out of a manifest becomes a URL is the file that owns the seam.
 *
 * The *spelling* is a platform split and lives in `ext/assetUrl.ts`, which is import-free so that
 * `check:ext` can drive it with one user agent per platform. This file cannot be compiled
 * standalone, and an untested platform arm here is precisely what broke every extension on macOS.
 */
export function extAssetUrl(id: ExtensionRef, path: string): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
  return extAssetUrlFor(ua, id.marketplace, id.extension, path)
}

/* ==========================================================================================
 * OpenSpec — `openspec/`, read and written through the `openspec` CLI. (M28)
 *
 * Appended as its own block with its own imports, the house rule this file's header states: the
 * `events` object closed a thousand lines above and a new subscription cannot reach inside it, so
 * `specEvents` stands beside it exactly as `taskEvents` and `agentEvents` do.
 *
 * **Reads go through `pendingCommand`; gestures use a bare `invoke`.** The split is the one
 * `tasks` makes and for its reasons. A read is called from an effect on mount — including on a
 * project that has never had this panel open — and Tauri answers an unregistered command with a
 * rejected promise, which unhandled out of a React 19 effect unmounts the whole tree. A gesture
 * is a button press with somebody watching, and its rejection has to reach `notifyFailure` and
 * be *shown*: a button that silently does nothing is the failure this project has paid for most.
 *
 * **Every mutation answers with the whole board, or the whole change.** A call that answered
 * `{ok: true}` would be followed at once by a second asking what happened, and the frame between
 * them shows a screen that is visibly wrong.
 * ======================================================================================== */
import type {
  ChangeName,
  SpecSnapshot,
  SpecInvalidation,
  SpecChanged,
  SpecAcceptPlan,
  SpecAccepted,
  SpecArtifactText,
  SpecChange,
  SpecSubject,
  SpecId,
  SpecValidation,
  SpecWriteOutcome,
} from './generated'

export const spec = {
  board: (project: ProjectId, force = false) =>
    invoke<SpecSnapshot>('spec_board', { project, force }),

  /**
   * One change in full.
   *
   * `worktree` names an agent's checkout, for a change a run is working on right now: the
   * checklist that is being ticked is the one *in that worktree*, and `openspec` resolves its
   * root from the working directory. Reading from the project root instead would answer with the
   * project's own progress — plausible, and about a different copy of the file. Rust jails the
   * value to this project's `.cide/worktrees/`.
   */
  change: (project: ProjectId, change: ChangeName, worktree?: string) =>
    invoke<SpecChange>('spec_change', { project, change, worktree }),

  artifact: (project: ProjectId, path: string, worktree?: string) =>
    invoke<SpecArtifactText>('spec_artifact', { project, path, worktree }),

  validate: (project: ProjectId, change?: ChangeName, worktree?: string) =>
    invoke<SpecValidation>('spec_validate', { project, change, worktree }),

  init: (project: ProjectId) => invoke<SpecSnapshot>('spec_init', { project }),

  /**
   * Type one of OpenSpec's workflow commands into this project's Claude tab.
   *
   * `command` is cide's own handle — `propose`, `explore` — and never an invocation. Rust
   * resolves it against the project's directory immediately before typing, because the
   * invocation is a fact about that directory and has changed under cide once already; see
   * `cide_spec::claude`.
   *
   * A bare `invoke`, and its rejection is deliberately **not** caught. This shipped three times
   * as a button that looked broken: first as a silent clipboard write that did nothing a user
   * could see; then typing `/opsx:onboard`, a command in the CLI's templates that its default
   * profile does not install; then typing the whole `/opsx:` family after upstream had replaced
   * it with skills, so every project answered `Unknown command`. Rust now refuses with a
   * sentence naming what *is* installed, and `Failures` puts it on screen.
   */
  runCommand: (project: ProjectId, command: string, text?: string) =>
    invoke<void>('spec_run_command', { project, command, text }),

  propose: (project: ProjectId, change: ChangeName, title: string, body?: string) =>
    invoke<SpecSnapshot>('spec_propose', { project, change, title, body }),

  /**
   * Start OpenSpec's propose workflow in a conversation, for a task that has no change yet.
   *
   * **The replacement for the compose dialog's *Propose a new change*.** That option called
   * {@link propose}, which scaffolds a directory with a stub proposal, no delta specs and no
   * checklist — a change `openspec validate` refuses and whose row reads `0/0` for ever. Writing
   * a proposal is work; this hands it to a conversation that can read the codebase, and the line
   * tells that conversation to link the change back to the task with `cide_task_update`.
   *
   * Answers the session it typed into, so the caller can reveal that pane. Uncaught by design —
   * Rust refuses a task that already has a change, a project with no propose command, and a
   * conversation that started before the command was installed, each with the sentence to act on.
   */
  proposeForTask: (project: ProjectId, task: TaskId) =>
    invoke<SessionId>('spec_propose_for_task', { project, task }),

  /**
   * Ask this project's Claude conversation to fan a change's checklist out into a task tree.
   *
   * **The other shape of {@link proposeForTask}'s neighbour.** The change page's *Start work*
   * makes one task for a change, which is the single-agent shape; this asks the conversation to
   * make a main task carrying the change link and one `subtaskOf` child per unit of the
   * checklist, look at the roster, and then **stop and ask** — nothing is dispatched by pressing
   * it.
   *
   * Keyed on the change, not a task: the task does not exist yet, and cide writes none of them.
   * Answers the session it typed into, so the caller can reveal that pane. Uncaught by design —
   * Rust refuses a change that already has a task (naming it), a project with no Claude session,
   * and a Claude tab that is not running, each with the sentence to act on.
   */
  splitWork: (project: ProjectId, change: ChangeName) =>
    invoke<SessionId>('spec_split_work', { project, change }),

  setTask: (req: import('./generated').SpecTaskSet, worktree?: string) =>
    invoke<SpecWriteOutcome>('spec_task_set', { req, worktree }),

  setRequirement: (
    req: {
      project: ProjectId
      change: ChangeName
      spec: SpecId
      operation: SpecChange['deltas'][number]['operation']
      requirement: string
      block: string
    },
    worktree?: string,
  ) => invoke<SpecWriteOutcome>('spec_requirement_set', { req, worktree }),

  acceptPreview: (project: ProjectId, task: TaskId) =>
    pendingCommand(
      'spec_accept_preview',
      () => invoke<SpecAcceptPlan>('spec_accept_preview', { project, task }),
      null as SpecAcceptPlan | null,
    ),

  /**
   * Hand a task's work to a Claude conversation that is already open.
   *
   * **Not a dispatch.** It writes `Task::session`, which no auto-dispatch trigger reads, and
   * types the task's opening line into that conversation — so choosing a conversation cannot
   * also spawn a subagent. Assigning a *role* is the gesture that starts a run, and it goes
   * through `tasks.edit` instead. See `DispatchTarget` for the split.
   *
   * Uncaught by design: Rust refuses when the conversation is not one this project draws, or has
   * stopped running, and `Failures` puts the sentence on screen.
   */
  dispatchToSession: (project: ProjectId, task: TaskId, session: SessionId) =>
    invoke<void>('spec_dispatch_to_session', { project, task, session }),

  accept: (project: ProjectId, task: TaskId) =>
    invoke<SpecAccepted>('spec_accept', { project, task }),

  /**
   * What archiving this change would do, and every reason it would not — no task involved.
   *
   * The panel's own road to the last step of the lifecycle. A change proposed straight from the
   * pinned session has no cide task, and the whole accept gesture was built on the task card —
   * which left that (more common) road with no way to finish at all.
   */
  changePlan: (project: ProjectId, change: ChangeName, force = false) =>
    invoke<SpecAcceptPlan>('spec_change_plan', { project, change, force }),

  archiveChange: (project: ProjectId, change: ChangeName, expectedRoot: string, retire = false) =>
    invoke<SpecAccepted>('spec_change_archive', { project, change, expectedRoot, retire }),

  /**
   * Open a change or a capability as a workspace tab, or activate the one it already has.
   *
   * A gesture, so a bare `invoke`: the panel row that calls it is a click with somebody watching,
   * and a refusal has to reach `Failures` rather than leaving a row that does nothing.
   */
  openTab: (project: ProjectId, subject: SpecSubject) =>
    invoke<TabId>('tab_open_spec', { project, subject }),
}

/**
 * A standalone object, not a member of `events`: appending cannot reach inside a literal that
 * closed a thousand lines ago. `taskEvents` and `agentEvents` are the precedents.
 */
export const specEvents = {
  onChanged: (handler: (project: ProjectId, snapshot: SpecSnapshot, invalidated: SpecInvalidation) => void) =>
    listen<SpecChanged>('cide://spec-changed', (event) =>
      handler(event.payload.project, event.payload.snapshot, event.payload.invalidated),
    ),
}

/* ==========================================================================================
 * OpenSpec configuration — `openspec/config.yaml`, read and written as a form. (M28)
 *
 * Its own block below `spec`, for the reason this file's OpenSpec header already states about
 * `specEvents`: appending cannot reach inside a literal that closed above. The split is also
 * honest about what these are — the four calls in `spec` all spawn the `openspec` CLI, and two
 * of the three here never do. `openspec/config.yaml` is read and written by cide's own
 * line-oriented, comment-preserving scanner in `cide_spec::config`, which is why the form works
 * on a machine with no `openspec` on PATH at all.
 *
 * **Every one of these is a bare `invoke`.** `spec.board` uses `pendingCommand` because it is
 * called from an effect on mount in a build that may not have the command registered, and an
 * unhandled rejection out of a React 19 effect unmounts the tree. These are called from a
 * Settings section that is only mounted when somebody navigates to it, every call site awaits
 * and draws its own failure, and a config screen that silently showed an empty form because a
 * read rejected would be the worst possible outcome — it invites a Save that writes the empty
 * form back over the file.
 * ======================================================================================== */
import type { SpecConfig, SpecConfigEdit, SpecSchema } from './generated'

export const specConfig = {
  /** What `openspec/config.yaml` states. A missing file is an empty config, not a failure. */
  get: (project: ProjectId) => invoke<SpecConfig>('spec_config_get', { project }),

  /**
   * Apply a form's worth of edits, and answer with the config as it now reads.
   *
   * One call for the whole form. `cide_spec::config::apply` splices every edit into one buffer
   * and writes once — or, when every value already reads that way, does not write at all and
   * does not move the mtime. Four calls would be four atomic renames of one committed file for
   * one press of Save, and four chances to lose a race with an agent holding it.
   *
   * The answer is a **re-read**, not an echo, so the screen shows what is in the file rather
   * than what the form hoped: the writer normalises, and an edit the scanner declined to make
   * comes back as the value that is really there.
   */
  set: (project: ProjectId, edits: SpecConfigEdit[]) =>
    invoke<SpecConfig>('spec_config_set', { project, edits }),

  /**
   * The workflow schemas this project can choose between, each with the artifacts it declares.
   *
   * Never rejects: every way of failing to ask the CLI degrades to a single row for
   * `spec-driven`. The artifacts matter as much as the names — a schema declares its own with
   * `generates` globs, so the four cide knows about are a *default and not a closed set*, and a
   * rules editor with four hard-coded rows would offer the wrong ones on any custom schema with
   * nothing on screen to say so.
   */
  schemas: (project: ProjectId) => invoke<SpecSchema[]>('spec_schemas', { project }),

  /**
   * Set OpenSpec up, having first asked for the project context.
   *
   * The same command `spec.init` calls, and deliberately a second entry point rather than a
   * changed signature on that one: `spec.init` is the OpenSpec panel's plain Set-up button,
   * which asks nothing, and this is the wizard, which asks first. Two names make which gesture a
   * call site is performing readable at the call site.
   *
   * `context` is written *after* `openspec init` has created the file, through the same
   * comment-preserving writer the form uses — so the three commented example blocks that are the
   * only documentation these keys have survive the wizard. An empty or whitespace-only value
   * writes no key at all, which is what Skip means.
   */
  setUp: (project: ProjectId, context: string) =>
    invoke<SpecSnapshot>('spec_init', { project, context }),
}

/* ==========================================================================================
 * OpenSpec sessions — Propose, Explore and Apply as runs of their own, with no task.
 *
 * A session is an agent run (`cmd::spec_sessions`), so its tab is a mirror onto a child the
 * registry owns: closing the tab leaves the work going, and the panel reopens it from the run.
 * Every call is a gesture or a panel read that awaits and draws its own failure, so all are
 * bare `invoke`s — `specConfig`'s rule.
 * ======================================================================================== */
import type {
  GitLabReviewHarness,
  RunId as SpecRunId,
  SpecCheckout,
  SpecIntegrated,
  SpecPublished,
  SpecRunRow,
  SpecSessionStart,
  SpecSettings,
} from './generated'

export const specSessions = {
  /** Every harness a session can run on, and why not where it cannot — the MR reviewer's list. */
  harnesses: () => invoke<GitLabReviewHarness[]>('spec_harnesses'),

  /** `.cide/config.json`'s `openspec` key. */
  settings: (project: ProjectId) => invoke<SpecSettings>('spec_settings_get', { project }),

  setSettings: (project: ProjectId, settings: Partial<SpecSettings>) =>
    invoke<SpecSettings>('spec_settings_set', { project, settings }),

  /** Start a session; answers the run at once, before it has a child. */
  start: (project: ProjectId, request: SpecSessionStart) =>
    invoke<SpecRunId>('spec_session_start', { project, request }),

  /** Every OpenSpec session of the project, newest first. */
  runs: (project: ProjectId) => invoke<SpecRunRow[]>('spec_runs', { project }),

  /**
   * A project's sessions changed — the rows, whole. Not `agentEvents.onChanged`: that carries the
   * roster, which in a project with subagents off holds no runs, so it never moved when a session
   * ended. See `emit::SPEC_RUNS_CHANGED`.
   */
  onChanged: (handler: (project: ProjectId, runs: SpecRunRow[]) => void) =>
    listen<{ project: ProjectId; runs: SpecRunRow[] }>('cide://spec-runs-changed', (e) =>
      handler(e.payload.project, e.payload.runs),
    ),

  /** Forget an ended session — it leaves the panel. Refused for one still going. */
  dismiss: (project: ProjectId, run: SpecRunId) =>
    invoke<void>('spec_session_dismiss', { project, run }),

  /** Every `spec-<change>` worktree, with its branch, what it holds, and its checklist. */
  checkouts: (project: ProjectId) => invoke<SpecCheckout[]>('spec_checkouts', { project }),

  /** Commit what is uncommitted in the change's worktree and push its branch. */
  publish: (project: ProjectId, change: ChangeName) =>
    invoke<SpecPublished>('spec_publish', { project, change }),

  /** Commit, then merge the change's branch into the checked-out one. Never archives. */
  integrate: (project: ProjectId, change: ChangeName) =>
    invoke<SpecIntegrated>('spec_integrate', { project, change }),
}

/* -----------------------------------------------------------------------------------------
 * Task attachments: files on a task's body or on a comment. (M39)
 *
 * Its own block at the foot, per the append-only rule, and its own object rather than seven
 * more members of `tasks` for the same reason `taskEvents` stands beside `events`: the literal
 * above closed at M18 and appending cannot reach inside it.
 *
 * **No bytes cross this seam in either direction.** A file is named by a path (picked, dropped,
 * or staged by the clipboard command) and copied by Rust; a thumbnail is fetched by the `<img>`
 * over the asset protocol after `image` has vouched for it — `image.read`/`image.srcUrl`'s
 * split, jailed to the record. The clipboard is read on the Rust side for `fs_paste_image`'s
 * three reasons, and answers `null` when it holds no image because Ctrl+V on a card is an
 * ordinary paste of text far more often than it is a screenshot.
 *
 * Three of these are mutations and answer with the whole board, per `tasks`' header. Detaching
 * is not here: it is `tasks.edit(project, task, { kind: 'detachAttachment', attachment })`, so
 * there is one road for it and `TaskStore::edit` removes the bytes on that road.
 * --------------------------------------------------------------------------------------- */
import type { AttachTarget, StagedFile, TaskAttachmentId } from './generated'

export const attachments = {
  /** Attach files by path — picked, dropped, or staged — where `target` says. */
  attach: (project: ProjectId, task: TaskId, target: AttachTarget, sources: string[]) =>
    invoke<TaskBoard>('task_attach', { project, task, target, sources }),

  /** Attach the image on the clipboard, or `null` when there is none. */
  attachClipboard: (project: ProjectId, task: TaskId, target: AttachTarget) =>
    invoke<TaskBoard | null>('task_attach_clipboard', { project, task, target }),

  /**
   * Write the clipboard's image somewhere it can wait for a comment or task that does not
   * exist yet, and answer where — a path that rides on the eventual `attach`/`tasks.create`
   * like a picked one. `null` when the clipboard holds no image.
   */
  stageClipboard: () => invoke<StagedFile | null>('task_attachment_stage_clipboard'),

  /** The parented native picker. Empty means cancelled. */
  pick: () => invoke<string[]>('task_pick_attachments'),

  /**
   * Vouch for an attachment as an image and grant this webview the right to load it. Build the
   * `<img>` URL with `image.srcUrl(doc)`; rejects with a sentence for anything that is not an
   * image on disk *now*, whatever the record says it was.
   */
  image: (project: ProjectId, task: TaskId, attachment: TaskAttachmentId) =>
    invoke<ImageDoc>('task_attachment_image', { project, task, attachment }),

  /** Open with the desktop's application for the file's name. */
  open: (project: ProjectId, task: TaskId, attachment: TaskAttachmentId) =>
    invoke<void>('task_attachment_open', { project, task, attachment }),

  /** Show the attachment's directory in the file manager. */
  reveal: (project: ProjectId, task: TaskId, attachment: TaskAttachmentId) =>
    invoke<void>('task_attachment_reveal', { project, task, attachment }),
}

/* -----------------------------------------------------------------------------------------
 * Files dragged in from the desktop. (M39)
 *
 * Neither `invoke` nor `listen`, and routed through this file anyway for the reason the header
 * gives about `convertFileSrc`: it is a seam onto Tauri, and a seam that lives in a component is
 * a seam nobody can grep for. `getCurrentWebview().onDragDropEvent` is Tauri's own drag-drop
 * handler handing the page what it took from it — `enter`/`over`/`drop`/`leave`, with the
 * dropped **paths** and a physical position, and no `File` objects anywhere. The consumer is
 * `sidebar/TasksPanel/fileDrop.ts`, which says why paths are exactly the right currency.
 * --------------------------------------------------------------------------------------- */
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview'
export type { DragDropEvent } from '@tauri-apps/api/webview'

export const dragDrop = {
  // Wry's WKWebView implementation sends Cocoa points despite the PhysicalPosition type.
  coordinateScale: () => dropCoordinateScale(
    typeof navigator === 'undefined' ? '' : navigator.userAgent, window.devicePixelRatio),
  available: () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window,
  start: (project: ProjectId, paths: readonly string[]) =>
    invoke<void>('fs_drag_start', { project, paths }),
  claim: (paths: readonly string[]) => invoke<string>('fs_drop_claim', { paths }),
  plan: (project: ProjectId, receipt: string, destDir: string) =>
    invoke<PasteCollision[]>('fs_drop_plan', { project, receipt, destDir }),
  paste: (project: ProjectId, receipt: string, destDir: string, decisions: readonly PasteDecision[]) =>
    invoke<PastedEntry[]>('fs_drop_paste', { project, receipt, destDir, decisions }),
  open: (project: ProjectId, receipt: string, path: string) =>
    invoke<TabId>('fs_drop_open', { project, receipt, path }),
  /** Every drag event this webview receives, until the answer is called. */
  onEvent: (handler: (event: DragDropEvent) => void) =>
    /*
     * Guarded like every `listen` above, and with one more reason to be: `onDragDropEvent` is
     * four subscriptions (`enter`/`over`/`drop`/`leave`) behind one handle, removed in a row,
     * so the first one that loses the registration race abandons the other three. A retry
     * re-runs all four, which is safe because removing an already-removed listener is a no-op
     * at the Tauri end.
     */
    getCurrentWebview()
      .onDragDropEvent((event) => handler(event.payload))
      .then((fn) => guardUnlisten(fn)),
}

/* ==========================================================================================
 * Docker — the machine's daemon, its containers and its images. (M41)
 *
 * **Nothing here takes a project.** A Docker daemon belongs to the machine: every window shows
 * the same containers, and keying these by project would be N copies of one answer that disagree
 * while they refresh. That is also why `dockerEvents.onChanged` carries a board and no id.
 *
 * **Reads go through `pendingCommand` and mutations do not.** The board's failure is already a
 * board — `DockerBoard` has an `absent` and an `unusable` arm carrying the sentence — so the only
 * thing `pendingCommand` catches here is the command surface itself being gone. A mutation's
 * failure is the daemon refusing ("You cannot remove a running container"), and swallowing that
 * would be a button that reports success and does nothing.
 * ======================================================================================== */
import type {
  ComposeAction,
  ComposeRun,
  ContainerAction,
  Removable,
  ContainerEdit,
  ContainerListing,
  DockerBoard,
  DockerDetail,
  DockerStream,
  InspectTarget,
} from './generated'

/**
 * Symbol documentation, as a page any language server can fill. (M60)
 *
 * `lookup` is the gesture — F1, the context menu, and Go to definition's fallback when a server
 * answers "no file" — and it never rejects: "nothing to say", "still indexing" and "no server"
 * are three `DocsAnswer` variants with three sentences, `diagnostics.definition`'s rule. `page`
 * is what a docs tab asks on every mount, because the tab carries a *subject* and never the
 * page (`TabKind::Docs`); `openTab` reuses a tab already about the same subject.
 */
export const docs = {
  lookup: (projectId: ProjectId, path: string, line: number, column: number, word: string) =>
    invoke<DocsAnswer>('docs_lookup', { project: projectId, path, line, column, word }),
  page: (projectId: ProjectId, subject: DocsSubject) =>
    invoke<DocsAnswer>('docs_page', { project: projectId, subject }),
  openTab: (projectId: ProjectId, subject: DocsSubject, title: string) =>
    invoke<TabId>('tab_open_docs', { project: projectId, subject, title }),
}

/**
 * Stamps `docker.watch` calls so Rust can discard one that lost a race. (M54)
 *
 * Module scope and window lifetime, deliberately: it is compared only with other stamps from this
 * same webview, so it needs no coordination with anything — and JavaScript is single-threaded, so
 * the increments are ordered even when their deliveries are not.
 */
let watchSeq = 0

export const docker = {
  board: () =>
    pendingCommand(
      'docker_board',
      () => invoke<DockerBoard>('docker_board', {}),
      null as DockerBoard | null,
    ),

  /**
   * Start, stop, restart, pause, unpause, kill or remove one container.
   *
   * Answers with the whole board, so the acting window repaints from one round trip; the other
   * windows are updated by `cide://docker-changed`, which Rust emits from the same call.
   */
  action: (container: string, action: ContainerAction) =>
    invoke<DockerBoard>('docker_container_action', { container, action }),

  /**
   * Point at a different daemon. `endpoint` is a `DOCKER_HOST` URL taken from a `ContextRow`;
   * `undefined` restores cide's own ladder.
   *
   * Restoring the ladder is deliberately *not* the same as naming whichever endpoint it currently
   * picks: a machine whose `docker context use` changes under a running cide should follow it,
   * and only an explicit choice should pin.
   */
  use: (endpoint?: string) => invoke<DockerBoard>('docker_use_endpoint', { endpoint }),

  /**
   * Open a shell in a container, or follow its logs, and get back a **`SessionId`**.
   *
   * # Why this answers a session id and not something Docker-shaped
   *
   * Because what comes back *is* an ordinary session. Rust builds it through
   * `PtySession::connect` over M42's `Transport` seam, so from here on it is indistinguishable
   * from a shell pane: `session.attach`, `session.write`, `session.resize` and `session.exit`
   * all work on it, and detaching the pane into a window or parking it across a project switch
   * works because none of that code knows where the bytes come from.
   *
   * `geometry` matters at *open* time and not only afterwards — the daemon sizes an exec's
   * terminal when it is created, so a session opened at the wrong size starts at 80×24 and only
   * corrects on the first resize, which for a pane nobody resizes is never.
   */
  openSession: (container: string, stream: DockerStream, geometry: Geometry) =>
    invoke<SessionId>('docker_session_open', { container, stream, geometry }),

  /**
   * What the detail pane shows for one thing — structured, not the raw document.
   *
   * Never rejects for a Docker reason: a thing that is gone answers `{kind: 'missing'}` with a
   * sentence, which on this surface is an ordinary outcome rather than a failure.
   */
  detail: (target: InspectTarget) => invoke<DockerDetail>('docker_detail', { target }),

  /**
   * Apply an edit to a container **by replacing it**.
   *
   * Docker cannot change a running container's ports. Rust removes the container and creates a
   * new one from the same image under the same name — see `cide_docker::detail::recreate`. The
   * **id changes**, so an exec pane or log follow holding the old one is attached to a container
   * that no longer exists; they end, and the panel re-points on the board that comes back.
   */
  recreate: (container: string, edit: ContainerEdit) =>
    invoke<DockerBoard>('docker_recreate', { container, edit }),

  /** The raw `inspect` document, pretty-printed. Read on every open and never stored. */
  inspect: (target: InspectTarget) => invoke<string>('docker_inspect', { target }),

  /** Open a read-only inspect tab, or activate the one already showing this thing. */
  openInspect: (project: ProjectId, target: InspectTarget, name: string) =>
    invoke<TabId>('docker_open_inspect', { project, target, name }),

  /**
   * Bring a Compose stack up, down, or restart it.
   *
   * The one road in this namespace that is **not** the Engine API — there is no endpoint for
   * compose, so Rust runs the CLI plugin. ADR 0013 records why that exception exists and why it
   * is the only one. A failure carries Compose's own last line, which is the sentence that says
   * what went wrong, and it must not be swallowed.
   */
  /** List one directory inside a container. Never rejects for a container reason. */
  listFiles: (container: string, path: string) =>
    invoke<ContainerListing>('docker_files_list', { container, path }),

  /**
   * Read one file out of a container, as text.
   *
   * A rejection **is** the answer for the ordinary refusals — a directory, a symlink, a binary,
   * something over the cap — and each carries a sentence naming which, so it is shown rather
   * than caught.
   */
  readFile: (container: string, path: string) =>
    invoke<string>('docker_files_read', { container, path }),

  /**
   * Copy a file or directory out of a container onto this machine.
   *
   * Rust opens the save dialog — the webview's picker is capability-gated and cide does not grant
   * it, which is the same wall `globalThis.confirm` hit. A **directory** comes out as a tar,
   * because the Engine API has no recursive read that is not one and `docker cp` produces the
   * same shape.
   *
   * Answers the path written, or `null` when the dialog was cancelled. Cancelled is not an error.
   */
  download: (container: string, path: string, directory: boolean) =>
    invoke<string | null>('docker_files_download', { container, path, directory }),

  /**
   * Remove an image, a volume or a network. (M56)
   *
   * **Nothing here forces**, and a refusal is the ordinary answer rather than a failure of the
   * call: Docker declines while anything is using the thing and names what — which is worth more
   * than the removal would have been. The rejection carries that sentence and `dockerStore` shows
   * it; swallowing it would be a button that reports success and removes nothing.
   *
   * A *container* is not addressable here. It is removed through `action(id, 'remove')`, which
   * forces after the frontend has confirmed — see `cide_ipc::docker::Removable` for why the two
   * roads are deliberately separate rather than one with a flag.
   */
  remove: (target: Removable) => invoke<DockerBoard>('docker_remove', { target }),

  /**
   * How much disk one volume is using. (M57)
   *
   * **Costs a filesystem walk**, so it is asked once a volume's detail is open and never as part
   * of a board read: `GET /volumes` carries no size at all, and `/system/df` — the only endpoint
   * that does — was measured at 8.4 seconds cold and about 1.3 warm on a real daemon. `docker
   * volume ls` shows no size for the same reason.
   *
   * `null` is the daemon declining to measure, which is **not** zero. A volume drawn as `0 B`
   * when nobody counted is a claim that it is empty.
   */
  volumeSize: (name: string) => invoke<bigint | null>('docker_volume_size', { name }),

  /** Open a container's file browser, or activate the tab already showing it. */
  openFiles: (project: ProjectId, container: string, name: string) =>
    invoke<TabId>('docker_open_files', { project, container, name }),

  compose: (
    project: string,
    action: ComposeAction,
    workingDir: string | undefined,
    files: readonly string[],
  ) =>
    invoke<DockerBoard>('docker_compose_action', {
      project,
      action,
      workingDir,
      files,
    }),

  /**
   * Resolve a compose **file** and a verb into something a terminal pane can spawn. (M48)
   *
   * The other road, and the difference is what is known. `compose` above acts on a *running*
   * stack whose project name came off a container label; this one acts on a file the user
   * clicked, where there is no label to read and Compose's own derivation — a `name:` in the
   * file, `COMPOSE_PROJECT_NAME` in the `.env` beside it, then the directory's basename — is the
   * right answer and cide cannot improve on it.
   *
   * Answers a plan rather than running it: the run belongs in a pane, and a pane is spawned by
   * `session.spawn` through `SplitIntent::Compose`. Rejects with the install sentence when there
   * is no Compose on this machine.
   */
  composePlan: (file: string, action: ComposeAction, services: readonly string[] = []) =>
    invoke<ComposeRun>('docker_compose_plan', { file, action, services }),

  /**
   * Say that a panel is, or is no longer, on screen. (M52)
   *
   * What it controls is the daemon's **event subscription**, which is an open socket and a full
   * board read — containers, images, volumes, networks — per event. That was started lazily and
   * never stopped, so a session that opened the Docker tab once went on reading the daemon for
   * the rest of its life for a panel nobody was looking at.
   *
   * Rust cannot know this: whether a panel is mounted is a fact about the React tree, and the
   * panel lives in a tool-window tab that changes with a click Rust never hears about.
   *
   * # `seq` is not optional, and a boolean alone is not enough
   *
   * `docker_watch` is `async`, so Tauri runs these on its worker pool and **they can be handled
   * out of order**. React's StrictMode makes that routine rather than rare: mounting a panel in
   * development fires `true`, `false`, `true` in the same tick, three commands at once.
   *
   * A counter on the Rust side could not survive it — a decrement handled before its increment is
   * clamped at zero and lost, so the count drifts up and the subscription is never stopped, and
   * the reverse ordering left a live panel with no subscription and no way back. Both shipped,
   * and both were reported as "the panel does not update".
   *
   * So each call states what is true *now* and stamps it, and Rust keeps the newest statement per
   * window. Monotonic per webview, which is all it needs to be: the stamps are only ever compared
   * with others from the same window.
   */
  watch: (watching: boolean) => invoke<void>('docker_watch', { seq: (watchSeq += 1), watching }),
}

/**
 * A standalone object, not a member of `events`, for the reason `specEvents` states: appending
 * cannot reach inside a literal that closed above.
 */
export const dockerEvents = {
  onChanged: (handler: (board: DockerBoard) => void) =>
    listen<{ board: DockerBoard }>('cide://docker-changed', (event) =>
      handler(event.payload.board),
    ),
}


export const gitlab = {
  openDocument: (project: ProjectId, document: import('./generated').GitLabDocument) =>
    invoke<TabId>('gitlab_open_document', { project, document }),
  openUrl: (url: string) => invoke<void>('gitlab_open_url', { url }),
  request: (request: import('./generated').GitLabRequest) =>
    invoke<import('./generated').GitLabResponse>('gitlab_request', { request }),
  afterPush: (project: string, repo: string, remote: string, branch: string) =>
    invoke<unknown>('gitlab_after_push', { project, repo, remote, branch }),
  localFile: (review: string, project: string, sourceUrl: string, path: string) =>
    invoke<string | null>('gitlab_local_file', { review, project, sourceUrl, path }),
  onChanged: (handler: (board: import('./generated').GitLabBoard) => void) =>
    listen<import('./generated').GitLabBoard>('cide://gitlab-changed', e => handler(e.payload)),
  /** Which harnesses a review can run on, with the reason for each that cannot. (M85) */
  reviewHarnesses: () =>
    invoke<import('./generated').GitLabReviewHarness[]>('gitlab_review_harnesses'),
  /**
   * Start an agent reviewing `review`, hosted by `project`'s run queue. Answers the run at once;
   * it may still be queued. Its findings arrive as local drafts. (M85)
   */
  launchReview: (
    project: ProjectId,
    review: string,
    harness: import('./generated').Harness,
    prompt: string | null,
  ) => invoke<RunId>('gitlab_review_launch', { project, review, harness, prompt }),
  /**
   * Discuss an agent's draft (M101): the message is saved under the draft, then reaches the
   * reviewer that wrote it — typed into its live conversation, or by reviving that conversation
   * as a new run, whose id this answers (`null` when the run was still there). A rejection after
   * the save says why no answer is coming; the message itself is kept either way.
   */
  discussDraft: (project: ProjectId, review: string, draft: string, body: string) =>
    invoke<RunId | null>('gitlab_draft_discuss', { project, review, draft, body }),
  /** The review run as the Agents panel would draw it; `null` once forgotten. (M85) */
  reviewRun: (project: ProjectId, run: RunId) =>
    invoke<import('./generated').AgentRun | null>('gitlab_review_run', { project, run }),
  /** A review's drafts moved — an agent wrote one, or another window edited one. (M85) */
  onDraftsChanged: (handler: (review: string) => void) =>
    listen<string>('cide://gitlab-drafts-changed', e => handler(e.payload)),
}

/* -----------------------------------------------------------------------------------------
 * Milestones. (M83)
 *
 * A project's ordered goals, each with a gate command cide runs, from `.cide/config.json`'s
 * `milestones` key. The plan is the user's: Settings writes it whole with `set`, and a model can
 * only define the first one or propose (`cide_milestones`). `get` answers `null` for a project
 * that is not open.
 */
export const milestones = {
  get: (project: ProjectId) =>
    invoke<import('./generated').MilestonesView | null>('milestones_get', { project }),
  /** Whole-value: the list is ordered and a removed item must go. Awaited, for `setConfig`'s reason. */
  set: (project: ProjectId, plan: import('./generated').MilestonePlan) =>
    invoke<import('./generated').MilestonesView | null>('milestones_set', { project, plan }),
  /**
   * Starts a gate in the background — the active milestone's, or `milestone`'s when named (the
   * modal re-checks an accepted milestone that went red); the result arrives as `onChanged`.
   */
  runGate: (project: ProjectId, milestone?: string) =>
    invoke<void>('milestones_gate_run', { project, milestone: milestone ?? null }),
  accept: (project: ProjectId) =>
    invoke<import('./generated').MilestonesView | null>('milestones_accept', { project }),
  /**
   * Turn every inbox task still linked `subtaskOf` a milestone into `related` (M132): an inbox
   * task is never part of a milestone, and legacy links from before that rule are the Milestones
   * tab's "Detach inbox" button. Answers the refreshed view.
   */
  detachInbox: (project: ProjectId) =>
    invoke<import('./generated').MilestonesView | null>('milestones_detach_inbox', { project }),
  /** Apply a proposal exactly (a plan, or files written and committed) and dequeue it. */
  acceptProposal: (project: ProjectId, id: string) =>
    invoke<import('./generated').MilestonesView | null>('proposal_accept', { project, id }),
  /** Dequeue a proposal; nothing is changed. */
  rejectProposal: (project: ProjectId, id: string) =>
    invoke<import('./generated').MilestonesView | null>('proposal_reject', { project, id }),
  /** A check's full log — the last MiB — or `null` when it has not run here. */
  checkLog: (project: ProjectId, kind: 'gate' | 'verify', key: string) =>
    invoke<string | null>('milestones_check_log', { project, kind, key }),
  /** A signal carrying the project; re-ask with `get`. See `emit::MILESTONES_CHANGED`. */
  onChanged: (handler: (project: ProjectId) => void) =>
    listen<{ project: ProjectId }>('cide://milestones-changed', (e) => handler(e.payload.project)),
}

/* -----------------------------------------------------------------------------------------
 * Model-pool state. (M90)
 *
 * The pool-state card's read and its one write. Pools are machine-wide settings, so neither
 * takes a project. `state` is a snapshot — load, benches, who is on what, who is waiting, and
 * the recent decisions — and the card re-asks on `agentEvents.onChanged`, because every change
 * that can move it (an admission, a failover, a run ending, a reset) already emits one.
 *
 * `state` goes through `pendingCommand` for `agents.roster`'s reason: it is called from a render
 * effect, and a build without the handler must draw a sentence rather than unmount the tree.
 * `reset` is awaited and unwrapped — it is a button, and a failure is something to say.
 * --------------------------------------------------------------------------------------- */
export const pools = {
  state: () =>
    pendingCommand<import('./generated').PoolStateReport | null>(
      'llm_pool_state',
      () => invoke<import('./generated').PoolStateReport>('llm_pool_state'),
      null,
    ),
  /** Clear one target's bench, or every bench with `null`, and rewind the runs waiting past it. */
  reset: (entry: import('./generated').PoolEntry | null) =>
    invoke<void>('llm_pool_reset', { entry }),
  /**
   * A pool entry's configuration is wrong and a run has just moved past it — the sentence names
   * the pool, the entry and the provider's own words. See `emit::POOL_NOTICE`. (t-1090)
   */
  onNotice: (handler: (project: ProjectId, text: string) => void) =>
    listen<{ project: ProjectId; text: string }>('cide://pool-notice', (e) =>
      handler(e.payload.project, e.payload.text),
    ),
}

/* -----------------------------------------------------------------------------------------
 * Settings → Harness → Codex. (M93)
 *
 * The codex launch configuration's whole readout, computed in Rust (`cmd::settings::
 * codex_cli_support`): the binary's verdict, what `--version` printed, a verdict per argument and
 * per environment row, and the resolved argv. Hand-mirrored like `ClaudeCliSupport`, because the
 * Rust type is a plain `serde::Serialize` local to that module.
 *
 * Unlike the claude screen there is no TypeScript port of the rules to strike tokens out as they
 * are typed — every verdict arrives here, one round trip per committed edit — so there is no
 * second copy of `cide_core::codex_cli` to drift.
 * --------------------------------------------------------------------------------------- */
export interface CodexCliNote {
  /** The row's index in the stored list. */
  index: number
  /** Refused rows never reach the child. */
  refused: boolean
  /** Why, or what to know. */
  reason: string | null
}

export interface CodexCliSupport {
  /** The configured binary this verdict is about, echoed back. Empty before the first answer. */
  binary: string
  resolved: string | null
  problem: string | null
  version: string | null
  argNotes: CodexCliNote[]
  envNotes: CodexCliNote[]
  gitPermissionsNote?: string | null
  permissionsNote?: string | null
  /** A fresh codex console's argv, program first; `ours` marks what cide adds. */
  argv: { text: string; ours: boolean }[]
}

export const codexCli = {
  onGitPermissionsNotice: (handler: (project: ProjectId, text: string) => void) =>
    listen<{ project: ProjectId; text: string }>('cide://codex-git-permissions-notice', (e) =>
      handler(e.payload.project, e.payload.text),
    ),
  /** Degrades to an empty readout rather than throwing: it renders inside a settings section. */
  support: (project: ProjectId | null = null): Promise<CodexCliSupport> =>
    pendingCommand<CodexCliSupport>(
      'codex_cli_support',
      () => invoke<CodexCliSupport>('codex_cli_support', { project }),
      {
        binary: '',
        resolved: null,
        problem: null,
        version: null,
        argNotes: [],
        envNotes: [],
        argv: [],
      },
    ),
}

/* ------------------------------------------------------------------------------------------
 * What is *working* in each project — the header project tab's badge. (M94)
 *
 * A standalone block with its own type import at the end of the file, which is this file's
 * house rule for a new capability: `onSessionAwaiting`'s block above does the same, and
 * reaching into the big literals at the top to add one line is how two features end up
 * conflicting in a merge over a surface neither of them touched.
 *
 * There is deliberately **no setter half** here, where `awaiting` has one. That feature needs
 * the webview to report acknowledgement, which is a click Rust never sees; this one needs
 * nothing from this end at all — every fact behind the number is in a Rust registry, for every
 * project, including the ones this window is not drawing. See `panes/running.ts`.
 * --------------------------------------------------------------------------------------- */
import type { ProjectRunning, ProjectRunningSet } from './generated'

export const running = {
  /**
   * The counts as Rust currently computes them.
   *
   * `cide://project-running` below is a *change* notification, so a window that opens between
   * two changes has heard nothing — and a window built by a detach is exactly that. The `at` on
   * the answer is what lets the caller drop a reply a broadcast overtook.
   */
  current: () => invoke<ProjectRunningSet>('project_running_counts'),
}

/**
 * Subscribe to the counts. The whole set every time, and projects with nothing running are
 * omitted rather than carried as zeroes — absence is the message.
 */
export const onProjectRunning = (handler: (projects: ProjectRunning[], at: number) => void) =>
  listen<ProjectRunningSet>('cide://project-running', (e) =>
    handler(e.payload.projects, e.payload.at),
  )

/* -----------------------------------------------------------------------------------------
 * The New project wizard. (M97)
 *
 * Its own block at the end, per the append-only rule. Three commands and one event, all
 * `cmd::new_project`'s — see its header for what each step does and which failures stop it.
 * --------------------------------------------------------------------------------------- */
import type {
  NewProjectOutcome,
  NewProjectProbe,
  NewProjectProgress,
  NewProjectRequest,
} from './generated'

export const newProjectApi = {
  /** What is at a typed path: exists, empty, a repository, OpenSpec already, the CLI missing. */
  probe: (path: string) => invoke<NewProjectProbe>('project_new_probe', { path }),
  /**
   * One folder, from the parented picker with a New Folder row. `null` means cancelled.
   *
   * Not `projectMenu.browse` — that one is multi-select and says *Open* — and never the dialog
   * plugin's `open()`, for the reason `projectMenu.browse` gives.
   */
  pickLocation: () => invoke<string | null>('project_pick_location'),
  /** Create and open. Resolves with every failed step even when the project opened. */
  create: (request: NewProjectRequest) => invoke<NewProjectOutcome>('project_new', { request }),
  /** A step started, finished or failed. Sent to every window; only a wizard listens. */
  onProgress: (handler: (progress: NewProjectProgress) => void) =>
    listen<NewProjectProgress>('cide://project-new-progress', (e) => handler(e.payload)),
}

// --- the tree's clipboard, shared by every window -------------------------------------------
//
// Appended rather than folded into `fsClipboard` above, per this file's append-only rule.
import type { FileClip } from './generated'

/**
 * Explorer's native Copy/Cut clipboard, shared by windows and independent processes.
 * `get` refreshes from the OS; `onChanged` mirrors changes within this process.
 */
export const fileClip = {
  /** Refresh before paste and on desktop focus; ordinary text/image clipboards return null. */
  get: () => invoke<FileClip | null>('fs_clip_get'),
  /** Publish metadata and text together, returning the backend-assigned snapshot identity. */
  set: (clip: Omit<FileClip, 'id'>) => invoke<FileClip>('fs_clip_set', { clip }),
  /** Drop the clip — Escape on a pending cut. A cut's paste clears it in Rust by itself. */
  clear: (id: string) => invoke<void>('fs_clip_clear', { id }),
  /**
   * `cide://fs-clip-changed`: taken, cleared, consumed by a cut's paste, or dropped because the
   * project it came from closed. To every window.
   */
  onChanged: (handler: (clip: FileClip | null) => void) =>
    listen<{ clip: FileClip | null }>('cide://fs-clip-changed', (e) => handler(e.payload.clip)),
}

// --- self-update ----------------------------------------------------------------------------
//
// Appended, per this file's append-only rule. The check runs in Rust (`cide-app`'s `updater`
// module): the webview's CSP allows no request to GitHub, and the install replaces files on disk.
import type { UpdateCheck, UpdateInfo, UpdateProgress } from './generated'

/**
 * A newer cide release: the start-up check's finding, the manual check, install and restart.
 *
 * *Skip this version* is not here — it is `settings.set({ update })`, so the skip is stored and
 * broadcast like any other setting and the Settings screen can clear it.
 */
export const update = {
  /** What the start-up check found, for a window that mounted after the event went out. */
  status: () => invoke<UpdateInfo | null>('update_status'),
  /** *Check for updates*: ignores the skipped version, and never rejects — a failure is `unavailable`. */
  check: () => invoke<UpdateCheck>('update_check'),
  /** Download, verify, replace. Resolves with the installed version; does not restart. */
  install: () => invoke<string>('update_install'),
  /** Restart into the installed version. Ask `app.quitRequested` first; this does not. */
  restart: () => invoke<void>('update_restart'),
  /** `cide://update-available`: the start-up check found a release the user has not skipped. */
  onAvailable: (handler: (info: UpdateInfo) => void) =>
    listen<UpdateInfo>('cide://update-available', (e) => handler(e.payload)),
  /** `cide://update-progress`: at most one per percent of the download. */
  onProgress: (handler: (progress: UpdateProgress) => void) =>
    listen<UpdateProgress>('cide://update-progress', (e) => handler(e.payload)),
  /** `cide://update-ready`: the new version is on disk; a restart runs it. */
  onReady: (handler: (version: string) => void) =>
    listen<{ version: string }>('cide://update-ready', (e) => handler(e.payload.version)),
  /**
   * `cide://update-check-requested`: the macOS menu bar's *Check for Updates…*, addressed to
   * one shell window. Filtered here by label for `onMouseNav`'s reason — `emit_to` reaches
   * every webview, and each would check and draw the answer again.
   */
  onCheckRequested: (handler: () => void) =>
    listen<{ window: string }>('cide://update-check-requested', (e) => {
      if (e.payload.window === windowLabel()) handler()
    }),
}

// --- the session journal (M134) ----------------------------------------------------------
//
// Appended, per this file's append-only rule. The Agents panel's Sessions tab: every agent
// conversation cide has hosted for a project, from `sessions.json` (`cide-app`'s `sessions_state`).
import type { SessionListing, TranscriptSearch, UserInputPage } from './generated'

export const sessionJournal = {
  conversationRead: (project: ProjectId, id: string, generation?: string, before?: string) =>
    invoke<import('./generated').ConversationPage>('sessions_conversation_read', {
      project, id, generation: generation ?? null, before: before ?? null,
    }),
  conversationDetail: (project: ProjectId, id: string, generation: string, item: string, offset: number) =>
    invoke<[string, number | null]>('sessions_conversation_detail', {
      project, id, generation, item, offset,
    }),
  userInputs: (project: ProjectId, id: string, before?: number) =>
    invoke<UserInputPage>('sessions_user_inputs', { project, id, before: before ?? null }),
  onUserInputsChanged: (handler: (project: ProjectId, id: string) => void) =>
    listen<{ project: ProjectId; id: string }>('cide://user-inputs-changed', (e) => handler(e.payload.project, e.payload.id)),
  /** The project's agent sessions, newest first, with liveness and the pane showing each. */
  list: (project: ProjectId) => invoke<SessionListing>('sessions_list', { project }),
  /**
   * Which conversations' transcripts say `query`. `token` must grow with every call: a search
   * that a newer token overtook stops reading and answers `cancelled`.
   */
  search: (project: ProjectId, query: string, token: number) =>
    invoke<TranscriptSearch>('sessions_search', { project, query, token }),
  /** What Open means for one row: mirror a live child, continue an ended one, or why not. */
  open: (project: ProjectId, id: string) => invoke<RunOpen>('sessions_open', { project, id }),
  /**
   * Change the tab's grouping (M199) and get the listing it leaves — the reply redraws this
   * window; the others hear `cide://sessions-changed`. Rejects with `sessionGroupRefused` and the
   * sentence to show.
   */
  organize: (project: ProjectId, edit: import('./generated').SessionEdit) =>
    invoke<SessionListing>('sessions_organize', { project, edit }),
  /** `cide://sessions-changed`: a project's journal moved; re-ask with `list`. */
  onChanged: (handler: (project: ProjectId) => void) =>
    listen<{ project: ProjectId }>('cide://sessions-changed', (e) => handler(e.payload.project)),
}

/** Experimental pairing operations; selections never change project or global settings. */
export const peerChat = {
  open: (project: ProjectId) => invoke<TabId>('peer_chat_open', { project }),
  configure: (project: ProjectId, tab: TabId, selection: import('./generated').PeerChatSelection) => invoke<void>('peer_chat_configure', { project, tab, selection }),
  pause: (project: ProjectId, tab: TabId, paused: boolean) => invoke<void>('peer_chat_pause', { project, tab, paused }),
  receipts: (project: ProjectId, tab: TabId) => invoke<import('./generated').PeerChatReceipt[]>('peer_chat_receipts', { project, tab }),
  reviews: () => invoke<import('./generated').PeerChatReviews>('peer_chat_reviews'),
  onReviews: (handler: (snapshot: import('./generated').PeerChatReviews) => void) =>
    listen<import('./generated').PeerChatReviews>('cide://peer-chat-reviews', (e) => handler(e.payload)),
  plan: (project: ProjectId, tab: TabId) => invoke<PaneRestore[]>('peer_chat_plan', { project, tab }),
}

/** User decisions are independent of the task board and retain their originating conversation. */
export const userRequests = {
  list: (project: ProjectId) => invoke<import('./generated').UserRequestsView>('user_requests_list', { project }),
  dismiss: (project: ProjectId, id: string) =>
    invoke<import('./generated').UserRequestsView>('user_request_dismiss', { project, id }),
  respond: (project: ProjectId, id: string, response: import('./generated').UserRequestResponse) =>
    invoke<import('./generated').UserRequestsView>('user_request_respond', { project, id, response }),
}

/** Native image writes use raw framed RGBA, avoiding JSON pixels and resource-table handles. */
export const imageClipboard = {
  writeRgba: (width: number, height: number, rgba: Uint8Array) => {
    const head: import('./generated').ClipboardImageWrite = { width, height }
    return invoke<void>('clipboard_write_image', packFrame(JSON.stringify(head), rgba))
  },
}


export const decisionApi = {
  snapshot: (offset=0, limit=200, scenario: import('./generated').DecisionScenario | null=null, project: import('./generated').ProjectId | null=null) =>
    invoke<import('./generated').DecisionSnapshot>('decision_snapshot', { offset, limit, scenario, project }),
  clear: () => invoke<void>('decision_clear'),
  feedback: (id: number, helpful: boolean) => invoke<void>('decision_feedback', { id, helpful }),
  auto: (session: string, enabled: boolean) => invoke<void>('decision_auto', { session, enabled }),
  probe: (settings: import('./generated').DecisionSettings) => invoke<string>('decision_probe', { settings }),
}

export const languageServers = {
  get: (project: ProjectId) => invoke<import('./generated').LanguageServerSnapshot[]>('language_servers_get', { project }),
  control: (project: ProjectId, source: string | null, action: import('./generated').LanguageServerAction) => invoke<void>('language_servers_control', { project, source, action }),
  logs: (project: ProjectId, source: string, after: number) => invoke<import('./generated').LanguageServerLogs>('language_servers_logs', { project, source, after }),
}

/** Clipboard snapshots and shared file buffers live in the native process, never the layout. */
export const clipboardComparison = {
  open: (project: ProjectId, path: string, text: string) =>
    invoke<TabId>('tab_open_clipboard_diff', { project, path, text }),
  content: (snapshotId: string) => invoke<string>('clipboard_diff_content', { snapshotId }),
}
export const sharedDocument = {
  onRedockRequested: (handler: () => void) =>
    listen<string>('cide://editor-redock-requested', event => { if (event.payload === windowLabel()) handler() }),
  sync: (path: string, expected: number | null, next: import('./generated').SharedDocumentSnapshot | null) =>
    invoke<import('./generated').SharedDocumentSnapshot | null>('shared_document_sync', { path, expected, next }),
  onChanged: (handler: (event: { path: string; version: number }) => void) =>
    listen<{ path: string; version: number }>('cide://shared-document-changed', event => handler(event.payload)),
}

/** Images owned by an OpenSpec draft, then copied into retained run storage. */
export const specImages = {
  stage: (paths?: readonly string[]) => invoke<ImageDoc[]>('spec_images_stage', { paths: paths ?? null }),
  release: (paths: readonly string[]) => invoke<void>('spec_images_release', { paths }),
  pick: () => invoke<string[]>('spec_images_pick'),
}

/* --------------------------------------------------------------------------------------
 * Parked terminals whose child has gone. (M196) See `emit::panes_retired` for the two moments
 * this fires, and `layout/paneHosts.ts`'s `retireHosts` for what a window does about it.
 * ------------------------------------------------------------------------------------ */
export const onPanesRetired = (
  handler: (sessions: SessionId[], panes: { pane: PaneId; session: SessionId | null }[]) => void,
) =>
  listen<{ sessions: SessionId[]; panes: { pane: PaneId; session: SessionId | null }[] }>(
    'cide://panes-retired',
    (e) => handler(e.payload.sessions, e.payload.panes),
  )

/* --------------------------------------------------------------------------------------
 * The macOS menu bar's *Open Recent* (M198). See `cide-app`'s `app_menu` for why a click is
 * routed through a window rather than opened in Rust: the reopen is `projectMenu.reopen`, so a
 * folder gone since the submenu was drawn fails through `Failures`, as it does from the header.
 * ------------------------------------------------------------------------------------ */
export const menuBar = {
  /**
   * `cide://recent-project-requested`, addressed to one shell window. Filtered by label for
   * `onCheckRequested`'s reason — `emit_to` reaches every webview, and each would reopen it.
   */
  onRecentProjectRequested: (handler: (path: string) => void) =>
    listen<{ window: string; path: string }>('cide://recent-project-requested', (e) => {
      if (e.payload.window === windowLabel()) handler(e.payload.path)
    }),
}

export const localReview = {
  state: (project: ProjectId, repo: RepoId) =>
    invoke<import('./generated').LocalReviewState>('git_review_state', { project, repo }),
  note: (project: ProjectId, repo: RepoId, action: import('./generated').LocalNoteAction) =>
    invoke<void>('git_review_note', { project, repo, action }),
  launch: (project: ProjectId, repo: RepoId, harness: import('./generated').Harness, prompt: string) =>
    invoke<RunId>('git_review_launch', { project, repo, harness, prompt }),
  discuss: (project: ProjectId, repo: RepoId, id: string, body: string) =>
    invoke<RunId | null>('git_review_discuss', { project, repo, id, body }),
  onChanged: (handler: (repo: RepoId) => void) =>
    listen<RepoId>('cide://local-review-changed', e => handler(e.payload)),
}

export type DiffNavigationSource =
  | { kind: 'working'; repo: RepoId }
  | { kind: 'commit'; repo: RepoId; oid: string }
  | { kind: 'index'; repo: RepoId; tree: string }
  | { kind: 'review'; review: string; sha: string; base: boolean }
  | { kind: 'proposal'; text: string; original: boolean; request: string; oldPath?: string }

export interface PreparedDiffSource {
  project: ProjectId
  root: string
  path: string
  lease: string | null
}

type TabReveal = { tab: TabId; line: number; column: number; endColumn: number }

export const diffNavigation = {
  prepare: (project: ProjectId, source: DiffNavigationSource, path: string, symbols: boolean) =>
    invoke<PreparedDiffSource>('diff_navigation_prepare', { project, source, path, symbols }),
  release: (lease: string) => invoke<void>('diff_navigation_release', { lease }),
  open: (lease: string, path: string) => invoke<TabId>('diff_source_open', { lease, path }),
  read: (tab: TabId) => invoke<string>('diff_source_read', { tab }),
  reveal: (project: ProjectId, target: TabReveal) =>
    invoke<void>('diff_source_reveal', { project, ...target }),
  onReveal: (receive: (at: TabReveal) => void) =>
    listen<TabReveal & { window: string }>('cide://diff-source-reveal', ({ payload }) => {
      if (payload.window === windowLabel()) receive(payload)
    }),
}
