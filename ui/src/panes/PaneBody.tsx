import { PeerChatPane } from './PeerChatPane'
import { ReviewEditor } from '@/gitlab/ReviewEditor'
import { documentFromKey } from '@/gitlab/store'
/**
 * What goes inside a pane frame.
 *
 * Every pane is one of three things, and the distinction only exists after a restart:
 *
 * * a live terminal, which is every pane during normal use;
 * * a Claude pane whose conversation is resumable but which has not been asked to resume —
 *   it shows a splash instead of spawning, because reopening a six-pane project must not
 *   silently start six agents at once;
 * * a restored shell, which respawns at once and says in its own transcript what it did or
 *   did not get back. That notice is written by Rust into the terminal, not rendered here:
 *   as a DOM sibling above the terminal it pushed the terminal out of the pane frame and
 *   painted over the next row's title bar.
 *
 * Deciding this here rather than inside `TerminalPane` keeps that component about wiring a
 * PTY to a terminal, with no opinion about whether one should exist yet.
 */
import { useState, type ReactNode } from 'react'
import { TerminalPane } from './TerminalPane'
import { EditorPane } from './EditorPane'
import { UntitledPane } from './UntitledPane'
import { DiffSourcePane } from './DiffSourcePane'
import { ClipboardDiffPane } from './ClipboardDiffPane'
import { PageTabBody, isPageTab } from './PageTabBody'
import { ImagePane } from './ImagePane'
import { imageKindFor } from './imageKinds'
import { ExcalidrawHost } from './ExcalidrawHost'
import { drawingKindFor } from './excalidrawKinds'
import { ClaudeDiffPane } from './ClaudeDiffPane'
// Not lazy-loaded, for the reason `ImagePane` below is not: a pane that renders nothing for a
// frame while a chunk arrives is a pane the layout measures at zero.
import { GitDiffPane } from './GitDiffPane'
import { RevisionPane } from './RevisionPane'
import { MergePane } from './MergePane'
import { ResumeSplash } from '@/windows/ResumeSplash'
import { paneSessionId } from '@/layout/paneHosts'
import { useShallow } from 'zustand/react/shallow'
import { useWorkspace } from '@/store/workspace'
import type { Bootstrap, ConsoleHarness, DiffSpec, Pane, PaneId, PaneRestore, ProjectId, TabId, TabKind } from '@/ipc/client'

/** The `TabKind::Revision` arm, so the lookup below and the pane agree about its shape. */
type RevisionTab = Extract<TabKind, { kind: 'revision' }>

/** The `TabKind::Merge` arm — the three-pane conflict resolver. (M20) */
type MergeTab = Extract<TabKind, { kind: 'merge' }>

/**
 * # Why the tab kind is read off the mirror instead of being passed in
 *
 * Every other document branch below is told what its tab is: `App.tsx` computes `diff` and
 * `editor` from `tab.kind` and hands them down. That is one shape, and a `revision` prop beside
 * them would be the obvious third — except that it would work in `App.tsx`'s call site and
 * nowhere else, and it is not the only reason to prefer this.
 *
 * `panes/diffTabs.ts` already established the pattern and its header carries the argument in
 * full: a pane that can answer a question about its own tab out of the `Workspace` that
 * `cide://workspace-changed` delivers to *every* window does not depend on one host remembering
 * to thread a prop through. This project's most repeated defect is a prop that stops one
 * component short — `check:editor` asserts that `onScreen` is passed on in two files for exactly
 * that reason — and a tab kind that silently renders as a terminal is that defect with a spawn
 * on the end of it. The alternative — a `panes` index keyed by `PaneId` — would be a second
 * structure to keep in step with the tree that already holds one.
 *
 * # One walk, three answers
 * What the owning tab makes of this pane: a revision document, a merge resolver, or neither.
 *
 * `revisionTabFor`'s siblings (`mergeTabFor`, `mergeTabIdFor`) used to be two more selectors
 * of the same shape, and the trio cost three linear walks over every tab of the project, per
 * pane, per store notification — O(panes × tabs) twice per gesture, which is real arithmetic
 * with a dozen tabs and a dozen panes open. One walk answers all three questions, and it
 * stops at the pane's *owning* tab: a pane lives in exactly one tab, so once that tab is
 * found there is nothing further down the strip worth looking at.
 *
 * **Never a fresh object per hit** — the members are the mirror's own `tab.kind`, a plain
 * string, or `null`, and every miss shares `NO_DOCUMENT`. The composite itself is fresh per
 * call, which is exactly why the caller must read it through `useShallow`: member-wise the
 * answer is stable between snapshots that did not move the tab, and `Object.is` on the
 * wrapper would re-render this pane for every unrelated workspace change. That trap is the
 * one `check:selectors` cannot see (the fresh value is built inside a named function rather
 * than inline in the selector), which is why it is spelled out here. A spread like
 * `{ ...tab.kind, id: tab.id }` would smuggle the same bug into a *member* — do not.
 */
