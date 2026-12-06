// Exercise the working diff, its sidebar and the shared MR launch dialog through their actual
// controls. The IPC mock stands in for Rust, which has real-repository integration tests.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { JSDOM } from 'jsdom'
import React, { act, useState } from 'react'

mkdirSync('node_modules/.cache', { recursive: true })
const out = mkdtempSync('node_modules/.cache/cide-work-review-')
const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: 'https://cide.test/?git-story=mock' })
for (const name of ['window', 'document', 'location', 'HTMLElement', 'Element', 'Node', 'DOMParser', 'MutationObserver'])
  globalThis[name] = dom.window[name]
globalThis.self = window
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.requestAnimationFrame = f => setTimeout(f, 0)
globalThis.cancelAnimationFrame = clearTimeout
const widths = new Map()
globalThis.ResizeObserver = window.ResizeObserver = class {
  constructor(callback) { this.callback = callback }
  observe(node) { if (node.dataset.audit === 'gitDiffPane') widths.set(this, node) }
  unobserve() { widths.delete(this) }
  disconnect() { widths.delete(this) }
}
globalThis.IntersectionObserver = class { observe() {} disconnect() {} }
window.HTMLCanvasElement.prototype.getContext = () => null
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }
HTMLElement.prototype.scrollIntoView = () => {}
Object.defineProperties(HTMLElement.prototype, {
  offsetHeight: { get() { return this.dataset.audit === 'gitTree' ? 800 : 24 } },
  offsetWidth: { get() { return 1000 } },
})

const calls = [], notes = []
const project = 'project', repo = '3f2a1b00-0000-4000-8000-000000000001', path = 'crates/cide-git/src/lib.rs'
const line = (origin, content, oldLineno, newLineno) => ({ origin, content, oldLineno, newLineno, noNewline: false })
const row = (n, lines) => ({ index: n, header: '@@', oldStart: 1 + 16 * n, newStart: 1 + 16 * n, oldLines: 2, newLines: n ? 1 : 2, lines })
const hunks = [
  row(0, [line('context', 'Shared hit', 1, 1), line('deletion', 'Old hit', 2, null), line('addition', 'New hit', null, 2)]),
  row(1, [line('context', 'Other', 17, 17), line('deletion', 'Gone', 18, null)]),
]
const diff = { path, oldPath: null, rev: 'r', side: 'combined', status: 'modified', binary: false, oldText: null, newText: null,
  textsOmitted: true, partialOk: true, hunks }
