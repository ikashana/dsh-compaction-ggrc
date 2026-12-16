import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  analyzeSurfaceBalance,
  apply,
  chooseSummarizerRoute,
  computeBudgetSnapshot,
  createContextFoldTool,
  createContextRecallTool,
  DEFAULT_EXECUTION_METER_CONFIG,
  DEFAULT_GGRC_CONFIG,
  evaluateExecutionMeter,
  evaluateTailGauge,
  executeRecall,
  GgrcEngine,
  isContextOverflowError,
  normalizeGgrcConfig,
  offloadStaleToolReceipts,
  resolveBalancedRange,
} from '../lib/index.js'

/**
 * Faithful DSH Session + Surface + TokenMeter harness matching
 * `packages/core/session` and `packages/llm/token-meter` shadow-price invariants.
 */
function createMockSession(route = { provider: 'demo-provider', model: 'local/qwen-256k-demo', contextWindow: 256000, maxTokens: 0 }) {
  const events = []
  const surfaceNodes = [] // number[] of seqs, matching real DSH SessionSurface
  let replaceGeneration = 0
  let contentGeneration = 0

  const estimateText = (str) => Math.max(1, Math.ceil(String(str ?? '').length / 3.5))
  const estimateMessage = (msg) => {
    if (!msg) return 0
    if (typeof msg.content === 'string') return estimateText(msg.content) + 8
    if (Array.isArray(msg.content)) {
      let sum = 8
      for (const b of msg.content) {
        if (b?.type === 'text') sum += estimateText(b.text)
        else if (b?.type === 'tool-call') sum += estimateText(b.name) + estimateText(JSON.stringify(b.arguments ?? {})) + 12
        else sum += 32
      }
      return sum
    }
    return 16
  }

  const extractEventMsg = (ev) => {
    if (!ev) return undefined
    if (ev.type === 'user/message') return ev.data
    return ev.data?.message
  }

  const meter = {
    estimateMessage,
    measure(session) {
      const nodes = session.surface.nodes.map(seq => {
        const ev = session.eventAt(seq)
        const tok = estimateMessage(extractEventMsg(ev))
        return { seq, tokens: tok, heuristicTokens: tok }
      })
      const totalTokens = nodes.reduce((acc, n) => acc + n.tokens, 0)
      return { totalTokens, nodes }
    },
    contextPressure(session) {
      const m = this.measure(session)
      return { projectedTokens: m.totalTokens }
    },
  }

  const session = {
    id: 'sess-test-1',
    get seq() {
      return events.length
    },
    events,
    get surface() {
      return {
        nodes: [...surfaceNodes],
        get replaceGeneration() {
          return replaceGeneration
        },
        get contentGeneration() {
          return contentGeneration
        },
      }
    },
    eventAt(seq) {
      if (seq < 0 || seq >= events.length) return undefined
      return events[seq]
    },
    deriveEventMessage(ev) {
      return extractEventMsg(ev)
    },
    deriveMessages() {
      return surfaceNodes.map(s => extractEventMsg(events[s])).filter(Boolean)
    },
    toolHistory() {
      return undefined
    },
    requestHeader() {
      return {
        config: {
          provider: route.provider,
          model: route.model,
          ...(route.maxTokens !== undefined ? { maxTokens: route.maxTokens } : {}),
        },
      }
    },
    requestContext() {
      return {
        provider: route.provider,
        model: route.model,
        contextWindow: route.contextWindow,
      }
    },
    append(type, data, opts) {
      const seq = events.length
      const ev = {
        seq,
        time: Date.now(),
        type,
        data,
        ...(opts?.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}),
        ...(opts?.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
      }
      events.push(ev)

      if (opts?.surfaceOp === 'append') {
        surfaceNodes.push(seq)
        contentGeneration += 1
      } else if (opts?.surfaceOp && typeof opts.surfaceOp === 'object' && opts.surfaceOp.op === 'replace') {
        const { startSeq, endSeq } = opts.surfaceOp
        const startIdx = surfaceNodes.indexOf(startSeq)
        const endIdx = surfaceNodes.indexOf(endSeq)
        assert.ok(startIdx >= 0 && endIdx >= startIdx, `replace range ${startSeq}..${endSeq} must exist on current surface`)
        const shadowedSeqs = surfaceNodes.slice(startIdx, endIdx + 1)

        // Verify DSH shadow-price adjacency invariant!
        const prev = events[events.length - 2]
        assert.ok(
          prev && (prev.type === 'compaction/prune' || prev.type === 'compaction/summary'),
          `DSH invariant violated: surfaceOp=replace (${type}) must immediately follow compaction/prune or compaction/summary, got ${prev?.type}`,
        )
        const expectedShadowTokens = shadowedSeqs.reduce((sum, s) => {
          const oldEv = events[s]
          return sum + estimateMessage(extractEventMsg(oldEv))
        }, 0)
        assert.equal(
          prev.data.shadowedTokenCount,
          expectedShadowTokens,
          `DSH shadow-price invariant violated: got ${prev.data.shadowedTokenCount}, expected ${expectedShadowTokens}`,
        )

        surfaceNodes.splice(startIdx, endIdx - startIdx + 1, seq)
        replaceGeneration += 1
        contentGeneration += 1
      }
      return ev
    },
  }

  return { session, meter }
}