interface DocumentTab {
  revision: RevisionTab | null
  merge: MergeTab | null
  /** The merge tab's own id — the resolver closes its tab once the file is written. */
  mergeTab: string | null
}

const NO_DOCUMENT: DocumentTab = { revision: null, merge: null, mergeTab: null }

function documentTabFor(
  boot: Bootstrap | null,
  project: string | undefined,
  pane: PaneId,
): DocumentTab {
  if (boot === null || project === undefined) return NO_DOCUMENT
  const tabs = boot.workspace.projects[project]?.tabs
  if (tabs === undefined) return NO_DOCUMENT
  for (const tab of tabs) {
    if (!(pane in tab.tree.panes)) continue
    if (tab.kind.kind === 'revision') return { revision: tab.kind, merge: null, mergeTab: null }
    if (tab.kind.kind === 'merge') return { revision: null, merge: tab.kind, mergeTab: tab.id }
    // The owning tab, and it is neither — stop scanning: no other tab can hold this pane.
    return NO_DOCUMENT
  }
  return NO_DOCUMENT
}

export interface PaneBodyProps {
  /** The project this pane belongs to, so its child reaches the right IDE server. */
  project?: string | undefined
  /** The project's primary session — what a `forkPrimary` split branches from. */
  primarySession?: string | undefined
  pane: Pane
  cwd: string
  /**
   * Set when this pane's tab is a diff, which makes it a document rather than a process.
   *
   * A `ClaudeMcp` diff additionally holds an agent turn open, so the pane it renders is the
   * only thing standing between the model and an answer.
   */
  diff?: DiffSpec | undefined
  /**
   * Set when this pane's tab is a file, which makes it a document rather than a process.
   *
   * Deliberately the same shape as `diff` above: both say "this tab is not a terminal, here
   * is what it is instead", and the tab id travels with the path because the editor reports
   * the dirty dot back to the tab that draws it. (M9)
   */
  editor?: { tab: string; path: string } | undefined
  untitled?: { tab: TabId; draft: Extract<TabKind, { kind: 'untitled' }> } | undefined
  /**
   * This pane's entry in the launch plan, when the workspace was restored.
   *
   * Absent for a pane created during the session — those always spawn, because the user
   * just asked for them.
   */
  restore?: PaneRestore | undefined
  /** The project's roots and the open gesture, for file links in terminal output. */
  roots?: readonly string[] | undefined
  onOpenPath?: ((path: string, at: { line: number; column: number } | null) => void) | undefined
  /** Ctrl+click on a directory. Absent in a window with no file tree — see `TerminalPane`. */
  onRevealPath?: ((path: string) => void) | undefined
  /** File history is available only when the host has the bottom tool window. */
  onShowHistory?: ((path: string) => void) | undefined
  /** Inactive tabs stay mounted. Their editors release the status readout and their
   * harness panels defer prompt matching until the tab returns to the screen. */
  onScreen?: boolean | undefined
  onSessionBound?: ((session: string, choice?: ConsoleHarness) => Promise<void> | void) | undefined
}

