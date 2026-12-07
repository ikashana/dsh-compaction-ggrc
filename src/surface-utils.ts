/**
 * Pure, zero-dependency DSH Session surface utilities, tool-pairing boundary
 * verifier, durable compaction lock inspector, and anchor extractor.
 *
 * Strictly honors all DSH Session invariants:
 * - System head (surface node 0 when type === 'system/message') is NEVER shadowed.
 * - Assistant tool-call and tool/result pairs are NEVER split across a cut.
 * - Any open (unanswered) tool-call step at the surface tail is NEVER included
 *   in a replacement span (critical while `context_fold` itself is executing!).
 * - Message objects are deep-frozen and preserve DSH schema contracts.
 */

import { randomUUID } from 'node:crypto'
import type { ContentBlockLike, SessionEventLike, SessionLike, TokenMeterLike } from './types'

export const GGRC_RECEIPT_MARKER = '[GGRC-RECEIPT '
export const GGRC_FOLD_MARKER = '[GGRC-FOLD '

export function deepFreezeObj<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeObj(item)
  } else {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreezeObj((value as Record<string, unknown>)[key])
    }
  }
  return value
}

export function createFrozenUserMessage(params: {
  text: string
  source: Record<string, unknown>
  content?: ContentBlockLike[]
}): Record<string, unknown> {
  const blocks = params.content ?? [{ type: 'text', text: params.text }]
  return deepFreezeObj(structuredClone({
    id: randomUUID(),
    role: 'user',
    content: blocks,
    source: params.source,
  }))
}

export function freezeClonedMessage<T>(message: T): T {
  return deepFreezeObj(structuredClone(message))
}

export function codePointLength(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

export function sliceCodePoints(text: string, start: number, end?: number): string {
  const pts = Array.from(text)
  return pts.slice(start, end).join('')
}

export function extractBlocksText(blocks: unknown): string {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const b of blocks) {
    if (typeof b === 'string') {
      parts.push(b)
    } else if (b && typeof b === 'object') {
      const rec = b as Record<string, unknown>
      if (rec.type === 'text' && typeof rec.text === 'string') {
        parts.push(rec.text)
      } else if (rec.type === 'tool-call' && typeof rec.name === 'string') {
        const argsStr = typeof rec.arguments === 'string'
          ? rec.arguments.slice(0, 180)
          : JSON.stringify(rec.arguments ?? {}).slice(0, 180)
        parts.push(`[call ${rec.name}(${argsStr})]`)
      } else if (rec.type === 'thinking' && typeof rec.text === 'string') {
        // Thinking blocks are usually excluded from summaries; keep minimal preview if needed
      } else if (rec.type === 'image') {
        parts.push('[image]')
      }
    }
  }
  return parts.join('\n')
}

export function extractEventText(session: SessionLike, event: SessionEventLike): string {
  try {
    const msg = session.deriveEventMessage(event)
    if (msg && msg.content !== undefined) return extractBlocksText(msg.content)
  } catch {
    // Fallback to raw event.data
  }
  const data = event.data
  if (!data) return ''
  if (Array.isArray(data.content)) return extractBlocksText(data.content)
  if (data.message && Array.isArray(data.message.content)) return extractBlocksText(data.message.content)
  return ''
}

/**
 * Fallback heuristic token estimator aligned with DSH token-meter + CJK awareness.
 * When `tokenMeter.estimateMessage` is available, always prefer `tokenMeter.estimateMessage`
 * for shadow-price events so DSH's O(1) projection fold matches to the exact integer!
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let asciiChars = 0
  let cjkChars = 0
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (c > 0x2e80) cjkChars += 1
    else asciiChars += 1
  }
  return Math.max(1, Math.ceil(asciiChars / 4 + cjkChars * 0.72))
}

export function estimateMessageSafe(meter: TokenMeterLike | undefined, message: any): number {
  if (meter && typeof meter.estimateMessage === 'function') {
    try {
      return meter.estimateMessage(message)
    } catch {
      // fallback below
    }
  }
  return estimateTextTokens(extractBlocksText(message?.content)) + 12
}

/**
 * Compute surface node 0 system-head protection.
 * Returns 1 if surface node 0 is a `system/message`, else 0.
 */
