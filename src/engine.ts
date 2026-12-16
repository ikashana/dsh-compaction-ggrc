/**
 * GGRC Engine Orchestrator (`GgrcEngine`).
 *
 * Coordinates all four layers of Gauge-Guided Reversible Compaction:
 *  - Layer 0: Route-aware safe budget calculation (protects 8K..2M windows equally)
 *  - Layer 1: Sparse, bucketed, anti-anxiety tail `<context-gauge>` (100% prefix KV cache safe!)
 *  - Layer 2: Model-controlled `context_fold` & `context_recall` (zero extra LLM calls, 100% reversible!)
 *  - Layer 3: Anti-deadlock Red-zone / Overflow / Model-switch / Manual `/compact` safeguard:
 *      R1 Zero-LLM Tool Receipt Offload -> R2 Bounded/Chunked/Large-Window Summarizer -> R3 Deterministic Extractive Fold
 */

import type {
  BudgetSnapshot,
  GgrcConfig,
  SessionGgrcState,
  SessionLike,
  TokenMeterLike,
} from './types'
import { computeBudgetSnapshot, findRouteMeta } from './config'
import { commitSyncFold } from './fold'
import { evaluateExecutionMeter, evaluateTailGauge } from './gauge'
import { offloadStaleToolReceipts } from './receipt'
import { buildTopFoldableSpans } from './spans'
import { selectOldestCompactableRange, summarizeSpanSafely } from './summarizer'
import {
  createFrozenUserMessage,
  inspectCompactionLock,
  isContextOverflowError,
} from './surface-utils'

export interface GgrcHostDeps {
  llm: any
  tokenMeter: TokenMeterLike
  sessions?: any
  logger?: any
  getConfig: () => GgrcConfig
}

export interface CompactionOutcome {
  readonly compacted: boolean
  readonly receiptsOffloaded: number
  readonly foldedNodes: number
  readonly tokensBefore: number
  readonly tokensAfter: number
  readonly tokensSaved: number
  readonly usedFallbackSummarizer: boolean
  readonly usedExtractiveFallback: boolean
  readonly summarySeq?: number
  readonly compactionId?: string
  readonly shadowedRange?: { start: number; end: number }
  readonly shadowedSeqs?: number[]
  readonly summaryText?: string
}

export class GgrcEngine {
  private readonly sessionStates = new WeakMap<object, SessionGgrcState>()
  /** Track sessions currently undergoing GGRC safeguard to prevent re-entrant loops. */
  private readonly inFlightSessions = new WeakSet<object>()

  constructor(private readonly deps: GgrcHostDeps) {}

  getState(session: SessionLike): SessionGgrcState {
    let st = this.sessionStates.get(session)
    if (!st) {
      st = {
        stepCounter: 0,
        lastFoldStep: 0,
        lastGaugeBucket: 0,
        lastGaugeGeneration: session.surface.replaceGeneration,
        lastGaugeZone: 'green',
        foldCount: 0,
        receiptCount: 0,
        recallCount: 0,
        overflowRetries: 0,
        summarizerFallbackCount: 0,
        extractiveFallbackCount: 0,
        totalTokensReclaimed: 0,
        lastSpans: new Map(),
        turnStartedAtMs: 0,
        turnToolSteps: 0,
        lastMeterStep: 0,
        lastElapsedThresholdIdx: 0,
        recentToolSignatures: [],
        consecutiveFailures: 0,
        lastLoopAlertStep: 0,
        sessionInputTokens: 0,
        sessionCachedTokens: 0,
      }
      this.sessionStates.set(session, st)
    }
    return st
  }

  /**
   * Reset per-turn execution meter counters when a new user turn begins or agent finishes idle.
   */
  resetTurnMeter(session: SessionLike, nowMs = Date.now()): void {
    const st = this.getState(session)
    st.turnStartedAtMs = nowMs
    st.turnToolSteps = 0
    st.lastMeterStep = 0
    st.lastElapsedThresholdIdx = 0
    st.recentToolSignatures = []
    st.consecutiveFailures = 0
    st.lastLoopAlertStep = 0
  }

