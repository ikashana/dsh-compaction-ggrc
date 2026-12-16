/**
 * GGRC (Gauge-Guided Reversible Compaction) — Zero-Fork DSH Host Plugin.
 *
 * Replaces fixed-window `compaction-basic` automatic compaction across all DSH
 * agent presets (`standard`, `ptc`, `cordis`, `minimal`, and `headless`/`base`)
 * without modifying DSH core:
 *  - Disables legacy `compaction-basic` auto listeners (`auto: false`) across every mounted preset.
 *  - Redirects `/compact` (`compactNow`) on mounted compaction services to GGRC's zero-deadlock engine.
 *  - Registers `context_fold` and `context_recall` tools on `ctx.tools`.
 *  - Hooks `tools/post-execute` (sparse, bucketed, prefix-cache-safe tail gauge),
 *    `agent/pre-step` (model-switch & red-zone safeguard), and `agent/request-error` (overflow self-healing).
 *  - Reads configuration directly from the plugin row in `cordis.patch.yml` (with optional external JSON hot-reload).
 *  - Completely reversible: disabling or removing this bundle cleanly restores all hooks and tools.
 */

import { existsSync, mkdirSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  DEFAULT_COMPACTION_CONFIG_PATH,
  DEFAULT_COMPACTION_STATUS_PATH,
  loadGgrcConfigFromDisk,
} from './config'
import { GgrcEngine } from './engine'
import { createContextFoldTool, createContextRecallTool } from './tools'
import type { GgrcConfig, SessionLike } from './types'

export const name = 'dsh-compaction-ggrc'
export const inject = ['llm', 'tokenMeter', 'sessions', 'tools', 'agents']

export interface PluginConfig extends Partial<GgrcConfig> {
  /** Optional external JSON config path for live hot-reloading. */
  configPath?: string
  /** Optional runtime telemetry output path (disabled when empty). */
  statusPath?: string
  /** Optional override map applied on top of disk/row config. */
  overrides?: Record<string, unknown>
}