export function firstCompactableSurfaceIndex(session: SessionLike): number {
  const nodes = session.surface.nodes
  if (nodes.length === 0) return 0
  const head = session.eventAt(nodes[0]!)
  return head?.type === 'system/message' ? 1 : 0
}

export interface SurfaceBalanceMap {
  /** Surface nodes snapshot. */
  readonly nodes: readonly number[]
  /** Index of first compactable node (1 if system head at 0, else 0). */
  readonly firstCompactableIdx: number
  /**
   * `cutBalanced[i]` is true iff the cut immediately BEFORE surface index `i`
   * has zero in-flight unanswered tool calls (`0 <= i <= nodes.length`).
   */
  readonly cutBalanced: readonly boolean[]
  /**
   * Exclusive upper index bound of closed (balanced) history.
   * If the tail has an open assistant tool-call step (e.g., while `context_fold` runs!),
   * `closedEndIdx` is the index of that open assistant message, so every closed node
   * satisfies `idx < closedEndIdx`.
   */
  readonly closedEndIdx: number
  /** Fast seq -> surface index lookup. */
  readonly indexBySeq: ReadonlyMap<number, number>
}

function toolCallDelta(event: SessionEventLike | undefined): number {
  if (!event) return 0
  if (event.type === 'assistant/message') {
    const content = event.data?.message?.content
    if (!Array.isArray(content)) return 0
    let count = 0
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'tool-call') count += 1
    }
    return count
  }
  if (event.type === 'tool/result') return -1
  return 0
}

/**
 * Compute exact tool-pairing cuts over the current session surface in O(N).
 * Never mutates the session.
 */
export function analyzeSurfaceBalance(session: SessionLike): SurfaceBalanceMap {
  const nodes = [...session.surface.nodes]
  const firstCompactableIdx = firstCompactableSurfaceIndex(session)
  const indexBySeq = new Map<number, number>()
  const cutBalanced: boolean[] = [true]
  let inFlight = 0

  for (let i = 0; i < nodes.length; i += 1) {
    const seq = nodes[i]!
    indexBySeq.set(seq, i)
    const ev = session.eventAt(seq)
    inFlight = Math.max(0, inFlight + toolCallDelta(ev))
    cutBalanced.push(inFlight === 0)
  }

  // Find the rightmost balanced cut <= nodes.length.
  // During tool execution, the open assistant message sits near the tail with inFlight > 0,
  // so walking back finds the exact cut immediately BEFORE that open assistant message!
  let closedEndIdx = nodes.length
  while (closedEndIdx > firstCompactableIdx && !cutBalanced[closedEndIdx]) {
    closedEndIdx -= 1
  }

  return {
    nodes,
    firstCompactableIdx,
    cutBalanced,
    closedEndIdx,
    indexBySeq,
  }
}

export interface BalancedSelection {
  readonly startSeq: number
  readonly endSeq: number
  readonly startIdx: number
  readonly endIdx: number
  readonly shadowedSeqs: readonly number[]
  readonly snapped: boolean
}

/**
 * Validate or snap a requested `(startSeq, endSeq)` onto a guaranteed tool-pairing-balanced,
 * system-head-safe, non-open-tail range.
 */
