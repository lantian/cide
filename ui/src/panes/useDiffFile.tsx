import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { EditorView } from '@codemirror/view'
import type { SharedDocumentModel } from '@/editor/sharedDocumentModel'
import { git, type FileDiff, type RevisionDiff } from '@/ipc/client'
import { bufferHunks, normalizedText, restoreRanges } from './diffEditModel'
import { splitLines, wholeFileSegments } from './diffRows'
import styles from './GitDiffPane.module.css'

const FileEditor = lazy(() => import('./EditorPane').then(m => ({ default: m.EditorPane })))
const noop = () => () => {}
export interface DiffFileTarget {
  project: string
  repo: string
  tab: string
  documentPath?: string | undefined
  path: string
  working: boolean
  refresh: () => void
}

export function usableWorkingText(diff: FileDiff | RevisionDiff | null): boolean {
  if (!diff || diff.images || diff.binary || diff.textsOmitted || diff.newText === null ||
      (diff.newMode & 0o170000) !== 0o100000 || (diff.oldText === null && diff.oldMode !== 0)) return false
  const segments = wholeFileSegments(diff.hunks, normalizedText(diff.newText))
  if (!segments) return false
  // Both full texts and the patch are separate reads. Verify the baseline as well
  // before offering to copy from it, including unchanged context outside hunks.
  const original = splitLines(normalizedText(diff.oldText ?? ''))
  let old = 0
  for (const segment of segments) {
    for (const line of segment.kind === 'hunk' ? segment.hunk.lines : segment.lines) {
      if (line.origin === 'addition') continue
      if (line.oldLineno !== old + 1 || original[old++] !== line.content) return false
    }
  }
  return old === original.length
}

/** One mounted file editor per tab. Moving its host between columns never detaches it from
 * shared history, Save, conflict handling or hot-exit, even when viewing the staged side. */
export function useDiffFile(target: DiffFileTarget | undefined, diff: FileDiff | RevisionDiff | null, visible: boolean) {
  const usable = useMemo(() => target?.working && usableWorkingText(diff), [target?.working, diff])
  const active = !!target?.working && usable
  const [file, setFile] = useState<{ path: string; workingPath: string | null; host: HTMLDivElement } | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [view, setView] = useState<EditorView | null>(null)
  const [model, setModel] = useState<SharedDocumentModel>()
  const ready = useCallback((view: EditorView | null, model?: SharedDocumentModel) => {
    setView(view)
    setModel(model)
  }, [])
  const { project, repo, tab, path } = target ?? {}
  const workingPath = diff?.path
  const attached = target?.documentPath
  useEffect(() => {
    const open = (absolute: string, relative: string | null) => {
      if (file?.path === absolute) {
        setFile({ ...file, workingPath: relative })
        return
      }
      const host = document.createElement('div')
      host.className = styles.editHost ?? ''
      setView(null)
      setModel(undefined)
      setFile({ path: absolute, workingPath: relative, host })
    }
    if (!active || !visible || !project || !repo || !tab || !path || !workingPath) {
      // Recovered buffers also need a Save handle when the tab starts on Staged.
      if (!file && attached) open(attached, null)
      return
    }
    if (file?.workingPath === workingPath) return
    let cancelled = false
    void git.diffDocument(project, repo, tab, path, workingPath).then(absolute => {
      if (cancelled) return
      open(absolute, workingPath)
      setFailure(null)
    }).catch(error => { if (!cancelled) setFailure(String(error)) })
    return () => { cancelled = true }
  }, [active, visible, project, repo, tab, path, workingPath, file, attached])

  const mount = useCallback((el: HTMLDivElement | null) => {
    if (!file) return
    if (el) el.append(file.host)
    else file.host.remove()
  }, [file])

  const subscribe = useMemo(() => model ? model.subscribe.bind(model) : noop, [model])
  const doc = useSyncExternalStore(subscribe, () => model?.state.doc ?? null, () => null)
  const saved = useSyncExternalStore(subscribe, () => model?.savedText ?? null, () => null)
  const text = useMemo(() => doc?.toString() ?? null, [doc])
  const disk = useMemo(() => diff?.newText == null ? null : normalizedText(diff.newText), [diff?.newText])
  const original = useMemo(() => normalizedText(diff?.oldText ?? ''), [diff?.oldText])
  const editable = active && file?.workingPath === workingPath && view !== null && !view.state.readOnly && doc !== null && text !== null
  const unsaved = editable && (text !== saved || text !== disk)
  const drawn = useMemo(() => diff && editable && text !== disk
    ? { ...diff, newText: text, hunks: bufferHunks(original, text) } : diff, [diff, editable, disk, original, text])
  const ranges = useMemo(() => editable && drawn ? restoreRanges(drawn.hunks, original, text) : null,
    [editable, drawn, original, text])
  const restore = (key: string) => {
    const range = ranges?.get(key)
    if (!range || !view || !doc || !view.state.doc.eq(doc) || view.state.readOnly) return
    view.dispatch({ changes: range, selection: { anchor: range.from }, userEvent: 'input.restore' })
    view.focus()
  }
  const refresh = target?.refresh
  const previousSave = useRef(saved)
  useEffect(() => {
    if (previousSave.current !== null && previousSave.current !== saved) refresh?.()
    previousSave.current = saved
  }, [saved, refresh])
  const portal = file && target ? createPortal(<Suspense fallback={null}><FileEditor
    path={file.path} tab={target.tab} project={target.project} onScreen={visible && active}
    onFileView={ready} /></Suspense>, file.host) : null
  return { view: editable ? view : null, doc, drawn, unsaved, restore, mount, portal, failure }
}