export function apply(ctx: any, pluginConfig: PluginConfig = {}): void {
  const logger = ctx?.logger
  const {
    configPath: cfgPathInput,
    statusPath: statusPathInput,
    overrides: explicitOverrides,
    ...directConfig
  } = pluginConfig

  const configPath = typeof cfgPathInput === 'string' && cfgPathInput.trim()
    ? cfgPathInput.trim()
    : DEFAULT_COMPACTION_CONFIG_PATH
  const statusPath = typeof statusPathInput === 'string' && statusPathInput.trim()
    ? statusPathInput.trim()
    : DEFAULT_COMPACTION_STATUS_PATH

  const mergedOverrides: Record<string, unknown> = {
    ...directConfig,
    ...(explicitOverrides ?? {}),
  }

  let currentConfig: GgrcConfig = loadGgrcConfigFromDisk(configPath, mergedOverrides)
  let disposed = false
  let syncing = false
  let pendingSync = false

  const engine = new GgrcEngine({
    llm: ctx.llm,
    tokenMeter: ctx.tokenMeter,
    sessions: ctx.sessions,
    logger,
    getConfig: () => currentConfig,
  })

  // Track patched `compactNow` methods so plugin unload restores originals cleanly
  const patchedCompactionEngines = new Map<any, { originalCompactNow: any }>()
  let toolDisposers: (() => void)[] = []

  function syncTools(): void {
    for (const dispose of toolDisposers) {
      try {
        dispose()
      } catch {
        // ignore
      }
    }
    toolDisposers = []

    if (disposed || !currentConfig.enableModelTools || currentConfig.mode !== 'ggrc') return

    const toolDeps = {
      getConfig: () => currentConfig,
      getState: (session: SessionLike) => engine.getState(session),
      getMeter: () => ctx.tokenMeter,
      resolveBudget: (session: SessionLike) => engine.resolveBudget(session),
      logger,
    }

    try {
      const d1 = ctx.tools.register(createContextFoldTool(toolDeps))
      const d2 = ctx.tools.register(createContextRecallTool(toolDeps))
      toolDisposers.push(d1, d2)
    } catch (err: unknown) {
      logger?.warn?.(`[dsh-compaction-ggrc] failed registering context tools: ${String(err)}`)
    }
  }

  /**
   * Take over compaction cleanly across all mounted presets (`standard`, `ptc`, `cordis`, `minimal`)
   * and base (`headless`): set legacy `compaction-basic` to `auto: false` so it never fires
   * fixed-window compaction or deadlocks local models, and redirect `compactNow` to GGRC.
   */
  async function syncMountedPresets(): Promise<void> {
    if (disposed) return
    if (syncing) {
      pendingSync = true
      return
    }

    currentConfig = loadGgrcConfigFromDisk(configPath, mergedOverrides)
    const store = ctx?.reflect?.store
    if (!store || typeof store !== 'object') return

    syncing = true
    try {
      const seenEntries = new Set<any>()
      let matchedPresets = 0
      let updatedPresets = 0
      const errors: string[] = []

      const patchAllCompactNow = () => {
        const liveImpls = new Set<any>()
        for (const sym of Object.getOwnPropertySymbols(store)) {
          const impl = store[sym]
          if (!impl || impl.name !== 'compaction') continue
          liveImpls.add(impl)
          if (typeof impl.compactNow === 'function' && !patchedCompactionEngines.has(impl)) {
            const originalCompactNow = impl.compactNow.bind(impl)
            patchedCompactionEngines.set(impl, { originalCompactNow })
            impl.compactNow = (agent: any, signal: AbortSignal, sourceCommandId?: string) => {
              if (!disposed && currentConfig.mode === 'ggrc') {
                return engine.handleManualCompact(agent, signal, sourceCommandId)
              }
              return originalCompactNow(agent, signal, sourceCommandId)
            }
          }
        }
        for (const oldImpl of [...patchedCompactionEngines.keys()]) {
          if (!liveImpls.has(oldImpl)) patchedCompactionEngines.delete(oldImpl)
        }
      }

      patchAllCompactNow()

      for (const sym of Object.getOwnPropertySymbols(store)) {
        const impl = store[sym]
        if (!impl || impl.name !== 'compaction') continue

        const entry = impl.ctx?.fiber?.entry
        if (!entry || seenEntries.has(entry)) continue
        if (entry.options?.id !== 'compaction-basic') continue
        if (typeof entry.update !== 'function') continue
        seenEntries.add(entry)
        matchedPresets += 1

        if (currentConfig.mode === 'ggrc') {
          const desired = { auto: false }
          const curCfg = entry.options?.config ?? {}
          if (curCfg.auto !== false || Object.keys(curCfg).length > 1) {
            try {
              await entry.update({ config: desired })
              updatedPresets += 1
            } catch (err: unknown) {
              const msg = String(err)
              errors.push(msg)
              logger?.warn?.(`[dsh-compaction-ggrc] failed disabling legacy compaction-basic auto: ${msg}`)
            }
          }
        }
      }

      // Re-patch newly restarted compaction-basic instances immediately after entry.update()
      if (updatedPresets > 0) {
        patchAllCompactNow()
      }

      // Write optional live telemetry artifact only when explicitly configured
      if (statusPath) {
        try {
          mkdirSync(dirname(statusPath), { recursive: true })
          writeFileSync(
            statusPath,
            JSON.stringify(
              {
                ok: errors.length === 0,
                engine: 'ggrc',
                version: '1.0.0',
                appliedAt: new Date().toISOString(),
                matchedPresets,
                updatedCount: updatedPresets,
                errors,
                policy: {
                  auto: currentConfig.auto,
                  mode: currentConfig.mode,
                  workingBudgetTokens: currentConfig.workingBudgetTokens,
                  greenCeilingRatio: currentConfig.greenCeilingRatio,
                  yellowCeilingRatio: currentConfig.yellowCeilingRatio,
                  redTriggerRatio: currentConfig.redTriggerRatio,
                  targetPostCompactRatio: currentConfig.targetPostCompactRatio,
                  cooldownSteps: currentConfig.cooldownSteps,
                  bucketStepPct: currentConfig.bucketStepPct,
                  retainTokens: currentConfig.retainTokens,
                  enableModelTools: currentConfig.enableModelTools,
                  summarization: currentConfig.summarizationProvider
                    ? `${currentConfig.summarizationProvider}/${currentConfig.summarizationModel}`
                    : 'smart-auto',
                  fallbackSummarizer: currentConfig.fallbackSummarizerProvider
                    ? `${currentConfig.fallbackSummarizerProvider}/${currentConfig.fallbackSummarizerModel}`
                    : 'chunked-local',
                  activeRouteCount: currentConfig.modelRoutes.length,
                },
              },
              null,
              2,
            ) + '\n',
            'utf8',
          )
        } catch {
          // Ignore optional telemetry write error
        }
      }

      if (updatedPresets > 0) {
        logger?.info?.(
          `[dsh-compaction-ggrc] active across ${matchedPresets} preset(s) `
          + `(budget=${currentConfig.workingBudgetTokens}, zones=${Math.round(currentConfig.greenCeilingRatio * 100)}%/${Math.round(currentConfig.yellowCeilingRatio * 100)}%/${Math.round(currentConfig.redTriggerRatio * 100)}%, `
          + `tools=${currentConfig.enableModelTools}, fallback=${currentConfig.fallbackSummarizerProvider ? `${currentConfig.fallbackSummarizerProvider}/${currentConfig.fallbackSummarizerModel}` : 'chunked-auto'})`,
        )
      }
    } finally {
      syncing = false
      if (pendingSync && !disposed) {
        pendingSync = false
        void syncMountedPresets()
      }
    }
  }

  // Register tools immediately
  syncTools()

  // 1. Sparse, prefix-cache-safe tail gauge & execution meter after tool execution
  ctx.on('tools/post-execute', async (exec: any, result: any, next: () => Promise<any>) => {
    const downstream = await next()
    if (disposed || !exec?.agent?.session || exec?.parent !== undefined) return downstream
    try {
      const isError = Boolean(
        result?.isError === true
        || result?.ok === false
        || result?.error != null
        || (typeof result?.exitCode === 'number' && result.exitCode !== 0),
      )
      const gaugeMsg = await engine.evaluatePostToolGauge(exec.agent.session, String(exec.name ?? ''), {
        args: exec.arguments,
        isError,
      })
      if (!gaugeMsg) return downstream
      const existing = Array.isArray(downstream?.additionalContexts) ? downstream.additionalContexts : []
      return {
        ...downstream,
        additionalContexts: [...existing, gaugeMsg],
      }
    } catch {
      return downstream
    }
  })

  // 2. Pre-step Red-zone safeguard, model-switch safety, and non-tool turn tail gauge
  ctx.on('agent/pre-step', (payload: any, next: () => Promise<any>) => {
    if (disposed) return next()
    return engine.handlePreStep({
      agent: payload.agent,
      messages: payload.messages,
      signal: payload.signal,
      modelSelection: payload.modelSelection,
      next,
    })
  })

  // 3. Emergency overflow recovery (provider confirmed CONTEXT_WINDOW_EXCEEDED or local 400 overflow)
  ctx.on('agent/request-error', (payload: any, next: () => Promise<any>) => {
    if (disposed) return next()
    return engine.handleRequestError({
      agent: payload.agent,
      failure: payload.failure,
      signal: payload.signal,
      next,
    })
  })

  // 4. Reset per-turn overflow retry budget & execution meter on turn boundaries, and record cache telemetry
  ctx.on('agent/inbox/claimed', ({ agent }: any) => {
    if (!disposed && agent?.session) {
      engine.resetTurnMeter(agent.session)
    }
  })
  ctx.on('agent/status', ({ agent, status }: any) => {
    if (status === 'idle' && agent?.session) {
      engine.getState(agent.session).overflowRetries = 0
      engine.resetTurnMeter(agent.session, 0)
    }
  })
  ctx.on('session/event', (session: any, event: any) => {
    if (event?.type === 'assistant/message' && session) {
      engine.getState(session).overflowRetries = 0
      const usage = event?.data?.usage ?? event?.data?.metadata?.usage
      if (usage) engine.recordUsageTelemetry(session, usage)
    }
  })

  // 5. Watch Cordis service mounts and optional external config file for hot synchronization
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleSync = (delayMs = 250) => {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      currentConfig = loadGgrcConfigFromDisk(configPath, mergedOverrides)
      syncTools()
      void syncMountedPresets()
    }, delayMs)
  }

  const t1 = setTimeout(() => void syncMountedPresets(), 800)
  const t2 = setTimeout(() => void syncMountedPresets(), 3200)
  const offService = ctx?.on?.('internal/service', (serviceName: string) => {
    if (serviceName === 'compaction') scheduleSync(300)
  })

  let watcher: FSWatcher | undefined
  if (configPath) {
    try {
      const dir = dirname(configPath)
      const targetFile = join(dir, basename(configPath)).toLowerCase()
      if (existsSync(dir)) {
        watcher = watch(dir, (_eventType, filename) => {
          if (!filename || join(dir, String(filename)).toLowerCase() === targetFile) {
            scheduleSync(250)
          }
        })
        watcher.on('error', () => {
          // Ignore transient Windows atomic rename watch errors
        })
      }
    } catch {
      // Non-fatal
    }
  }

  // Clean, full teardown on unload (100% reversible!)
  ctx?.effect?.(() => () => {
    disposed = true
    clearTimeout(t1)
    clearTimeout(t2)
    if (debounceTimer) clearTimeout(debounceTimer)
    if (typeof offService === 'function') offService()
    for (const dispose of toolDisposers) {
      try {
        dispose()
      } catch {
        // ignore
      }
    }
    toolDisposers = []
    for (const [impl, rec] of patchedCompactionEngines.entries()) {
      try {
        impl.compactNow = rec.originalCompactNow
      } catch {
        // ignore
      }
    }
    patchedCompactionEngines.clear()
    try {
      watcher?.close()
    } catch {
      // ignore
    }
  }, 'dsh-compaction-ggrc lifecycle')
}

export * from './types'
export * from './config'
export * from './surface-utils'
export * from './spans'
export * from './receipt'
export * from './fold'
export * from './recall'
export * from './summarizer'
export * from './gauge'
export * from './tools'
export * from './engine'
