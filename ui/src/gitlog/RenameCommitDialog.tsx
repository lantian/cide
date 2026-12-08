import { useEffect, useRef, useState } from 'react'
import { explain } from '@/chrome/branchModel'
import { ConfirmDestructive } from '@/chrome/ConfirmDestructive'
import { commitActions, type ProjectId, type RenameCommitPreview, type RepoId } from '@/ipc/client'
import { Button } from '@/kit/components/Button'
import { TextInput } from '@/kit/components/Field'
import { Note } from '@/kit/components/Feedback'
import { Dialog } from '@/kit/components/Overlay'
import { Modal } from '@/overlays/ModalShell'
import { shortenOid } from './logModel'
import styles from './LogView.module.css'

interface RenameCommitDialogProps {
  project: ProjectId
  repo: RepoId
  target: string
  onCancel: () => void
  onSaved: (oid: string) => void
}

export function RenameCommitDialog({ project, repo, target, onCancel, onSaved }: RenameCommitDialogProps) {
  const [preview, setPreview] = useState<RenameCommitPreview | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [confirmPublished, setConfirmPublished] = useState(false)
  const [saving, setSaving] = useState(false)
  const cancel = useRef<HTMLButtonElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const mounted = useRef(false)

  useEffect(() => {
    let live = true
    mounted.current = true
    void commitActions.renamePreview(project, repo, target).then(
      (next) => { if (live) setPreview(next) },
      (reason: unknown) => { if (live) setError(explain(reason)) },
    )
    return () => {
      live = false
      mounted.current = false
    }
  }, [project, repo, target, refresh])

  useEffect(() => {
    if (preview === null) {
      cancel.current?.focus()
      return
    }
    field.current?.focus()
    field.current?.select()
  }, [preview])

  const subject = draft ?? preview?.subject ?? ''
  const trimmed = subject.trim()
  const ready = preview !== null && trimmed !== '' && trimmed !== preview.subject.trim() && !saving
  const dismiss = () => { if (!saving) onCancel() }

  async function save() {
    if (!ready || preview === null) return
    if (preview.publishedOn !== null && !confirmPublished) {
      setConfirmPublished(true)
      return
    }
    setSaving(true)
    try {
      const oid = await commitActions.rename(project, repo, target, trimmed, preview)
      if (mounted.current) onSaved(oid)
    } catch (reason) {
      if (!mounted.current) return
      setError(explain(reason))
      setConfirmPublished(false)
      setSaving(false)
      // Refetch the lease after a refusal. Keep the edit and require a fresh submission,
      // including confirmation if the commit has since appeared on a remote branch.
      setPreview(null)
      setRefresh((n) => n + 1)
    }
  }

  if (confirmPublished && preview !== null) {
    return (
      <ConfirmDestructive
        state={{
          title: 'Rename published commit?',
          body: `This commit is published on ${preview.publishedOn}. Renaming it rewrites this commit and its descendants on ${preview.branch}. Updating the remote branch will require a force push.`,
          files: [],
          confirmLabel: 'Rename commit',
          run: () => {},
        }}
        busy={saving}
        onCancel={dismiss}
        onConfirm={() => void save()}
      />
    )
  }
  return (
    <Modal onDismiss={dismiss}>
      <Dialog
        title={`Rename commit ${shortenOid(target)}`}
        width="narrow"
        lead={preview ? `Branch ${preview.branch} · ${shortenOid(preview.tip)}` : undefined}
        onKeyDown={(ev) => {
          if (ev.key === 'Escape') {
            ev.stopPropagation()
            dismiss()
          }
        }}
        actions={
          <>
            <Button ref={cancel} disabled={saving} onClick={dismiss}>Cancel</Button>
            <Button variant="primary" disabled={!ready} onClick={() => void save()}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </>
        }
      >
        <div className={styles.promptFields}>
          {error !== null && (
            <Note tone="bad" title={refresh > 0 && preview !== null ? 'Preview refreshed' : undefined}>
              {error}
            </Note>
          )}
          <TextInput
            ref={field}
            aria-label="Commit subject"
            autoComplete="off"
            disabled={preview === null || saving}
            placeholder={preview === null && error === null ? 'Reading commit subject…' : 'Commit subject'}
            value={subject}
            onChange={(ev) => setDraft(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key !== 'Enter' || ev.nativeEvent.isComposing) return
              ev.preventDefault()
              void save()
            }}
          />
        </div>
      </Dialog>
    </Modal>
  )
}