export function PaneBody({
  pane,
  cwd,
  project,
  primarySession,
  diff,
  editor,
  untitled,
  restore,
  roots,
  onOpenPath,
  onRevealPath,
  onShowHistory,
  onSessionBound,
  onScreen,
}: PaneBodyProps): ReactNode {
  // Every hook first, unconditionally, before the dispatch below returns for anything.
  //
  // This used to sit *after* the editor and diff early returns, which is a rules-of-hooks
  // violation: React identifies a hook by its call order within a component, so a render
  // that returns early declares fewer hooks than one that does not, and every later hook
  // shifts by one. It was harmless only because a pane's kind is fixed for the life of a
  // mount — a property of today's callers, not a guarantee any of them promise, and one
  // React's own lint will not accept regardless.
  //
  // Hoisting is free here. The initialiser is a pure read of the host registry, and for the
  // two document cases `restore` is `undefined` anyway — `lifecycle::entry_for` plans an
  // entry only for a Claude or Shell pane — so `held` computes to `false` and is never
  // consulted. What is *not* free is reordering these two calls relative to each other, or
  // moving them below the splash branch that reads them.

  // Whether this pane is held at a splash instead of spawning.
  //
  // A pane that already has a *running* child has nothing to decide: the terminal attaches
  // to it and there is nothing to resume.
  //
  // Asked of the host registry, not of `pane.session`. That field is what the domain saved
  // last time and it is set on every restored pane, so the predicate used to read
  // `!bound` — and a restored pane is bound by definition, which made the Resume splash
  // unreachable and every non-eager pane spawn silently on launch. That is precisely what
  // `eager` exists to prevent: reopening a six-pane project started six agents.
  //
  // `paneSessionId` also survives host eviction, so a pane the user resumed and then left
  // parked in another tab does not come back offering to resume itself a second time.
  //
  // Latched on the first render rather than recomputed. `paneSessionId` flips to defined the
  // moment the child spawns, which is a render or two after this pane decided what to show —
  // and the splash and the terminal are different element *types* in the same position, so a
  // `<ResumeSplash/>` becoming a `<TerminalPane/>` on its own would unmount and re-mount
  // whatever React had just put there.
  //
  // This used to matter for shells too, when a restored one rendered as `<>banner +
  // terminal</>`: the fragment collapsing to a bare `<TerminalPane/>` tore down a terminal
  // that had only just attached, and the banner was on screen for one frame — not long enough
  // to read the only notice the user got. Both problems went away with the banner, which is
  // now a line inside the transcript rather than a DOM sibling; the latch stays for the
  // splash, which genuinely does swap element types.
  const [held] = useState(
    () => restore !== undefined && !restore.eager && paneSessionId(pane.id) === undefined,
  )
  const [resumed, setResumed] = useState(false)
  const [recovery, setRecovery] = useState<'picker' | 'fresh'>('picker')

  /*
   * What this pane's tab makes of it — revision document, merge resolver, or neither. (M18)
   *
   * A hook, so it belongs up here rather than beside the branches that use it — see the
   * paragraph above about hook order, which is the rule that makes this placement
   * non-negotiable rather than tidy.
   *
   * One subscription over three, and through `useShallow` — the sanctioned escape
   * `check:selectors` names — because `documentTabFor` builds a small composite whose
   * *members* are the mirror's own values (or the shared `NO_DOCUMENT`): shallow-equal
   * between snapshots that did not move the owning tab, never `Object.is`-equal as a
   * wrapper. Its header carries the cost argument and the fresh-object trap in full.
   */
  const { revision, merge, mergeTab } = useWorkspace(
    useShallow((s) => documentTabFor(s.boot, project, pane.id)),
  )

  const pairTab = useWorkspace((s) => s.boot?.workspace.projects[project ?? '']?.tabs.find((t) => t.peerChat !== undefined && pane.id in t.tree.panes))
  const documentTab = useWorkspace(s => s.boot?.workspace.projects[project ?? '']?.tabs.find(t => pane.id in t.tree.panes))
  // The page tab this pane belongs to, if it is one (Settings, OpenSpec, docs, docker…). Another
  // hook, so it sits with the other selectors above every early return. The tab object is the
  // snapshot's own (structurally shared), so this is `Object.is`-stable until the tab changes.
  const pageTab = useWorkspace((s) => {
    const tab = s.boot?.workspace.projects[project ?? '']?.tabs.find((t) => pane.id in t.tree.panes)
    return tab && isPageTab(tab.kind) ? tab : undefined
  })
  if (pairTab) return <PeerChatPane tab={pairTab} pane={pane} cwd={cwd} project={project} primarySession={primarySession} restore={restore} roots={roots} onOpenPath={onOpenPath} onRevealPath={onRevealPath} onSessionBound={onSessionBound} onScreen={onScreen} />

  // A file is a document too: no session, no spawn, nothing to resume. (M9)
  //
  // Dispatched on the PANE kind, not the tab kind. Splitting a File tab creates a Claude
  // pane — `default_intent` says so — and keying this on the tab would render a second
  // independent `EditorPane` over the same path in it. Two editors over one file, each with
  // its own CodeMirror state and neither aware of the other, against a single tab-level
  // dirty flag: saving in one would clear the close guard while the other still held
  // unsaved text. Keying on the pane means a File tab has exactly one editor, which is what
  // makes one dirty flag per tab the right shape rather than a race.
  if (diff?.origin.kind === 'gitLab' && pane.kind === 'diff') {
    return <ReviewEditor tab={documentTab?.id} document={documentFromKey(diff.origin.document)} project={project ?? null} visible={onScreen ?? true} />
  }
  if (documentTab?.kind.kind === 'diffSource' && pane.kind === 'editor') {
    return <DiffSourcePane key={documentTab.id} tab={documentTab.id} source={documentTab.kind} visible={onScreen} />
  }
  if (documentTab?.kind.kind === 'clipboardDiff' && pane.kind === 'editor') {
    return <ClipboardDiffPane snapshotId={documentTab.kind.snapshotId}
      path={documentTab.kind.path} tab={documentTab.id} project={project}
      pane={pane.id} root={cwd} onScreen={onScreen} onShowHistory={onShowHistory} />
  }

  // A page tab that has been split: the page is the tree's editor-kind pane, and the splits are
  // Claude/shell panes that fall through to the terminal below. Keyed on the PANE kind for the
  // same reason the File tab's editor is — see `PageTabBody.tsx`.
  if (pageTab && project !== undefined && pane.kind === 'editor') {
    return <PageTabBody project={project} kind={pageTab.kind} active={onScreen ?? true} />
  }

  if (untitled && project && pane.kind === 'editor') {
    return <UntitledPane {...untitled} project={project as ProjectId} pane={pane.id} onScreen={onScreen} />
  }

  if (editor && pane.kind === 'editor') {
    /*
     * An image is a file tab too, and the fork is here rather than in Rust. (M18)
     *
     * `imageKindFor` reads the extension and nothing else, which is the only input available
     * on a pane's first render — the alternative, a `PaneKind::Image` written by
     * `tab_open_file`, was rejected for two reasons. It would put a *derived* fact in
     * `workspace.json`, so a `.png` opened before the format list grew would come back as an
     * editor for ever; and it would have needed a second extension table in Rust, which is
     * precisely the drift `cide_core::image` refuses to carry (it sniffs bytes instead).
     *
     * Keying on `pane.kind === 'editor'` still, so this inherits the rule the comment below
     * states: splitting a File tab makes a *Claude* pane, and a tab-level fork would render a
     * second image viewer inside it.
     *
     * `ImagePane` is not lazy-loaded and must not become so. A pane that renders nothing for a
     * frame while a chunk arrives is a pane the layout measures at zero, which is the failure
     * `layout/paneHosts.ts` spends thirty lines preventing for terminals.
     *
     * A drawing is a file tab too, and its fork comes **first**. (M63)
     *
     * `x.excalidraw.png` ends in `.png`, so the image test below would take it and show the
     * picture — the very file the drawing pane exists to edit. `drawingKindFor` is asked before
     * `imageKindFor` for that reason alone, and `check:excalidraw` pins the order. Same rule
     * as the image fork in every other respect: by name, on the pane kind, nothing in Rust.
     *
     * `ExcalidrawHost` is a static import, honouring the rule above — it paints its full-size
     * root on the first frame. What *is* lazy is the drawing engine behind it: 2.7 MB of
     * JavaScript that the pane `import()`s after mounting, in parallel with the file read, and
     * that no window pays for until somebody opens a drawing.
     */
    if (drawingKindFor(editor.path) !== null) {
      return (
        <ExcalidrawHost
          pane={pane.id}
          path={editor.path}
          root={cwd}
          project={project}
          tab={editor.tab}
          onScreen={onScreen}
        />
      )
    }
    if (imageKindFor(editor.path) !== null) {
      return <ImagePane path={editor.path} root={cwd} onScreen={onScreen} />
    }
    return (
      <EditorPane
        path={editor.path}
        onShowHistory={onShowHistory}
        root={cwd}
        project={project}
        tab={editor.tab}
        onScreen={onScreen}
        pane={pane.id}
      />
    )
  }

  /*
   * A file as one commit left it — `TabKind::Revision`. (M18)
   *
   * Keyed on the **pane** kind as well as the tab, exactly like the file branch above and for
   * exactly its reason: `cmd::pane::default_intent` gives every non-console tab
   * `SplitIntent::NewClaude`, so splitting a revision tab produces a `PaneKind::Claude` pane
   * bound to a live conversation. Without the `pane.kind` test that pane would render a *second*
   * read-only buffer over the same blob instead of the terminal it is, and the agent's output
   * would go nowhere visible.
   *
   * Before the `held` splash, with the other document branches, and for the reason the revision
   * diff below states: a document must never be offered a Resume.
   *
   * `project` is required by the guard rather than defaulted, because every call this pane makes
   * — `gitLog.fileAt`, `git.repos`, `revisionFile.openTab`, `file.open` — takes a `ProjectId`.
   * A revision tab outside a project is unreachable (a `RepoId` only exists inside one), so this
   * is a type narrowing rather than a case with behaviour behind it.
   */
  /*
   * The conflict resolver. (M20)
   *
   * Guarded on the pane kind for `revision`'s reason, stated just below: splitting a non-console
   * tab produces a `PaneKind::Claude` pane, and without this test that pane would draw a second
   * resolver over the same conflict instead of the terminal it is.
   *
   * Before the `held` splash, with every other document branch, and for the reason the revision
   * diff states: a document must never be offered a Resume.
   */
  if (merge && mergeTab && pane.kind === 'editor' && project) {
    return (
      <MergePane
        project={project}
        repo={merge.repo}
        path={merge.path}
        tab={mergeTab}
        {...(onScreen === undefined ? {} : { onScreen })}
      />
    )
  }

  if (revision && pane.kind === 'editor' && project) {
    return (
      <RevisionPane
        project={project}
        tab={documentTab?.id}
        repo={revision.repo}
        path={revision.path}
        rev={revision.rev}
        from={revision.from}
        onScreen={onScreen}
        pane={pane.id}
      />
    )
  }

  /*
   * A revision diff — two frozen commits of one file — is a document too. (M18)
   *
   * Handled **here** rather than in `App.tsx`'s fork, which is where a working-tree git diff is
   * intercepted with the note *"a git diff replaces the pane rather than living in one"*. That
   * is the right treatment for the panel's diff, whose Stage footer and side switcher want the
   * whole tab. This one is read-only and has neither, so it is content like the Claude diff
   * below it and belongs in a pane — which also means a revision diff can be split beside a
   * terminal, and torn into its own window, without the tab-level fork having to learn about
   * detached panes.
   *
   * Before the `held` splash, with the other document branches, and that ordering is
   * load-bearing rather than tidy: `restore` is `undefined` for a diff pane (`lifecycle::
   * entry_for` plans an entry only for a Claude or Shell pane), but a restored workspace that
   * ever did plan one would otherwise offer to *resume* a document.
   */
  if (pane.kind === 'diff' && diff && (diff.origin.kind === 'gitRevision' || diff.origin.kind === 'git') && project) {
    // `visible` is spread rather than passed, because `exactOptionalPropertyTypes` makes an
    // explicit `undefined` a different thing from an absent prop — and absent is what makes the
    // pane work the answer out of the workspace mirror instead of being told. See
    // `GitDiffPaneProps.visible`.
    return (
      <GitDiffPane
        project={project}
        tab={documentTab?.id}
        documentPath={documentTab?.kind.kind === 'diff' ? documentTab.kind.document?.path : undefined}
        spec={diff}
        {...(onScreen === undefined ? {} : { visible: onScreen })}
      />
    )
  }

  // A diff is a document, not a process: it never spawns and has no session to adopt. The
  // `ClaudeMcp` case is the one that matters, because it is holding an agent turn open.
  if (diff && diff.origin.kind === 'claudeMcp' && project) {
    return (
      <ClaudeDiffPane visible={onScreen}
        project={project}
        requestId={diff.origin.requestId}
        oldPath={diff.oldPath}
        newPath={diff.newPath}
      />
    )
  }

  if (held && !resumed && pane.kind !== 'shell') {
    // A shell has no conversation to resume, so it is never held: it falls through to the
    // terminal below and respawns immediately, and its notice — "restored, and here is or is
    // not the output from last time" — is written **into the terminal** by Rust, at the top of
    // the transcript, the way `— exited —` is written at the bottom.
    //
    // It used to be a `<RestoredShellBanner/>` rendered as a sibling above `<TerminalPane/>`,
    // and that is what broke the pane. `PaneTitleBar.module.css` gives `.body` a definite
    // height and `PaneSlot` claims `height: 100%` of it, so a sibling ~31px tall pushed the
    // terminal 31px past the bottom of the frame — and the terminal's own background (white,
    // on the default theme) painted over the title bar of the row below. The reported symptom
    // was exactly that. A line inside the transcript cannot do it, scrolls away with the text
    // it describes, and survives a re-dock like every other byte in the pane.
    return (
      <ResumeSplash
        title={pane.title}
        harness={pane.harness ?? pane.continues?.harness ?? 'claude'}
        lastActive={null}
        cwd={cwd}
        onResume={() => setResumed(true)}
        missingConversation={restore?.restore.kind === 'missingConversation'}
        onFresh={() => {
          setRecovery('fresh')
          setResumed(true)
        }}
      />
    )
  }

  // `restore` travels on, always: it is what tells `specFor` to pass `--resume <id>` instead
  // of adopting a `SessionId` whose process died with the last run.
  return (
    <TerminalPane
      pane={pane}
      onScreen={onScreen}
      cwd={cwd}
      project={project}
      primarySession={primarySession}
      restore={restore}
      recovery={recovery}
      roots={roots}
      onOpenPath={onOpenPath}
      onRevealPath={onRevealPath}
      onSessionBound={onSessionBound}
    />
  )
}