  /**
   * Record provider-reported input / cached token usage from completed assistant messages.
   */
  recordUsageTelemetry(session: SessionLike, usage: any): void {
    if (!usage || typeof usage !== 'object') return
    const st = this.getState(session)
    const input =
      typeof usage.inputTokens === 'number' ? usage.inputTokens
        : typeof usage.promptTokens === 'number' ? usage.promptTokens
        : typeof usage.input === 'number' ? usage.input
        : 0
    const cached =
      typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens
        : typeof usage.cachedInputTokens === 'number' ? usage.cachedInputTokens
        : typeof usage.cacheRead === 'number' ? usage.cacheRead
        : 0
    if (input > 0 && Number.isFinite(input)) {
      st.sessionInputTokens += Math.round(input)
      if (cached > 0 && Number.isFinite(cached)) {
        st.sessionCachedTokens += Math.min(Math.round(input), Math.round(cached))
      }
    }
  }

  /**
   * Resolve authoritative route capacity and live token occupancy for a session
   * (optionally targeting an upcoming switched route `overrideRoute`).
   */
  async resolveBudget(
    session: SessionLike,
    overrideRoute?: { provider: string; model: string },
    signal?: AbortSignal,
  ): Promise<BudgetSnapshot> {
    const config = this.deps.getConfig()
    const header = session.requestHeader()
    const reqCtx = session.requestContext()

    const provider = overrideRoute?.provider || header?.config?.provider || reqCtx?.provider || 'unknown'
    const model = overrideRoute?.model || header?.config?.model || reqCtx?.model || 'unknown'

    // Resolve contextWindow + defaultMaxTokens from adapter first, then config.modelRoutes, then reqCtx.
    let contextWindow: number | undefined
    let declaredMaxOutput: number | undefined = header?.config?.maxTokens

    if (provider !== 'unknown' && model !== 'unknown' && typeof this.deps.llm?.resolveModelInfo === 'function') {
      try {
        const info = await this.deps.llm.resolveModelInfo(provider, model, signal)
        if (typeof info?.context?.contextWindow === 'number' && info.context.contextWindow > 0) {
          contextWindow = info.context.contextWindow
        }
        if (declaredMaxOutput === undefined && typeof info?.defaultMaxTokens === 'number' && info.defaultMaxTokens > 0) {
          declaredMaxOutput = info.defaultMaxTokens
        }
      } catch {
        // Fallback to route catalog
      }
    }

    const routeMeta = findRouteMeta(config, provider, model)
    if (contextWindow === undefined && routeMeta?.contextWindow) {
      contextWindow = routeMeta.contextWindow
    }
    if (contextWindow === undefined && typeof reqCtx?.contextWindow === 'number' && reqCtx.contextWindow > 0) {
      contextWindow = reqCtx.contextWindow
    }
    if (declaredMaxOutput === undefined && routeMeta?.maxTokens) {
      declaredMaxOutput = routeMeta.maxTokens
    }

    // Measure live tokens using DSH's singleton tokenMeter; also take max with provider-calibrated projectedTokens
    // so CJK/JSON underestimation never tricks us into overshooting a local model's physical window!
    const measureHeader = overrideRoute && header
      ? { ...header, config: { ...header.config, provider: overrideRoute.provider, model: overrideRoute.model } }
      : header
    const measured = this.deps.tokenMeter.measure(session, measureHeader)
    let currentTokens = measured.totalTokens
    if (!overrideRoute && typeof this.deps.tokenMeter.contextPressure === 'function') {
      try {
        const cp = this.deps.tokenMeter.contextPressure(session)
        if (typeof cp?.projectedTokens === 'number' && Number.isFinite(cp.projectedTokens)) {
          currentTokens = Math.max(currentTokens, cp.projectedTokens)
        }
      } catch {
        // Ignore
      }
    }

    return computeBudgetSnapshot({
      config,
      provider,
      model,
      contextWindow: contextWindow ?? 128_000,
      declaredMaxOutput,
      currentTokens,
    })
  }

  private buildToolSignature(toolName: string, args?: unknown): string {
    if (!args || typeof args !== 'object') return toolName
    const rec = args as Record<string, unknown>
    const keyPart =
      typeof rec.command === 'string' ? rec.command.trim().slice(0, 80)
        : typeof rec.file_path === 'string' ? `${rec.file_path}:${rec.offset ?? 0}`
        : typeof rec.pattern === 'string' ? `${rec.pattern}@${rec.path ?? ''}`.slice(0, 80)
        : typeof rec.url === 'string' ? rec.url.slice(0, 80)
        : typeof rec.query === 'string' ? rec.query.slice(0, 80)
        : ''
    return keyPart ? `${toolName}:${keyPart}` : toolName
  }

