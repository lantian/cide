import React, { StrictMode, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { GitDiffView } from '@/panes/GitDiffPane'
import { DiffPane } from '@/panes/DiffPane'
import { ClipboardDiffPane } from '@/panes/ClipboardDiffPane'
import { EditorSurface } from '@/editor/EditorSurface'
import { gitDocuments, reviewDocuments } from '@/panes/diffNavigationModel'
import { tokenLines } from '@/panes/diffTokens'
import { revealSourceTab } from '@/editor/revealRequest'
import { UsagesPopup } from '@/overlays/UsagesPopup'
import { closeOverlay, useOverlays } from '@/overlays/store'
import { createDispatcher } from '@/keys/dispatch'
import { useKeyGate } from '@/keys/useKeyGate'
import { emitEvent, installFakeTauri } from '@/demo/fakeTauri'
import { useWorkspace } from '@/store/workspace'
import { clipboardComparison, diagnostics, diffNavigation, file, git, gitlab, revisionFile,
  settings, sharedDocument, symbols, type FileDiff } from '@/ipc/client'
import '@/styles/tokens.css'
import '@/editor/highlight.css'

installFakeTauri('shell:audit', new Map(), () => null)
const old = '/* 😀 */ oldCall()', next = '/* 😀 */ newCall()'
const path = 'renamed.go', oldPath = 'original.go', prefix = '/working'
const localPath = 'locals.go', localOldPath = 'before.go'
const header = ['package sample', 'func sample() {']
const context = Array.from({ length: 160 }, (_, i) => i === 40 ? '\t/* 😀 */ localValue := 2' : `\t// line ${i + 1}`)
const removed = '\tremovedValue := 1', added = '\taddedValue := 1'
const oldUse = '\tprintln(localValue, removedValue, externalValue)', newUse = '\tprintln(localValue, addedValue, externalValue)'
const localOld = [...header, removed, ...context, oldUse, '}'].join('\n')
const localNew = [...header, added, '\taddedValue++', ...context, newUse, '}'].join('\n')
const target = 'package sample\n\nfunc Target() {}\n'
const h = window.audit = { prepared: [], opened: [], asked: [], reveals: [], leases: [], answer: 'definition' } as any
const pane = { id: 'pane', kind: 'diff' }
const tab = { id: 'comparison', kind: { kind: 'diff', spec: { newPath: path, oldPath, origin: { kind: 'git' } } },
  tree: { focused: pane.id, panes: { pane } } }
const bindings = [{ key: 'f12', command: 'navigate.definition', when: 'editorFocused' },
  { key: 'shift+f12', command: 'navigate.usages', when: 'editorFocused' }]
const boot: any = { keymap: bindings, commands: [], role: { kind: 'shell', active: 'p', projects: ['p'] }, workspace: {
  rev: 1, windows: {}, projects: { p: { id: 'p', activeTab: tab.id, tabs: [tab], detached: {}, roots: [{ path: prefix }] } },
  settings: { theme: 'light', editor: { diffView: 'split', completion: false, autosave: false }, inspections: {}, git: {} },
} }
useWorkspace.setState({ boot })
settings.get = async () => boot.workspace.settings
settings.set = async patch => {
  Object.assign(boot.workspace.settings.editor, (patch as any).editor)
  emitEvent('cide://workspace-changed', boot.workspace)
  return boot.workspace.settings
}
const files = new Map([[prefix + '/' + path, next], [prefix + '/' + localPath, localNew]])
file.read = async path => ({ path, text: files.get(path) ?? target, writable: true, stamp: { mtimeNanos: '1', len: 20 } }) as any
file.position = file.backupRead = async () => null
git.repos = async () => []
git.diffDocument = async (_, __, ___, path) => prefix + '/' + path
clipboardComparison.content = async id => id === 'locals' ? localOld : old
const shared = new Map()
sharedDocument.sync = async (path, expected, value) => {
  if (value && (shared.get(path)?.version ?? null) === expected) shared.set(path, { ...value, version: (expected ?? 0) + 1 })
  return shared.get(path) ?? null
}
symbols.outline = async () => ({ kind: 'ready', language: 'Go', symbols: [], truncated: false })
diagnostics.get = async () => ({ kind: 'unavailable', reason: 'fixture' }) as any
diffNavigation.prepare = async (project, source, requested, symbols) => {
  h.prepared.push({ source, requested, symbols })
  const root = source.kind === 'working' ? prefix : '/snapshot/' + (source.oid ?? source.tree ?? source.sha ?? (source.original ? 'original' : 'proposal'))
  const path = root + '/' + requested.split('/').pop()
  const contents = { [oldPath]: old, [localOldPath]: localOld, [localPath]: localNew }
  files.set(path, source.text ?? contents[requested] ?? next)
  return { root, path, project: root === prefix ? project : root, lease: root === prefix ? null : root }
}
diffNavigation.release = async lease => { h.leases.push(lease) }
function open(kind: string, version: string, path: string) {
  const id = [kind, version, path].join(':')
  h.opened.push({ kind, version, path, id })
  h.show(id)
  return id
}
file.open = async (_, path) => open('live', '', path)
revisionFile.openTab = async (_, __, path, rev) => open('revision', rev, path)
gitlab.openDocument = async (_, doc) => open(doc.mode, doc.mode === 'base' ? doc.baseSha : doc.headSha, doc.mode === 'base' ? doc.oldPath : doc.path)
diffNavigation.open = async (lease, path) => open('snapshot', lease, path)
diffNavigation.reveal = async (_, at) => { h.reveals.push(at); revealSourceTab(at) }
function lookup(action: string, project: string, path: string, line: number, column: number) {
  h.asked.push({ action, project, path, line, column })
  const external = { path: path.slice(0, path.lastIndexOf('/') + 1) + 'target.go', rel: 'target.go',
    line: 3, column: 6, endColumn: 12, text: 'func Target() {}' }
  let result = external
  const rel = path.split('/').pop()!
  if (rel === localPath || rel === localOldPath) {
    const lines = files.get(path)!.split('\n')
    const word = lines[line - 1]?.slice(column - 1).match(/^\w+/)?.[0]
    if (word === 'externalValue') result = { ...external, path: path.replace(/[^/]+$/, 'other/' + rel), rel: 'other/' + rel }
    else {
      const index = lines.findIndex(text => action === 'usages' ? text.includes('println(') : text.includes(word + ' :='))
      if (!word || index < 0) return { kind: 'notFound' }
      const start = lines[index]!.indexOf(word) + 1
      result = { path, rel, line: index + 1, column: start, endColumn: start + word.length, text: lines[index]! }
    }
  }
  if (action === 'usages' || action === 'implementations') return { kind: 'found', rows: [result, { ...external, line: 1 }], truncated: false }
  if (h.answer === 'unavailable') return { kind: 'unavailable', reason: 'Index unavailable' }
  if (h.answer === 'declaration' && action === 'probe') return { kind: 'declaration' }
  return { path: result.path, line: result.line, column: result.column,
    kind: action === 'probe' ? 'definition' : 'found', interfaceMethod: false }
}
for (const action of ['definition', 'implementations', 'usages', 'probe'] as const) {
  diagnostics[action] = async (...args) => {
    const result = lookup(action, ...args)
    if (h.delay) await new Promise(resolve => { h.resume = resolve })
    return result
  }
}
const row = (origin: string, content: string, oldLineno: number | null, newLineno: number | null) =>
  ({ origin, content, oldLineno, newLineno, noNewline: false })
const staged = { path, oldPath, side: 'staged', oldMode: 33188, newMode: 33188, oldText: old, newText: next,
  oldOid: 'parent', newOid: 'commit', headOid: 'head', indexTree: 'index', partialOk: true, status: 'renamed', binary: false,
  hunks: [{ index: 0, header: '@@ -1 +1 @@', oldStart: 1, newStart: 1, oldLines: 1, newLines: 1,
    lines: [row('deletion', old, 1, null), row('addition', next, null, 1)] }] } as FileDiff
const oldCallLine = localOld.split('\n').length - 1, newCallLine = localNew.split('\n').length - 1
const locals = { ...staged, path: localPath, oldPath: localOldPath, oldText: localOld, newText: localNew, hunks: [
  { index: 0, header: '@@ -3 +3,2 @@', oldStart: 3, newStart: 3, oldLines: 1, newLines: 2,
    lines: [row('deletion', removed, 3, null), row('addition', added, null, 3), row('addition', '\taddedValue++', null, 4)] },
  { index: 1, header: `@@ -${oldCallLine} +${newCallLine} @@`, oldStart: oldCallLine, newStart: newCallLine, oldLines: 1, newLines: 1,
    lines: [row('deletion', oldUse, oldCallLine, null), row('addition', newUse, null, newCallLine)] },
] } as FileDiff
const patch = { ...locals, oldText: null, newText: null, textsOmitted: true }
const token = (text: string) => tokenLines([[{ text: text.slice(0, 9), cls: 'cmt' }, { text: text.slice(9), cls: 'name' }]])
const tokens = { oldLines: token(old), newLines: token(next) }
const review = { review: 'mr', path, oldPath, headSha: 'fork-head', startSha: 'start', baseSha: 'target-base', mode: 'diff', deletedFile: false, newFile: false } as const
const empty = new Set<number>()
const noop = () => {}
const dispatch = createDispatcher({ fallback: noop } as any)

function Fixture() {
  const [mode, setMode] = useState('staged')
  const [layout, setLayout] = useState<'split' | 'unified'>('split')
  const [local, setLocal] = useState(false)
  const [collapsed, setCollapsed] = useState(empty), [expanded, setExpanded] = useState(empty)
  const [destination, show] = useState('')
  h.configure = (mode: string, layout = 'split', local = false) => {
    setMode(mode); setLayout(layout); setLocal(local); show('')
    setCollapsed(mode === 'patch' ? new Set([0]) : empty); setExpanded(empty)
  }
  h.show = show
  useKeyGate({ bindings, context: {}, run: dispatch })
  const popup = useOverlays(s => s.open)
  const diff = mode === 'patch' ? patch : local ? locals : staged
  const documents = useMemo(() => {
    if (mode === 'review') return reviewDocuments({ ...review, path: diff.path, oldPath: diff.oldPath! }, diff as any)
    if (mode === 'revision') {
      const { side, ...history } = diff
      return gitDocuments('repo', { ...history, old: {kind: 'firstParent'}, new: {kind:'commit', oid:'commit'} } as any)
    }
    return gitDocuments('repo', { ...diff, side: mode === 'working' || mode === 'editable' ? 'unstaged' : 'staged' })
  }, [mode, diff])
  return <>
    <section id="diff" hidden={!!destination} data-mode={mode} data-local={local} data-layout={layout} style={{height: '80vh'}}>
      {mode === 'proposal' ? <DiffPane project="p" visible={!destination} requestId={diff.path} oldPath={prefix+'/'+diff.oldPath}
        newPath={prefix+'/'+diff.path} original={diff.oldText!} proposed={diff.newText!} onAccept={noop} onAcceptAsProposed={noop} onReject={noop} />
      : mode === 'clipboard' ? <ClipboardDiffPane project="p" tab="comparison" path={prefix+'/'+diff.path} snapshotId={local ? 'locals' : 'clip'} onScreen={!destination} />
      : <GitDiffView readOnly revisions={{ from:'old', to:'new' }} path={diff.path} diff={diff as any} view={layout}
          tokens={local ? null : tokens} documents={documents} visible={!destination} navigationProject="p" collapsed={collapsed}
          fileTarget={mode === 'editable' ? { working: true, project: 'p', repo: 'repo', tab: 'comparison', path: diff.path, refresh: noop } : undefined}
          onCollapse={index => setCollapsed(previous => { const set = new Set(previous); set.delete(index); return set })}
          foldUnchanged={local} expandedGaps={expanded} onExpandGap={index => setExpanded(previous => new Set(previous).add(index))}
          reason={null} note={null} busy={false} />}
    </section>
    {destination && <section id="destination" style={{ height: '80vh' }}>
      <EditorSurface key={destination} path="target.go" identity={destination} revealTab={destination} doc={target} readOnly /></section>}
    {popup === 'usages' && <UsagesPopup onDismiss={closeOverlay} onGoTo={() => { throw Error('lost version') }} />}
  </>
}

h.caret = () => {
  const el = document.querySelector('#destination .cm-editor')
  if (!el) return null
  const view = EditorView.findFromDOM(el)!
  const { from, to } = view.state.selection.main
  return { line: view.state.doc.lineAt(from).number, column: from - view.state.doc.lineAt(from).from + 1, length: to - from, focused: view.hasFocus }
}
h.proposalView = () => EditorView.findFromDOM(document.querySelector('#diff .cm-merge-b')!)
h.diffCaret = () => {
  const el = document.activeElement as HTMLElement
  if (!el.closest('#diff:not([hidden])')) return null
  const sel = getSelection()!
  const native = el.closest<HTMLElement>('[data-diff-code], .cm-deletedChunk > .cm-deletedLine')
  let text, column, selected
  if (native && sel.focusNode && native.contains(sel.focusNode)) {
    const r = document.createRange()
    r.selectNodeContents(native)
    r.setEnd(sel.focusNode, sel.focusOffset)
    text = native.textContent; column = r.toString().length + 1; selected = sel.toString()
  } else if (el.matches('.cm-content')) {
    const view = EditorView.findFromDOM(el)!
    const { head, from, to } = view.state.selection.main
    const line = view.state.doc.lineAt(head)
    text = line.text; column = head - line.from + 1; selected = view.state.sliceDoc(from, to)
  } else return null
  const rect = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null
  const hit = rect && document.elementFromPoint(rect.x + 1, rect.y + rect.height / 2)
  return { text, column, selected, visible: !!hit?.closest('.cm-line, [data-diff-code], .cm-deletedLine'),
    excerpt: !!native?.closest('[aria-label="Source excerpt"]'), deleted: !!native?.closest('.cm-deletedChunk') }
}
h.point = async (selector: string, word: string, containing: string) => {
  const layout = () => new Promise(resolve => requestAnimationFrame(resolve))
  for (let attempt = 0; attempt < 12; attempt++) {
    for (const el of document.querySelectorAll(selector)) {
      if (!el.textContent?.includes(containing)) continue
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.textContent!.indexOf(word)
        if (at < 0) continue
        const r = document.createRange()
        r.setStart(node, at + 1); r.setEnd(node, at + 2)
        node.parentElement?.scrollIntoView({ block: 'nearest' })
        // Split columns synchronize scroll positions on the following animation frame.
        await layout()
        await layout()
        const rect = r.getBoundingClientRect()
        const x = rect.x + rect.width * 0.6, y = rect.y + rect.height / 2
        if (rect.width && el.contains(document.elementFromPoint(x, y))) return { x, y }
      }
    }
    await layout()
  }
  throw Error('No visible ' + word + ' in ' + selector)
}
createRoot(document.getElementById('root')!).render(<StrictMode><Fixture /></StrictMode>)
