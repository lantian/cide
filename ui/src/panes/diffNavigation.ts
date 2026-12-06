import { diagnostics, diffNavigation, file, gitlab, revisionFile, sharedDocument, type PreparedDiffSource, type Usage } from '@/ipc/client'
import { describe } from '@/chrome/notices'
import { codeWord, type DiffCodePosition, type DiffCodeDestination } from './diffCodePosition'
import { locationQuery, probePosition } from '@/editor/codeIntel'
import { closeDoc, flushDoc, openDoc, syncNow } from '@/editor/docSync'
import { documentFor } from '@/editor/sharedDocuments'
import { noSymbolSentence, noUsagesSentence } from '@/overlays/usagesModel'
import type { DiffAction } from './diffCommandTarget'
import type { DiffDocument } from './diffNavigationModel'

type Location = { path: string; line: number; column: number; endColumn?: number }
interface Held {
  document: unknown
  symbols: boolean
  prepared: Promise<PreparedDiffSource>
}

async function release(prepared: Promise<PreparedDiffSource>): Promise<void> {
  const scope = await prepared.catch(() => null)
  if (scope?.lease) await diffNavigation.release(scope.lease).catch(() => {})
}

function scopedPath(root: string, path: string): string | null {
  const prefix = root.endsWith('/') ? root : root + '/'
  return path.startsWith(prefix) ? path.slice(prefix.length) : null
}

/** Commit and MR tabs already know how to read a blob. A direct source jump
 * needs no language server and no checkout, even for a remote review. */
function versionTab(host: string, doc: DiffDocument, path: string): Promise<string> | null {
  const source = doc.source
  if (source.kind === 'commit') return revisionFile.openTab(host, source.repo, path, source.oid)
  if (source.kind !== 'review' || !doc.review) return null
  return gitlab.openDocument(host, {
    ...doc.review,
    ...(path === doc.path ? {} : { path, oldPath: path, newFile: false, deletedFile: false }),
    mode: source.base ? 'base' : 'source',
  })
}

async function openLocation(host: string, doc: DiffDocument, scope: PreparedDiffSource, at: Location) {
  let tab: string
  const rel = scopedPath(scope.root, at.path)
  if (scope.lease === null || rel === null) {
    // A definition in the toolchain or an installed dependency can live outside the tree.
    if (scope.lease && (doc.source.kind === 'review' || (await file.read(at.path)).writable)) {
      throw new Error('This location is outside the displayed source tree.')
    }
    tab = await file.open(host, at.path)
  } else {
    tab = await (versionTab(host, doc, rel) ?? diffNavigation.open(scope.lease, at.path))
  }
  await diffNavigation.reveal(host, { tab, line: at.line, column: at.column, endColumn: at.endColumn ?? at.column })
}

const normalize = (text: string) => text.replace(/\r\n?/g, '\n')

/** One instance per displayed comparison. A pending promise owns its lease even if the
 * user closes the diff before the checkout completes. The result picker captures the
 * same destination opener as a single match. */
export class DiffNavigationSession {
  private readonly held = new Map<string, Held>()
  private readonly liveDocs = new Map<string, string>()
  private generation = 0
  private disposed = false

  constructor(private readonly host: string, private readonly report: (message: string) => void) {}

  cancel(): void {
    this.generation++
    for (const path of this.liveDocs.keys()) closeDoc(path)
    this.liveDocs.clear()
  }

  dispose(): void {
    this.disposed = true
    for (const { prepared } of this.held.values()) void release(prepared)
    this.held.clear()
    this.cancel()
  }

  private prepare(doc: DiffDocument, at: DiffCodePosition, symbols: boolean): Promise<PreparedDiffSource> {
    if (doc.source.kind === 'buffer') {
      return Promise.resolve({ project: this.host, path: doc.path, root: '', lease: null })
    }
    const previous = this.held.get(at.side)
    // For Git the session itself is keyed on the fetched diff. In editable proposals
    // each CodeMirror Text identity is a distinct source version.
    if (previous && previous.document === at.document && (previous.symbols || !symbols)) return previous.prepared
    const prepared = diffNavigation.prepare(this.host, doc.source, doc.path, symbols)
    this.held.set(at.side, { document: at.document, symbols, prepared })
    if (previous) void release(previous.prepared)
    void prepared.catch(() => {
      if (this.held.get(at.side)?.prepared === prepared) this.held.delete(at.side)
    })
    return prepared
  }