window.__TAURI_INTERNALS__ = {
  transformCallback: () => 1,
  invoke: async (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd === 'git_diff_file') return { ...diff, side: args.side }
    if (cmd === 'git_review_state') return { remote: args.repo === repo ? 'git.example/org/repo' : null,
      notes: args.repo === repo ? structuredClone(notes) : [], run: null }
    if (cmd === 'git_review_note') {
      const a = args.action
      if (a.kind === 'create') {
        notes.push({ draft: { id: 'my-note', review: 'local:' + repo, path: a.path, side: a.side, line: a.line, body: a.body, severity: 'suggestion',
          oldPath: null, headSha: '', position: null, replies: [], author: { label: 'You', harness: null, run: null, conversation: null } },
        locations: [{ ...a }] })
      } else if (a.kind === 'edit') notes.find(n => n.draft.id === a.id).draft.body = a.body
      else notes.splice(notes.findIndex(n => n.draft.id === a.id), 1)
    }
    if (cmd === 'git_review_discuss') {
      const finding = notes.find(n => n.draft.id === args.id)
      finding.draft.replies.push({ id: 'reply', body: args.body, createdUnixMs: 1000,
        author: { label: 'You', harness: null, run: null, conversation: null } })
      return null
    }
    if (cmd === 'git_review_launch') return 'review-run'
    if (cmd === 'gitlab_review_run') return null
    if (cmd === 'gitlab_review_harnesses') return [{ harness: 'claude', unavailable: null }]
    if (cmd === 'gitlab_request') return { data: { revision: 1, accounts: [], reviews: [],
      preferences: { excludeEnabled: false, excludedFiles: [], reviewPrompt: 'global', reviewPrompts: [{ repository: 'org/repo', prompt: 'repository instructions' }] } } }
    if (cmd === 'settings_get' || cmd === 'project_harness_effective') return { editor: { diffView: 'unified' }, consoleHarness: 'claude' }
    if (cmd === 'app_get_bootstrap') return { workspace: { projects: {} } }
    return null
  },
}
const { createRoot } = await import('react-dom/client')
const root = createRoot(document.querySelector('#root'))
const el = (sel, scope = document) => { const node = scope.querySelector(sel); assert.ok(node, sel); return node }
const button = (text, scope = document) => {
  const b = [...scope.querySelectorAll('button')].find(e => e.textContent.trim() === text)
  assert.ok(b, text); return b
}
const click = node => act(async () => node.click())
const tick = (ms = 0) => act(() => new Promise(resolve => setTimeout(resolve, ms)))
const key = (node, k, options = {}) => act(async () => node.dispatchEvent(new window.KeyboardEvent('keydown', {
  key: k, bubbles: true, cancelable: true, ...options,
})))
const input = async (node, value) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
})
try {
  const entry = join(out, 'fixture.ts')
  writeFileSync(entry, [
    'export { GitDiffPane, GitDiffView } from "@/panes/GitDiffPane"',
    'export { EditableDiffRows } from "@/panes/editableDiffRows"',
    'export { GitPanelView } from "@/sidebar/GitPanel/GitPanel"',
    'export { useGitPanel } from "@/sidebar/GitPanel/useGitPanel"',
    'export { GitLabDialogs } from "@/gitlab/Dialogs"',
    'export { refreshBoard } from "@/gitlab/store"',
    'export { invalidate } from "@/gitReview/store"',
  ].join('\n'))
  execFileSync('node', ['node_modules/vite/bin/vite.js', 'build', '--ssr', entry,
    '--outDir', join(out, 'bundle'), '--logLevel', 'error'], { stdio: 'inherit' })
  const { GitDiffPane, GitDiffView, EditableDiffRows, GitPanelView, useGitPanel, GitLabDialogs, refreshBoard, invalidate } =
    await import(`file://${resolve(out, 'bundle/fixture.js')}`)
  function Panel() {
    // Use the ordinary tree's fixture files with the real local-review connection.
    const git = useGitPanel(null)
    return React.createElement(GitPanelView, { project, git: { ...git, story: false }, iconTheme: 'dark', rowHeight: 24 })
  }
  await refreshBoard()
  await act(async () => root.render(React.createElement(React.Fragment, null,
    React.createElement(Panel), React.createElement(GitLabDialogs))))
  const eye = () => el('[data-audit="gitPanel"] header button[aria-label="Review with an agent"]')
  assert.equal(document.querySelector('[data-audit="gitDiffPane"]'), null)
  await click(eye())
  await tick(30)
  assert.equal(el('#gitlab-review-prompt').value, 'repository instructions')
  await click(button('Cancel', el('[role="dialog"]')))
  await act(async () => root.render(React.createElement(React.Fragment, null,
    React.createElement(Panel), React.createElement(GitDiffPane, { project, visible: true,
      spec: { title: path, oldPath: path, newPath: path, origin: { kind: 'git', repo, path, side: 'combined' } } }),
    React.createElement(GitLabDialogs))))
  await tick(130)
  let pane = el('[data-audit="gitDiffPane"]')
  await click(el('[data-review-side="old"][data-review-line="2"]', pane))
  await input(el('textarea', pane), 'Keep this note')
  await click(button('Save note', pane))
  await tick(160)
  assert.match(el('[data-local-note="my-note"]', pane).textContent, /Keep this note/)
  const pencil = el(`button[aria-label="1 review note on ${path}"]`)
  await click(pencil)
  const list = el('[role="tabpanel"][aria-label="Notes"]')
  assert.match(list.textContent, /Keep this note/)
  await click(button(path + ':2 (old)', list))
  await tick(25)
  assert.equal(document.activeElement.dataset.localNote, 'my-note')
  assert.ok(calls.some(c => c.cmd === 'tab_open_diff' && c.args.repo === repo))
  await click(button('Review changes', pane))
  await tick(50)
  assert.equal(el('#gitlab-review-prompt').value, 'repository instructions')
  await click(button('Start review'))
  assert.deepEqual(calls.find(c => c.cmd === 'git_review_launch').args, { project, repo, harness: 'claude', prompt: 'repository instructions' })
  await click(button('Remove', list))
  await tick(150)
  assert.equal(document.querySelector('[data-local-note]'), null)

  const finding = { id: 'finding', path, side: 'new', line: 2, review: 'local:' + repo, oldPath: null,
    headSha: 'base', position: null, body: 'Check the new line', severity: 'major', createdUnixMs: 1000, replies: [],
    author: { label: 'Reviewer', harness: 'claude', run: 'review-run', conversation: null } }
  notes.push({ draft: finding, locations: [{ comparison: 'combined', path, side: 'new', line: 2, rev: 'r' }] })
  invalidate(project, repo)
  await tick(150)
  await click(button('Discuss', pane))
  const message = el('[aria-label="Message to the reviewer about this draft"]', pane)
  await key(message, 'f', { ctrlKey: true })
  assert.equal(document.querySelector('[role="search"]'), null)
  await input(message, 'What can go wrong here?')
  await click(button('Send to reviewer', pane))
  await tick(150)
  assert.deepEqual(calls.find(c => c.cmd === 'git_review_discuss').args, { project, repo, id: 'finding', body: 'What can go wrong here?' })
  assert.match(list.textContent, /What can go wrong here\?/)
  await click(button('Edit', list))
  await input(el('textarea', list), 'A clearer finding')
  await click(button('Save note', list))
  await tick(150)
  assert.match(el('[data-local-note="finding"]', pane).textContent, /A clearer finding/)

  window.history.replaceState(null, '', '?git-story=multi')
  await act(async () => root.render(React.createElement(React.Fragment, null,
    React.createElement(Panel, { key: 'multi' }), React.createElement(GitLabDialogs))))
  const chooser = '[role="dialog"][aria-label="Choose a repository to review"]'
  await click(eye())
  assert.equal(document.activeElement, button('cide', el(chooser)))
  await key(document.activeElement, 'Escape')
  assert.equal(document.activeElement, eye())
  await click(eye())
  await click(button('third_party/zlib', el(chooser)))
  await tick(30)
  assert.equal(el('#gitlab-review-prompt').value, 'global')
  await click(button('Start review'))
  assert.equal(calls.findLast(c => c.cmd === 'git_review_launch').args.repo, '3f2a1b00-0000-4000-8000-000000000003')
  const vendor = '3f2a1b00-0000-4000-8000-000000000002'
  await act(async () => el(`[data-kind="repo"][data-row-id^="${vendor}"]`).focus())
  await click(eye())
  assert.equal(document.querySelector(chooser), null)
  await tick(30)
  await click(button('Start review'))
  assert.equal(calls.findLast(c => c.cmd === 'git_review_launch').args.repo, vendor)

  function TextDiff({ mode, value = diff, fold = false }) {
    const [closed, setClosed] = useState(new Set([1]))
    const [gaps, setGaps] = useState(new Set())
    const [at, setAt] = useState(-1)
    const [marks, setMarks] = useState(new Set())
    return React.createElement(GitDiffView, { diff: value, path, side: 'combined', marks, onMarks: setMarks,
      onApply: () => {}, held: null, busy: false, note: null, reason: null, view: mode, collapsed: closed,
      onCollapse: n => setClosed(prev => { const next = new Set(prev); if (!next.delete(n)) next.add(n); return next }),
      expandedGaps: gaps, onExpandGap: n => setGaps(prev => new Set(prev).add(n)), foldUnchanged: fold,
      currentChange: at, onCurrentChange: setAt })
  }
  const resizePane = (pane, width) => act(async () => {
    for (const [observer, node] of widths) if (node === pane) observer.callback([{ contentRect: { width } }])
  })
  for (const layout of ['unified', 'split', 'narrow']) {
    const mode = layout === 'narrow' ? 'split' : layout
    await act(async () => root.render(React.createElement(TextDiff, { mode, key: layout })))
    pane = el('[data-audit="gitDiffPane"]')
    if (layout === 'narrow') {
      await resizePane(pane, 300)
      assert.ok(el('[data-audit="gitDiffLayout"][data-overruled="true"]'))
    }
    await click(el('[data-at="0:2"] [role=checkbox]'))
    assert.equal(el('[data-at="0:2"]').dataset.selected, 'true')
    const split = layout === 'split'
    await key(layout === 'narrow' ? pane : document.body, 'f', { ctrlKey: true })
    await tick(40)
    const bar = el(`[role="search"][data-find-side="${split ? 'new' : 'both'}"]`)
    const field = el('input', bar)
    assert.equal(document.activeElement, field)
    await input(field, 'hit')
    const count = split ? 2 : 3
    assert.match(bar.textContent, new RegExp(count + ' matches'))
    for (const ordinal of [...Array.from({ length: count }, (_, n) => n + 1), 1]) {
      await key(field, 'Enter')
      assert.match(bar.textContent, new RegExp(ordinal + ' of ' + count))
      assert.ok(document.querySelector('mark[data-active="true"]'))
    }
    await key(field, 'F3', { shiftKey: true })
    assert.match(bar.textContent, new RegExp(count + ' of ' + count))
    if (split) {
      const old = el('[data-side="old"][data-audit="gitDiffScroller"]')
      assert.equal(old.querySelector('mark'), null)
      await act(async () => old.focus())
      assert.equal(document.querySelectorAll('[role="search"]').length, 1)
      await click(el('button[aria-label="Find in diff"]'))
      const left = el('[role="search"][data-find-side="old"]'), leftField = el('input', left)
      assert.equal(document.activeElement, leftField)
      await input(leftField, 'hit')
      assert.match(left.textContent, /2 matches/)
      await key(leftField, 'Enter')
      assert.match(el('[data-diff-old="1"] mark[data-active="true"]', old).textContent, /hit/)
      assert.match(bar.textContent, /2 of 2/)
      assert.ok(el('[data-diff-new="2"] mark[data-active="true"]'))
      await click(el('[aria-label="Regular expression"]', left))
      await input(leftField, 'Old|Shared')
      assert.equal(el('[aria-label="Regular expression"]', bar).getAttribute('aria-pressed'), 'false')
      await act(async () => root.render(React.createElement(TextDiff, { mode: 'unified', key: layout })))
      const unified = el('[role="search"][data-find-side="both"]')
      assert.equal(document.querySelectorAll('[role="search"]').length, 1)
      await input(el('input', unified), 'hit')
      assert.match(unified.textContent, /3 matches/)
      await act(async () => root.render(React.createElement(TextDiff, { mode, key: layout })))
      const restored = el('[role="search"][data-find-side="old"]')
      assert.equal(el('input', restored).value, 'Old|Shared')
      assert.equal(el('[aria-label="Regular expression"]', restored).getAttribute('aria-pressed'), 'true')
      await resizePane(pane, 600)
      assert.equal(document.querySelectorAll('[role="search"]').length, 1)
      assert.match(el('[role="search"][data-find-side="both"]').textContent, /3 matches/)
      await resizePane(pane, 1200)
      assert.equal(el('input[aria-label="Find in old version"]').value, 'Old|Shared')
      await key(el('input[aria-label="Find in old version"]'), 'Escape')
      assert.equal(document.activeElement, el('[data-audit="gitDiffScroller"][data-side="old"]'))
    }
    const active = el(`[role="search"][data-find-side="${split ? 'new' : 'both'}"]`)
    const activeField = el('input', active)
    if (split) {
      assert.equal(activeField.value, 'hit')
      assert.match(active.textContent, /2 of 2/)
    }
    await click(el('[aria-label="Match case"]', active)); await input(activeField, 'HIT')
    assert.match(active.textContent, /0 matches/)
    await click(el('[aria-label="Regular expression"]', active)); await input(activeField, '[')
    assert.match(active.textContent, /bad pattern/)
    await key(activeField, 'Escape')
    assert.equal(document.activeElement, split ? el('[data-side="new"][data-audit="gitDiffScroller"]') : pane)
    assert.equal(document.querySelector('[role="search"]'), null)
    assert.equal(document.querySelector('[data-at="1:1"]'), null)
    await click(el('[aria-label="Changes on scrollbar"] button[data-kind="del"]'))
    await tick(20)
    assert.equal(el('[data-at="1:1"]').dataset.current, 'true')
    assert.equal(el('[data-at="0:2"]').dataset.selected, 'true')
  }
  const lines = ['Shared hit', 'New hit', ...Array(14).fill('unchanged'), 'Other']
  await act(async () => root.render(React.createElement(TextDiff, { mode: 'split', key: 'fold',
    fold: true, value: { ...diff, newText: lines.join('\n') + '\n' } })))
  pane = el('[data-audit="gitDiffPane"]')
  assert.equal(document.querySelector('[data-diff-new="3"]'), null)
  await click(el('button[aria-label="Find in diff"]')); await tick()
  const field = el('input[aria-label="Find in new version"]')
  await input(field, 'unchanged')
  assert.match(el('[role="search"]').textContent, /14 matches/)
  await key(field, 'Enter'); await tick()
  assert.match(el('[data-diff-new="3"]').textContent, /unchanged/)

  // The dev shell replays layout effects. Switching away from a working diff and back
  // can also mount new row controls on the same live CodeMirror view.
  const { EditorView } = await import('@codemirror/view')
  const editor = new EditorView({ doc: 'New hit' })
  try {
    const editable = React.createElement(React.StrictMode, null, React.createElement(EditableDiffRows, {
      view: editor, doc: editor.state.doc, split: false, selectable: false,
      selected: new Set(), current: new Set(), spans: new Map(),
      segments: [{ kind: 'hunk', hunk: row(0, [line('addition', 'New hit', null, 1)]) }],
      annotation: () => null, gutter: () => '1',
    }))
    for (let mount = 0; mount < 2; mount++) {
      await act(async () => root.render(editable))
      assert.equal(editor.contentDOM.querySelectorAll('[data-diff-new="1"]').length, 1)
      await act(async () => root.render(null))
      assert.equal(editor.contentDOM.querySelector('[data-diff-new]'), null)
    }
  } finally {
    editor.destroy()
  }
  console.log('Local Git review: launch, note, pencil, reveal, Find, scrollbar navigation and editable diff remounts passed')
} finally {
  await act(async () => root.unmount())
  dom.window.close()
  rmSync(out, { recursive: true, force: true })
}
