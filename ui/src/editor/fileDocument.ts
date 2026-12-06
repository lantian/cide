import type { TabKind } from '@/ipc/generated'

/** Tabs sharing the same on-disk buffer, including a diff with an attached working file. */
export function fileDocumentPath(kind: TabKind): string | null {
  if (kind.kind === 'file' || kind.kind === 'clipboardDiff') return kind.path
  return kind.kind === 'diff' ? kind.document?.path ?? null : null
}