  async run(action: DiffAction, doc: DiffDocument, at: DiffCodePosition, visible: () => boolean,
    reveal: (target: DiffCodeDestination, lines: readonly string[], current: () => boolean) => Promise<boolean>,
  ): Promise<void> {
    const generation = ++this.generation
    const active = () => !this.disposed && this.generation === generation && visible()
    let unchanged = () => true
    const current = () => active() && unchanged() && at.current?.() !== false
    let failed = false
    const error = (e: unknown) => {
      failed = true
      if (active()) this.report(describe(e))
    }
    const stale = 'The source changed since this diff was displayed. Select the location again.'
    let waiting = false
    const progress = setTimeout(() => {
      if (current()) { waiting = true; this.report('Looking up the source location…') }
    }, 300)
    try {
      if (!current()) { error(stale); return }
      const word = codeWord(at.lineText, at.column)
      if (action !== 'source' && !word) { this.report(noSymbolSentence()); return }
      this.report('')
      if (action === 'source') {
        const destination = versionTab(this.host, doc, doc.path)
        if (destination) {
          const tab = await destination
          await diffNavigation.reveal(this.host, { tab, line: at.line, column: at.column, endColumn: at.column })
          return
        }
      }
      const scope = await this.prepare(doc, at, action !== 'source')
      if (!current()) { error(stale); return }
      const model = scope.lease ? undefined : documentFor(scope.path)
      const buffer = model?.state.doc
      if (model) unchanged = () => model.state.doc === buffer
      // Another renderer can already own this buffer, including unsaved edits.
      // Read its shared version without publishing a disk copy over its didOpen.
      const remote = !scope.lease && !model ? await sharedDocument.sync(scope.path, null, null) : null
      const remoteText: string | undefined = remote ? JSON.parse(remote.state).doc : undefined
      const text = normalize(buffer?.toString() ?? remoteText ?? (await file.read(scope.path)).text)
      const lines = text.split('\n')
      const expected = doc.text
      if ((expected != null && normalize(expected) !== text) || lines[at.line - 1] !== at.lineText) {
        error(stale)
        return
      }
      if (!current()) { error(stale); return }

      const path = scope.path
      const project = scope.project
      const column = word?.column ?? at.column
      const open = async (target: Location) => {
        if (!scope.lease && !model && current()) {
          const latest = await sharedDocument.sync(path, null, null)
          const latestText = latest ? JSON.parse(latest.state).doc : (await file.read(path)).text
          if (normalize(latestText) !== text) { error(stale); return }
        }
        if (!current()) { error(stale); return }
        // A prepared path identifies the clicked revision, including its side of a rename.
        // The language server adapter returns aliases of that file under this same path.
        if (action !== 'source' && target.path === path) {
          const lineText = lines[target.line - 1]
          if (lineText === undefined) { error(stale); return }
          const column = Math.max(1, Math.min(target.column, lineText.length + 1))
          const symbol = codeWord(lineText, column)
          const end = target.endColumn ?? (symbol?.column === column ? column + symbol.text.length : column)
          const endColumn = Math.max(column, Math.min(end, lineText.length + 1))
          const shown = await reveal({ ...at, line: target.line, lineText, column, endColumn }, lines, current)
          if (!shown) error(current() ? 'Could not reveal this location in the diff.' : stale)
          return
        }
        await openLocation(this.host, doc, scope, target)
      }
      if (action === 'source') {
        await open({ path, line: at.line, column: at.column })
        return
      }
      if (!scope.lease) {
        const held = this.liveDocs.get(path)
        if (!remote && !model && held === undefined) {
          this.liveDocs.set(path, text)
          await openDoc(project, path, text)
        } else if (!remote && !model && held !== undefined && held !== text) {
          this.liveDocs.set(path, text)
          await syncNow(path, text)
        }
        await flushDoc(path)
      }
      if (!current()) { error(stale); return }
      const definition = async (redirect: boolean) => {
        const answer = await diagnostics.definition(project, path, at.line, column)
        if (!current()) { error(stale); return }
        if (answer.kind === 'found') {
          if (redirect && answer.interfaceMethod) matches('implementations')
          else await open(answer)
        } else error(answer.kind === 'unavailable' ? answer.reason : 'No definition at this position.')
      }
      const matches = (kind: 'implementations' | 'usages') => {
        const name = word?.text ?? null
        const empty = () => {
          if (kind === 'implementations') void definition(false).catch(error)
          else error(noUsagesSentence(name, kind))
        }
        locationQuery({
          project, path, line: at.line, column, name, kind, current: () => {
            if (current()) return true
            error(stale)
            return false
          },
          ask: () => diagnostics[kind](project, path, at.line, column),
          onEmpty: empty, onNoSymbol: kind === 'implementations' ? empty : () => error(noSymbolSentence()),
          failureLead: kind === 'implementations' ? 'Go to implementation' : 'Find usages',
          openResult: (row: Usage) => { void open(row).catch(error) },
          report: error,
        })
      }
      if (action === 'definition') await definition(true)
      else if (action === 'implementation') matches('implementations')
      else if (action === 'usages') matches('usages')
      else {
        const answer = await probePosition(project, path, at.line, column)
        if (!current()) { error(stale); return }
        if (answer.kind === 'declaration') matches('usages')
        else if (answer.kind === 'definition') {
          if (answer.interfaceMethod) matches('implementations')
          else await open(answer)
        } else error(answer.kind === 'unavailable' ? answer.reason : 'No definition at this position.')
      }
    } catch (e) { error(e) } finally {
      clearTimeout(progress)
      if (waiting && !failed && active()) this.report('')
    }
  }
}
