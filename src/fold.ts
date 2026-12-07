/**
 * Durable, reversible fold transaction for GGRC.
 *
 * Used by both:
 *  - LLM-driven `context_fold` (model writes its own surgical summary -> 0 extra LLM calls!)
 *  - Red-zone / overflow / `/compact` fallback (R2 bounded summarizer or R3 extractive fold)
 *
 * Strictly obeys DSH's compaction event & shadow-price contract:
 *  1. `compaction/start` (`{ compactionId, turn, sourceCommandId? }`)
 *  2. `compaction/summary` (`{ compactionId, summary, shadowedRange, shadowedSeqs, shadowedTokenCount, provider, model, ... }`)
 *  3. `user/message` (`source: { kind: 'compact-checkpoint', compactionId, sourceCommandId? }`,
 *     `surfaceOp: { op: 'replace', startSeq, endSeq }`, `sourceEventSeqs: [startSeq, summarySeq, ...shadowedSeqs]`)
 *  4. `compaction/end` (`{ compactionId, turn, sourceCommandId?, error? }`)
 *
 * Because every replacement uses DSH's native `compact-checkpoint` source & `compaction/*`
 * lifecycle events, DSH Web Chat UI renders clickable checkpoint rows natively AND
 * `ctx.tokenMeter` updates O(1) projections with zero drift!
 */

import { randomUUID } from 'node:crypto'
import type {
  ContentBlockLike,
  FoldableSpan,
  FoldLandedEntry,
  FoldRangeInput,
  SessionLike,
  TokenMeterLike,
} from './types'
import {
  analyzeSurfaceBalance,
  createFrozenUserMessage,
  estimateMessageSafe,
  extractEventText,
  extractHighSignalAnchors,
  GGRC_FOLD_MARKER,
  inspectCompactionLock,
  resolveBalancedRange,
  type BalancedSelection,
} from './surface-utils'

const CHECKPOINT_PREAMBLE =
  'This is a reversible context checkpoint condensing an earlier span of the conversation. Treat captured facts as established background and continue directly without restating them. Every shadowed message remains archived verbatim in the session log and can be inspected on demand via context_recall.'

export function makeShortFoldId(compactionId: string): string {
  return `fold-${compactionId.replace(/-/g, '').slice(0, 8)}`
}

