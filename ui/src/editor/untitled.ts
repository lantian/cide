import { file, type ProjectId, type TabId } from '@/ipc/client'
import type { UntitledFileType } from '@/ipc/generated'

export function untitledKey(tab: string): string {
  return 'untitled:' + tab
}

export function untitledLanguagePath(type: UntitledFileType | null): string {
  if (type === null || (type.extension && type.name === 'txt')) return ''
  return type.extension ? 'untitled.' + type.name : type.name
}

const typeChanges = new Map<TabId, Promise<void>>()

export function changeUntitledType(project: ProjectId, tab: TabId, type: UntitledFileType): Promise<void> {
  const pending = (typeChanges.get(tab) ?? Promise.resolve()).catch(() => {})
    .then(() => file.setUntitledType(project, tab, type))
  typeChanges.set(tab, pending)
  const cleanup = () => { if (typeChanges.get(tab) === pending) typeChanges.delete(tab) }
  void pending.then(cleanup, cleanup)
  return pending
}

export function flushUntitledType(tab: TabId): Promise<void> {
  return typeChanges.get(tab) ?? Promise.resolve()
}
