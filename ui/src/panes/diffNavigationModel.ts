import type { DiffNavigationSource, FileDiff, GitLabDocument, RevisionDiff } from '@/ipc/client'
import type { DiffCodePosition } from './diffCodePosition'

export interface DiffDocument {
  path: string
  source: DiffNavigationSource | { kind: 'buffer' }
  text?: string | null | undefined
  review?: GitLabDocument
}

export type DiffDocuments = (at: DiffCodePosition) => DiffDocument | null

export function gitDocuments(repo: string, diff: FileDiff | RevisionDiff): DiffDocuments {
  return ({ side, document }) => {
    const old = side === 'old'
    const path = old ? diff.oldPath ?? diff.path : diff.path
    const text = old ? diff.oldText : diff.newText
    if ('side' in diff) {
      if (old && diff.side !== 'unstaged') {
        return diff.headOid ? { path, text, source: { kind: 'commit', repo, oid: diff.headOid } } : null
      }
      if (old || diff.side === 'staged') {
        return diff.indexTree ? { path, text, source: { kind: 'index', repo, tree: diff.indexTree } } : null
      }
    } else if ((old ? diff.old : diff.new).kind !== 'workingTree') {
      const oid = old ? diff.oldOid : diff.newOid
      return oid ? { path, text, source: { kind: 'commit', repo, oid } } : null
    }
    return { path, text: document?.toString() ?? text, source: { kind: 'working', repo } }
  }
}

export function reviewDocuments(doc: GitLabDocument, diff: RevisionDiff): DiffDocuments {
  return ({ side }) => {
    const base = side === 'old'
    return { path: base ? doc.oldPath : doc.path, review: doc, text: base ? diff.oldText : diff.newText,
      source: { kind: 'review', review: doc.review, sha: base ? doc.baseSha : doc.headSha, base } }
  }
}