  /**
   * Sparse, prefix-cache-safe tail gauge + execution meter evaluation after a tool completes (`tools/post-execute`).
   * Emits NOTHING for short GREEN tasks (< minStepsToEmit) or during cooldown or between bucket crossings!
   */
  async evaluatePostToolGauge(
    session: SessionLike,
    toolName: string,
    meta?: { args?: unknown; isError?: boolean; nowMs?: number },
  ): Promise<Record<string, unknown> | undefined> {
    const config = this.deps.getConfig()
    if (!config.auto || config.mode !== 'ggrc') return undefined

    const state = this.getState(session)
    const nowMs = meta?.nowMs ?? Date.now()
    if (state.turnStartedAtMs === 0) state.turnStartedAtMs = nowMs
    state.stepCounter += 1
    state.turnToolSteps += 1

    const sig = this.buildToolSignature(toolName, meta?.args)
    state.recentToolSignatures.push(sig)
    if (state.recentToolSignatures.length > 8) {
      state.recentToolSignatures.shift()
    }
    if (meta?.isError) state.consecutiveFailures += 1
    else state.consecutiveFailures = 0

    // Never emit a gauge immediately after the model already called context_fold or context_recall
    if (toolName === 'context_fold' || toolName === 'context_recall') return undefined

    const snapshot = await this.resolveBudget(session)
    if (snapshot.zone === 'green') {
      state.lastGaugeZone = 'green'
      state.lastGaugeBucket = 0

      // Evaluate sparse Execution Meter in GREEN zone (0 tokens for short tasks!)
      const meterDecision = evaluateExecutionMeter({ snapshot, config, state, nowMs })
      if (!meterDecision.shouldEmit || !meterDecision.text) return undefined

      state.lastMeterStep = state.turnToolSteps
      state.lastElapsedThresholdIdx = meterDecision.nextElapsedThresholdIdx
      if (meterDecision.reason === 'repeat-loop' || meterDecision.reason === 'consecutive-failures') {
        state.lastLoopAlertStep = state.turnToolSteps
      }
      return createFrozenUserMessage({
        text: meterDecision.text,
        source: {
          kind: 'ggrc-execution-meter',
          form: 'notice',
          summary: meterDecision.summaryLabel ?? 'Execution meter',
        },
      })
    }

    const measurement = this.deps.tokenMeter.measure(session)
    const topSpans = buildTopFoldableSpans({
      session,
      measurement,
      protectedTailTokens: Math.min(snapshot.retainTokens, Math.floor(snapshot.effectiveBudget * 0.2)),
      maxSpans: 5,
      minSpanTokens: Math.max(600, Math.floor(snapshot.effectiveBudget * 0.025)),
    })

    const decision = evaluateTailGauge({
      snapshot,
      config,
      state,
      surfaceReplaceGeneration: session.surface.replaceGeneration,
      topSpans,
    })
    if (decision.shouldEmit && decision.text) {
      state.lastSpans.clear()
      for (const sp of topSpans) state.lastSpans.set(sp.spanId, sp)
      state.lastGaugeBucket = decision.bucketPct
      state.lastGaugeGeneration = session.surface.replaceGeneration
      state.lastGaugeZone = snapshot.zone
      state.lastMeterStep = state.turnToolSteps

      return createFrozenUserMessage({
        text: decision.text,
        source: {
          kind: 'ggrc-context-gauge',
          form: 'notice',
          summary: decision.summaryLabel ?? 'Context gauge',
        },
      })
    }

    // In YELLOW/ORANGE between gauge buckets, still allow anti-loop / sparse execution meter
    const meterDecision = evaluateExecutionMeter({ snapshot, config, state, nowMs })
    if (!meterDecision.shouldEmit || !meterDecision.text) return undefined

    state.lastMeterStep = state.turnToolSteps
    state.lastElapsedThresholdIdx = meterDecision.nextElapsedThresholdIdx
    if (meterDecision.reason === 'repeat-loop' || meterDecision.reason === 'consecutive-failures') {
      state.lastLoopAlertStep = state.turnToolSteps
    }
    return createFrozenUserMessage({
      text: meterDecision.text,
      source: {
        kind: 'ggrc-execution-meter',
        form: 'notice',
        summary: meterDecision.summaryLabel ?? 'Execution meter',
      },
    })
  }

