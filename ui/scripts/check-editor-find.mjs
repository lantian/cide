import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import { build } from 'vite'

mkdirSync('node_modules/.cache', { recursive: true })
const out = mkdtempSync('node_modules/.cache/cide-editor-find-')
const dom = new JSDOM('', { pretendToBeVisual: true })
const { window } = dom
// CodeMirror chooses its platform when the module loads.
Object.defineProperty(window.navigator, 'platform', { value: 'MacIntel' })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator })
for (const name of ['window', 'document', 'MutationObserver']) globalThis[name] = window[name]

let view
try {
  await build({
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    build: { ssr: 'src/editor/find.ts', outDir: out },
  })
  const { EditorView } = await import('@codemirror/view')
  const { findExtensions } = await import(pathToFileURL(join(out, 'find.js')))
  view = new EditorView({ parent: document.body, doc: '> hit hit', extensions: findExtensions() })

  function cmdF() {
    const event = new window.KeyboardEvent('keydown', {
      key: 'f', code: 'KeyF', metaKey: true, bubbles: true, cancelable: true,
    })
    document.activeElement.dispatchEvent(event)
    assert.ok(event.defaultPrevented, 'the editor handles ⌘F')
  }
  view.focus()
  cmdF()
  const input = view.dom.querySelector('input[main-field]')
  assert.ok(input, '⌘F opens Find from the file')
  assert.equal(document.activeElement, input)

  function setQuery(value) {
    input.value = value
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  }
  setQuery('hit')
  for (const from of [2, 6, 2]) {
    cmdF()
    const selection = view.state.selection.main
    assert.deepEqual([selection.from, selection.to], [from, from + 3], '⌘F advances and wraps')
    assert.equal(document.activeElement, input, 'Find keeps keyboard focus')
  }
  const firstHit = view.state.selection.main
  for (const target of [view.contentDOM, view.dom.querySelector('button[title="Match case"]')]) {
    target.focus()
    cmdF()
    assert.equal(document.activeElement, input, '⌘F refocuses Find from the file or a panel button')
    assert.ok(view.state.selection.main.eq(firstHit), 'refocusing preserves the current match')
  }

  view.dom.querySelector('button[title="Regular expression"]').click()
  for (const query of ['', '[', 'absent']) {
    setQuery(query)
    cmdF()
    assert.equal(input.value, query)
    assert.equal(document.activeElement, input)
    assert.ok(view.state.selection.main.eq(firstHit), 'a query without a match preserves the selection')
  }
  console.log('editor Find: macOS keyboard navigation passed')
} finally {
  view?.destroy()
  window.close()
  rmSync(out, { recursive: true, force: true })
}
