/**
 * Zero-LLM Reversible Tool Result Receipt Offload (Phase 1 / R1).
 *
 * Replaces stale oversized `tool/result` surface payloads with compact,
 * high-signal semantic receipts (head preview + anchors + tail preview + exact
 * `context_recall(ref="seq:<N>")` pointer).
 *
 * Strictly honors DSH's Shadow-Price Protocol:
 * - Emits `compaction/prune` immediately before each `tool/result` `surfaceOp: replace`
 *   with exact `tokenMeter.estimateMessage(original)` so O(1) projections stay exact.
 * - Preserves non-text blocks (images, etc.) verbatim in relative order.
 * - Never splits UTF-16 surrogate pairs.
 * - Originals remain 100% intact in the append-only session log for instant `context_recall`.
 */

import type {
  ContentBlockLike,
  GgrcConfig,
  ReceiptEntry,
  ReceiptOffloadResult,
  SessionEventLike,
  SessionLike,
  TokenMeterLike,
} from './types'
import {
  analyzeSurfaceBalance,
  codePointLength,
  estimateMessageSafe,
  extractBlocksText,
  extractHighSignalAnchors,
  freezeClonedMessage,
  GGRC_RECEIPT_MARKER,
  resolveToolNameForResult,
  sliceCodePoints,
} from './surface-utils'

export function isAlreadyReceipt(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false
  for (const b of blocks) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') {
      if (b.text.includes(GGRC_RECEIPT_MARKER)) return true
    }
  }
  return false
}

export function measureTextCodePoints(blocks: unknown): number {
  if (!Array.isArray(blocks)) return 0
  let total = 0
  for (const b of blocks) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') {
      total += codePointLength(b.text)
    }
  }
  return total
}

/**
 * Construct a compact semantic receipt replacing text blocks while retaining
 * any non-text blocks (e.g., images) in their original order.
 */
export function buildReceiptContent(params: {
  blocks: readonly ContentBlockLike[]
  seq: number
  toolName: string
  origTokens: number
  headChars: number
  tailChars: number
  thresholdChars: number
}): { content: ContentBlockLike[]; charsBefore: number; charsAfter: number } | null {
  const { blocks, seq, toolName, origTokens, headChars, tailChars, thresholdChars } = params
  if (isAlreadyReceipt(blocks)) return null

  const charsBefore = measureTextCodePoints(blocks)
  if (charsBefore <= thresholdChars) return null

  const fullText = extractBlocksText(blocks)
  const anchors = extractHighSignalAnchors(fullText, 5)
  const head = sliceCodePoints(fullText, 0, headChars).trimEnd()
  const tail = tailChars > 0 ? sliceCodePoints(fullText, Math.max(headChars, charsBefore - tailChars)).trimStart() : ''
  const omitted = Math.max(0, charsBefore - codePointLength(head) - codePointLength(tail))

  const anchorSuffix = anchors.length > 0 ? ` | anchors: ${anchors.join(', ')}` : ''
  const receiptText = [
    `${GGRC_RECEIPT_MARKER}ref=seq:${seq} tool=${toolName} orig_chars=${charsBefore} orig_tok≈${origTokens}]`,
    head ? head : '',
    `... [omitted ${omitted} chars${anchorSuffix}] ...`,
    tail ? tail : '',
    `[Archived verbatim in session log. Call context_recall(ref="seq:${seq}", query="...") to inspect details.]`,
  ]
    .filter(Boolean)
    .join('\n')

  const charsAfter = codePointLength(receiptText)
  // Must genuinely shrink by at least 25% so we never waste a surface replacement
  if (charsAfter >= Math.floor(charsBefore * 0.75)) return null

  // Preserve non-text blocks in their relative order; collapse text blocks into the single receipt block.
  const out: ContentBlockLike[] = []
  let inserted = false
  for (const b of blocks) {
    if (b.type === 'text') {
      if (!inserted) {
        out.push({ type: 'text', text: receiptText })
        inserted = true
      }
    } else {
      out.push(b)
    }
  }
  if (!inserted) out.unshift({ type: 'text', text: receiptText })

  return { content: out, charsBefore, charsAfter }
}

/**
 * Batch-offload stale oversized `tool/result` nodes into semantic receipts.
 *
 * Designed to run ONLY at epoch boundaries (Red zone, overflow recovery, or explicit
 * `/compact` / batch fold) — NEVER on every turn — so Prefix KV Cache stays 100% intact
 * during normal execution!
 */
