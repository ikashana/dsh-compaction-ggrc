/**
 * Core type contracts for GGRC (Gauge-Guided Reversible Compaction).
 *
 * Zero external runtime dependencies so the plugin bundles cleanly into a
 * single zero-fork DSH host adapter (`lib/index.js`).
 */

export interface ModelRoute {
  provider: string
  model: string
  contextWindow: number
  maxTokens?: number
}

export interface ExecutionMeterConfig {
  /** Master switch for sparse prefix-cache-safe execution meter (step/elapsed/cache/anti-loop). */
  enabled: boolean
  /** Minimum tool steps in the current turn before routine meter lines begin (short tasks stay 100% silent). */
  minStepsToEmit: number
  /** Emit cadence (in tool steps) after `minStepsToEmit` is reached. */
  emitEverySteps: number
  /** Elapsed-second milestones that trigger a sparse meter line (e.g., [45, 120, 300]). */
  elapsedThresholdsSec: number[]
  /** Repeated identical/near-identical tool call count within a turn that triggers a convergence nudge. */
  repeatLoopThreshold: number
  /** Consecutive failing tool calls within a turn that triggers a convergence nudge. */
  consecutiveFailureThreshold: number
}

export interface GgrcConfig {
  /** Master switch for automatic GGRC management (model tools stay available if enableModelTools=true). */
  auto: boolean
  /** 'ggrc' enables full Gauge-Guided Reversible Compaction; 'legacy' disables GGRC hooks. */
  mode: 'ggrc' | 'legacy'
  /** Soft working-set budget ceiling (tokens). Models with smaller physical windows auto-clamp below this. */
  workingBudgetTokens: number
  /** Below this ratio of effectiveBudget: GREEN zone (zero gauge, zero mutations, 100% KV cache). */
  greenCeilingRatio: number
  /** Between greenCeilingRatio and yellowCeilingRatio: YELLOW zone (sparse milestone gauge). */
  yellowCeilingRatio: number
  /** Between yellowCeilingRatio and redTriggerRatio: ORANGE zone (active fold recommendation + Top-5 spans). */
  redTriggerRatio: number
  /** Post-compaction target ratio (sawtooth hysteresis target back into GREEN zone). */
  targetPostCompactRatio: number
  /** Minimum steps after a fold before emitting a YELLOW gauge again (anti-anxiety cooldown). */
  cooldownSteps: number
  /** Quantized percentage step for sparse gauge emission (e.g., 10 => emit at 60%, 70%, 80%, 85%). */
  bucketStepPct: number
  /** Minimum Unicode code points for a stale tool/result to qualify for zero-LLM receipt offload. */
  receiptThresholdChars: number
  /** Number of most recent balanced steps kept verbatim during receipt offload. */
  receiptKeepRecentSteps: number
  /** Retained head preview chars inside a tool receipt. */
  receiptHeadChars: number
  /** Retained tail preview chars inside a tool receipt. */
  receiptTailChars: number
  /** Target verbatim tail budget retained during automatic summarization (auto-clamped for small windows). */
  retainTokens: number
  /** Optional explicit primary summarizer provider (empty = smart auto). */
  summarizationProvider: string
  /** Optional explicit primary summarizer model (empty = smart auto). */
  summarizationModel: string
  /** Large-window fast fallback summarizer provider when local/small model is near limit or times out. */
  fallbackSummarizerProvider: string
  /** Large-window fast fallback summarizer model. */
  fallbackSummarizerModel: string
  /** Hard per-call timeout (ms) for auxiliary summarizer so local GPUs never stall for 10 minutes. */
  summarizerTimeoutMs: number
  /** Maximum consecutive overflow recovery retries per turn before failing cleanly. */
  maxOverflowRetries: number
  /** Expose `context_fold` and `context_recall` tools to the model. */
  enableModelTools: boolean
  /** Known routed models and their context capacities. */
  modelRoutes: ModelRoute[]
  /** Sparse prefix-cache-safe execution meter configuration (v1.1). */
  executionMeter: ExecutionMeterConfig
}

export type PressureZone = 'green' | 'yellow' | 'orange' | 'red'

