// A cached Git panel or review hook must resolve React to the same module as a
// freshly loaded renderer. Node's shared React import in the SSR checks cannot exercise this.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer, parse } from 'vite'

const parent = 'node_modules/.cache'
await mkdir(parent, { recursive: true })
const cacheDir = await mkdtemp(join(parent, 'cide-dev-react-'))

async function reactUrlAfterStart() {
  const server = await createServer({
    cacheDir,
    logLevel: 'error',
    build: { outDir: join(cacheDir, 'dist') },
    server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false },
  })
  try {
    async function importUrl(module, name) {
      const transformed = await server.transformRequest(module)
      assert.ok(transformed, module)
      const parsed = await parse('client.js', transformed.code)
      const imports = parsed.module.staticImports.map(entry => entry.moduleRequest.value)
      const url = imports.find(path => path.split('?')[0].endsWith('/' + name))
      assert.ok(url, `${module} must import ${name}`)
      return url
    }

    const renderer = await importUrl('/src/main.tsx', 'react-dom_client.js')
    const react = await importUrl(renderer, 'react.js')
    for (const consumer of [
      '/src/main.tsx',
      '/src/sidebar/GitPanel/GitPanel.tsx',
      '/src/gitReview/store.ts',
      '/src/gitReview/LocalReview.tsx',
      '/src/panes/GitDiffPane.tsx',
    ]) {
      assert.equal(await importUrl(consumer, 'react.js'), react, consumer)
    }
    return react
  } finally {
    await server.close()
  }
}

try {
  const cold = await reactUrlAfterStart()
  const warm = await reactUrlAfterStart()
  assert.equal(warm, cold, 'A cached Git review hook and a restarted renderer must share React')
  console.log('Git diff and renderer share one React module across cold and warm Vite starts')
} finally {
  await rm(cacheDir, { recursive: true, force: true })
}
