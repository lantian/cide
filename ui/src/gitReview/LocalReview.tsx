import { useEffect, useMemo, useState } from 'react'
import { localReview, type DiffSide, type FileDiff, type ProjectId, type RepoId } from '@/ipc/client'
import type { GitLabSide, LocalReviewNote } from '@/ipc/generated'
import { DraftCard } from '@/gitlab/Drafts'
import { agentReviews, showAgentReview, stopAgentReview } from '@/gitlab/agentReview'
import { useGitLab } from '@/gitlab/store'
import { Button, IconButton } from '@/kit/components/Button'
import { Textarea } from '@/kit/components/Field'
import { invalidate, stateOf, clearReveal, requestedNote, reviewError, reviewKey, showLocalReview, useLocalReviews, type LocalTarget } from './store'
import styles from './LocalReview.module.css'

function ReviewControls({ project, repo }: LocalTarget) {
  useGitLab() // run status is shared with the MR launch dialog and conversation tab
  const key = reviewKey(repo), run = agentReviews.get(key)
  const [error, setError] = useState('')
  const act = (f: () => Promise<void>) => { setError(''); void f().catch(e => setError(String(e))) }
  const state = stateOf(project, repo)
  return <>
    <Button size="sm" icon="play" disabled={!state} onClick={() => showLocalReview(project, repo)}>
      Review changes
    </Button>
    {run && <>
      <Button size="sm" variant="quiet" title={run.detail} onClick={() => act(() => showAgentReview(key))}>
        {run.state === 'running' ? 'Reviewing…' : run.state === 'queued' ? 'Queued' : 'Show review'}
      </Button>
      {!['finished', 'failed', 'stopped'].includes(run.state) &&
        <IconButton icon="square" label="Stop review" onClick={() => act(() => stopAgentReview(key))} />}
    </>}
    {(error || reviewError(project, repo)) && <span role="alert">{error || reviewError(project, repo)}</span>}
  </>
}

interface Point { side: GitLabSide; line: number; rev: string; comparison: DiffSide }
function Composer({ project, repo, path, point, close }: LocalTarget & { path: string; point: Point; close: () => void }) {
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <form className={styles.composer} onSubmit={async e => {
    e.preventDefault()
    if (busy || !body.trim()) return
    setBusy(true); setError('')
    try {
      await localReview.note(project, repo, { kind: 'create', path, body, ...point })
      invalidate(project, repo); close()
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }}>
    <Textarea aria-label={`Note on ${point.side} line ${point.line}`} autoFocus value={body}
      onChange={e => setBody(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit() }
        else if (e.key === 'Escape') { e.stopPropagation(); close() }
      }} />
    <div><Button type="submit" size="sm" variant="primary" busy={busy} disabled={!body.trim()}>Save note</Button>
      <Button size="sm" variant="quiet" onClick={close}>Cancel</Button></div>
    {error && <span role="alert">{error}</span>}
  </form>
}

export function useLocalAnnotations(project: ProjectId, repo: RepoId, path: string, side: DiffSide, diff: FileDiff | null,
  visible: boolean, switchSide: (s: DiffSide) => void) {
  useLocalReviews(visible ? project : null, [repo])
  const state = stateOf(project, repo)
  const [point, setPoint] = useState<Point | null>(null)
  const rev = diff?.rev
  useEffect(() => { setPoint(null) }, [side, path])
  useEffect(() => { if (visible && rev) invalidate(project, repo) }, [visible, rev, project, repo])
  const anchored = useMemo(() => {
    const byLine = new Map<string, LocalReviewNote[]>()
    for (const n of state?.notes ?? []) {
      const loc = n.locations.find(l => l.path === path && l.comparison === side && l.rev === rev)
      if (!loc) continue
      const key = `${loc.side}:${loc.line}`
      byLine.set(key, [...(byLine.get(key) ?? []), n])
    }
    return byLine
  }, [state, path, side, rev])
  const reviewLocations = useMemo(() => new Set(anchored.keys()), [anchored])
  const wanted = visible ? requestedNote(project, repo, path) : null
  const live = state?.notes.find(n => n.draft.id === wanted?.draft.id)
  const target = live?.locations.find(l => l.comparison === side) ?? live?.locations[0]
  useEffect(() => {
    if (wanted && target && side !== target.comparison) switchSide(target.comparison)
    if (wanted && state && !target) clearReveal(wanted.draft.id)
  }, [wanted, target, side, switchSide, state])
  return {
    reviewControls: <ReviewControls project={project} repo={repo} />,
    reviewLocations,
    reviewFocus: wanted && target && target.rev === rev ? { id: wanted.draft.id, line: target.line, side: target.side } : undefined,
    reviewLine: point ?? undefined,
    onReviewLine: (at: GitLabSide, number: number) => {
      if (diff?.side === side) setPoint({ side: at, line: number, comparison: side, rev: diff.rev })
    },
    renderAfterLine: (old: number | null, next: number | null, column: 'old' | 'new' | 'both') => {
      if (!point && !anchored.size) return null
      const keys = [column !== 'new' && old !== null ? `old:${old}` : '', column !== 'old' && next !== null ? `new:${next}` : '']
      const found = keys.flatMap(k => anchored.get(k) ?? [])
      const compose = point && keys.includes(`${point.side}:${point.line}`)
      if (!found.length && !compose) return null
      return <div className={styles.inline}>{found.map(n => <div key={n.draft.id} data-local-note={n.draft.id} tabIndex={-1}>
        <DraftCard review={reviewKey(repo)} draft={n.draft} inline local={{ project, repo }} />
      </div>)}{compose && <Composer key={`${point.side}:${point.line}:${point.rev}`} project={project} repo={repo}
        path={path} point={point} close={() => setPoint(null)} />}</div>
    },
  }
}
