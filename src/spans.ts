/**
 * Semantic Span Segmenter for GGRC.
 *
 * Partitions older, closed, tool-pairing-balanced surface history into coherent
 * foldable spans (`S1`, `S2`, ...) with exact token weights and human/model-readable
 * previews, so the LLM can surgically batch-fold obsolete exploration without
 * guessing sequence numbers or risking unbalanced cuts.
 */

import type {
  FoldableSpan,
  SessionEventLike,
  SessionLike,
  TokenMeasurementLike,
} from './types'
import {
  analyzeSurfaceBalance,
  extractEventText,
  extractHighSignalAnchors,
  GGRC_FOLD_MARKER,
  resolveToolNameForResult,
  type SurfaceBalanceMap,
} from './surface-utils'

interface AtomicBalancedUnit {
  startIdx: number
  endIdx: number
  startSeq: number
  endSeq: number
  tokens: number
  heuristicTokens: number
  toolNames: string[]
  toolResultCount: number
  isUserTurn: boolean
  isExistingFold: boolean
  sampleText: string
}

function isHumanUserMessage(ev: SessionEventLike | undefined): boolean {
  if (!ev || ev.type !== 'user/message') return false
  const kind = ev.data?.source?.kind
  return kind === 'user'
}

function isFoldCheckpointEvent(ev: SessionEventLike | undefined): boolean {
  if (!ev || ev.type !== 'user/message') return false
  if (ev.data?.source?.kind === 'compact-checkpoint') return true
  const text = Array.isArray(ev.data?.content)
    ? ev.data.content.map((b: any) => (b?.type === 'text' ? b.text : '')).join('')
    : ''
  return text.includes(GGRC_FOLD_MARKER) || text.includes('<compacted-summary>')
}

/**
 * Group closed surface nodes into minimal indivisible tool-pairing-balanced units.
 */
function buildAtomicUnits(
  session: SessionLike,
  balance: SurfaceBalanceMap,
  measurement: TokenMeasurementLike,
  protectedTailTokens: number,
): AtomicBalancedUnit[] {
  const { nodes, firstCompactableIdx, cutBalanced, closedEndIdx } = balance
  const priceBySeq = new Map<number, { tokens: number; heuristicTokens: number }>()
  for (const n of measurement.nodes) {
    priceBySeq.set(n.seq, { tokens: n.tokens, heuristicTokens: n.heuristicTokens })
  }

  // Reserve a protected recent tail so the model never accidentally folds its active working steps,
  // while capping at 35% of current total tokens so medium sessions still expose foldable history.
  const effectiveProtectedTail = Math.min(
    protectedTailTokens,
    Math.floor(measurement.totalTokens * 0.35),
  )
  let tailAccum = 0
  let cutoffIdx = closedEndIdx
  for (let i = closedEndIdx - 1; i >= firstCompactableIdx; i -= 1) {
    const p = priceBySeq.get(nodes[i]!)?.tokens ?? 0
    tailAccum += p
    cutoffIdx = i
    if (tailAccum >= effectiveProtectedTail) break
  }
  // Ensure at least the most recent closed balanced unit stays protected when history is substantial
  if (cutoffIdx === closedEndIdx && closedEndIdx - firstCompactableIdx > 4) {
    cutoffIdx = closedEndIdx - 2
  }
  while (cutoffIdx > firstCompactableIdx && !cutBalanced[cutoffIdx]) {
    cutoffIdx -= 1
  }
  if (cutoffIdx <= firstCompactableIdx) return []

  const units: AtomicBalancedUnit[] = []
  let i = firstCompactableIdx
  while (i < cutoffIdx) {
    const startIdx = i
    let endIdx = i
    while (endIdx + 1 < cutoffIdx && !cutBalanced[endIdx + 1]) {
      endIdx += 1
    }
    if (!cutBalanced[endIdx + 1]) break

    let tokens = 0
    let heuristicTokens = 0
    const toolNames: string[] = []
    let toolResultCount = 0
    let isUserTurn = false
    let isExistingFold = false
    let sampleText = ''

    for (let k = startIdx; k <= endIdx; k += 1) {
      const seq = nodes[k]!
      const p = priceBySeq.get(seq)
      tokens += p?.tokens ?? 0
      heuristicTokens += p?.heuristicTokens ?? 0
      const ev = session.eventAt(seq)
      if (!ev) continue
      if (k === startIdx && isHumanUserMessage(ev)) isUserTurn = true
      if (isFoldCheckpointEvent(ev)) isExistingFold = true
      if (ev.type === 'tool/result') {
        toolResultCount += 1
        toolNames.push(resolveToolNameForResult(session, ev))
      }
      if (!sampleText && (ev.type === 'user/message' || ev.type === 'assistant/message' || ev.type === 'tool/result')) {
        const raw = extractEventText(session, ev).replace(/\s+/g, ' ').trim()
        if (raw && !raw.startsWith('<system-reminder>') && !raw.startsWith('<context-gauge>')) {
          sampleText = raw.slice(0, 260)
        }
      }
    }

    units.push({
      startIdx,
      endIdx,
      startSeq: nodes[startIdx]!,
      endSeq: nodes[endIdx]!,
      tokens,
      heuristicTokens,
      toolNames,
      toolResultCount,
      isUserTurn,
      isExistingFold,
      sampleText,
    })

    i = endIdx + 1
  }

  return units
}

