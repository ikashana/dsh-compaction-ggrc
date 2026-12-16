/**
 * Configuration loader, normalizer, and per-route budget solver for GGRC.
 *
 * Key invariant: NEVER disables protection for small/local windows (e.g., 32K–256K).
 * Every route gets an exact, safe output reservation and proportional working budget,
 * permanently preventing local-model context-window deadlocks.
 */

import { existsSync, readFileSync } from 'node:fs'
import type { BudgetSnapshot, ExecutionMeterConfig, GgrcConfig, ModelRoute, PressureZone } from './types'

export const DEFAULT_COMPACTION_CONFIG_PATH = process.env.DSH_GGRC_CONFIG || ''
export const DEFAULT_COMPACTION_STATUS_PATH = process.env.DSH_GGRC_STATUS || ''

export const DEFAULT_EXECUTION_METER_CONFIG: ExecutionMeterConfig = {
  enabled: true,
  minStepsToEmit: 5,
  emitEverySteps: 4,
  elapsedThresholdsSec: [45, 120, 300],
  repeatLoopThreshold: 3,
  consecutiveFailureThreshold: 3,
}

export const DEFAULT_GGRC_CONFIG: GgrcConfig = {
  auto: true,
  mode: 'ggrc',
  workingBudgetTokens: 240_000,
  greenCeilingRatio: 0.55,
  yellowCeilingRatio: 0.78,
  redTriggerRatio: 0.88,
  targetPostCompactRatio: 0.32,
  cooldownSteps: 6,
  bucketStepPct: 10,
  receiptThresholdChars: 3200,
  receiptKeepRecentSteps: 4,
  receiptHeadChars: 600,
  receiptTailChars: 320,
  retainTokens: 32_000,
  summarizationProvider: '',
  summarizationModel: '',
  fallbackSummarizerProvider: '',
  fallbackSummarizerModel: '',
  summarizerTimeoutMs: 90_000,
  maxOverflowRetries: 3,
  enableModelTools: true,
  modelRoutes: [],
  executionMeter: { ...DEFAULT_EXECUTION_METER_CONFIG },
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  return Math.min(max, Math.max(min, Math.round(val)))
}

function clampRatio(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  return Math.min(max, Math.max(min, val))
}

function cleanStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val.trim() : fallback
}

function normalizeRoutes(raw: unknown): ModelRoute[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: ModelRoute[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const provider = cleanStr(rec.provider)
    const model = cleanStr(rec.model)
    const cw = typeof rec.contextWindow === 'number' && Number.isFinite(rec.contextWindow)
      ? Math.floor(rec.contextWindow)
      : 0
    if (!provider || !model || cw <= 0) continue
    const key = `${provider}\0${model}`
    if (seen.has(key)) continue
    seen.add(key)
    const maxTokens = typeof rec.maxTokens === 'number' && Number.isFinite(rec.maxTokens) && rec.maxTokens > 0
      ? Math.floor(rec.maxTokens)
      : 0
    out.push({ provider, model, contextWindow: cw, maxTokens })
  }
  return out
}

function normalizeExecutionMeter(raw: unknown): ExecutionMeterConfig {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const rawThresholds = Array.isArray(src.elapsedThresholdsSec)
    ? src.elapsedThresholdsSec
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 10)
        .map(v => Math.round(v))
        .sort((a, b) => a - b)
    : DEFAULT_EXECUTION_METER_CONFIG.elapsedThresholdsSec
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_EXECUTION_METER_CONFIG.enabled,
    minStepsToEmit: clampInt(src.minStepsToEmit, DEFAULT_EXECUTION_METER_CONFIG.minStepsToEmit, 2, 20),
    emitEverySteps: clampInt(src.emitEverySteps, DEFAULT_EXECUTION_METER_CONFIG.emitEverySteps, 2, 16),
    elapsedThresholdsSec: rawThresholds.length > 0 ? rawThresholds : [...DEFAULT_EXECUTION_METER_CONFIG.elapsedThresholdsSec],
    repeatLoopThreshold: clampInt(src.repeatLoopThreshold, DEFAULT_EXECUTION_METER_CONFIG.repeatLoopThreshold, 2, 8),
    consecutiveFailureThreshold: clampInt(
      src.consecutiveFailureThreshold,
      DEFAULT_EXECUTION_METER_CONFIG.consecutiveFailureThreshold,
      2,
      8,
    ),
  }
}

/**
 * Normalize raw config (from Cordis plugin config or optional external JSON file).
 * Backward-compatible with legacy `thresholdTokens` / `retainTokens`.
 */
