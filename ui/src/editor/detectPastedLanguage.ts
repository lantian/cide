export const PASTE_SAMPLE_LIMIT = 64 * 1024

/** Return a filename extension when the paste has a distinctive language signature. */
export function detectPastedLanguage(paste: string): string | null {
  const sample = paste.slice(0, PASTE_SAMPLE_LIMIT).trim()
  if (!sample) return null

  const firstLine = sample.split('\n', 1)[0]!
  if (firstLine.startsWith('#!')) {
    const interpreter = firstLine.slice(2).trim().split(/\s+/).map(part => part.split('/').pop())
    const command = interpreter[0] === 'env' ? interpreter.slice(1).find(part => !part?.startsWith('-')) : interpreter[0]
    if (/^python(?:\d+(?:\.\d+)?)?$/.test(command ?? '')) return 'py'
    if (/^(?:sh|bash|dash|zsh|ksh|fish)$/.test(command ?? '')) return command === 'fish' ? 'fish' : 'sh'
    if (command === 'node') return 'js'
  }

  if (paste.length <= PASTE_SAMPLE_LIMIT && (sample.startsWith('{') || sample.startsWith('['))) {
    try {
      JSON.parse(sample)
      return 'json'
    } catch { /* An incomplete JSON object or array may be another language. */ }
  }

  const candidates = [
    [/^[ \t]*(?:pub(?:\([^\n)]*\))?[ \t]+)?(?:async[ \t]+)?fn[ \t]+\w+[ \t]*\([^\n)]*\)[ \t]*(?:->[^\n{]+)?\{/m.test(sample), 'rs'],
    [/^package[ \t]+\w+[ \t]*\r?$/m.test(sample)
      && /^[ \t]*(?:import[ \t]+["(]|func[ \t]+(?:\([^\n]*\)[ \t]*)?\w+[ \t]*\()/m.test(sample), 'go'],
    [/^[ \t]*(?:async[ \t]+)?def[ \t]+\w+[ \t]*\([^\n)]*\)[ \t]*(?:->[^:\n]+)?[ \t]*:[ \t]*\r?\n[ \t]+\S/m.test(sample), 'py'],
    [/^[ \t]*(?:export[ \t]+)?(?:interface[ \t]+\w+[ \t]*(?:extends[^\n{]+)?\{|type[ \t]+\w+[ \t]*=[ \t]*\S|(?:const|let)[ \t]+\w+[ \t]*:[ \t]*\w+(?:\[\])?[ \t]*=)/m.test(sample), 'ts'],
  ] as const
  const matches = candidates.filter(([matched]) => matched)
  return matches.length === 1 ? matches[0]![1] : null
}