export function buildCheckpointMessage(params: {
  compactionId: string
  foldId: string
  startSeq: number
  endSeq: number
  shadowedCount: number
  shadowedTokens: number
  summaryText: string
  label?: string
  anchors?: readonly string[]
  sourceCommandId?: string
}): { checkpointMessage: Record<string, unknown>; summaryBlocks: ContentBlockLike[] } {
  const {
    compactionId,
    foldId,
    startSeq,
    endSeq,
    shadowedCount,
    shadowedTokens,
    summaryText,
    label,
    anchors,
    sourceCommandId,
  } = params

  const headerParts = [
    `${GGRC_FOLD_MARKER}id=${foldId}`,
    `seqs=${startSeq}..${endSeq}`,
    `nodes=${shadowedCount}`,
    `reclaimed≈${shadowedTokens}tok`,
  ]
  if (label) headerParts.push(`topic=${JSON.stringify(label.slice(0, 64))}`)
  const headerLine = `${headerParts.join(' ')}]`

  const anchorLine = anchors && anchors.length > 0
    ? `\nKey anchors: ${anchors.join(', ')}`
    : ''
  const recallHint = `\n[Originals archived verbatim. Call context_recall(ref="${foldId}", query="...") or ref="seq:<N>" if exact details are needed.]`

  const cleanSummary = summaryText.trim()
  const bodyText = `${headerLine}\n${cleanSummary}${anchorLine}${recallHint}`
  const summaryBlocks: ContentBlockLike[] = [{ type: 'text', text: bodyText }]

  const framedBlocks: ContentBlockLike[] = [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n<compacted-summary>` },
    ...summaryBlocks,
    { type: 'text', text: '</compacted-summary>' },
  ]

  const source: Record<string, unknown> = {
    kind: 'compact-checkpoint',
    compactionId,
    ...(sourceCommandId ? { sourceCommandId } : {}),
  }

  const checkpointMessage = createFrozenUserMessage({
    text: '',
    content: framedBlocks,
    source,
  })

  return { checkpointMessage, summaryBlocks }
}

/**
 * Execute one synchronous, lock-bracketed fold over an already-validated balanced span.
 * Used for zero-LLM-call model-authored folds (`context_fold`) and R3 extractive folds.
 */
export function commitSyncFold(params: {
  session: SessionLike
  meter: TokenMeterLike
  startSeq: number
  endSeq: number
  summaryText: string
  provider: string
  model: string
  label?: string
  ownerTurn?: number | null
  sourceCommandId?: string
  rawOutput?: ContentBlockLike[]
  llmStreamCall?: true
  maxTokens?: number
  usage?: Record<string, unknown>
  /** Require net token reduction (default true). */
  requireShrink?: boolean
}): FoldLandedEntry | { error: string } {
  const {
    session,
    meter,
    startSeq,
    endSeq,
    summaryText,
    provider,
    model,
    label,
    sourceCommandId,
    requireShrink = true,
  } = params

  const cleanSummary = summaryText.trim()
  if (!cleanSummary) {
    return { error: 'summary must be non-empty' }
  }

  const lock = inspectCompactionLock(session)
  if (lock.hasActiveLock) {
    return { error: `compaction lock is already active (compaction/start at seq ${lock.activeStartSeq})` }
  }

  const balance = analyzeSurfaceBalance(session)
  const resolved = resolveBalancedRange(balance, startSeq, endSeq, true)
  if ('error' in resolved) return resolved

  const measurement = meter.measure(session)
  const priceBySeq = new Map<number, { tokens: number; heuristicTokens: number }>()
  for (const n of measurement.nodes) {
    priceBySeq.set(n.seq, { tokens: n.tokens, heuristicTokens: n.heuristicTokens })
  }

  let shadowedHeuristicTokens = 0
  let shadowedRouteTokens = 0
  let sampleAnchorText = ''
  for (const seq of resolved.shadowedSeqs) {
    const p = priceBySeq.get(seq)
    shadowedHeuristicTokens += p?.heuristicTokens ?? 0
    shadowedRouteTokens += p?.tokens ?? 0
    if (sampleAnchorText.length < 3000) {
      const ev = session.eventAt(seq)
      if (ev) sampleAnchorText += '\n' + extractEventText(session, ev).slice(0, 600)
    }
  }

  const compactionId = randomUUID()
  const foldId = makeShortFoldId(compactionId)
  const anchors = extractHighSignalAnchors(sampleAnchorText, 6)

  const { checkpointMessage, summaryBlocks } = buildCheckpointMessage({
    compactionId,
    foldId,
    startSeq: resolved.startSeq,
    endSeq: resolved.endSeq,
    shadowedCount: resolved.shadowedSeqs.length,
    shadowedTokens: shadowedRouteTokens || shadowedHeuristicTokens,
    summaryText: cleanSummary,
    label,
    anchors,
    sourceCommandId,
  })

  const replacementTokens = estimateMessageSafe(meter, checkpointMessage)
  const baselineTokens = Math.max(shadowedRouteTokens, shadowedHeuristicTokens)

  if (requireShrink && replacementTokens >= baselineTokens) {
    return {
      error: `fold rejected: summary (~${replacementTokens} tok) is not smaller than target span (~${baselineTokens} tok). Write a more concise summary or select a larger span.`,
    }
  }

  const turn = params.ownerTurn !== undefined ? params.ownerTurn : lock.openTurn

  const startEvent = session.append('compaction/start', {
    compactionId,
    turn,
    ...(sourceCommandId ? { sourceCommandId } : {}),
  })

  try {
    const callMeta = params.llmStreamCall === true && params.rawOutput
      ? { rawOutput: params.rawOutput, llmStreamCall: true as const }
      : params.rawOutput
        ? { rawOutput: params.rawOutput }
        : {}

    const summaryEvent = session.append('compaction/summary', {
      compactionId,
      ...(sourceCommandId ? { sourceCommandId } : {}),
      summary: summaryBlocks,
      ...callMeta,
      shadowedRange: { start: resolved.startSeq, end: resolved.endSeq },
      shadowedSeqs: [...resolved.shadowedSeqs],
      // Shadow-price protocol MUST use the fixed heuristic sum so token-meter's
      // O(1) surface fold subtracts the exact amount it originally added.
      shadowedTokenCount: shadowedHeuristicTokens,
      provider: provider || 'ggrc-self',
      model: model || 'model-driven',
      ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
      ...(params.usage !== undefined ? { usage: params.usage } : {}),
    })

    session.append('user/message', checkpointMessage, {
      surfaceOp: { op: 'replace', startSeq: resolved.startSeq, endSeq: resolved.endSeq },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...resolved.shadowedSeqs],
    })

    session.append('compaction/end', {
      compactionId,
      turn,
      ...(sourceCommandId ? { sourceCommandId } : {}),
    })

    return {
      foldId,
      compactionId,
      startSeq: resolved.startSeq,
      endSeq: resolved.endSeq,
      shadowedCount: resolved.shadowedSeqs.length,
      tokensBefore: baselineTokens,
      tokensAfter: replacementTokens,
      tokensSaved: Math.max(0, baselineTokens - replacementTokens),
      summarySeq: summaryEvent.seq,
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    try {
      session.append('compaction/end', {
        compactionId,
        turn,
        ...(sourceCommandId ? { sourceCommandId } : {}),
        error: msg,
      })
    } catch {
      // Preserve original error
    }
    return { error: `fold commit failed: ${msg}` }
  }
}

export interface BatchFoldResult {
  readonly landed: readonly FoldLandedEntry[]
  readonly skipped: readonly { input: FoldRangeInput; reason: string }[]
  readonly totalTokensSaved: number
  readonly totalNodesShadowed: number
}

/**
 * Execute one batch of model-requested folds (`context_fold`).
 *
 * All ranges are resolved & checked for non-overlap BEFORE mutating the surface,
 * then committed in descending surface-position order so earlier surface indices
 * stay completely stable!
 */
export function executeBatchFold(params: {
  session: SessionLike
  meter: TokenMeterLike
  ranges: readonly FoldRangeInput[]
  spanDirectory: ReadonlyMap<string, FoldableSpan>
  provider: string
  model: string
}): BatchFoldResult {
  const { session, meter, ranges, spanDirectory, provider, model } = params
  const balance = analyzeSurfaceBalance(session)
  const skipped: { input: FoldRangeInput; reason: string }[] = []

  const planned: {
    input: FoldRangeInput
    selection: BalancedSelection
  }[] = []

  for (const input of ranges) {
    let reqStart = input.startSeq
    let reqEnd = input.endSeq
    let resolvedLabel = input.label

    if (input.spanId) {
      const span = spanDirectory.get(input.spanId.toUpperCase()) ?? spanDirectory.get(input.spanId)
      if (!span) {
        if (reqStart === undefined || reqEnd === undefined) {
          skipped.push({
            input,
            reason: `unknown span_id "${input.spanId}" (pass explicit start_seq & end_seq or a current span_id from <context-gauge>)`,
          })
          continue
        }
      } else {
        reqStart = span.startSeq
        reqEnd = span.endSeq
        if (!resolvedLabel) resolvedLabel = span.label
      }
    }

    if (reqStart === undefined || reqEnd === undefined) {
      skipped.push({ input, reason: 'must specify either span_id or both start_seq and end_seq' })
      continue
    }

    const sel = resolveBalancedRange(balance, reqStart, reqEnd, true)
    if ('error' in sel) {
      skipped.push({ input, reason: sel.error })
      continue
    }
    planned.push({ input: { ...input, label: resolvedLabel }, selection: sel })
  }

  // Sort descending by startIdx so later replacements don't shift earlier ones, and detect overlaps
  planned.sort((a, b) => b.selection.startIdx - a.selection.startIdx)

  const nonOverlapping: typeof planned = []
  let lowestAcceptedStartIdx = Infinity
  for (const item of planned) {
    if (item.selection.endIdx >= lowestAcceptedStartIdx) {
      skipped.push({
        input: item.input,
        reason: `range ${item.selection.startSeq}..${item.selection.endSeq} overlaps another range in the same batch`,
      })
      continue
    }
    nonOverlapping.push(item)
    lowestAcceptedStartIdx = item.selection.startIdx
  }

  const landed: FoldLandedEntry[] = []
  let totalTokensSaved = 0
  let totalNodesShadowed = 0

  for (const item of nonOverlapping) {
    const res = commitSyncFold({
      session,
      meter,
      startSeq: item.selection.startSeq,
      endSeq: item.selection.endSeq,
      summaryText: item.input.summary,
      provider,
      model,
      label: item.input.label,
      requireShrink: true,
    })
    if ('error' in res) {
      skipped.push({ input: item.input, reason: res.error })
      continue
    }
    landed.push(res)
    totalTokensSaved += res.tokensSaved
    totalNodesShadowed += res.shadowedCount
  }

  return {
    landed,
    skipped,
    totalTokensSaved,
    totalNodesShadowed,
  }
}
