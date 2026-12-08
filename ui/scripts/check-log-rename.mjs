/** Drive the commit row menu through preview, rename, and reveal with mocked Tauri IPC. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { build } from 'vite'

const cache = resolve('node_modules/.cache')
mkdirSync(cache, { recursive: true })
const out = mkdtempSync(join(cache, 'log-rename-'))
const dom = new JSDOM('<div id="root"></div>', { url: 'https://cide.test', pretendToBeVisual: true })
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'location', 'self', 'HTMLInputElement', 'HTMLTextAreaElement']) {
  globalThis[key] = dom.window[key]
}
dom.window.HTMLCanvasElement.prototype.getContext = () => null
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const scrolled = []
dom.window.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.dataset.rowId) }
const { createRoot } = await import('react-dom/client')
const root = createRoot(document.querySelector('#root'))
try {
  const entry = join(out, 'entry.ts')
  writeFileSync(entry, "export { LogTab } from '@/gitlog/LogTab'\nexport { logStory } from '@/gitlog/fixture'")
  await build({ logLevel: 'error', build: { ssr: entry, outDir: out, emptyOutDir: false } })
  const { LogTab, logStory } = await import(pathToFileURL(join(out, 'entry.js')).href)
  const { repos, page } = logStory('multi')
  const [selected, clicked] = page.commits
  const detail = logStory('detail').detail
  const project = 'project'
  const target = { project, repo: clicked.repo, target: clicked.oid }
  const unpublished = { branch: 'main', tip: 'a'.repeat(40), subject: 'Original subject', publishedOn: null }
  const published = { ...unpublished, tip: 'b'.repeat(40), publishedOn: 'origin/main' }
  const newOid = 'c'.repeat(40)
  const newSubject = 'Edited subject'
  let preview = unpublished
  let stale = false
  let commits = page.commits
  const calls = []
  const argsFor = (cmd) => calls.filter(({ command }) => command === cmd).map(({ args }) => args)
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    unregisterCallback() {},
    invoke: async (command, args) => {
      calls.push({ command, args })
      switch (command) {
        case 'git_repos': return repos
        case 'git_branch_list':
        case 'git_worktrees': return []
        case 'git_log': return { ...page, commits }
        case 'git_commit_detail': return { ...detail, commit: commits.find(row => row.oid === args.rev) }
        case 'diag_log': return
        case 'git_log_cancel': return true
        case 'plugin:event|listen':
        case 'plugin:event|unlisten': return 1
        case 'git_rename_commit_preview': return preview
        case 'git_rename_commit':
          if (stale) {
            stale = false
            preview = published
            throw { kind: 'git', detail: { detail: 'The rename preview has changed. Preview the commit again.' } }
          }
          commits = commits.map(row => row === clicked ? { ...clicked, oid: newOid, summary: args.subject } : row)
          return newOid
        default: throw new Error(`Unexpected IPC: ${command}`)
      }
    },
  }

  const field = () => document.querySelector('input[aria-label="Commit subject"]')
  const button = (label) => [...document.querySelectorAll('button')].find(el => el.textContent === label)
  const click = async el => { assert.ok(el); await act(async () => el.click()) }
  const row = (commit) => document.querySelector(`[data-row-id="${commit.repo}:${commit.oid}"]`)
  const open = async () => {
    row(clicked).closest('[role="listbox"]').focus()
    await act(async () => row(clicked).querySelector('[data-audit="logSubject"]').dispatchEvent(
      new dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 40, button: 2 }),
    ))
    await click(button('Rename commit…'))
    assert.deepEqual(argsFor('git_rename_commit_preview').at(-1), target)
    assert.equal(document.activeElement, field())
    assert.equal(field().value, preview.subject)
    assert.deepEqual([field().selectionStart, field().selectionEnd], [0, preview.subject.length])
  }
  const type = async value => act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(field(), value)
    field().dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  const key = async key => act(async () => field().dispatchEvent(
    new dom.window.KeyboardEvent('keydown', { key, bubbles: true }),
  ))

  await act(async () => root.render(React.createElement(LogTab, { project, tab: 'log', repo: null, path: null })))
  await click(row(selected))
  assert.equal(row(selected).getAttribute('aria-selected'), 'true')
  await open()
  for (const invalid of [preview.subject, '   ', ` ${preview.subject} `]) {
    await type(invalid)
    assert.equal(button('Save').disabled, true)
    await key('Enter')
  }
  await type(newSubject)
  await key('Escape')
  assert.equal(field(), null)
  assert.equal(argsFor('git_rename_commit').length, 0)
  assert.equal(row(selected).getAttribute('aria-selected'), 'true')

  preview = published
  await open()
  await type(newSubject)
  await click(button('Save'))
  assert.match(document.querySelector('[role="dialog"]').textContent, /origin\/main/)
  await click(button('Cancel'))
  assert.equal(argsFor('git_rename_commit').length, 0)

  preview = unpublished
  stale = true
  await open()
  await type(` ${newSubject} `)
  const reads = argsFor('git_rename_commit_preview').length
  await key('Enter')
  assert.deepEqual(argsFor('git_rename_commit'), [{ ...target, subject: newSubject, expected: unpublished }])
  assert.equal(argsFor('git_rename_commit_preview').length, reads + 1)
  assert.match(document.querySelector('[role="alert"]').textContent, /preview has changed/)
  assert.equal(field().value.trim(), newSubject)
  await click(button('Save'))
  assert.match(document.querySelector('[role="dialog"]').textContent, /origin\/main/)
  assert.equal(argsFor('git_rename_commit').length, 1)
  await click(button('Rename commit'))
  assert.deepEqual(argsFor('git_rename_commit').at(-1), { ...target, subject: newSubject, expected: published })
  const newRow = row({ repo: clicked.repo, oid: newOid })
  assert.equal(newRow.getAttribute('aria-selected'), 'true')
  assert.equal(scrolled.at(-1), newRow.dataset.rowId)
  assert.equal(argsFor('git_commit_detail').at(-1).rev, newOid)
  // A file history tab has its own walk. Reveal an unpublished rename there in one submission.
  commits = page.commits
  preview = unpublished
  await act(async () => root.render(React.createElement(LogTab, {
    key: 'history', project, tab: 'history', repo: clicked.repo, path: 'file.txt',
  })))
  await open()
  await type(newSubject)
  await click(button('Save'))
  assert.equal(document.querySelector('[role="dialog"]'), null)
  assert.deepEqual(argsFor('git_rename_commit').at(-1), { ...target, subject: newSubject, expected: unpublished })
  assert.equal(argsFor('git_log').at(-1).tab, 'history')
  assert.equal(row({ repo: clicked.repo, oid: newOid }).getAttribute('aria-selected'), 'true')
  console.log('Commit rename menu, subject selection, validation, cancellation, publication warning, stale preview and reveal passed.')
} finally {
  await act(async () => root.unmount())
  dom.window.close()
  rmSync(out, { recursive: true, force: true })
}