export function resolveBalancedRange(
  balance: SurfaceBalanceMap,
  requestedStartSeq: number,
  requestedEndSeq: number,
  allowSnap = true,
): BalancedSelection | { error: string } {
  const { nodes, firstCompactableIdx, cutBalanced, closedEndIdx, indexBySeq } = balance
  let startIdx = indexBySeq.get(requestedStartSeq)
  let endIdx = indexBySeq.get(requestedEndSeq)

  if (startIdx === undefined) {
    // Allow approximate numeric seq snapping when model picks a nearby seq
    if (!allowSnap) return { error: `start_seq ${requestedStartSeq} is not on the current surface` }
    startIdx = nodes.findIndex((s, idx) => idx >= firstCompactableIdx && idx < closedEndIdx && s >= requestedStartSeq)
    if (startIdx === -1) return { error: `start_seq ${requestedStartSeq} is not on the current surface` }
  }
  if (endIdx === undefined) {
    if (!allowSnap) return { error: `end_seq ${requestedEndSeq} is not on the current surface` }
    for (let i = closedEndIdx - 1; i >= firstCompactableIdx; i -= 1) {
      if (nodes[i]! <= requestedEndSeq) {
        endIdx = i
        break
      }
    }
    if (endIdx === undefined) return { error: `end_seq ${requestedEndSeq} is not on the current surface` }
  }

  const origStart = startIdx
  const origEnd = endIdx

  if (startIdx < firstCompactableIdx) {
    if (!allowSnap) return { error: 'range includes protected system head' }
    startIdx = firstCompactableIdx
  }
  if (endIdx >= closedEndIdx) {
    if (!allowSnap) return { error: 'range overlaps currently open tool-call step' }
    endIdx = closedEndIdx - 1
  }
  if (startIdx > endIdx) {
    return { error: `empty or reversed range (${requestedStartSeq}..${requestedEndSeq})` }
  }

  // Snap startIdx backward (or forward if blocked) to balanced cut
  while (startIdx > firstCompactableIdx && !cutBalanced[startIdx]) {
    startIdx -= 1
  }
  while (startIdx <= endIdx && !cutBalanced[startIdx]) {
    startIdx += 1
  }

  // Snap endIdx forward (within closedEndIdx) or backward to balanced trailing cut
  let endCut = endIdx + 1
  while (endCut < closedEndIdx && !cutBalanced[endCut]) {
    endCut += 1
  }
  if (!cutBalanced[endCut]) {
    endCut = endIdx + 1
    while (endCut > startIdx && !cutBalanced[endCut]) {
      endCut -= 1
    }
  }
  endIdx = endCut - 1

  if (startIdx < firstCompactableIdx || endIdx >= closedEndIdx || startIdx > endIdx) {
    return { error: `cannot find a tool-pairing balanced span covering ${requestedStartSeq}..${requestedEndSeq}` }
  }
  if (!cutBalanced[startIdx] || !cutBalanced[endIdx + 1]) {
    return { error: `boundaries ${nodes[startIdx]}..${nodes[endIdx]} are not tool-pairing balanced` }
  }

  return {
    startSeq: nodes[startIdx]!,
    endSeq: nodes[endIdx]!,
    startIdx,
    endIdx,
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1),
    snapped: startIdx !== origStart || endIdx !== origEnd,
  }
}

export interface CompactionLockState {
  readonly openTurn: number | null
  readonly hasActiveLock: boolean
  readonly activeStartSeq?: number
}

/**
 * Inspect durable compaction lock (`compaction/start` without later `compaction/end`
 * after the latest `session/end-seed`) and active turn owner.
 */
export function inspectCompactionLock(session: SessionLike): CompactionLockState {
  let openTurn: number | null = null
  let openTurnKnown = false
  let unmatchedStartSeq: number | undefined
  let lockKnown = false
  let latestEndSeedSeq: number | undefined

  for (let seq = session.seq; seq >= 0; seq -= 1) {
    const ev = session.eventAt(seq)
    if (!ev) continue
    if (latestEndSeedSeq === undefined && ev.type === 'session/end-seed') {
      latestEndSeedSeq = ev.seq
    }
    if (!lockKnown) {
      if (ev.type === 'compaction/start') {
        unmatchedStartSeq = ev.seq
        lockKnown = true
      } else if (ev.type === 'compaction/end') {
        lockKnown = true
      }
    }
    if (!openTurnKnown) {
      if (ev.type === 'turn/start') {
        openTurn = typeof ev.data?.turn === 'number' ? ev.data.turn : null
        openTurnKnown = true
      } else if (ev.type === 'turn/end') {
        openTurnKnown = true
      }
    }
    if (openTurnKnown && lockKnown && latestEndSeedSeq !== undefined) break
  }

  const hasActiveLock =
    unmatchedStartSeq !== undefined &&
    (latestEndSeedSeq === undefined || unmatchedStartSeq > latestEndSeedSeq)

  return {
    openTurn,
    hasActiveLock,
    ...(hasActiveLock ? { activeStartSeq: unmatchedStartSeq } : {}),
  }
}