export function offloadStaleToolReceipts(params: {
  session: SessionLike
  meter: TokenMeterLike
  config: Pick<
    GgrcConfig,
    'receiptThresholdChars' | 'receiptKeepRecentSteps' | 'receiptHeadChars' | 'receiptTailChars'
  >
  /** Override keepRecentSteps (e.g., 1 during emergency overflow recovery). */
  keepRecentStepsOverride?: number
  /** Override thresholdChars (e.g., 1400 during emergency overflow recovery). */
  thresholdCharsOverride?: number
  /** Optional target token savings; stops once reached (omit to offload all stale qualifying results). */
  stopAfterTokensSaved?: number
}): ReceiptOffloadResult {
  const { session, meter, config } = params
  const keepRecentSteps = params.keepRecentStepsOverride ?? config.receiptKeepRecentSteps
  const thresholdChars = params.thresholdCharsOverride ?? config.receiptThresholdChars

  const balance = analyzeSurfaceBalance(session)
  const { nodes, firstCompactableIdx, closedEndIdx } = balance
  if (closedEndIdx <= firstCompactableIdx) {
    return { pruned: [], charsSaved: 0, tokensSaved: 0 }
  }

  // Count backward `keepRecentSteps` assistant/message boundaries to protect active working set.
  let protectedStartIdx = closedEndIdx
  let assistantStepsSeen = 0
  for (let i = closedEndIdx - 1; i >= firstCompactableIdx; i -= 1) {
    const ev = session.eventAt(nodes[i]!)
    if (ev?.type === 'assistant/message') {
      assistantStepsSeen += 1
      if (assistantStepsSeen >= keepRecentSteps) {
        protectedStartIdx = i
        break
      }
    }
  }
  if (assistantStepsSeen < keepRecentSteps) {
    // Entire session is younger than keepRecentSteps; only prune if emergency override is 0
    if (keepRecentSteps > 0) return { pruned: [], charsSaved: 0, tokensSaved: 0 }
    protectedStartIdx = closedEndIdx
  }

  // Collect qualifying candidates oldest-first so the earliest prefix shrinks cleanly.
  const candidates: { seq: number; event: SessionEventLike }[] = []
  for (let i = firstCompactableIdx; i < protectedStartIdx; i += 1) {
    const seq = nodes[i]!
    const ev = session.eventAt(seq)
    if (ev?.type === 'tool/result') {
      candidates.push({ seq, event: ev })
    }
  }

  const pruned: ReceiptEntry[] = []
  let charsSaved = 0
  let tokensSaved = 0

  for (const { seq, event } of candidates) {
    const original = session.deriveEventMessage(event)
    if (!original || !Array.isArray(original.content)) continue

    const tokensBefore = estimateMessageSafe(meter, original)
    const toolName = resolveToolNameForResult(session, event)
    const built = buildReceiptContent({
      blocks: original.content,
      seq,
      toolName,
      origTokens: tokensBefore,
      headChars: config.receiptHeadChars,
      tailChars: config.receiptTailChars,
      thresholdChars,
    })
    if (!built) continue

    const replacementMsg = freezeClonedMessage({
      ...original,
      content: built.content,
    })
    const tokensAfter = estimateMessageSafe(meter, replacementMsg)
    if (tokensAfter >= tokensBefore) continue

    // DSH Shadow-Price Protocol: synchronous adjacent `compaction/prune` -> `tool/result` replace.
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: tokensBefore,
    })
    const landed = session.append(
      'tool/result',
      {
        ...event.data,
        message: replacementMsg,
      },
      {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      },
    )

    const callId = String(original.toolCallId ?? original.source?.callId ?? '')
    pruned.push({
      originalSeq: seq,
      replacementSeq: landed.seq,
      callId,
      toolName,
      charsBefore: built.charsBefore,
      charsAfter: built.charsAfter,
      tokensBefore,
      tokensAfter,
    })
    charsSaved += built.charsBefore - built.charsAfter
    tokensSaved += tokensBefore - tokensAfter

    if (params.stopAfterTokensSaved !== undefined && tokensSaved >= params.stopAfterTokensSaved) {
      break
    }
  }

  return { pruned, charsSaved, tokensSaved }
}
