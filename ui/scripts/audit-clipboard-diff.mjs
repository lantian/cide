/** Real mounted clipboard comparison with deterministic IPC; requires headless Chromium. */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { withBrowserFixture } from './browser-fixture.mjs'

await withBrowserFixture('clipboard-diff-fixture.tsx', async ({ evaluate, until, key, send, errors }) => {
  await until("document.querySelector('#original .cm-editor')")
  await evaluate("window.fileView().dispatch({changes:{from:0,insert:'// unsaved\\n'}})")
  await evaluate("document.querySelector('#original .cm-content').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:120,clientY:80}))")
  await until("[...document.querySelectorAll('[role=menuitem]')].some(el=>el.textContent.includes('Compare to Clipboard'))")
  await evaluate("[...document.querySelectorAll('[role=menuitem]')].find(el=>el.textContent.includes('Compare to Clipboard')).click()")
  await until("document.querySelectorAll('#comparison .cm-editor').length===2")
  await until("document.querySelector('#comparison .cm-merge-b .cm-content')?.textContent.includes('unsaved')")
  assert.equal(await evaluate("window.model().dirty"), true)
  await until("document.querySelector('#comparison button[aria-label=\"Copy from Clipboard\"]')")
  const geometry = await evaluate(`(() => {
    const host=document.querySelector('#comparison'), editors=[...host.querySelectorAll('.cm-editor')];
    const bounds=host.getBoundingClientRect();
    return editors.map(el=>({width:el.getBoundingClientRect().width, height:el.getBoundingClientRect().height, max:bounds.bottom}));
  })()`)
  assert(geometry.every(x=>x.width>200 && x.height>400), JSON.stringify(geometry))
  await evaluate("document.querySelector('#comparison button[aria-label=\"Copy from Clipboard\"]').click()")
  await until("window.fileView().state.doc.toString()===window.model().state.doc.toString()")
  await evaluate('window.fileView().focus()')
  await key('z',2)
  await until("window.fileView().state.doc.toString().startsWith('// unsaved')")
  await evaluate("[...document.querySelectorAll('#comparison button')].find(el=>el.textContent==='Unified').click()")
  await until("document.querySelectorAll('#comparison .cm-editor').length===1")
  assert.equal(await evaluate("window.fileView().state.doc.toString().startsWith('// unsaved')"), true)
  await evaluate('window.refreshClipboard()')
  await until("document.querySelector('#comparison').textContent.includes('Hi')")
  await evaluate("[...document.querySelectorAll('#comparison button')].find(el=>el.textContent==='Save').click()")
  await until('!window.model().dirty')
  assert.equal(await evaluate('window.saved()===window.fileView().state.doc.toString()'),true)
  await evaluate("[...document.querySelectorAll('#comparison button')].find(el=>el.textContent==='Split').click()")
  await until("document.querySelectorAll('#comparison .cm-editor').length===2")
  for(const theme of ['light','dark']) {
    await evaluate('window.theme('+JSON.stringify(theme)+')')
    await new Promise(r=>setTimeout(r,120))
    const shot=await send('Page.captureScreenshot',{format:'png'})
    writeFileSync('/tmp/cide-clipboard-'+theme+'.png',Buffer.from(shot.data,'base64'))
  }
  assert.deepEqual(errors,[])
  console.log('clipboard browser audit: context menu, unsaved text, hunk copy, shared Undo/Save, refresh and layouts passed')
})
