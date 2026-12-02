import type { IBuffer, IDisposable, IMarker, Terminal } from '@xterm/xterm'
import { InputHistory, type InputHarness, type InputMatch, type InputMatches, type InputScan, type SubmittedInput } from './userInputModel'

type Change = 'write' | 'resize' | 'buffer' | 'inputs' | 'visibility'
const emptyScan = (): InputScan => ({ pending: [], matches: [] })

function trimMatches(matches: InputMatch[], count: number): InputMatch[] {
  return matches.filter(input => input.start >= count)
    .map(input => ({ ...input, start: input.start - count, end: input.end - count }))
}

function sameMatches(a: readonly InputMatch[], b: readonly InputMatch[]): boolean {
  return a.length === b.length && a.every((input, i) => {
    const other = b[i]!
    return input.start === other.start && input.end === other.end && input.trimmed === other.trimmed && input.padded === other.padded
  })
}

/** One lazy scan for the painter and recap. Only the live screen can be rewritten by
 * the PTY. An xterm marker on the last scrollback row tells us how much history was
 * trimmed, even when a full circular buffer's length and baseY both stayed the same. */
export class UserInputIndex {
  private history: InputHistory | undefined
  private boundary: IMarker | undefined
  private base = 0
  private scrollback = emptyScan()
  private live: InputMatch[] | undefined
  private result: InputMatches = { blocks: [], locations: [] }
  private dirty = true
  private readonly listeners = new Set<(change: Change) => void>()
  private readonly subscriptions: IDisposable[]
  visible = true

  constructor(readonly term: Terminal, private readonly harness: InputHarness, private inputs: readonly SubmittedInput[]) {
    this.subscriptions = [
      term.onWriteParsed(() => this.invalidate('write')),
      term.onResize(() => this.invalidate('resize')),
      term.buffer.onBufferChange(() => this.invalidate('buffer')),
      // Terminal.clear() moves the composer to row zero and emits only a scroll event.
      // A native viewport scroll through history always has a nonzero base.
      term.onScroll(() => {
        const buffer = term.buffer.active
        if (buffer.baseY === 0 && buffer.cursorY === 0) this.invalidate('buffer')
      }),
    ]
  }

  get latestOrdinal(): number | undefined { return this.inputs.at(-1)?.ordinal }

  subscribe(listener: (change: Change) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  setVisible(visible: boolean): void {
    if (visible === this.visible) return
    this.visible = visible
    this.listeners.forEach(listener => listener('visibility'))
  }

  update(inputs: readonly SubmittedInput[]): void {
    if (inputs === this.inputs) return
    this.inputs = inputs
    this.history = undefined
    this.invalidate('inputs')
  }

  private resetScrollback(): void {
    this.boundary?.dispose()
    this.boundary = undefined
    this.base = 0
    this.scrollback = emptyScan()
    this.live = undefined
  }

  private invalidate(change: 'write' | 'resize' | 'buffer' | 'inputs'): void {
    this.dirty = true
    if (change !== 'write') this.resetScrollback()
    if (this.visible || change === 'buffer') this.listeners.forEach(listener => listener(change))
  }

  private scan(history: InputHistory, buffer: IBuffer, state: InputScan, from: number, to: number, cursor: number): void {
    const cell = buffer.getNullCell()
    for (let row = from; row < to; row++) {
      const line = buffer.getLine(row)
      if (!line) continue
      // An unused trailing cell is a space in an untrimmed translation. A width-zero
      // cell occupied by the preceding wide glyph contributes no padding.
      const last = line.getCell(line.length - 1, cell)
      const padded = last?.getWidth() === 1 && last.getChars() === ''
      history.readLine(state, row, line.translateToString(true), line.isWrapped, padded, cursor)
    }
  }

  read(): InputMatches {
    if (!this.visible || !this.dirty) return this.result
    this.dirty = false
    if (!this.inputs.length) {
      if (this.result.blocks.length || this.result.locations.length) this.result = { blocks: [], locations: [] }
      return this.result
    }

    const buffer = this.term.buffer.active
    if (this.base && (!this.boundary || this.boundary.isDisposed || this.boundary.line >= buffer.baseY)) this.resetScrollback()
    const from = this.boundary ? this.boundary.line + 1 : 0
    const trimmed = this.base - from
    if (trimmed) {
      this.scrollback.pending = trimMatches(this.scrollback.pending, trimmed)
      this.scrollback.matches = trimMatches(this.scrollback.matches, trimmed)
    }
    const history = this.history ??= new InputHistory(this.harness, this.inputs)
    const previousCount = this.scrollback.matches.length
    const cursor = buffer.baseY + buffer.cursorY
    if (from < buffer.baseY) {
      this.scan(history, buffer, this.scrollback, from, buffer.baseY, cursor)
      this.boundary?.dispose()
      this.boundary = this.term.registerMarker(buffer.baseY - 1 - cursor)
    }
    this.base = buffer.baseY

    const screen: InputScan = { pending: this.scrollback.pending.slice(), matches: [] }
    this.scan(history, buffer, screen, buffer.baseY, buffer.length, cursor)
    if (!this.live || trimmed || previousCount !== this.scrollback.matches.length || !sameMatches(this.live, screen.matches)) {
      this.result = history.resolve(this.scrollback.matches.concat(screen.matches))
    }
    this.live = screen.matches
    return this.result
  }

  dispose(): void {
    this.subscriptions.forEach(subscription => subscription.dispose())
    this.listeners.clear()
    this.boundary?.dispose()
  }
}
