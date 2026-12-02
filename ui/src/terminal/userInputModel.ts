/** A submission needs a CLI role marker, its complete recorded text, and a following
 * assistant boundary. Ambiguous repeats and the editable composer get no decoration. */
export type InputHarness = 'claude' | 'codex'
export interface InputBlock { start: number; end: number }
export interface SubmittedInput { text: string; ordinal: number }
export interface InputLocation extends InputBlock { ordinal: number }

/** xterm's row fill includes unused cells. Recap historically reads trimmed rows. The
 * two spellings can diverge at a soft wrap, e.g. before a double-width character. */
export interface InputMatch extends InputBlock { padded: string | null; trimmed: string | null }
export interface InputScan { pending: InputMatch[]; matches: InputMatch[] }
export interface InputMatches { blocks: InputBlock[]; locations: InputLocation[] }

function assistantStart(line: string): boolean {
  return /^\s*[⏺●•◦✻✽✶✳✢✺·]/u.test(line)
    || /^\s*─+\s*(Worked|Working|Thinking)/u.test(line)
}

function withSpace(text: string | null): string | null {
  return text === null || text.endsWith(' ') ? text : text + ' '
}

export class InputHistory {
  private readonly marker: RegExp
  private readonly history: SubmittedInput[]
  private readonly counts = new Map<string, number>()
  private readonly keys: string[]

  constructor(harness: InputHarness, inputs: readonly SubmittedInput[]) {
    this.marker = harness === 'codex' ? /^ ?› (.*)$/u : /^ ?[❯>] (.*)$/u
    this.history = inputs.map(({ text, ordinal }) => ({ text: text.replace(/\s+/gu, ' ').trim(), ordinal }))
    for (const { text } of this.history) {
      if (text) this.counts.set(text, (this.counts.get(text) ?? 0) + 1)
    }
    this.keys = [...this.counts.keys()].sort()
  }

  private isPrefix(text: string): boolean {
    let lo = 0, hi = this.keys.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (this.keys[mid]! < text) lo = mid + 1
      else hi = mid
    }
    return this.keys[lo]?.startsWith(text) ?? false
  }

  private extend(prefix: string | null, part: string): string | null {
    if (prefix === null || !part) return prefix
    if (part === ' ') return withSpace(prefix)
    const text = (part.startsWith(' ') ? prefix.trimEnd() : prefix) + part
    return this.isPrefix(text.trimEnd()) ? text : null
  }

  /** Pending prefixes survive hard/soft wraps and blank lines until an assistant row
   * confirms them. Replacing each prefix lets the live screen borrow a shallow copy of
   * the pending scrollback state and discard its edits on the next TUI redraw. */
  readLine(scan: InputScan, row: number, text: string, wrapped: boolean, hasPadding: boolean, cursor: number): void {
    if (scan.pending.length && assistantStart(text)) {
      for (const input of scan.pending) {
        if (input.start <= cursor && cursor <= input.end) continue
        const fill = input.padded?.trimEnd(), recap = input.trimmed?.trimEnd()
        const padded = fill && this.counts.has(fill) ? fill : null
        const trimmed = recap && this.counts.has(recap) ? recap : null
        if (padded || trimmed) scan.matches.push({ start: input.start, end: input.end, padded, trimmed })
      }
      scan.pending.length = 0
    } else if (scan.pending.length) {
      const content = text.replace(/\s+/gu, ' ')
      const part = wrapped ? content : ' ' + content.trimStart()
      const blank = !content.trim()
      const next: InputMatch[] = []
      for (const input of scan.pending) {
        const trimmed = this.extend(input.trimmed, part)
        const fill = input.padded === input.trimmed ? trimmed : this.extend(input.padded, part)
        if (fill !== null || trimmed !== null) next.push({
          start: input.start, end: blank ? input.end : row, trimmed, padded: hasPadding ? withSpace(fill) : fill,
        })
      }
      scan.pending = next
    }
    if (wrapped) return
    const prefix = this.marker.exec(text)?.[1]?.replace(/\s+/gu, ' ').trimStart()
    if (prefix && this.isPrefix(prefix.trimEnd())) {
      scan.pending.push({ start: row, end: row, trimmed: prefix, padded: hasPadding ? withSpace(prefix) : prefix })
    }
  }

  resolve(matches: readonly InputMatch[]): InputMatches {
    const fills = new Map<string, number>(), recaps = new Map<string, number>()
    for (const { padded, trimmed } of matches) {
      if (padded !== null) fills.set(padded, (fills.get(padded) ?? 0) + 1)
      if (trimmed !== null) recaps.set(trimmed, (recaps.get(trimmed) ?? 0) + 1)
    }
    const blocks: InputBlock[] = []
    const anchors: (InputBlock & { text: string })[] = []
    for (const { start, end, padded, trimmed } of matches) {
      if (padded !== null && fills.get(padded)! <= this.counts.get(padded)!) blocks.push({ start, end })
      if (trimmed !== null && recaps.get(trimmed)! <= this.counts.get(trimmed)!) anchors.push({ start, end, text: trimmed })
    }
    return { blocks, locations: this.align(anchors) }
  }

  /** Only assign an ordinal when earliest and latest chronological alignments agree. */
  private align(anchors: readonly (InputBlock & { text: string })[]): InputLocation[] {
    const earliest: number[] = []
    let index = 0
    for (const anchor of anchors) {
      while (index < this.history.length && this.history[index]?.text !== anchor.text) index++
      if (index === this.history.length) return []
      earliest.push(index++)
    }
    const locations: InputLocation[] = []
    index = this.history.length - 1
    for (let i = anchors.length - 1; i >= 0; i--) {
      const anchor = anchors[i]!
      while (index >= 0 && this.history[index]?.text !== anchor.text) index--
      if (index < 0) return []
      if (earliest[i] === index) locations.push({ start: anchor.start, end: anchor.end, ordinal: this.history[index]!.ordinal })
      index--
    }
    return locations.reverse()
  }
}

/** The recap describes output at the viewport's top. When a prompt itself reaches that
 * edge, its predecessor is still the context; after the prompt passes above it, it owns
 * the following output. Undefined means the retained grid supplies no reliable anchor. */
export function visibleInputOrdinal(locations: readonly InputLocation[], top: number): number | undefined {
  if (!locations.length) return undefined
  let lo = 0, hi = locations.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (locations[mid]!.end < top) lo = mid + 1
    else hi = mid
  }
  return lo ? locations[lo - 1]!.ordinal : Math.max(1, locations[0]!.ordinal - 1)
}