  /**
   * Three-phase Anti-Deadlock Compaction Safeguard (R1 -> R2 -> R3).
   *
   * Used for:
   *  - Red zone in `agent/pre-step`
   *  - Emergency recovery in `agent/request-error` (provider confirmed overflow)
   *  - Model switch to a smaller window
   *  - Human `/compact` (`force=true`)
   */
  async runSafeguardCompaction(params: {
    session: SessionLike
    trigger: 'red-pressure' | 'overflow' | 'model-switch' | 'manual'
    overrideRoute?: { provider: string; model: string }
    ownerTurn?: number | null
    sourceCommandId?: string
    signal?: AbortSignal
  }): Promise<CompactionOutcome> {
    const { session, trigger, overrideRoute, ownerTurn, sourceCommandId, signal } = params
    const config = this.deps.getConfig()
    const state = this.getState(session)
    const meter = this.deps.tokenMeter

    const noop = (tokens: number): CompactionOutcome => ({
      compacted: false,
      receiptsOffloaded: 0,
      foldedNodes: 0,
      tokensBefore: tokens,
      tokensAfter: tokens,
      tokensSaved: 0,
      usedFallbackSummarizer: false,
      usedExtractiveFallback: false,
    })

    if (this.inFlightSessions.has(session)) {
      const snap = await this.resolveBudget(session, overrideRoute, signal)
      return noop(snap.currentTokens)
    }

    const lock = inspectCompactionLock(session)
    if (lock.hasActiveLock) {
      const snap = await this.resolveBudget(session, overrideRoute, signal)
      return noop(snap.currentTokens)
    }

    this.inFlightSessions.add(session)
    try {
      const snapBefore = await this.resolveBudget(session, overrideRoute, signal)
      const tokensBefore = snapBefore.currentTokens

      // Gate: only run when needed unless manual/overflow
      if (trigger === 'red-pressure' && snapBefore.zone !== 'red') {
        return noop(tokensBefore)
      }
      if (trigger === 'model-switch' && snapBefore.currentTokens < snapBefore.redTokens) {
        return noop(tokensBefore)
      }

      const isEmergency = trigger === 'overflow'
      const isManual = trigger === 'manual'

      // ---- Phase R1: Zero-LLM Tool Result Receipt Offload (< 2ms, 0 LLM cost!) ----
      const receiptRes = offloadStaleToolReceipts({
        session,
        meter,
        config,
        keepRecentStepsOverride: isEmergency ? 1 : isManual ? 2 : config.receiptKeepRecentSteps,
        thresholdCharsOverride: isEmergency ? 1200 : isManual ? 2000 : config.receiptThresholdChars,
      })

      let receiptsOffloaded = receiptRes.pruned.length
      if (receiptsOffloaded > 0) {
        state.receiptCount += receiptsOffloaded
        state.totalTokensReclaimed += receiptRes.tokensSaved
      }

      const snapAfterR1 = await this.resolveBudget(session, overrideRoute, signal)
      const targetLine = isEmergency
        ? Math.floor(snapAfterR1.physicalSafeWindow * 0.60)
        : snapAfterR1.yellowTokens

      // If R1 alone relieved enough pressure (and this wasn't an explicit manual /compact),
      // skip LLM summarization completely! Zero latency, zero token spend!
      if (!isManual && snapAfterR1.currentTokens < targetLine) {
        state.lastFoldStep = state.stepCounter
        state.lastGaugeBucket = 0
        state.lastGaugeGeneration = session.surface.replaceGeneration
        state.lastGaugeZone = snapAfterR1.zone
        this.deps.logger?.info?.(
          `[dsh-compaction-ggrc] R1 receipt offload (${trigger}): ${receiptsOffloaded} tool result(s), `
          + `${tokensBefore} -> ${snapAfterR1.currentTokens} tok (saved ${tokensBefore - snapAfterR1.currentTokens}, 0 LLM calls)`,
        )
        const prunedSeqs = receiptRes.pruned.map(p => p.seq)
        const lastPrunedSeq = receiptRes.pruned[receiptRes.pruned.length - 1]?.replacementSeq
        return {
          compacted: true,
          receiptsOffloaded,
          foldedNodes: 0,
          tokensBefore,
          tokensAfter: snapAfterR1.currentTokens,
          tokensSaved: Math.max(0, tokensBefore - snapAfterR1.currentTokens),
          usedFallbackSummarizer: false,
          usedExtractiveFallback: false,
          summarySeq: lastPrunedSeq,
          shadowedSeqs: prunedSeqs,
          shadowedRange: prunedSeqs.length > 0 ? { start: prunedSeqs[0]!, end: prunedSeqs[prunedSeqs.length - 1]! } : undefined,
        }
      }

      // ---- Phase R2 / R3: Bounded/Chunked Smart Summarizer -> Deterministic Extractive Fallback ----
      const measurement = meter.measure(session)
      const retainBudget = isEmergency
        ? Math.floor(snapAfterR1.retainTokens * 0.25)
        : isManual
          ? Math.floor(snapAfterR1.retainTokens * 0.5)
          : snapAfterR1.retainTokens

      const range = selectOldestCompactableRange({
        session,
        measurement,
        retainTokens: retainBudget,
      })

      if (!range) {
        const saved = Math.max(0, tokensBefore - snapAfterR1.currentTokens)
        const prunedSeqs = receiptRes.pruned.map(p => p.seq)
        const lastPrunedSeq = receiptRes.pruned[receiptRes.pruned.length - 1]?.replacementSeq
        return {
          compacted: receiptsOffloaded > 0,
          receiptsOffloaded,
          foldedNodes: 0,
          tokensBefore,
          tokensAfter: snapAfterR1.currentTokens,
          tokensSaved: saved,
          usedFallbackSummarizer: false,
          usedExtractiveFallback: false,
          ...(lastPrunedSeq !== undefined ? { summarySeq: lastPrunedSeq } : {}),
          ...(prunedSeqs.length > 0
            ? {
                shadowedSeqs: prunedSeqs,
                shadowedRange: { start: prunedSeqs[0]!, end: prunedSeqs[prunedSeqs.length - 1]! },
              }
            : {}),
        }
      }

      const mainRecentlyFailed =
        state.mainSummarizerFailedAt !== undefined && Date.now() - state.mainSummarizerFailedAt < 10 * 60_000

      const sumOutcome = await summarizeSpanSafely({
        llm: this.deps.llm,
        session,
        meter,
        config,
        shadowedSeqs: range.shadowedSeqs,
        spanTokens: range.tokens,
        mainProvider: snapAfterR1.provider,
        mainModel: snapAfterR1.model,
        mainContextWindow: snapAfterR1.contextWindow,
        isOverflow: isEmergency,
        mainRecentlyFailed,
        signal,
        logger: this.deps.logger,
      })

      if (sumOutcome.usedFallback) {
        state.summarizerFallbackCount += 1
        if (!sumOutcome.usedExtractive && !config.summarizationModel) {
          state.mainSummarizerFailedAt = Date.now()
        }
      }
      if (sumOutcome.usedExtractive) {
        state.extractiveFallbackCount += 1
        state.mainSummarizerFailedAt = Date.now()
      }

      const landed = commitSyncFold({
        session,
        meter,
        startSeq: range.startSeq,
        endSeq: range.endSeq,
        summaryText: sumOutcome.summaryText,
        provider: sumOutcome.provider,
        model: sumOutcome.model,
        label: trigger === 'overflow' ? 'overflow-recovery' : trigger === 'manual' ? 'manual-compact' : 'safeguard-checkpoint',
        ownerTurn,
        sourceCommandId,
        rawOutput: sumOutcome.rawOutput,
        llmStreamCall: sumOutcome.llmStreamCall,
        maxTokens: sumOutcome.maxTokens,
        usage: sumOutcome.usage,
        // During emergency overflow, accept any valid replacement even on small spans
        requireShrink: !isEmergency,
      })

      if ('error' in landed) {
        this.deps.logger?.warn?.(`[dsh-compaction-ggrc] fold commit skipped (${trigger}): ${landed.error}`)
        const saved = Math.max(0, tokensBefore - snapAfterR1.currentTokens)
        return {
          compacted: receiptsOffloaded > 0,
          receiptsOffloaded,
          foldedNodes: 0,
          tokensBefore,
          tokensAfter: snapAfterR1.currentTokens,
          tokensSaved: saved,
          usedFallbackSummarizer: sumOutcome.usedFallback,
          usedExtractiveFallback: sumOutcome.usedExtractive,
        }
      }

      const snapFinal = await this.resolveBudget(session, overrideRoute, signal)
      state.foldCount += 1
      state.lastFoldStep = state.stepCounter
      state.lastGaugeBucket = 0
      state.lastGaugeGeneration = session.surface.replaceGeneration
      state.lastGaugeZone = snapFinal.zone
      state.totalTokensReclaimed += landed.tokensSaved

      this.deps.logger?.info?.(
        `[dsh-compaction-ggrc] safeguard (${trigger}) landed ${landed.foldId}: `
        + `${receiptsOffloaded} receipts + ${landed.shadowedCount} folded nodes `
        + `(${tokensBefore} -> ${snapFinal.currentTokens} tok, saved ${Math.max(0, tokensBefore - snapFinal.currentTokens)}, `
        + `route=${sumOutcome.provider}/${sumOutcome.model}${sumOutcome.usedExtractive ? ' [extractive]' : ''})`,
      )

      return {
        compacted: true,
        receiptsOffloaded,
        foldedNodes: landed.shadowedCount,
        tokensBefore,
        tokensAfter: snapFinal.currentTokens,
        tokensSaved: Math.max(0, tokensBefore - snapFinal.currentTokens),
        usedFallbackSummarizer: sumOutcome.usedFallback,
        usedExtractiveFallback: sumOutcome.usedExtractive,
        summarySeq: landed.summarySeq,
        compactionId: landed.compactionId,
        shadowedRange: { start: landed.startSeq, end: landed.endSeq },
        shadowedSeqs: [...range.shadowedSeqs],
        summaryText: sumOutcome.summaryText,
      }
    } finally {
      this.inFlightSessions.delete(session)
    }
  }