function appendTurn(session, { userText, assistantText, toolCalls = [] }) {
  session.append(
    'user/message',
    { role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } },
    { surfaceOp: 'append' },
  )
  const blocks = []
  if (assistantText) blocks.push({ type: 'text', text: assistantText })
  for (const tc of toolCalls) {
    blocks.push({ type: 'tool-call', id: tc.id, name: tc.name, arguments: tc.args ?? {} })
  }
  const asstEv = session.append(
    'assistant/message',
    { message: { role: 'assistant', content: blocks, source: { provider: 'demo-provider', model: 'test' } } },
    { surfaceOp: 'append' },
  )
  const resultSeqs = []
  for (const tc of toolCalls) {
    const resEv = session.append(
      'tool/result',
      {
        toolCallId: tc.id,
        message: {
          role: 'tool',
          toolCallId: tc.id,
          content: [{ type: 'text', text: tc.resultText }],
          isError: Boolean(tc.isError),
        },
      },
      { surfaceOp: 'append' },
    )
    resultSeqs.push(resEv.seq)
  }
  return { asstSeq: asstEv.seq, resultSeqs }
}

// ---------------------------------------------------------------------------
// 1. Route-aware budget math (256K local maxTokens=0, 1M cloud, 32K tiny)
// ---------------------------------------------------------------------------
test('Budget snapshot protects 256K local model (maxTokens=0), clamps 1M cloud, and handles 32K tiny window', () => {
  const cfg = normalizeGgrcConfig({
    workingBudgetTokens: 240000,
    minContextWindowTokens: 0,
  })

  // Local 256K with maxTokens: 0 (exact local-256k deadlock route!)
  const localSnap = computeBudgetSnapshot({
    config: cfg,
    provider: 'demo-provider',
    model: 'local/qwen-256k-demo',
    contextWindow: 256000,
    declaredMaxOutput: 0,
    currentTokens: 215000,
  })
  assert.ok(localSnap.reservedOutput >= 12000, 'must reserve safe output headroom even when maxTokens=0')
  assert.ok(localSnap.physicalSafeWindow < 240000, `physicalSafeWindow=${localSnap.physicalSafeWindow} must stay well below 256K/262K`)
  assert.ok(localSnap.redTokens < localSnap.physicalSafeWindow)
  assert.equal(localSnap.zone, 'red', '215K on 256K local model must be RED long before 262K overflow')

  // 1M cloud model
  const cloudSnap = computeBudgetSnapshot({
    config: cfg,
    provider: 'demo-provider',
    model: 'cloud/frontier-1m-model',
    contextWindow: 1048576,
    declaredMaxOutput: 65536,
    currentTokens: 100000,
  })
  assert.equal(cloudSnap.effectiveBudget, 240000, '1M model focuses working set at 240K')
  assert.equal(cloudSnap.zone, 'green', '100K/240K (41.7%) is GREEN')

  // Tiny 32K route
  const tinySnap = computeBudgetSnapshot({
    config: cfg,
    provider: 'local',
    model: 'small-32k',
    contextWindow: 32000,
    declaredMaxOutput: 4096,
    currentTokens: 10000,
  })
  assert.ok(tinySnap.greenTokens < tinySnap.yellowTokens && tinySnap.yellowTokens < tinySnap.redTokens)
  assert.equal(tinySnap.zone, 'green')
})