function summarizeSpanLabel(units: readonly AtomicBalancedUnit[]): string {
  const toolCounts = new Map<string, number>()
  let combinedSample = ''
  let foldCount = 0
  for (const u of units) {
    if (u.isExistingFold) foldCount += 1
    for (const t of u.toolNames) {
      toolCounts.set(t, (toolCounts.get(t) ?? 0) + 1)
    }
    if (combinedSample.length < 600 && u.sampleText) {
      combinedSample += ' ' + u.sampleText
    }
  }

  const topTools = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([t, c]) => (c > 1 ? `${t}×${c}` : t))

  const anchors = extractHighSignalAnchors(combinedSample, 3)
  const parts: string[] = []
  if (foldCount > 0) parts.push('prior-fold')
  if (topTools.length > 0) parts.push(topTools.join(', '))
  if (anchors.length > 0) parts.push(anchors.join(', '))

  if (parts.length === 0) {
    const clean = combinedSample.replace(/\s+/g, ' ').trim().slice(0, 56)
    return clean || 'conversation span'
  }
  return parts.join(' · ').slice(0, 92)
}

/**
 * Build candidate foldable spans ordered by descending token weight (Top-K heaviest).
 * Every returned span is strictly balanced, excludes system head & protected recent tail,
 * and is safe to pass straight into `context_fold`.
 */
export function buildTopFoldableSpans(params: {
  session: SessionLike
  measurement: TokenMeasurementLike
  protectedTailTokens: number
  maxSpans?: number
  minSpanTokens?: number
}): FoldableSpan[] {
  const { session, measurement, protectedTailTokens, maxSpans = 5, minSpanTokens = 1_200 } = params
  const balance = analyzeSurfaceBalance(session)
  const units = buildAtomicUnits(session, balance, measurement, protectedTailTokens)
  if (units.length === 0) return []

  // Group adjacent atomic units into coherent semantic spans (breaking on human user turns
  // once accumulated size is meaningful, or at ~8 units / ~24K tokens so spans stay surgical).
  const grouped: AtomicBalancedUnit[][] = []
  let bucket: AtomicBalancedUnit[] = []
  let bucketTokens = 0

  const flush = () => {
    if (bucket.length > 0) {
      grouped.push(bucket)
      bucket = []
      bucketTokens = 0
    }
  }

  for (const unit of units) {
    const shouldBreakBefore =
      bucket.length > 0 &&
      (
        (unit.isUserTurn && bucketTokens >= 2_500) ||
        (unit.isExistingFold && bucketTokens >= 2_500) ||
        bucket.length >= 8 ||
        bucketTokens >= 28_000
      )
    if (shouldBreakBefore) flush()
    bucket.push(unit)
    bucketTokens += unit.tokens
  }
  flush()

  const candidates: Omit<FoldableSpan, 'spanId'>[] = []
  for (const grp of grouped) {
    const first = grp[0]!
    const last = grp[grp.length - 1]!
    const tokens = grp.reduce((s, u) => s + u.tokens, 0)
    const heuristicTokens = grp.reduce((s, u) => s + u.heuristicTokens, 0)
    const toolResultCount = grp.reduce((s, u) => s + u.toolResultCount, 0)
    const nodeCount = last.endIdx - first.startIdx + 1
    if (tokens < minSpanTokens && grouped.length > 1) continue
    candidates.push({
      startSeq: first.startSeq,
      endSeq: last.endSeq,
      startIdx: first.startIdx,
      endIdx: last.endIdx,
      nodeCount,
      tokens,
      heuristicTokens,
      toolResultCount,
      label: summarizeSpanLabel(grp),
    })
  }

  // Sort by descending token weight, assign stable S1..Sk IDs
  candidates.sort((a, b) => b.tokens - a.tokens)
  return candidates.slice(0, maxSpans).map((c, idx) => ({
    spanId: `S${idx + 1}`,
    ...c,
  }))
}
