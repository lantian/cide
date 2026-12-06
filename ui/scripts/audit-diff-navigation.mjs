/** Native mouse/key events against the mounted diff, real menus, picker and destination editor. */
import assert from 'node:assert/strict'
import { withBrowserFixture } from './browser-fixture.mjs'

await withBrowserFixture('diff-navigation-fixture.tsx', async ({ evaluate, until, send, errors }) => {
  const json = JSON.stringify
  const old = '[data-diff-code="old"]', next = '[data-diff-code="new"]'
  async function configure(mode, layout = 'split', local = false) {
    await until("typeof window.audit?.configure === 'function'")
    await evaluate(`audit.configure(${json(mode)}, ${json(layout)}, ${local})`)
    await until(`document.querySelector('#diff[data-mode="${mode}"][data-layout="${layout}"][data-local="${local}"]:not([hidden]) [data-diff-navigation]')`)
  }
  async function mouse(selector, word, button = 'left', modifiers = 0, containing = word) {
    await until(`[...document.querySelectorAll(${json(selector)})].some(el => el.textContent.includes(${json(containing)}) && el.textContent.includes(${json(word)}))`)
    const at = await evaluate(`audit.point(${json(selector)}, ${json(word)}, ${json(containing)})`)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, ...at, clickCount: 1, button, modifiers })
    }
  }
  async function menu(selector, word, label, containing = word) {
    await mouse(selector, word, 'right', 0, containing)
    await until("document.querySelector('[role=menuitem]')")
    const labels = await evaluate("[...document.querySelectorAll('[role=menuitem]')].map(e=>e.textContent)")
    for (const action of ['Open source at this line', 'Go to definition', 'Go to implementation', 'Find usages']) {
      assert(labels.some(label => label.includes(action)), json(labels))
    }
    await evaluate(`[...document.querySelectorAll('[role=menuitem]')].find(el => el.textContent.includes(${json(label)})).click()`)
  }
  async function landing(kind, version, path, line = 3, column = 6) {
    await until("document.querySelector('#destination .cm-content') && audit.caret()?.focused")
    const landed = await evaluate('audit.opened.at(-1)')
    assert.deepEqual([landed.kind, landed.version, landed.path], [kind, version, path])
    assert.deepEqual(await evaluate('({line:audit.caret().line,column:audit.caret().column})'), { line, column })
    assert(await evaluate("document.querySelector('#diff').hidden"))
  }
  async function f12(modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, modifiers, key: 'F12', code: 'F12', windowsVirtualKeyCode: 123 })
    }
  }
  async function localLanding(opens, text, word, extra = {}) {
    try {
      await until(`audit.diffCaret()?.text === ${json(text)} && audit.diffCaret().selected === ${json(word)} && audit.diffCaret().visible`)
    } catch (error) {
      const state = await evaluate(`({ caret: audit.diffCaret(), focus: document.activeElement?.outerHTML.slice(0,200),
        last: audit.asked.slice(-2), selection: getSelection().toString(), message: document.querySelector('#diff [role=status]')?.textContent })`)
      throw new Error('Diff destination ' + json(state), { cause: error })
    }
    const caret = await evaluate('audit.diffCaret()')
    assert.equal(caret.column, text.indexOf(word) + 1)
    for (const [key, value] of Object.entries(extra)) assert.equal(caret[key], value, key)
    assert.equal(await evaluate('audit.opened.length'), opens)
    assert.equal(await evaluate("document.querySelector('#destination')"), null)
  }
  async function nextLookup(path, line, column) {
    await f12(8)
    await until("document.querySelector('[role=dialog] input')")
    const last = await evaluate('audit.asked.at(-1)')
    assert.deepEqual([last.action, last.path, last.line, last.column], ['usages', path, line, column])
    await send('Input.dispatchKeyEvent', { type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27 })
    await until("!document.querySelector('[role=dialog]')")
  }

  await configure('staged')
  await evaluate(`(() => {
    const r = document.createRange()
    r.selectNodeContents(document.querySelector('[data-diff-code="old"]'))
    getSelection().removeAllRanges()
    getSelection().addRange(r)
  })()`)
  await mouse(old, 'oldCall', 'left', 2)
  await landing('revision', 'head', 'target.go')
  assert.equal(await evaluate('audit.asked.at(-1).column'), '/* 😀 */ '.length + 1)
  await configure('staged')
  await until("document.getSelection().toString().includes('oldCall')")
  assert.equal(await evaluate('document.getSelection().toString()'), '/* 😀 */ oldCall()')

  await configure('staged', 'unified')
  await menu(next, 'newCall', 'Go to definition')
  await landing('snapshot', '/snapshot/index', '/snapshot/index/target.go')
  await configure('revision')
  await mouse(old, 'oldCall')
  await f12()
  await landing('revision', 'parent', 'target.go')

  await configure('review', 'unified')
  await menu(old, 'oldCall', 'Open source at this line')
  // The fake file for all destinations has a short first line. The parked reveal
  // is clamped by the real editor, while the IPC request records the full column.
  await landing('base', 'target-base', 'original.go', 1, 11)
  assert.equal(await evaluate('audit.reveals.at(-1).column'), 11)
  await configure('review', 'split')
  await mouse(next, 'newCall', 'left', 4)
  await landing('source', 'fork-head', 'target.go')

  await configure('working')
  await mouse(next, 'newCall', 'left', 2)
  await landing('live', '', '/working/target.go')

  await configure('staged')
  await menu(next, 'newCall', 'Go to implementation')
  await until("document.querySelector('[role=dialog] input')")
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await until("document.querySelector('#destination .cm-content')")
  assert.equal(await evaluate('audit.opened.at(-1).kind'), 'snapshot')
  assert.equal(await evaluate('audit.asked.at(-1).action'), 'implementations')
  await configure('staged')
  await evaluate("audit.answer = 'declaration'")
  await mouse(old, 'oldCall', 'left', 2)
  await until("document.querySelector('[role=dialog] input')")
  assert.equal(await evaluate('audit.asked.at(-1).action'), 'usages')
  await send('Input.dispatchKeyEvent', { type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27 })
  await until("!document.querySelector('[role=dialog]')")
  await evaluate("audit.answer = 'unavailable'")
  await mouse(next, 'newCall', 'left', 2)
  await until("document.querySelector('#diff [role=status]')?.textContent === 'Index unavailable'")

  await configure('editable', 'unified')
  await evaluate("audit.answer = 'definition'")
  await mouse('.cm-line', 'newCall', 'left', 2)
  await landing('live', '', '/working/target.go')
  await configure('editable', 'unified')
  await menu('.cm-line', 'newCall', 'Open source at this line')
  await landing('live', '', '/working/renamed.go', 1, 11)
  await configure('editable', 'unified')
  await menu(old, 'oldCall', 'Go to definition')
  await landing('snapshot', '/snapshot/index', '/snapshot/index/target.go')

  await configure('proposal')
  await until("document.querySelector('#diff .cm-editor')")
  await evaluate("[...document.querySelectorAll('#diff button')].find(el => el.textContent === 'Unified').click()")
  await menu('.cm-deletedChunk .cm-deletedLine', 'oldCall', 'Go to definition')
  await landing('snapshot', '/snapshot/original', '/snapshot/original/target.go')
  await configure('proposal')
  await evaluate("audit.delay = true")
  await mouse('.cm-line', 'newCall', 'left', 2)
  await until('audit.resume')
  await evaluate("audit.proposalView().focus()")
  await send('Input.insertText', { text: 'x' })
  await until("audit.proposalView().state.doc.toString().includes('x')")
  await evaluate("audit.delay = false; audit.resume()")
  await until("document.querySelector('#diff [role=status]')?.textContent.includes('source changed')")
  assert.equal(await evaluate("document.querySelector('#diff').hidden"), false)

  await configure('clipboard')
  await menu('.cm-line', 'newCall', 'Go to definition')
  await landing('live', '', '/working/target.go')
  await configure('clipboard')
  await mouse('.cm-deletedChunk .cm-deletedLine', 'oldCall', 'left', 2)
  await until("document.querySelector('#diff [role=status]')?.textContent.includes('no available source')")

  const definition = '\t/* 😀 */ localValue := 2', removed = '\tremovedValue := 1'
  const oldUse = '\tprintln(localValue, removedValue, externalValue)'
  const column = definition.indexOf('localValue') + 1
  const opens = await evaluate('audit.opened.length')
  for (const layout of ['split', 'unified']) {
    await configure('review', layout, true)
    assert.equal(await evaluate("document.querySelector('[data-diff-old=\"44\"]')"), null)
    await mouse(old, 'localValue', 'left', 2, 'println')
    await localLanding(opens, definition, 'localValue')
    await nextLookup('/snapshot/target-base/before.go', 44, column)
    await menu(next, 'localValue', 'Go to definition', 'println')
    await localLanding(opens, definition, 'localValue')
    await nextLookup('/snapshot/fork-head/locals.go', 45, column)
  }

  await configure('patch', 'split', true)
  await mouse(old, 'removedValue', 'left', 0, 'println')
  await f12()
  await localLanding(opens, removed, 'removedValue', { excerpt: false })
  await menu(old, 'localValue', 'Go to definition', 'println')
  await localLanding(opens, definition, 'localValue', { excerpt: true })
  await nextLookup('/snapshot/head/before.go', 44, column)
  await menu('[aria-label="Source excerpt"] code', 'localValue', 'Find usages')
  await until("document.querySelector('[role=dialog] input')")
  await send('Input.dispatchKeyEvent', { type:'keyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13 })
  await localLanding(opens, oldUse, 'localValue', { excerpt: false })
  assert.equal(await evaluate("document.querySelector('[aria-label=\"Source excerpt\"]')"), null)
  await menu(old, 'removedValue', 'Go to implementation', 'println')
  await until("document.querySelector('[role=dialog] input')")
  await send('Input.dispatchKeyEvent', { type:'keyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13 })
  await localLanding(opens, removed, 'removedValue')

  const cm = '.cm-merge-b .cm-line', deleted = '.cm-deletedChunk > .cm-deletedLine'
  await configure('proposal', 'unified', true)
  await menu(deleted, 'removedValue', 'Go to definition', 'println')
  await localLanding(opens, removed, 'removedValue', { deleted: true })
  await mouse(deleted, 'localValue', 'left', 4, 'println')
  await localLanding(opens, definition, 'localValue')
  await nextLookup('/snapshot/original/before.go', 44, column)
  await evaluate("[...document.querySelectorAll('#diff button')].find(el => el.textContent === 'Split').click()")
  await menu('.cm-merge-a .cm-line', 'localValue', 'Go to definition', 'println')
  await localLanding(opens, definition, 'localValue')
  await nextLookup('/snapshot/original/before.go', 44, column)

  await configure('editable', 'unified', true)
  await mouse('.cm-line', 'localValue', 'left', 2, 'println')
  await localLanding(opens, definition, 'localValue')
  await nextLookup('/working/locals.go', 45, column)
  await configure('editable', 'unified', true)
  await mouse(old, 'localValue', 'left', 2, 'println')
  await localLanding(opens, definition, 'localValue')
  await nextLookup('/snapshot/index/before.go', 44, column)

  await configure('clipboard', 'split', true)
  await until("document.querySelector('.cm-merge-b .cm-content')")
  await evaluate(`(() => { const v = audit.proposalView(); v.dispatch({selection: {anchor: v.state.doc.line(165).from}, scrollIntoView: true}) })()`)
  await menu(cm, 'localValue', 'Go to definition', 'println')
  await localLanding(opens, definition, 'localValue')

  await configure('staged', 'unified', true)
  await mouse(next, 'externalValue', 'left', 2, 'println')
  await landing('snapshot', '/snapshot/index', '/snapshot/index/other/locals.go')
  assert.deepEqual(errors, [])
  console.log('Diff navigation passed for same-file and cross-file targets in Git, revisions, reviews, proposals, and clipboard comparisons.')
})
