import { useEffect, useState } from 'react'
import { EditorSurface } from '@/editor/EditorSurface'
import { diffNavigation, type TabKind } from '@/ipc/client'
import { describe } from '@/chrome/notices'

export function DiffSourcePane({ tab, source, visible }: {
  tab: string
  source: Extract<TabKind, { kind: 'diffSource' }>
  visible?: boolean | undefined
}) {
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    void diffNavigation.read(tab).then(
      value => { if (alive) setText(value) },
      e => { if (alive) setError(describe(e)) },
    )
    return () => { alive = false }
  }, [tab])
  if (error) return <p role="alert">{error}</p>
  if (text === null) return <p role="status">Reading snapshot…</p>
  return <EditorSurface path={source.path} identity={`snapshot:${source.snapshot}:${source.path}`}
    revealTab={tab} doc={text} readOnly highlight="none" onScreen={visible} />
}