  /**
   * `agent/pre-step` handler:
   *  1. Model-switch safety (seamless compaction before switching to a tighter window)
   *  2. Red-zone safeguard (prevents ever hitting provider overflow!)
   *  3. Sparse tail gauge for multi-turn non-tool chats (appended cleanly to `decision.messages`)
   */
  async handlePreStep(params: {
    agent: any
    messages: any[]
    signal: AbortSignal
    modelSelection?: { provider?: string; model?: string }
    next: () => Promise<any>
  }): Promise<any> {
    const { agent, signal, modelSelection, next } = params
    const config = this.deps.getConfig()
    if (!config.auto || config.mode !== 'ggrc' || signal.aborted) {
      return next()
    }

    const session: SessionLike | undefined = agent?.session
    if (!session) return next()

    const prevRoute = session.requestHeader()?.config
    const isModelSwitch =
      Boolean(prevRoute?.provider && prevRoute?.model && modelSelection?.provider && modelSelection?.model) &&
      (prevRoute.provider !== modelSelection!.provider || prevRoute.model !== modelSelection!.model)

    try {
      if (isModelSwitch) {
        await this.runSafeguardCompaction({
          session,
          trigger: 'model-switch',
          overrideRoute: { provider: modelSelection!.provider!, model: modelSelection!.model! },
          signal,
        })
      } else {
        await this.runSafeguardCompaction({
          session,
          trigger: 'red-pressure',
          signal,
        })
      }
    } catch (err: unknown) {
      if (signal.aborted) throw err
      const msg = err instanceof Error ? err.message : String(err)
      this.deps.logger?.warn?.(`[dsh-compaction-ggrc] pre-step safeguard warning: ${msg}`)
    }

    const decision = await next()
    if (!decision || decision.kind === 'reject' || signal.aborted) return decision

    // If this step enters with a human user message (no recent tool result carried a gauge),
    // evaluate sparse tail gauge cleanly at the tail of decision.messages (100% prefix cache safe!).
    const hasHumanUserMsg = Array.isArray(decision.messages)
      && decision.messages.some((m: any) => m?.source?.kind === 'user')
    if (hasHumanUserMsg && config.enableModelTools) {
      try {
        const state = this.getState(session)
        const snapshot = await this.resolveBudget(session)
        if (snapshot.zone !== 'green') {
          const measurement = this.deps.tokenMeter.measure(session)
          const topSpans = buildTopFoldableSpans({
            session,
            measurement,
            protectedTailTokens: Math.min(snapshot.retainTokens, Math.floor(snapshot.effectiveBudget * 0.2)),
            maxSpans: 5,
            minSpanTokens: Math.max(600, Math.floor(snapshot.effectiveBudget * 0.025)),
          })
          const gauge = evaluateTailGauge({
            snapshot,
            config,
            state,
            surfaceReplaceGeneration: session.surface.replaceGeneration,
            topSpans,
          })
          if (gauge.shouldEmit && gauge.text) {
            state.lastSpans.clear()
            for (const sp of topSpans) state.lastSpans.set(sp.spanId, sp)
            state.lastGaugeBucket = gauge.bucketPct
            state.lastGaugeGeneration = session.surface.replaceGeneration
            state.lastGaugeZone = snapshot.zone
            return {
              ...decision,
              messages: [
                ...decision.messages,
                createFrozenUserMessage({
                  text: gauge.text,
                  source: {
                    kind: 'ggrc-context-gauge',
                    form: 'notice',
                    summary: gauge.summaryLabel ?? 'Context gauge',
                  },
                }),
              ],
            }
          }
        }
      } catch {
        // Fail-open
      }
    }

    return decision
  }