// ---------------------------------------------------------------------------
// 2. Prefix KV Cache purity & Anti-Anxiety Gauge Hysteresis
// ---------------------------------------------------------------------------
test('Tail gauge emits NOTHING in GREEN, respects bucket gating & post-fold cooldown in YELLOW, and escalates in ORANGE', () => {
  const cfg = normalizeGgrcConfig({ cooldownSteps: 6, bucketStepPct: 10 })
  const state = {
    stepCounter: 10,
    lastFoldStep: 0,
    lastGaugeBucket: 0,
    lastGaugeGeneration: 0,
    lastGaugeZone: 'green',
    foldCount: 0,
    receiptCount: 0,
    recallCount: 0,
    overflowRetries: 0,
    summarizerFallbackCount: 0,
    extractiveFallbackCount: 0,
    totalTokensReclaimed: 0,
    lastSpans: new Map(),
  }
  const fakeSpan = [{ spanId: 'S1', startSeq: 2, endSeq: 8, tokens: 45000, nodeCount: 6, label: 'build logs' }]

  // GREEN (<55%): zero emission -> 100% KV cache hit!
  const snapGreen = computeBudgetSnapshot({ config: cfg, provider: 'p', model: 'm', contextWindow: 1000000, currentTokens: 120000 })
  const dGreen = evaluateTailGauge({ snapshot: snapGreen, config: cfg, state, surfaceReplaceGeneration: 0, topSpans: fakeSpan })
  assert.equal(dGreen.shouldEmit, false)

  // YELLOW (62% -> bucket 60): emits once
  const snapY62 = computeBudgetSnapshot({ config: cfg, provider: 'p', model: 'm', contextWindow: 1000000, currentTokens: 149000 })
  const dY62 = evaluateTailGauge({ snapshot: snapY62, config: cfg, state, surfaceReplaceGeneration: 0, topSpans: fakeSpan })
  assert.equal(dY62.shouldEmit, true)
  assert.ok(dY62.text.includes('<context-gauge>'))
  assert.ok(dY62.text.includes('S1: seq=2..8'))
  state.lastGaugeBucket = dY62.bucketPct
  state.lastGaugeZone = snapY62.zone

  // Same bucket (66% -> bucket 60): silent!
  const snapY66 = computeBudgetSnapshot({ config: cfg, provider: 'p', model: 'm', contextWindow: 1000000, currentTokens: 158000 })
  const dY66 = evaluateTailGauge({ snapshot: snapY66, config: cfg, state, surfaceReplaceGeneration: 0, topSpans: fakeSpan })
  assert.equal(dY66.shouldEmit, false)

  // Cooldown active after recent fold (step 10, lastFoldStep 8 -> diff 2 < 6): silent in YELLOW!
  state.lastFoldStep = 8
  const snapY74 = computeBudgetSnapshot({ config: cfg, provider: 'p', model: 'm', contextWindow: 1000000, currentTokens: 178000 })
  const dY74 = evaluateTailGauge({ snapshot: snapY74, config: cfg, state, surfaceReplaceGeneration: 0, topSpans: fakeSpan })
  assert.equal(dY74.shouldEmit, false)

  // ORANGE (82%): bypasses YELLOW cooldown and emits actionable span list!
  const snapO82 = computeBudgetSnapshot({ config: cfg, provider: 'p', model: 'm', contextWindow: 1000000, currentTokens: 197000 })
  const dO82 = evaluateTailGauge({ snapshot: snapO82, config: cfg, state, surfaceReplaceGeneration: 0, topSpans: fakeSpan })
  assert.equal(dO82.shouldEmit, true)
  assert.ok(dO82.text.includes('Zone: ORANGE'))
})

// ---------------------------------------------------------------------------
// 3. Tool-pairing balance & system head protection
// ---------------------------------------------------------------------------
test('resolveBalancedRange snaps cuts to preserve assistant tool-call / tool-result pairing and protects system head', () => {
  const { session } = createMockSession()
  session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'System prompt' }] } }, { surfaceOp: 'append' })
  const t1 = appendTurn(session, {
    userText: 'Read file A',
    assistantText: 'Reading A',
    toolCalls: [{ id: 'call_1', name: 'read', resultText: 'A'.repeat(2000) }],
  })
  appendTurn(session, {
    userText: 'Now continue',
    assistantText: 'Done',
  })

  // Try to cut starting at system head (seq 0) and ending right on assistant message (splitting call_1 from tool/result)
  const balance = analyzeSurfaceBalance(session)
  const resolved = resolveBalancedRange(balance, 0, t1.asstSeq)
  assert.ok(resolved)
  assert.ok(!resolved.shadowedSeqs.includes(0), 'must NEVER shadow system/message seq 0')
  assert.ok(resolved.shadowedSeqs.includes(t1.resultSeqs[0]), 'must snap endSeq forward to include paired tool/result')
})

