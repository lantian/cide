import { useEffect, useSyncExternalStore } from 'react'
import { events, gitDiff, localReview, type ProjectId, type RepoId } from '@/ipc/client'
import type { LocalReviewNote, LocalReviewState } from '@/ipc/generated'
import { adoptAgentReview, agentReviews } from '@/gitlab/agentReview'
import { showLaunchReview } from '@/gitlab/store'

export interface LocalTarget { project: ProjectId; repo: RepoId }
export interface LocalLaunch extends LocalTarget { remote: string | null }

export const reviewKey = (repo: RepoId) => `local:${repo}`
const scope = (project: ProjectId, repo: RepoId) => `${project}/${repo}`

const states = new Map<string, LocalReviewState>()
const errors = new Map<string, string>()
const watching = new Map<string, { project: ProjectId; repo: RepoId; uses: number; timer?: number; reading?: boolean; again?: boolean }>()
const listeners = new Set<() => void>()
const revisions = new Map<string, number>()
let version = 0, started = false
function touch(key: string) {
  revisions.set(key, ++version)
  for (const listener of listeners) listener()
}
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
export function stateOf(project: ProjectId | null, repo: RepoId) {
  return project ? states.get(scope(project, repo)) : undefined
}
export function showLocalReview(project: ProjectId | null, repo: RepoId) {
  const state = stateOf(project, repo)
  if (project && state) showLaunchReview({ project, repo, remote: state.remote })
}
export function reviewError(project: ProjectId | null, repo: RepoId) {
  return project ? errors.get(scope(project, repo)) : undefined
}

async function refresh(key: string) {
  const entry = watching.get(key)
  if (!entry) return
  if (entry.reading) { entry.again = true; return }
  entry.reading = true
  try {
    const next = await localReview.state(entry.project, entry.repo)
    if (watching.get(key) !== entry) return
    const recovered = errors.delete(key)
    if (recovered || JSON.stringify(states.get(key)) !== JSON.stringify(next)) {
      states.set(key, next)
      touch(key)
    }
    const run = next.run
    if (run && agentReviews.get(reviewKey(entry.repo))?.run !== run[0])
      adoptAgentReview(reviewKey(entry.repo), entry.project, run[0], run[1], false)
  } catch (e) {
    if (watching.get(key) === entry && errors.get(key) !== String(e)) {
      errors.set(key, String(e))
      touch(key)
    }
  } finally {
    entry.reading = false
    if (entry.again && watching.get(key) === entry) { entry.again = false; void refresh(key) }
  }
}

export function invalidate(project: ProjectId, repo: RepoId) {
  const key = scope(project, repo), entry = watching.get(key)
  if (!entry) return
  clearTimeout(entry.timer)
  entry.timer = window.setTimeout(() => { void refresh(key) }, 100)
}

function start() {
  if (started) return
  started = true
  void localReview.onChanged(repo => {
    for (const e of watching.values()) if (e.repo === repo) invalidate(e.project, e.repo)
  }).catch(() => {})
  void events.onGitStatus((project) => {
    for (const e of watching.values()) if (e.project === project) invalidate(project, e.repo)
  }).catch(() => {})
  void events.onFsChanged((project, change) => {
    for (const e of watching.values()) {
      if (e.project !== project) continue
      const notes = stateOf(project, e.repo)?.notes
      if (notes?.length && (change.git || change.truncated || !change.paths.length || notes.some(n =>
        n.draft.path && change.paths.some(p => p === n.draft.path || p.endsWith('/' + n.draft.path)))))
        invalidate(project, e.repo)
    }
  }).catch(() => {})
}

/** One host read per repo, shared by the tree and all visible diff panes. */
export function useLocalReviews(project: ProjectId | null, repos: readonly RepoId[]) {
  const ids = repos.join(',')
  const revision = useSyncExternalStore(subscribe, () => {
    if (!project) return 0
    return repos.reduce((latest, repo) => Math.max(latest, revisions.get(scope(project, repo)) ?? 0), 0)
  }, () => 0)
  useEffect(() => {
    if (!project || !ids) return
    start()
    const keys = ids.split(',').map(repo => {
      const key = scope(project, repo), existing = watching.get(key)
      if (existing) existing.uses++
      else { watching.set(key, { project, repo, uses: 1 }); void refresh(key) }
      return key
    })
    return () => {
      for (const key of keys) {
        const e = watching.get(key)
        if (e && --e.uses === 0) { clearTimeout(e.timer); watching.delete(key) }
      }
    }
  }, [project, ids])
  return revision
}

let reveal: { target: LocalTarget; note: LocalReviewNote } | null = null
export function requestedNote(project: ProjectId, repo: RepoId, path: string) {
  return reveal?.target.project === project && reveal.target.repo === repo && reveal.note.locations[0]?.path === path ? reveal.note : null
}
export function clearReveal(id: string) {
  if (reveal?.note.draft.id === id) {
    const { project, repo } = reveal.target
    reveal = null
    touch(scope(project, repo))
  }
}
export async function revealNote(target: LocalTarget, note: LocalReviewNote) {
  const location = note.locations[0]
  if (!location) return
  await gitDiff.openTab(target.project, target.repo, location.path, location.comparison, note.draft.oldPath)
  if (reveal) clearReveal(reveal.note.draft.id)
  reveal = { target, note }
  touch(scope(target.project, target.repo))
}
