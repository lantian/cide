import { useCallback, useEffect, useRef, useState } from 'react'
import { notifyFailure } from '@/chrome/notices'
import { EditorSurface } from '@/editor/EditorSurface'
import { detectPastedLanguage } from '@/editor/detectPastedLanguage'
import { backupDelays } from '@/editor/hotExit'
import { languageIdFor } from '@/editor/languages'
import { registerBuffer, SaveCancelled, unregisterBuffer } from '@/editor/openBuffers'
import type { FileView } from '@/editor/position'
import { requestReveal } from '@/editor/revealRequest'
import { documentFor, prepareDocument } from '@/editor/sharedDocuments'
import { changeUntitledType, flushUntitledType, untitledKey, untitledLanguagePath } from '@/editor/untitled'
import { diag, file, type ProjectId, type TabId } from '@/ipc/client'
import type { TabKind } from '@/ipc/generated'
import { useWorkspace } from '@/store/workspace'
import { registerPaneFocus } from './paneFocus'

type Draft = Extract<TabKind, { kind: 'untitled' }>

export function UntitledPane({ draft, project, tab, pane, onScreen }: {
  draft: Draft
  project: ProjectId
  tab: TabId
  pane: string
  onScreen?: boolean | undefined
}) {
  const key = untitledKey(tab)
  const [loaded, setLoaded] = useState<{ recovered: string | undefined } | null>(null)
  const [loadError, setLoadError] = useState(false)
  const dirty = useRef(false)
  const detecting = useRef(false)
  const content = useRef<(() => string) | null>(null)
  const caret = useRef<FileView | null>(null)
  const quietTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const ceilingTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const backupSize = useRef(0)
  const backedUp = useRef(false)
  const backupQueue = useRef(Promise.resolve())
  const active = useRef(onScreen ?? true)
  active.current = onScreen ?? true
  const focus = useRef<(() => void) | null>(null)
  const focusDraft = useCallback(() => {
    const open = useWorkspace.getState().boot?.workspace.projects[project]?.tabs.find(t => t.id === tab)
    if (active.current && open?.tree.focused === pane) focus.current?.()
  }, [pane, project, tab])

  const stopTimers = useCallback(() => {
    if (quietTimer.current !== null) clearTimeout(quietTimer.current)
    if (ceilingTimer.current !== null) clearTimeout(ceilingTimer.current)
    quietTimer.current = ceilingTimer.current = null
  }, [])

  const queueBackup = useCallback((op: () => Promise<unknown>) => {
    backupQueue.current = backupQueue.current.then(async () => { await op() }).catch(error => {
      void diag.log(`untitled recovery: ${String(error)}`)
    })
    return backupQueue.current
  }, [])

  const clearBackup = useCallback(() => {
    stopTimers()
    if (backedUp.current) {
      backedUp.current = false
      void queueBackup(() => file.backupClear(key))
    }
  }, [key, queueBackup, stopTimers])

  const snapshot = useCallback(() => {
    stopTimers()
    const text = dirty.current ? documentFor(key)?.state.doc.toString() ?? content.current?.() : undefined
    if (text === undefined) return
    backupSize.current = text.length
    backedUp.current = true
    return queueBackup(() => file.backupWrite(key, text, null))
  }, [key, queueBackup, stopTimers])

  useEffect(() => {
    let live = true
    void Promise.all([file.backupRead(key), prepareDocument(key, '', null, tab)]).then(([backup]) => {
      if (!live) return
      backedUp.current = backup !== null
      backupSize.current = backup?.text.length ?? 0
      setLoaded({ recovered: backup?.text })
    }).catch(error => {
      if (!live) return
      setLoadError(true)
      notifyFailure(error, { project })
    })
    return () => { live = false }
  }, [key, project, tab])

  useEffect(() => () => {
    stopTimers()
    const open = useWorkspace.getState().boot?.workspace.projects[project]?.tabs.find(t => t.id === tab)
    if (open?.kind.kind === 'untitled' && pane in open.tree.panes) void snapshot()
    else clearBackup()
  }, [clearBackup, pane, project, snapshot, stopTimers, tab])

  const register = useCallback((save: (() => Promise<void>) | null) => {
    if (save) registerBuffer(tab, save, () => dirty.current)
    else unregisterBuffer(tab)
  }, [tab])

  const viewFocus = useCallback((handle: (() => void) | null) => {
    focus.current = handle
    if (handle) focusDraft()
  }, [focusDraft])

  useEffect(() => registerPaneFocus(pane, focusDraft), [focusDraft, pane])
  useEffect(() => { if (onScreen) focusDraft() }, [focusDraft, onScreen])

  if (loadError) return <p role="alert">Cide could not load this draft.</p>
  if (loaded === null) return null

  return (
    <EditorSurface
      sharedFile
      path={draft.title}
      identity={key}
      doc=""
      recovered={loaded.recovered}
      onScreen={onScreen}
      onFocusHandle={viewFocus}
      untitled={{
        languagePath: untitledLanguagePath(draft.fileType),
        onPaste: text => {
          if (draft.fileType || detecting.current) return
          const name = detectPastedLanguage(text)
          if (!name || !languageIdFor('untitled.' + name)) return
          detecting.current = true
          void changeUntitledType(project, tab, { name, extension: true, manual: false })
            .catch(error => { detecting.current = false; notifyFailure(error, { project }) })
        },
      }}
      onDirtyChange={next => {
        dirty.current = next
        if (!next) clearBackup()
        void file.setDirty(project, tab, next).catch(error => void diag.log(String(error)))
      }}
      onDocChanged={read => {
        content.current = read
        const { quiet, ceiling } = backupDelays(backupSize.current)
        if (quietTimer.current !== null) clearTimeout(quietTimer.current)
        quietTimer.current = quiet === null ? null : setTimeout(snapshot, quiet)
        ceilingTimer.current ??= setTimeout(snapshot, ceiling)
      }}
      onView={at => { caret.current = at }}
      onSaveHandle={register}
      onSave={async text => {
        let path: string | null
        try {
          await flushUntitledType(tab)
          await snapshot()
          path = await file.saveUntitled(project, tab, text)
        } catch (error) {
          notifyFailure(error, { project })
          throw error
        }
        if (path === null) throw new SaveCancelled()
        clearBackup()
        const at = caret.current
        const line = at?.line ?? 1
        const column = at?.column ?? 1
        const boot = useWorkspace.getState().boot
        const focused = boot?.role.kind === 'detachedTab' ? boot.role.tab === tab
          : boot?.role.kind === 'shell' && boot.role.active === project
            && boot.workspace.projects[project]?.activeTab === tab
        if (focused && active.current) requestReveal(path, { line, column, endColumn: column, focus: true })
      }}
    />
  )
}