// ---------------------------------------------------------------------------
// 4. R1 Zero-LLM Tool Result Receipt Offload + Shadow-Price Exactness + Idempotency
// ---------------------------------------------------------------------------
test('R1 offloadStaleToolReceipts shrinks stale oversized tool outputs with exact DSH shadow-price and is idempotent', () => {
  const { session, meter } = createMockSession()
  const cfg = normalizeGgrcConfig({ receiptThresholdChars: 1000, receiptKeepRecentSteps: 2 })

  const bigLogs = []
  for (let i = 0; i < 6; i++) {
    const payload = `HEADER step=${i} file=/workspace/project/src/mod_${i}.ts\n` + `line ${i}: ` + 'x'.repeat(6000) + `\nError: boom_${i} at line ${i * 10}\nTAIL_${i}`
    const turn = appendTurn(session, {
      userText: `Step ${i}`,
      assistantText: `Running tool ${i}`,
      toolCalls: [{ id: `tc_${i}`, name: 'pwsh', resultText: payload }],
    })
    bigLogs.push({ seq: turn.resultSeqs[0], payload })
  }

  const beforeTok = meter.measure(session).totalTokens
  const res1 = offloadStaleToolReceipts({ session, meter, config: cfg })
  const afterTok = meter.measure(session).totalTokens

  assert.equal(res1.pruned.length, 4, 'should offload 4 stale tool results and keep 2 most recent intact')
  assert.ok(res1.tokensSaved > 5000)
  assert.ok(afterTok < beforeTok * 0.55)

  // Verify receipt format & anchors
  const firstPrunedEv = session.eventAt(res1.pruned[0].replacementSeq)
  const receiptText = firstPrunedEv.data.message.content[0].text
  assert.ok(receiptText.includes(`[GGRC-RECEIPT ref=seq:${bigLogs[0].seq} tool=pwsh`))
  assert.ok(receiptText.includes('context_recall'))
  assert.ok(receiptText.includes('HEADER step=0'))
  assert.ok(receiptText.includes('TAIL_0'))

  // Idempotency: running a second time must offload 0 nodes!
  const res2 = offloadStaleToolReceipts({ session, meter, config: cfg })
  assert.equal(res2.pruned.length, 0)

  // Reversible recall of offloaded receipt by seq:<N> + regex query
  const recalled = executeRecall(session, { ref: `seq:${bigLogs[0].seq}`, query: 'boom_0' })
  assert.equal(recalled.mode, 'seq')
  assert.equal(recalled.matches.length, 1)
  assert.ok(recalled.matches[0].snippet.includes('Error: boom_0'))
})

// ---------------------------------------------------------------------------
// 5. Model-controlled Batch `context_fold` & `context_recall` Tools
// ---------------------------------------------------------------------------
test('context_fold batch-folds multiple spans via span_id, updates surface, and context_recall retrieves verbatim originals', async () => {
  const { session, meter } = createMockSession({ provider: 'demo-provider', model: 'cloud/frontier-1m-model', contextWindow: 1048576, maxTokens: 65536 })
  const cfg = normalizeGgrcConfig({})
  const engine = new GgrcEngine({ llm: {}, tokenMeter: meter, getConfig: () => cfg })

  for (let i = 0; i < 10; i++) {
    appendTurn(session, {
      userText: `Investigate module ${i} thoroughly`,
      assistantText: `Inspecting module ${i} details: ` + 'analysis '.repeat(600),
      toolCalls: [{ id: `c_${i}`, name: 'read', resultText: `SECRET_TOKEN_${i}=alpha_${i}_omega\n` + 'code line;\n'.repeat(500) }],
    })
  }

  const toolDeps = {
    getConfig: () => cfg,
    getState: (s) => engine.getState(s),
    getMeter: () => meter,
    resolveBudget: (s) => engine.resolveBudget(s),
  }
  const foldTool = createContextFoldTool(toolDeps)
  const recallTool = createContextRecallTool(toolDeps)
  const execCtx = { agent: { session } }

  // Inspect spans
  const inspected = await foldTool.execute({ list_spans: true }, execCtx)
  assert.equal(inspected.ok, true)
  assert.equal(inspected.mode, 'inspect')
  assert.ok(inspected.available_spans.length >= 2, `must advertise >=2 spans, got ${inspected.available_spans.length}`)

  const s1 = inspected.available_spans[0]
  const s2 = inspected.available_spans[1]

  // Batch fold S1 + S2 in one call
  const folded = await foldTool.execute(
    {
      spans: [
        { span_id: s1.span_id, summary: 'Module batch A audited; confirmed baseline OK.', label: 'audit-batch-1' },
        { span_id: s2.span_id, summary: 'Module batch B audited; confirmed baseline OK.', label: 'audit-batch-2' },
      ],
      offload_stale_receipts: true,
    },
    execCtx,
  )
  assert.equal(folded.ok, true)
  assert.equal(folded.mode, 'folded')
  assert.equal(folded.folds.length, 2)
  assert.ok(folded.tokens_saved > 2000)
  assert.ok(folded.tokens_after < folded.tokens_before)

  // Verify fold checkpoint is recallable by fold-<id>
  const foldId = folded.folds[0].fold_id
  const recallFold = await recallTool.execute({ ref: foldId, query: 'SECRET_TOKEN_' }, execCtx)
  assert.equal(recallFold.mode, 'fold')
  assert.ok(recallFold.matches.length >= 1)
  assert.ok(recallFold.matches[0].snippet.includes('SECRET_TOKEN_'))

  // Global search across all archived events
  const recallAll = await recallTool.execute({ ref: 'all', query: 'alpha_0_omega' }, execCtx)
  assert.equal(recallAll.mode, 'search')
  assert.ok(recallAll.matches.some(m => m.snippet.includes('SECRET_TOKEN_0=alpha_0_omega')))
})