export interface BudgetSnapshot {
  readonly provider: string
  readonly model: string
  readonly contextWindow: number
  readonly reservedOutput: number
  readonly safetyMargin: number
  readonly physicalSafeWindow: number
  readonly effectiveBudget: number
  readonly currentTokens: number
  readonly ratio: number
  readonly physicalRatio: number
  readonly zone: PressureZone
  readonly bucketPct: number
  readonly greenTokens: number
  readonly yellowTokens: number
  readonly redTokens: number
  readonly targetTokens: number
  readonly retainTokens: number
}

export interface FoldableSpan {
  readonly spanId: string
  readonly startSeq: number
  readonly endSeq: number
  readonly startIdx: number
  readonly endIdx: number
  readonly nodeCount: number
  readonly tokens: number
  readonly heuristicTokens: number
  readonly toolResultCount: number
  readonly label: string
}

export interface ReceiptEntry {
  readonly originalSeq: number
  readonly replacementSeq: number
  readonly callId: string
  readonly toolName: string
  readonly charsBefore: number
  readonly charsAfter: number
  readonly tokensBefore: number
  readonly tokensAfter: number
}

export interface ReceiptOffloadResult {
  readonly pruned: readonly ReceiptEntry[]
  readonly charsSaved: number
  readonly tokensSaved: number
}

export interface FoldRangeInput {
  readonly spanId?: string
  readonly startSeq?: number
  readonly endSeq?: number
  readonly summary: string
  readonly label?: string
}

export interface FoldLandedEntry {
  readonly foldId: string
  readonly compactionId: string
  readonly startSeq: number
  readonly endSeq: number
  readonly shadowedCount: number
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly tokensSaved: number
  readonly summarySeq: number
}

export interface RecallMatch {
  readonly seq: number
  readonly eventType: string
  readonly role: string
  readonly toolName?: string
  readonly totalChars: number
  readonly offset: number
  readonly snippet: string
  readonly hasMore: boolean
  readonly nextOffset?: number
  readonly matchCount?: number
}

export interface SessionGgrcState {
  stepCounter: number
  lastFoldStep: number
  lastGaugeBucket: number
  lastGaugeGeneration: number
  lastGaugeZone: PressureZone
  foldCount: number
  receiptCount: number
  recallCount: number
  overflowRetries: number
  summarizerFallbackCount: number
  extractiveFallbackCount: number
  totalTokensReclaimed: number
  /** Last advertised span directory (`S1` -> { startSeq, endSeq }) for stable model reference. */
  lastSpans: Map<string, FoldableSpan>
  /** Track recent main-model summarizer failures so we switch straight to fallback instead of re-hanging. */
  mainSummarizerFailedAt?: number
  /** Per-turn execution meter telemetry (v1.1). */
  turnStartedAtMs: number
  turnToolSteps: number
  lastMeterStep: number
  lastElapsedThresholdIdx: number
  recentToolSignatures: string[]
  consecutiveFailures: number
  lastLoopAlertStep: number
  sessionInputTokens: number
  sessionCachedTokens: number
}

export interface ContentBlockLike {
  type: string
  text?: string
  id?: string
  name?: string
  arguments?: unknown
  [key: string]: unknown
}

export interface SessionEventLike {
  seq: number
  time: number
  type: string
  data: any
  surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number }
  sourceEventSeqs?: readonly number[]
}

export interface TokenMeasurementNodeLike {
  seq: number
  tokens: number
  heuristicTokens: number
}

export interface TokenMeasurementLike {
  totalTokens: number
  nodes: readonly TokenMeasurementNodeLike[]
}

export interface SessionLike {
  readonly id: string
  readonly seq: number
  readonly header?: any
  readonly surface: {
    readonly nodes: readonly number[]
    readonly replaceGeneration: number
    readonly contentGeneration: number
  }
  eventAt(seq: number): SessionEventLike | undefined
  deriveEventMessage(event: SessionEventLike): any
  deriveMessages(): readonly any[]
  requestHeader(): any
  requestContext(): any
  toolHistory(): any
  append(type: string, data: any, opts?: any): SessionEventLike
}

export interface TokenMeterLike {
  measure(session: SessionLike, header?: any): TokenMeasurementLike
  estimateMessage(message: any): number
  contextPressure?(session: SessionLike): {
    pressureTokens?: number
    projectedTokens?: number
    contextWindow?: number
  }
}
