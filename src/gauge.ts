/**
 * Four-Zone Anti-Anxiety Tail Gauge Renderer (`<context-gauge>`).
 *
 * Designed specifically around two empirical findings from 2026 agent compaction research:
 *  1. Anti-Context-Anxiety (NVIDIA NOOA, arXiv:2611.34147 & arXiv:2607.21616):
 *     - In GREEN zone (< greenCeilingRatio, default 55%), emits NOTHING! The model never
 *       panics and self-compacts prematurely at 16–40%.
 *     - After a fold, enters a cooldown (`cooldownSteps`) in YELLOW zone so the model
 *       never loops on micro-compactions.
 *  2. 100% Prefix KV Cache Preservation (TokenPilot, arXiv:2606.17016):
 *     - NEVER modifies system prompt or earlier messages.
 *     - Emits ONLY at quantized bucket crossings (`bucketStepPct`, e.g., 60%, 70%, 80%, 85%)
 *       as an append-only tail notice (`additionalContexts` on `tools/post-execute` or
 *       tail `user/message` on `agent/pre-step`).
 *     - Once appended, it is never edited until folded -> 100% KV cache hit on subsequent turns!
 */

import type {
  BudgetSnapshot,
  FoldableSpan,
  GgrcConfig,
  SessionGgrcState,
} from './types'

function formatK(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 100_000 ? 0 : 1)}K`
  return `${tokens}`
}

function renderProgressBar(ratio: number, width = 10): string {
  const clamped = Math.min(1, Math.max(0, ratio))
  const filled = Math.round(clamped * width)
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled))
}

export interface GaugeDecision {
  readonly shouldEmit: boolean
  readonly text?: string
  readonly summaryLabel?: string
  readonly bucketPct: number
}

/**
 * Decide whether to emit a sparse tail `<context-gauge>` on this step and render it.
 */
export function evaluateTailGauge(params: {
  snapshot: BudgetSnapshot
  config: GgrcConfig
  state: SessionGgrcState
  surfaceReplaceGeneration: number
  topSpans: readonly FoldableSpan[]
}): GaugeDecision {
  const { snapshot, config, state, surfaceReplaceGeneration, topSpans } = params

  if (!config.enableModelTools || !config.auto || config.mode !== 'ggrc') {
    return { shouldEmit: false, bucketPct: 0 }
  }

  // GREEN zone: zero injection, zero cognitive tax, 100% KV cache purity
  if (snapshot.zone === 'green') {
    return { shouldEmit: false, bucketPct: 0 }
  }

  // Anti-anxiety cooldown in YELLOW zone after a recent fold
  if (
    snapshot.zone === 'yellow' &&
    state.lastFoldStep > 0 &&
    state.stepCounter - state.lastFoldStep < config.cooldownSteps
  ) {
    return { shouldEmit: false, bucketPct: snapshot.bucketPct }
  }

  // Sparse bucket gating: emit only when entering a higher bucket or after a surface reset
  const generationChanged = state.lastGaugeGeneration !== surfaceReplaceGeneration
  const zoneEscalated =
    (state.lastGaugeZone === 'green' && snapshot.zone !== 'green') ||
    (state.lastGaugeZone === 'yellow' && (snapshot.zone === 'orange' || snapshot.zone === 'red')) ||
    (state.lastGaugeZone === 'orange' && snapshot.zone === 'red')

  if (!generationChanged && !zoneEscalated && snapshot.bucketPct <= state.lastGaugeBucket) {
    return { shouldEmit: false, bucketPct: snapshot.bucketPct }
  }

  // Need at least one foldable span to give actionable guidance (unless red zone)
  if (topSpans.length === 0 && snapshot.zone !== 'red') {
    return { shouldEmit: false, bucketPct: snapshot.bucketPct }
  }

  const displayRatio = Math.max(snapshot.ratio, snapshot.physicalRatio)
  const pct = Math.min(100, Math.round(displayRatio * 100))
  const bar = renderProgressBar(displayRatio, 10)
  const zoneTag = snapshot.zone.toUpperCase()

  const lines: string[] = [
    '<context-gauge>',
    `[Ctx ${bar} ${pct}% (${formatK(snapshot.currentTokens)}/${formatK(snapshot.effectiveBudget)} tok, window ${formatK(snapshot.contextWindow)}) | Zone: ${zoneTag}]`,
  ]

  if (snapshot.zone === 'yellow') {
    lines.push(
      'Guidance: Do NOT interrupt your current sub-step. At the next natural milestone, batch-fold obsolete exploration spans in ONE `context_fold` call (originals stay archived for `context_recall`).',
    )
  } else if (snapshot.zone === 'orange') {
    lines.push(
      `Action recommended: Approaching budget ceiling (${formatK(snapshot.redTokens)}). Call \`context_fold\` in ONE batch now to fold stale spans below and reclaim context back toward ~${formatK(snapshot.targetTokens)} (originals remain recoverable via \`context_recall\`).`,
    )
  } else {
    lines.push(
      `Urgent: Context at limit. Fold stale spans immediately via \`context_fold\` or automatic safeguard will offload/summarize oldest history.`,
    )
  }

  if (topSpans.length > 0) {
    lines.push('Top foldable spans (guaranteed balanced, safe to fold):')
    for (const sp of topSpans) {
      lines.push(`- ${sp.spanId}: seq=${sp.startSeq}..${sp.endSeq} (~${formatK(sp.tokens)} tok, ${sp.nodeCount} nodes) — ${sp.label}`)
    }
  }
  lines.push('</context-gauge>')

  return {
    shouldEmit: true,
    text: lines.join('\n'),
    summaryLabel: `Ctx ${pct}% (${zoneTag})`,
    bucketPct: snapshot.bucketPct,
  }
}