// ---------------------------------------------------------------------------
// 6. Local 256K 262K Local Model Anti-Deadlock Reproduction (R1 -> R2 -> R3)
// ---------------------------------------------------------------------------
test('Local 256K 262K overflow deadlock reproduction: routes to 1M fallback summarizer, and falls back to R3 extractive if offline', async () => {
  const { session, meter } = createMockSession({
    provider: 'demo-provider',
    model: 'local/qwen-256k-demo',
    contextWindow: 256000,
    maxTokens: 0,
  })
  const cfg = normalizeGgrcConfig({
    workingBudgetTokens: 240000,
    fallbackSummarizerProvider: 'demo-provider',
    fallbackSummarizerModel: 'cloud/fast-1m-summarizer',
    modelRoutes: [
      { provider: 'demo-provider', model: 'local/qwen-256k-demo', contextWindow: 256000, maxTokens: 0 },
      { provider: 'demo-provider', model: 'cloud/fast-1m-summarizer', contextWindow: 1000000, maxTokens: 32768 },
    ],
  })

  // Pump session with massive dialogue + tool outputs (>262K tokens!)
  for (let i = 0; i < 12; i++) {
    appendTurn(session, {
      userText: `Match round ${i}: analyze module_v${i}.py routing policy and latency budget.\n` + 'telemetry '.repeat(3500),
      assistantText: `Evaluated module_v${i}.py winrate=${50 + i}% latency_delta=+${i}.\n` + 'reasoning '.repeat(3500),
      toolCalls: [{ id: `match_${i}`, name: 'pwsh', resultText: `score_v${i}: 3-1\n` + 'trace_frame '.repeat(6000) }],
    })
  }

  const initialTokens = meter.measure(session).totalTokens
  assert.ok(initialTokens > 262144, `expected >262K tokens to reproduce deadlock, got ${initialTokens}`)

  // Verify overflow detector catches raw local 400 error even without DSH error code
  assert.equal(
    isContextOverflowError({
      message: 'Provider returned 400 Bad Request: This model maximum context length is 262144 tokens. However, your messages resulted in 262525 tokens.',
    }),
    true,
  )

  // Verify smart route selection refuses to send 262K back to the 256K local model!
  const chosenRoute = chooseSummarizerRoute({
    config: cfg,
    mainProvider: 'demo-provider',
    mainModel: 'local/qwen-256k-demo',
    mainContextWindow: 256000,
    spanTokens: 180000,
    isOverflow: true,
    mainRecentlyFailed: false,
  })
  assert.equal(chosenRoute.model, 'cloud/fast-1m-summarizer', 'must route overflowed 256K local model to 1M fallback summarizer!')
  assert.equal(chosenRoute.isFallback, true)

  // Scenario A: Fallback 1M summarizer succeeds
  const calledModels = []
  const mockLlmSuccess = {
    async *stream(opts) {
      calledModels.push(opts.model)
      yield { type: 'text-delta', index: 0, text: '## Goal\nLong-horizon simulation bot tuning.\n## Progress\nEvaluated module_v0..v11; best winrate 61%.\n## Next\nRun final regression check.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const engineA = new GgrcEngine({ llm: mockLlmSuccess, tokenMeter: meter, getConfig: () => cfg })
  const actionA = await engineA.handleRequestError({
    agent: { session },
    failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context_length_exceeded: 262525 > 262144' },
    signal: new AbortController().signal,
    next: async () => undefined,
  })

  assert.deepEqual(actionA, { kind: 'retry' }, 'must recover and tell agent loop to retry!')
  const tokensAfterA = meter.measure(session).totalTokens
  assert.ok(tokensAfterA < 100000, `expected dramatic reduction from ${initialTokens} -> <100K, got ${tokensAfterA}`)
  assert.ok(
    calledModels.every(m => m === 'cloud/fast-1m-summarizer'),
    `never sends overflowing history back to local 256K model; called=${JSON.stringify(calledModels)}`,
  )

  // Scenario B: ALL LLM endpoints fail / time out -> R3 Deterministic Extractive Fold guarantees 0% deadlock!
  const { session: sessB, meter: meterB } = createMockSession({
    provider: 'demo-provider',
    model: 'local/qwen-256k-demo',
    contextWindow: 256000,
    maxTokens: 0,
  })
  for (let i = 0; i < 10; i++) {
    appendTurn(sessB, {
      userText: `Offline test turn ${i} editing /workspace/bot/strategy_${i}.py\n` + 'context '.repeat(4500),
      assistantText: `Updated strategy_${i}.py\n` + 'detail '.repeat(4500),
    })
  }
  const tokensBeforeB = meterB.measure(sessB).totalTokens
  const mockLlmAllFail = {
    async *stream() {
      throw new Error('pi-ai stream idle timeout after 90000ms')
    },
  }
  const engineB = new GgrcEngine({ llm: mockLlmAllFail, tokenMeter: meterB, getConfig: () => cfg })
  const t0 = Date.now()
  const outcomeB = await engineB.runSafeguardCompaction({
    session: sessB,
    trigger: 'overflow',
    signal: new AbortController().signal,
  })
  const elapsedMs = Date.now() - t0

  assert.equal(outcomeB.compacted, true, 'R3 extractive fold MUST succeed even when all LLMs time out!')
  assert.equal(outcomeB.usedExtractiveFallback, true)
  assert.ok(outcomeB.tokensAfter < tokensBeforeB * 0.4, `R3 must reclaim >60% tokens (${tokensBeforeB} -> ${outcomeB.tokensAfter})`)
  assert.ok(elapsedMs < 2000, `R3 fallback must finish instantaneously, took ${elapsedMs}ms`)
})

// ---------------------------------------------------------------------------
// 7. Model-switch safety (1M -> 256K seamless pre-step protection)
// ---------------------------------------------------------------------------
test('Pre-step model-switch compacts seamlessly when switching from 1M model to tighter 256K local model', async () => {
  const { session, meter } = createMockSession({
    provider: 'demo-provider',
    model: 'cloud/frontier-1m-model',
    contextWindow: 1048576,
    maxTokens: 65536,
  })
  const cfg = normalizeGgrcConfig({
    workingBudgetTokens: 240000,
    modelRoutes: [
      { provider: 'demo-provider', model: 'cloud/frontier-1m-model', contextWindow: 1048576, maxTokens: 65536 },
      { provider: 'demo-provider', model: 'local/qwen-256k-demo', contextWindow: 256000, maxTokens: 0 },
    ],
  })

  for (let i = 0; i < 12; i++) {
    appendTurn(session, {
      userText: `Cloud work ${i}\n` + 'promptdata '.repeat(4000),
      assistantText: `Cloud reply ${i}\n` + 'replydata '.repeat(4000),
    })
  }
  const before = meter.measure(session).totalTokens
  assert.ok(before > 210000, `expected >210K tokens before switch, got ${before}`)

  const mockLlm = {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: 'Compact handoff summary for local model continuation.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const engine = new GgrcEngine({ llm: mockLlm, tokenMeter: meter, getConfig: () => cfg })

  await engine.handlePreStep({
    agent: { session },
    messages: [],
    signal: new AbortController().signal,
    modelSelection: { provider: 'demo-provider', model: 'local/qwen-256k-demo' },
    next: async () => ({ kind: 'enter', messages: [] }),
  })

  const after = meter.measure(session).totalTokens
  assert.ok(after < 120000, `model-switch must shrink context below local safe window (${before} -> ${after})`)
})

// ---------------------------------------------------------------------------
// 8. Cordis host plugin lifecycle: takes over all presets & cleanly restores on unload
// ---------------------------------------------------------------------------
test('Host plugin apply(ctx) disables legacy compaction-basic, patches compactNow across restarts, registers tools, and cleanly unloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ggrc-plugin-test-'))
  const cfgPath = join(dir, 'compaction.json')
  const statusPath = join(dir, 'compaction-applied.json')
  writeFileSync(cfgPath, JSON.stringify({ ...DEFAULT_GGRC_CONFIG, mode: 'ggrc', auto: true }), 'utf8')

  try {
    const registeredTools = new Map()
    const eventHandlers = new Map()
    const cleanupFns = []

    const sym1 = Symbol('compaction-standard')
    const store = {}
    let origCalled = 0
    const makeImpl = (autoFlag) => {
      const impl = {
        name: 'compaction',
        compactNow: async () => {
          origCalled += 1
          return { legacy: true }
        },
        ctx: {
          fiber: {
            entry: {
              options: { id: 'compaction-basic', config: { auto: autoFlag, thresholdRatio: 0.85 } },
              async update(patch) {
                // Simulate Cordis restarting the service with a brand new impl!
                store[sym1] = makeImpl(patch.config.auto)
                store[sym1].ctx.fiber.entry.options.config = patch.config
              },
            },
          },
        },
      }
      return impl
    }
    store[sym1] = makeImpl(true)

    const { session, meter } = createMockSession()
    const ctx = {
      llm: {},
      tokenMeter: meter,
      sessions: { flush: async () => {} },
      tools: {
        register(def) {
          registeredTools.set(def.name, def)
          return () => registeredTools.delete(def.name)
        },
      },
      agents: {},
      reflect: { store },
      logger: { info() {}, warn() {} },
      on(ev, fn) {
        if (!eventHandlers.has(ev)) eventHandlers.set(ev, [])
        eventHandlers.get(ev).push(fn)
        return () => {}
      },
      effect(factory) {
        const dispose = factory()
        if (typeof dispose === 'function') cleanupFns.push(dispose)
      },
    }

    apply(ctx, { configPath: cfgPath, statusPath })
    assert.ok(registeredTools.has('context_fold'))
    assert.ok(registeredTools.has('context_recall'))
    assert.equal(registeredTools.get('context_fold').isConcurrencySafe(), false)
    assert.equal(registeredTools.get('context_recall').isConcurrencySafe(), true)

    // Wait for initial preset sync timer (800ms)
    await new Promise(r => setTimeout(r, 1000))

    assert.equal(store[sym1].ctx.fiber.entry.options.config.auto, false, 'legacy compaction-basic must be set to auto:false')

    // Calling /compact (compactNow) on the restarted impl must route through GGRC, not legacy!
    const compactRes = await store[sym1].compactNow({ session }, new AbortController().signal)
    assert.equal(compactRes, null, 'empty session returns null cleanly through GGRC')
    assert.equal(origCalled, 0, 'legacy compactNow must not be called while GGRC is active')

    // Unload plugin -> tools unregistered & compactNow restored!
    for (const fn of cleanupFns) fn()
    assert.equal(registeredTools.size, 0, 'unloading must unregister both tools')
    const afterUnload = await store[sym1].compactNow({ session }, new AbortController().signal)
    assert.deepEqual(afterUnload, { legacy: true })
    assert.equal(origCalled, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('9. Execution Meter v1.1: short GREEN tasks stay silent, sparse cadence + elapsed + cache telemetry fire on long turns', async () => {
  const { session, meter } = createMockSession({
    provider: 'demo',
    model: 'demo-1m',
    contextWindow: 1_000_000,
    maxTokens: 32_000,
  })
  session.append('system/message', { message: { role: 'system', content: 'sys' } }, { surfaceOp: 'append' })
  session.append('user/message', { role: 'user', content: 'short task' }, { surfaceOp: 'append' })

  const cfg = normalizeGgrcConfig({
    workingBudgetTokens: 240_000,
    executionMeter: {
      enabled: true,
      minStepsToEmit: 5,
      emitEverySteps: 4,
      elapsedThresholdsSec: [45, 120],
      repeatLoopThreshold: 3,
      consecutiveFailureThreshold: 3,
    },
  })
  assert.equal(cfg.executionMeter.minStepsToEmit, DEFAULT_EXECUTION_METER_CONFIG.minStepsToEmit)

  const engine = new GgrcEngine({ llm: {}, tokenMeter: meter, getConfig: () => cfg })
  const t0 = 1_700_000_000_000
  engine.resetTurnMeter(session, t0)
  engine.recordUsageTelemetry(session, { inputTokens: 10_000, cacheReadTokens: 8_500 })

  // Steps 1..4 in GREEN zone with distinct tools and < 45s elapsed -> 100% silent (0 tokens)
  for (let i = 1; i <= 4; i++) {
    const msg = await engine.evaluatePostToolGauge(session, `tool_${i}`, {
      args: { query: `q${i}` },
      isError: false,
      nowMs: t0 + i * 3_000,
    })
    assert.equal(msg, undefined, `step ${i} must stay silent`)
  }

  // Step 5 hits minStepsToEmit -> emits sparse <execution-meter> with cache=85%
  const step5 = await engine.evaluatePostToolGauge(session, 'tool_5', {
    args: { query: 'q5' },
    isError: false,
    nowMs: t0 + 18_000,
  })
  assert.ok(step5, 'step 5 should emit sparse execution meter')
  assert.equal(step5.source?.kind, 'ggrc-execution-meter')
  const txt5 = step5.content[0].text
  assert.match(txt5, /<execution-meter>\[step=5 \| elapsed=18s \| ctx=\d+% .* \| cache=85%\]/)

  // Step 6 at 22s stays silent (between step 5 and 9, before 45s milestone)
  const step6 = await engine.evaluatePostToolGauge(session, 'tool_6', {
    args: { query: 'q6' },
    isError: false,
    nowMs: t0 + 22_000,
  })
  assert.equal(step6, undefined)

  // Step 7 crossing 45s elapsed milestone triggers elapsed-threshold meter
  const step7 = await engine.evaluatePostToolGauge(session, 'tool_7', {
    args: { query: 'q7' },
    isError: false,
    nowMs: t0 + 50_000,
  })
  assert.ok(step7, 'crossing 45s milestone should emit execution meter')
  assert.match(step7.content[0].text, /elapsed=50s/)
})

test('10. Execution Meter v1.1 Anti-Loop safeguard: detects repeat signatures and consecutive failures, resets cleanly on new turn', async () => {
  const { session, meter } = createMockSession({
    provider: 'demo',
    model: 'demo-1m',
    contextWindow: 1_000_000,
    maxTokens: 32_000,
  })
  session.append('system/message', { message: { role: 'system', content: 'sys' } }, { surfaceOp: 'append' })

  const cfg = normalizeGgrcConfig({
    executionMeter: {
      enabled: true,
      minStepsToEmit: 10,
      emitEverySteps: 4,
      elapsedThresholdsSec: [300],
      repeatLoopThreshold: 3,
      consecutiveFailureThreshold: 3,
    },
  })
  const engine = new GgrcEngine({ llm: {}, tokenMeter: meter, getConfig: () => cfg })
  const t0 = 1_700_000_000_000
  engine.resetTurnMeter(session, t0)

  // 3 identical tool calls -> triggers repeat-loop Alert immediately even below minStepsToEmit
  assert.equal(
    await engine.evaluatePostToolGauge(session, 'grep', { args: { pattern: 'foo', path: 'src' }, nowMs: t0 + 1_000 }),
    undefined,
  )
  assert.equal(
    await engine.evaluatePostToolGauge(session, 'grep', { args: { pattern: 'foo', path: 'src' }, nowMs: t0 + 2_000 }),
    undefined,
  )
  const loopAlert = await engine.evaluatePostToolGauge(session, 'grep', {
    args: { pattern: 'foo', path: 'src' },
    nowMs: t0 + 3_000,
  })
  assert.ok(loopAlert, '3 repetitive signatures must trigger repeat-loop alert')
  assert.match(loopAlert.content[0].text, /repetitive `grep` calls detected/)

  // New turn resets counters cleanly; 3 consecutive failures on distinct commands trigger failure alert
  engine.resetTurnMeter(session, t0 + 10_000)
  assert.equal(
    await engine.evaluatePostToolGauge(session, 'pwsh', { args: { command: 'cmd1' }, isError: true, nowMs: t0 + 11_000 }),
    undefined,
  )
  assert.equal(
    await engine.evaluatePostToolGauge(session, 'pwsh', { args: { command: 'cmd2' }, isError: true, nowMs: t0 + 12_000 }),
    undefined,
  )
  const failAlert = await engine.evaluatePostToolGauge(session, 'pwsh', {
    args: { command: 'cmd3' },
    isError: true,
    nowMs: t0 + 13_000,
  })
  assert.ok(failAlert, '3 consecutive failures must trigger failure convergence alert')
  assert.match(failAlert.content[0].text, /3 consecutive failures on `pwsh`/)

  // Direct unit check on evaluateExecutionMeter when disabled
  const disabledCfg = normalizeGgrcConfig({ executionMeter: { enabled: false } })
  const snap = await engine.resolveBudget(session)
  const dec = evaluateExecutionMeter({ snapshot: snap, config: disabledCfg, state: engine.getState(session), nowMs: t0 + 20_000 })
  assert.equal(dec.shouldEmit, false)
})