  /**
   * `agent/request-error` handler: emergency overflow recovery (catches both
   * normalized `CONTEXT_WINDOW_EXCEEDED` and raw provider 400 context errors!).
   */
  async handleRequestError(params: {
    agent: any
    failure: any
    signal: AbortSignal
    next: () => Promise<any>
  }): Promise<any> {
    const { agent, failure, signal, next } = params
    const config = this.deps.getConfig()
    if (!config.auto || config.mode !== 'ggrc' || signal.aborted) return next()
    if (!isContextOverflowError(failure)) return next()

    const session: SessionLike | undefined = agent?.session
    if (!session) return next()

    const state = this.getState(session)
    if (state.overflowRetries >= config.maxOverflowRetries) {
      return next()
    }

    const genBefore = session.surface.replaceGeneration
    try {
      await this.runSafeguardCompaction({
        session,
        trigger: 'overflow',
        signal,
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      this.deps.logger?.warn?.(`[dsh-compaction-ggrc] overflow recovery error: ${msg}`)
    }

    if (!signal.aborted && session.surface.replaceGeneration > genBefore) {
      state.overflowRetries += 1
      return { kind: 'retry' }
    }
    return next()
  }

  /**
   * Drop-in replacement for `/compact` (`CompactionEngine.compactNow`).
   */
  async handleManualCompact(agent: any, signal: AbortSignal, sourceCommandId?: string): Promise<any> {
    signal.throwIfAborted()
    const run = async (opSignal: AbortSignal) => {
      const outcome = await this.runSafeguardCompaction({
        session: agent.session,
        trigger: 'manual',
        ownerTurn: null,
        sourceCommandId,
        signal: opSignal,
      })
      if (typeof this.deps.sessions?.flush === 'function') {
        await this.deps.sessions.flush(agent.session)
      }
      if (!outcome.compacted) return null
      return {
        compactionId: outcome.compactionId ?? `ggrc-${Date.now()}`,
        ...(sourceCommandId ? { sourceCommandId } : {}),
        startSeq: outcome.summarySeq ?? 0,
        summarySeq: outcome.summarySeq ?? 0,
        endSeq: outcome.summarySeq ?? 0,
        summary: [{ type: 'text', text: outcome.summaryText ?? `Offloaded ${outcome.receiptsOffloaded} tool receipt(s).` }],
        shadowedRange: outcome.shadowedRange ?? { start: 0, end: 0 },
        shadowedSeqs: outcome.shadowedSeqs ?? [],
        shadowedTokenCount: outcome.tokensSaved,
      }
    }

    if (typeof agent?.runMaintenance === 'function') {
      return agent.runMaintenance((agentSignal: AbortSignal) => run(AbortSignal.any([agentSignal, signal])))
    }
    return run(signal)
  }
}