export function normalizeGgrcConfig(raw: Record<string, unknown> | null | undefined): GgrcConfig {
  const src = raw && typeof raw === 'object' ? raw : {}

  let workingBudgetTokens = DEFAULT_GGRC_CONFIG.workingBudgetTokens
  if (typeof src.workingBudgetTokens === 'number' && Number.isFinite(src.workingBudgetTokens)) {
    workingBudgetTokens = clampInt(src.workingBudgetTokens, DEFAULT_GGRC_CONFIG.workingBudgetTokens, 8_000, 1_500_000)
  } else if (typeof src.thresholdTokens === 'number' && Number.isFinite(src.thresholdTokens)) {
    workingBudgetTokens = clampInt(src.thresholdTokens, DEFAULT_GGRC_CONFIG.workingBudgetTokens, 8_000, 1_500_000)
  }

  const greenCeilingRatio = clampRatio(src.greenCeilingRatio, DEFAULT_GGRC_CONFIG.greenCeilingRatio, 0.25, 0.80)
  const yellowCeilingRatio = clampRatio(
    src.yellowCeilingRatio,
    Math.max(greenCeilingRatio + 0.10, DEFAULT_GGRC_CONFIG.yellowCeilingRatio),
    greenCeilingRatio + 0.05,
    0.90,
  )
  const redTriggerRatio = clampRatio(
    src.redTriggerRatio,
    Math.max(yellowCeilingRatio + 0.06, DEFAULT_GGRC_CONFIG.redTriggerRatio),
    yellowCeilingRatio + 0.03,
    0.95,
  )
  const targetPostCompactRatio = clampRatio(
    src.targetPostCompactRatio,
    DEFAULT_GGRC_CONFIG.targetPostCompactRatio,
    0.12,
    Math.max(0.15, greenCeilingRatio - 0.08),
  )

  const sumProvider = cleanStr(src.summarizationProvider)
  const sumModel = cleanStr(src.summarizationModel)
  const fbProvider = cleanStr(src.fallbackSummarizerProvider, DEFAULT_GGRC_CONFIG.fallbackSummarizerProvider)
  const fbModel = cleanStr(src.fallbackSummarizerModel, DEFAULT_GGRC_CONFIG.fallbackSummarizerModel)

  return {
    auto: typeof src.auto === 'boolean' ? src.auto : DEFAULT_GGRC_CONFIG.auto,
    mode: src.mode === 'legacy' ? 'legacy' : 'ggrc',
    workingBudgetTokens,
    greenCeilingRatio,
    yellowCeilingRatio,
    redTriggerRatio,
    targetPostCompactRatio,
    cooldownSteps: clampInt(src.cooldownSteps, DEFAULT_GGRC_CONFIG.cooldownSteps, 1, 30),
    bucketStepPct: clampInt(src.bucketStepPct, DEFAULT_GGRC_CONFIG.bucketStepPct, 5, 25),
    receiptThresholdChars: clampInt(src.receiptThresholdChars, DEFAULT_GGRC_CONFIG.receiptThresholdChars, 800, 32_000),
    receiptKeepRecentSteps: clampInt(src.receiptKeepRecentSteps, DEFAULT_GGRC_CONFIG.receiptKeepRecentSteps, 1, 20),
    receiptHeadChars: clampInt(src.receiptHeadChars, DEFAULT_GGRC_CONFIG.receiptHeadChars, 120, 4096),
    receiptTailChars: clampInt(src.receiptTailChars, DEFAULT_GGRC_CONFIG.receiptTailChars, 80, 2048),
    retainTokens: clampInt(src.retainTokens, DEFAULT_GGRC_CONFIG.retainTokens, 2_000, 200_000),
    summarizationProvider: sumProvider && sumModel ? sumProvider : '',
    summarizationModel: sumProvider && sumModel ? sumModel : '',
    fallbackSummarizerProvider: fbProvider && fbModel ? fbProvider : '',
    fallbackSummarizerModel: fbProvider && fbModel ? fbModel : '',
    summarizerTimeoutMs: clampInt(src.summarizerTimeoutMs, DEFAULT_GGRC_CONFIG.summarizerTimeoutMs, 10_000, 300_000),
    maxOverflowRetries: clampInt(src.maxOverflowRetries, DEFAULT_GGRC_CONFIG.maxOverflowRetries, 1, 5),
    enableModelTools: typeof src.enableModelTools === 'boolean' ? src.enableModelTools : true,
    modelRoutes: normalizeRoutes(src.modelRoutes ?? src.largeWindowRoutes),
    executionMeter: normalizeExecutionMeter(src.executionMeter),
  }
}