/**
 * Extract high-signal anchors (file paths, error codes, numeric metrics, URLs)
 * from raw text to preserve precision inside compact receipts and extractive folds.
 */
export function extractHighSignalAnchors(text: string, maxAnchors = 6): string[] {
  if (!text) return []
  const anchors: string[] = []
  const seen = new Set<string>()
  const push = (val: string) => {
    const trimmed = val.trim().replace(/[,.;:)\]]+$/, '')
    if (!trimmed || trimmed.length < 3 || trimmed.length > 90) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    anchors.push(trimmed)
  }

  // Windows & POSIX file paths
  const pathRe = /(?:[A-Za-z]:\\[^\s"'<>|]{3,80}|(?:\/[\w.-]+){2,6}(?:\.[a-zA-Z0-9]{1,8})?|\b[\w.-]+\.(?:ts|tsx|js|mjs|py|json|yml|yaml|md|log|csv|sql)\b)/g
  for (const m of text.matchAll(pathRe)) {
    push(m[0])
    if (anchors.length >= maxAnchors) return anchors
  }

  // Exit codes / HTTP errors / exception names
  const errRe = /\b(?:exit code[:\s]*\d+|HTTP\s+[45]\d\d|[A-Z][A-Za-z0-9_]*Error|CONTEXT_WINDOW_EXCEEDED|TIMEOUT|ENOENT|EPERM|PASS|FAIL)\b/g
  for (const m of text.matchAll(errRe)) {
    push(m[0])
    if (anchors.length >= maxAnchors) return anchors
  }

  // Key metrics (e.g., score=1420, 56.2%, 262144 tokens)
  const metricRe = /\b(?:score|elo|winrate|accuracy|f1|pass|tokens?|loss|ms)\s*[:=]\s*[-+]?\d+(?:\.\d+)?%?/gi
  for (const m of text.matchAll(metricRe)) {
    push(m[0])
    if (anchors.length >= maxAnchors) return anchors
  }

  return anchors
}

/**
 * Detect whether a failure looks like a provider context-length overflow
 * (catches both normalized `CONTEXT_WINDOW_EXCEEDED` and raw HTTP 400 messages from local inference backends such as llama.cpp, vLLM, or Ollama).
 */
export function isContextOverflowError(failureOrError: unknown): boolean {
  if (!failureOrError) return false
  const rec = failureOrError as Record<string, unknown>
  if (rec.code === 'CONTEXT_WINDOW_EXCEEDED') return true
  const msg = String(rec.message ?? failureOrError)
  return /context_length_exceeded|context window|maximum context length|prompt \(\d+ tokens\) leaves no room|too many tokens|exceeds.*context|request too large|413/i.test(msg)
}

/**
 * Extract the tool name associated with a `tool/result` event by scanning backward for its matching `tool/call`.
 */
export function resolveToolNameForResult(session: SessionLike, resultEvent: SessionEventLike): string {
  const callId = resultEvent.data?.message?.toolCallId ?? resultEvent.data?.message?.source?.callId
  if (!callId) return 'tool'
  const sources = resultEvent.sourceEventSeqs
  if (Array.isArray(sources)) {
    for (const seq of sources) {
      const ev = session.eventAt(seq)
      if (ev?.type === 'tool/call' && typeof ev.data?.name === 'string') return ev.data.name
    }
  }
  for (let seq = resultEvent.seq - 1; seq >= Math.max(0, resultEvent.seq - 40); seq -= 1) {
    const ev = session.eventAt(seq)
    if (!ev) continue
    if (ev.type === 'tool/call' && ev.data?.callId === callId && typeof ev.data?.name === 'string') {
      return ev.data.name
    }
    if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b && b.type === 'tool-call' && b.id === callId && typeof b.name === 'string') {
            return b.name
          }
        }
      }
    }
  }
  return 'tool'
}
