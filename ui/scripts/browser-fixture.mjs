import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build, preview } from 'vite'

export async function withBrowserFixture(fixture, run) {
  const ui = resolve(import.meta.dirname, '..')
  const cache = join(ui, 'node_modules/.cache')
  mkdirSync(cache, { recursive: true })
  const dir = mkdtempSync(join(cache, 'browser-audit-'))
  let server, child, ws

  try {
    writeFileSync(join(dir, 'index.html'), '<html data-theme="light"><body style="margin:0"><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>')
    writeFileSync(join(dir, 'main.tsx'), readFileSync(join(ui, 'scripts', fixture)))
    const config = {
      configFile: false, root: dir, logLevel: 'error',
      build: { minify: false, outDir: join(dir, 'dist') },
    }
    await build({ ...config, publicDir: join(ui, 'public'), resolve: { alias: { '@': join(ui, 'src') } } })
    server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } })
    const chromium = [process.env.CHROMIUM, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']
      .find(bin => bin && existsSync(bin))
    assert(chromium, 'Set CHROMIUM to a headless Chromium executable')
    child = spawn(chromium, [
      '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
      '--window-size=1400,1000', '--user-data-dir=' + join(dir, 'profile'), 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] })

    const port = await new Promise((resolve, reject) => {
      let stderr = ''
      const timer = setTimeout(() => reject(new Error('Browser startup timed out: ' + stderr)), 20000)
      const started = chunk => {
        stderr += chunk
        const match = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(stderr)
        if (!match) return
        clearTimeout(timer)
        child.stderr.off('data', started)
        resolve(Number(match[1]))
      }
      child.stderr.on('data', started)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('exit', code => { clearTimeout(timer); reject(new Error('Chromium exited: ' + code + ' ' + stderr)) })
    })
    const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
    ws = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })

    let id = 0
    const pending = new Map(), errors = []
    ws.onmessage = event => {
      const message = JSON.parse(event.data)
      if (message.id) {
        const request = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) request.reject(message.error)
        else request.resolve(message.result)
      } else if (message.method === 'Runtime.exceptionThrown') {
        errors.push(message.params.exceptionDetails)
      }
    }
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const next = ++id
      pending.set(next, { resolve, reject })
      ws.send(JSON.stringify({ id: next, method, params }))
    })
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
      return result.result.value
    }
    const until = async expression => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await evaluate('Boolean(' + expression + ')')) return
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      const state = await evaluate('document.body.innerText.slice(0,2000)')
      throw new Error('Timed out: ' + expression + '\nBrowser errors: ' + JSON.stringify(errors) + '\nPage: ' + state)
    }
    const key = async (key, modifiers = 0) => {
      const codes = { z: 90, s: 83, f: 70, Enter: 13, Escape: 27 }
      const params = { key, modifiers, windowsVirtualKeyCode: codes[key] ?? 0 }
      await send('Input.dispatchKeyEvent', { ...params, type: 'keyDown', ...(key === 'Enter' ? { text: '\r' } : {}) })
      await send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
    }
    await send('Runtime.enable')
    await send('Page.navigate', { url: server.resolvedUrls.local[0] })
    await run({ evaluate, until, send, key, errors })
  } finally {
    ws?.close()
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill()
      await exited
    }
    await server?.httpServer.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