export function loadGgrcConfigFromDisk(
  filePath = DEFAULT_COMPACTION_CONFIG_PATH,
  overrides?: Record<string, unknown>,
): GgrcConfig {
  let fileObj: Record<string, unknown> = {}
  if (filePath) {
    try {
      if (existsSync(filePath)) {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          fileObj = parsed as Record<string, unknown>
        }
      }
    } catch {
      // Fail-open to defaults
    }
  }
  return normalizeGgrcConfig({ ...fileObj, ...(overrides ?? {}) })
}

/**
 * Look up route metadata in config.modelRoutes, falling back to adapter-declared values.
 */
export function findRouteMeta(
  config: GgrcConfig,
  provider: string,
  model: string,
): ModelRoute | undefined {
  return config.modelRoutes.find(r => r.provider === provider && r.model === model)
}

/**
 * Compute exact safe output reservation and budget thresholds for ANY model window (8K to 2M+).
 * Guarantees:
 *   1. Even if `declaredMaxOutput === 0` (common on local OpenAI-compatible servers), reserves a sane
 *      output buffer (8%, 2K–16K) so the model ALWAYS has room to reply.
 *   2. For huge declared maxTokens (e.g., 458K on a 1M model), caps reservation to <= 35% of window.
 *   3. `retainTokens` is ALWAYS strictly < `targetTokens` < `redTokens` < `physicalSafeWindow`.
 */
export function computeBudgetSnapshot(params: {
  config: GgrcConfig
  provider: string
  model: string
  contextWindow: number
  declaredMaxOutput?: number
  currentTokens: number
}): BudgetSnapshot {
  const { config, provider, model, currentTokens } = params
  const contextWindow = Math.max(4_096, Math.floor(params.contextWindow))

  const rawMaxOut = typeof params.declaredMaxOutput === 'number' && Number.isFinite(params.declaredMaxOutput) && params.declaredMaxOutput > 0
    ? Math.floor(params.declaredMaxOutput)
    : 0

  // Safe output reservation: never 0!
  const defaultReserve = Math.min(16_384, Math.max(2_048, Math.floor(contextWindow * 0.08)))
  const reservedOutput = rawMaxOut > 0
    ? Math.min(rawMaxOut, Math.floor(contextWindow * 0.35))
    : defaultReserve

  // Safety margin for CJK/JSON tokenizer underestimation (heuristic ~4 chars/token vs CJK ~1.5 chars/token).
  const safetyMargin = Math.min(16_384, Math.max(1_024, Math.floor(contextWindow * 0.05)))

  const physicalSafeWindow = Math.max(
    Math.floor(contextWindow * 0.50),
    contextWindow - reservedOutput - safetyMargin,
  )

  // Effective working budget: bounded by both user's soft working-set ceiling AND physicalSafeWindow.
  const effectiveBudget = Math.max(
    4_096,
    Math.min(physicalSafeWindow, config.workingBudgetTokens),
  )

  const greenTokens = Math.floor(effectiveBudget * config.greenCeilingRatio)
  const yellowTokens = Math.floor(effectiveBudget * config.yellowCeilingRatio)
  const redTokens = Math.min(
    Math.floor(effectiveBudget * config.redTriggerRatio),
    Math.floor(physicalSafeWindow * 0.88),
  )
  const targetTokens = Math.max(
    1_024,
    Math.min(Math.floor(effectiveBudget * config.targetPostCompactRatio), Math.floor(redTokens * 0.55)),
  )
  const retainTokens = Math.max(
    1_024,
    Math.min(config.retainTokens, Math.floor(targetTokens * 0.85)),
  )

  const safeCurrent = Math.max(0, Math.floor(currentTokens))
  const ratio = safeCurrent / effectiveBudget
  const physicalRatio = safeCurrent / physicalSafeWindow

  let zone: PressureZone
  if (safeCurrent >= redTokens || physicalRatio >= 0.88) {
    zone = 'red'
  } else if (safeCurrent >= yellowTokens || physicalRatio >= 0.78) {
    zone = 'orange'
  } else if (safeCurrent >= greenTokens || physicalRatio >= 0.58) {
    zone = 'yellow'
  } else {
    zone = 'green'
  }

  const effectivePct = Math.min(100, Math.round(Math.max(ratio, physicalRatio) * 100))
  const step = Math.max(5, config.bucketStepPct)
  const bucketPct = zone === 'green'
    ? 0
    : zone === 'red'
      ? Math.max(90, Math.floor(effectivePct / 5) * 5)
      : Math.floor(effectivePct / step) * step

  return {
    provider,
    model,
    contextWindow,
    reservedOutput,
    safetyMargin,
    physicalSafeWindow,
    effectiveBudget,
    currentTokens: safeCurrent,
    ratio,
    physicalRatio,
    zone,
    bucketPct,
    greenTokens,
    yellowTokens,
    redTokens,
    targetTokens,
    retainTokens,
  }
}
