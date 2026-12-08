// The real diff tab and file editor over a deterministic IPC boundary.
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { GitDiffPane } from '@/panes/GitDiffPane'
import { EditorPane } from '@/panes/EditorPane'
import { bufferHunks } from '@/panes/diffEditModel'
import { installFakeTauri, emitEvent } from '@/demo/fakeTauri'
import { useWorkspace } from '@/store/workspace'
import { diag, file, sharedDocument, settings, diagnostics, symbols, git, localReview, gitLog } from '@/ipc/client'
import { documentFor } from '@/editor/sharedDocuments'
import { saveTab } from '@/editor/openBuffers'
import '@/styles/tokens.css'
import '@/styles/iconMasks.css'
import '@/icons/icon.css'
import '@/editor/highlight.css'

installFakeTauri('shell:audit', new Map(), () => null)
const w = window as any, path = '/project/example.ts'
const long = new URLSearchParams(location.search).has('long')
const base = long ? Array.from({ length: 420 }, (_, index) => 'row ' + index + '\n').join('') : 'zero\none\ntwo\nthree\nfour\n'
const index = base.replace('zero', 'staged')
const start = long ? index.replace('row 143\n', 'ROW 143\n').replace('row 401\n', 'ROW 401\n') :
  index.replace('one', 'ONE').replace('three', 'THREE')
let disk = start.replaceAll('\n', '\r\n'), version = 1, snapshot: any
const spec = { title: 'example.ts', oldPath: 'example.ts', newPath: 'example.ts',
  origin: { kind: 'git', repo: 'repo', side: 'unstaged', path: 'example.ts' } } as const
const boot: any = { role: { kind: 'shell', active: 'p' }, workspace: {
  rev: 1, projects: { p: { id: 'p', tabs: [
    { id: 'diff', kind: { kind: 'diff', spec, preview: true, document: { path, dirty: false } }, tree: { panes: {} } },
  ], activeTab: 'diff', roots: [{ path: '/project' }], detached: {} } }, windows: {},
  settings: { theme: 'light', editor: { autosave: false, completion: false, diffView: 'split' }, inspections: {}, git: {} },
} }
useWorkspace.setState({ boot })
diag.log = async () => {}
file.read = async () => ({ path, text: disk, writable: true, stamp: stamp() }) as any
function stamp() { return { mtimeNanos: String(version), len: disk.length } }
file.write = async (_, next) => { disk = next; version++; return stamp() }
file.position = async () => long ? { path, line: 390, column: 1, topLine: 385, folds: [] } as any : null
file.backupRead = async () => null
file.setDirty = async (_, __, dirty) => { w.dirty = dirty; return { rev: 1 } }
settings.get = async () => boot.workspace.settings
settings.set = async patch => {
  Object.assign(boot.workspace.settings.editor, patch.editor)
  emitEvent('cide://workspace-changed', boot.workspace)
  return boot.workspace.settings
}
symbols.outline = async () => ({ kind: 'ready', language: 'TypeScript', symbols: [], truncated: false })
diagnostics.get = async () => ({ kind: 'unavailable', reason: 'audit' }) as any
git.repos = async () => []
sharedDocument.sync = async (_, expected, next) => {
  if (next && (snapshot?.version ?? null) === expected) snapshot = { ...next, version: (expected ?? 0) + 1 }
  return snapshot
}
git.diffDocument = async () => path
git.stage = async (_, __, selections) => { w.staged = selections; return {} as any }
git.diffFile = async (_, __, filePath, side) => {
  const current = side === 'staged' ? index : disk.replaceAll('\r\n', '\n')
  const original = side === 'unstaged' ? index : base
  // Put the two original edits in one real-world context-3 hunk.
  const hunks = !long && current === start && original === index ? [{
    index: 0, oldStart: 1, newStart: 1, oldLines: 5, newLines: 5, header: '',
    lines: index.trimEnd().split('\n').flatMap((content, n) => n === 1 || n === 3 ? [
      { origin: 'deletion', oldLineno: n + 1, newLineno: null, content, noNewline: false },
      { origin: 'addition', oldLineno: null, newLineno: n + 1, content: content.toUpperCase(), noNewline: false },
    ] : [{ origin: 'context', oldLineno: n + 1, newLineno: n + 1, content, noNewline: false }]),
  }] : bufferHunks(original, current)
  if (!hunks.length && side === 'staged') throw { kind: 'noSuchChange', path: filePath }
  return { path: filePath, oldPath: null, side, status: hunks.length ? 'modified' : 'unmodified', binary: false, newMode: 0o100644,
    oldMode: 0o100644, oldText: original, newText: current, hunks, rev: String(version) + side,
    partialOk: true, textsOmitted: false } as any
}
gitLog.diff = async () => ({ ...await git.diffFile('p', 'repo', 'example.ts', 'combined'),
  old: { kind: 'commit', oid: 'abc' }, new: { kind: 'workingTree' }, oldOid: 'abc', newOid: null }) as any
localReview.state = async () => ({ notes: [], run: null, remote: null }) as any
w.text = () => documentFor(path)?.state.doc.toString()
w.saved = () => disk
w.save = () => saveTab('diff')
w.editor = () => EditorView.findFromDOM(document.querySelector('#diff .cm-content')!)
w.setAutosave = (on: boolean) => useWorkspace.setState({ boot: { ...boot, workspace: { ...boot.workspace,
  settings: { ...boot.workspace.settings, editor: { ...boot.workspace.settings.editor, autosave: on } } } } })
function Fixture() {
  const [peer, setPeer] = useState(false)
  const [revision, setRevision] = useState<boolean | 'frozen'>(false)
  const [showDiff, setShowDiff] = useState(true)
  w.peer = setPeer
  w.showDiff = setShowDiff
  w.revision = setRevision
  const shown = revision ? { ...spec, origin: { kind: 'gitRevision' as const, repo: 'repo', path: 'example.ts',
    new: revision === 'frozen' ? { kind: 'commit' as const, oid: 'def' } : { kind: 'workingTree' as const },
    old: { kind: 'commit' as const, oid: 'abc' } } } : spec
  return <div style={{ display: 'flex', height: '100vh' }}>
    <section id="diff" style={{ width: '100%', minWidth: 0 }}>{showDiff && <GitDiffPane project="p" tab="diff" spec={shown} visible />}</section>
    {peer && <section id="peer" style={{ width: '25%' }}><EditorPane path={path} project="p" tab="peer" /></section>}
  </div>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
