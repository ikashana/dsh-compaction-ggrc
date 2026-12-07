/**
 * Model-facing `context_fold` and `context_recall` ToolDefinitions for DSH.
 *
 * Strictly obeys DSH's enforced JSON Schema subset (`assertSupportedJsonSchema`):
 * only `type`, `properties`, `required`, `additionalProperties`, `items`, `enum`,
 * `const`, `oneOf`, `description`, `title`, `default`, `examples` are used.
 *
 * `context_fold` is strictly exclusive (`isConcurrencySafe: () => false`) so it acts
 * as an ordering barrier while mutating the session surface.
 * `context_recall` is read-only and concurrency-safe (`isConcurrencySafe: () => true`).
 */

import type { FoldRangeInput, GgrcConfig, SessionGgrcState, SessionLike, TokenMeterLike } from './types'
import { executeBatchFold } from './fold'
import { executeRecall } from './recall'
import { offloadStaleToolReceipts } from './receipt'
import { buildTopFoldableSpans } from './spans'

export interface ToolRegistryHostDeps {
  getConfig(): GgrcConfig
  getState(session: SessionLike): SessionGgrcState
  getMeter(): TokenMeterLike
  resolveBudget(session: SessionLike): Promise<{
    provider: string
    model: string
    effectiveBudget: number
    retainTokens: number
    currentTokens: number
    contextWindow: number
    zone: string
  }>
  logger?: any
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {}
}

function parseIntOpt(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isInteger(val) && val >= 0) return val
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim())
  return undefined
}

export function createContextFoldTool(deps: ToolRegistryHostDeps): Record<string, unknown> {
  return {
    name: 'context_fold',
    description:
      'Fold one or more completed, obsolete conversation spans into compact reversible checkpoints in a single batch to free context budget and eliminate distraction. '
      + 'Every folded message remains archived verbatim in the session log and can be retrieved anytime via `context_recall`. '
      + 'Use at natural task milestones when `<context-gauge>` indicates YELLOW/ORANGE pressure (never mid-edit or prematurely). '
      + 'Set `offload_stale_receipts=true` to also replace old oversized tool outputs with compact receipts in the same batch.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        spans: {
          type: 'array',
          description:
            'List of disjoint spans to fold in one batch. Reference either `span_id` from `<context-gauge>` (e.g. "S1") or explicit `start_seq` & `end_seq`.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              span_id: {
                type: 'string',
                description: 'Span ID advertised by `<context-gauge>` (e.g. "S1", "S2").',
              },
              start_seq: {
                type: 'integer',
                description: 'Inclusive start sequence number (optional when `span_id` is supplied).',
              },
              end_seq: {
                type: 'integer',
                description: 'Inclusive end sequence number (optional when `span_id` is supplied).',
              },
              summary: {
                type: 'string',
                description:
                  'Concise, high-signal handoff summary preserving exact decisions, file paths, metrics, dead ends, and remaining constraints.',
              },
              label: {
                type: 'string',
                description: 'Optional short topic label for this folded checkpoint.',
              },
            },
            required: ['summary'],
          },
        },
        offload_stale_receipts: {
          type: 'boolean',
          description:
            'When true (default), also replace stale oversized tool results outside the recent working tail with compact reversible receipts in the same batch.',
        },
        list_spans: {
          type: 'boolean',
          description:
            'When true, only inspect and return the current top foldable spans and budget without modifying context.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          mode: { type: 'string', enum: ['folded', 'inspect', 'noop'] },
          tokens_before: { type: 'integer' },
          tokens_after: { type: 'integer' },
          tokens_saved: { type: 'integer' },
          budget_tokens: { type: 'integer' },
          receipts_offloaded: { type: 'integer' },
          folds: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                fold_id: { type: 'string' },
                start_seq: { type: 'integer' },
                end_seq: { type: 'integer' },
                nodes: { type: 'integer' },
                tokens_saved: { type: 'integer' },
              },
              required: ['fold_id', 'start_seq', 'end_seq', 'nodes', 'tokens_saved'],
            },
          },
          available_spans: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                span_id: { type: 'string' },
                start_seq: { type: 'integer' },
                end_seq: { type: 'integer' },
                tokens: { type: 'integer' },
                nodes: { type: 'integer' },
                label: { type: 'string' },
              },
              required: ['span_id', 'start_seq', 'end_seq', 'tokens', 'nodes', 'label'],
            },
          },
          warnings: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        required: [
          'ok',
          'mode',
          'tokens_before',
          'tokens_after',
          'tokens_saved',
          'budget_tokens',
          'receipts_offloaded',
          'folds',
          'available_spans',
          'warnings',
        ],
      },
      render(_args: unknown, val: any) {
        const lines: string[] = []
        if (val.mode === 'inspect') {
          lines.push(
            `Context status: ${val.tokens_before} / ${val.budget_tokens} tok (${Math.round((val.tokens_before / Math.max(1, val.budget_tokens)) * 100)}%).`,
          )
        } else {
          lines.push(
            `Fold complete: ${val.tokens_before} -> ${val.tokens_after} tok (reclaimed ${val.tokens_saved} tok; ${val.folds.length} fold(s), ${val.receipts_offloaded} receipt(s)).`,
          )
          for (const f of val.folds) {
            lines.push(`- ${f.fold_id}: seq=${f.start_seq}..${f.end_seq} (${f.nodes} nodes, -${f.tokens_saved} tok)`)
          }
        }
        if (val.available_spans.length > 0) {
          lines.push('Current foldable spans:')
          for (const sp of val.available_spans) {
            lines.push(`- ${sp.span_id}: seq=${sp.start_seq}..${sp.end_seq} (~${sp.tokens} tok, ${sp.nodes} nodes) — ${sp.label}`)
          }
        }
        if (val.warnings.length > 0) {
          lines.push('Notes: ' + val.warnings.join('; '))
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe() {
      return false
    },
    async execute(rawArgs: unknown, exec: any) {
      const session: SessionLike | undefined = exec?.agent?.session
      if (!session) {
        throw new Error('context_fold requires an active agent session')
      }
      const args = asRecord(rawArgs)
      const config = deps.getConfig()
      const meter = deps.getMeter()
      const state = deps.getState(session)
      const budgetBefore = await deps.resolveBudget(session)
      const tokensBefore = budgetBefore.currentTokens

      const rawSpans = Array.isArray(args.spans) ? args.spans : []
      const listOnly = args.list_spans === true || (rawSpans.length === 0 && args.offload_stale_receipts === false)

      if (listOnly) {
        const measurement = meter.measure(session)
        const spans = buildTopFoldableSpans({
          session,
          measurement,
          protectedTailTokens: Math.min(budgetBefore.retainTokens, Math.floor(budgetBefore.effectiveBudget * 0.2)),
          maxSpans: 6,
          minSpanTokens: 500,
        })
        state.lastSpans.clear()
        for (const sp of spans) state.lastSpans.set(sp.spanId, sp)
        return {
          ok: true,
          mode: 'inspect',
          tokens_before: tokensBefore,
          tokens_after: tokensBefore,
          tokens_saved: 0,
          budget_tokens: budgetBefore.effectiveBudget,
          receipts_offloaded: 0,
          folds: [],
          available_spans: spans.map(sp => ({
            span_id: sp.spanId,
            start_seq: sp.startSeq,
            end_seq: sp.endSeq,
            tokens: sp.tokens,
            nodes: sp.nodeCount,
            label: sp.label,
          })),
          warnings: [],
        }
      }

      const warnings: string[] = []
      let receiptsOffloaded = 0

      // 1. Optional batch fold of model-specified spans
      const parsedRanges: FoldRangeInput[] = []
      for (const item of rawSpans) {
        const rec = asRecord(item)
        const summary = typeof rec.summary === 'string' ? rec.summary.trim() : ''
        if (!summary) {
          warnings.push('skipped span with empty summary')
          continue
        }
        const spanId = typeof rec.span_id === 'string' ? rec.span_id.trim() : undefined
        const startSeq = parseIntOpt(rec.start_seq)
        const endSeq = parseIntOpt(rec.end_seq)
        const label = typeof rec.label === 'string' ? rec.label.trim() : undefined
        parsedRanges.push({
          ...(spanId ? { spanId } : {}),
          ...(startSeq !== undefined ? { startSeq } : {}),
          ...(endSeq !== undefined ? { endSeq } : {}),
          summary,
          ...(label ? { label } : {}),
        })
      }

      // Refresh span directory if empty and caller used span_id
      if (state.lastSpans.size === 0 && parsedRanges.some(r => r.spanId)) {
        const measurement = meter.measure(session)
        const spans = buildTopFoldableSpans({
          session,
          measurement,
          protectedTailTokens: Math.min(budgetBefore.retainTokens, Math.floor(budgetBefore.effectiveBudget * 0.2)),
          maxSpans: 6,
          minSpanTokens: 500,
        })
        for (const sp of spans) state.lastSpans.set(sp.spanId, sp)
      }

      const batchRes = parsedRanges.length > 0
        ? executeBatchFold({
            session,
            meter,
            ranges: parsedRanges,
            spanDirectory: state.lastSpans,
            provider: budgetBefore.provider,
            model: budgetBefore.model,
          })
        : { landed: [], skipped: [], totalTokensSaved: 0, totalNodesShadowed: 0 }

      for (const sk of batchRes.skipped) warnings.push(sk.reason)

      // 2. Optional zero-LLM receipt offload of remaining stale oversized tool results
      const shouldOffloadReceipts = args.offload_stale_receipts !== false
      if (shouldOffloadReceipts) {
        const receiptRes = offloadStaleToolReceipts({
          session,
          meter,
          config,
        })
        receiptsOffloaded = receiptRes.pruned.length
        if (receiptsOffloaded > 0) {
          state.receiptCount += receiptsOffloaded
          state.totalTokensReclaimed += receiptRes.tokensSaved
        }
      }

      const budgetAfter = await deps.resolveBudget(session)
      const tokensAfter = budgetAfter.currentTokens
      const tokensSaved = Math.max(0, tokensBefore - tokensAfter)

      if (batchRes.landed.length > 0 || receiptsOffloaded > 0) {
        state.foldCount += batchRes.landed.length
        state.lastFoldStep = state.stepCounter
        state.lastGaugeBucket = 0
        state.lastGaugeGeneration = session.surface.replaceGeneration
        state.totalTokensReclaimed += batchRes.totalTokensSaved
      }

      // Refresh span directory after mutation
      const postMeasurement = meter.measure(session)
      const remainingSpans = buildTopFoldableSpans({
        session,
        measurement: postMeasurement,
        protectedTailTokens: Math.min(budgetAfter.retainTokens, Math.floor(budgetAfter.effectiveBudget * 0.2)),
        maxSpans: 5,
        minSpanTokens: 800,
      })
      state.lastSpans.clear()
      for (const sp of remainingSpans) state.lastSpans.set(sp.spanId, sp)

      return {
        ok: batchRes.landed.length > 0 || receiptsOffloaded > 0 || warnings.length === 0,
        mode: batchRes.landed.length > 0 || receiptsOffloaded > 0 ? 'folded' : 'noop',
        tokens_before: tokensBefore,
        tokens_after: tokensAfter,
        tokens_saved: tokensSaved,
        budget_tokens: budgetAfter.effectiveBudget,
        receipts_offloaded: receiptsOffloaded,
        folds: batchRes.landed.map(f => ({
          fold_id: f.foldId,
          start_seq: f.startSeq,
          end_seq: f.endSeq,
          nodes: f.shadowedCount,
          tokens_saved: f.tokensSaved,
        })),
        available_spans: remainingSpans.map(sp => ({
          span_id: sp.spanId,
          start_seq: sp.startSeq,
          end_seq: sp.endSeq,
          tokens: sp.tokens,
          nodes: sp.nodeCount,
          label: sp.label,
        })),
        warnings,
      }
    },
  }
}

export function createContextRecallTool(deps: ToolRegistryHostDeps): Record<string, unknown> {
  return {
    name: 'context_recall',
    description:
      'Retrieve verbatim archived originals that were previously offloaded to a `[GGRC-RECEIPT ref=seq:<N>]` or folded into a `[GGRC-FOLD id=fold-<id>]` checkpoint. '
      + 'Supports exact `ref` lookup, regex/keyword `query` filtering with context lines, and bounded `offset`/`max_chars` pagination so recalling never re-bloats the context window.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ref: {
          type: 'string',
          description:
            'Archive target: `"seq:<N>"` for an offloaded tool result/message, `"fold-<id>"` for a folded checkpoint, or `"all"` to search across all archived events.',
        },
        query: {
          type: 'string',
          description: 'Optional substring or regex to filter matching lines (±2 lines context). Strongly recommended for large outputs.',
        },
        offset: {
          type: 'integer',
          description: 'Character offset for paginated reading when `query` is omitted (default 0).',
        },
        max_chars: {
          type: 'integer',
          description: 'Maximum characters to return (default 4000, hard cap 12000).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum archived events to return when searching a fold or `"all"` (default 6, cap 15).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ref: { type: 'string' },
          mode: { type: 'string', enum: ['seq', 'fold', 'search'] },
          total_archived_events: { type: 'integer' },
          matches: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                seq: { type: 'integer' },
                event_type: { type: 'string' },
                role: { type: 'string' },
                tool_name: { type: 'string' },
                total_chars: { type: 'integer' },
                offset: { type: 'integer' },
                snippet: { type: 'string' },
                has_more: { type: 'boolean' },
                next_offset: { type: 'integer' },
                match_count: { type: 'integer' },
              },
              required: ['seq', 'event_type', 'role', 'total_chars', 'offset', 'snippet', 'has_more'],
            },
          },
          note: { type: 'string' },
        },
        required: ['ref', 'mode', 'total_archived_events', 'matches'],
      },
      render(_args: unknown, val: any) {
        const lines: string[] = [
          `Recall (${val.mode} ref=${val.ref}, archived=${val.total_archived_events}, returned=${val.matches.length}):`,
        ]
        for (const m of val.matches) {
          const tag = m.tool_name ? ` ${m.tool_name}` : ''
          const meta = m.match_count !== undefined
            ? `matches=${m.match_count}, total=${m.total_chars} chars`
            : `offset=${m.offset}/${m.total_chars}${m.has_more && m.next_offset !== undefined ? `, next_offset=${m.next_offset}` : ''}`
          lines.push(`\n--- [seq:${m.seq} ${m.role}${tag} | ${meta}] ---\n${m.snippet}`)
        }
        if (val.note) lines.push(`\nNote: ${val.note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe() {
      return true
    },
    async execute(rawArgs: unknown, exec: any) {
      const session: SessionLike | undefined = exec?.agent?.session
      if (!session) {
        throw new Error('context_recall requires an active agent session')
      }
      const args = asRecord(rawArgs)
      const state = deps.getState(session)
      state.recallCount += 1

      const res = executeRecall(session, {
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        query: typeof args.query === 'string' ? args.query : undefined,
        offset: parseIntOpt(args.offset),
        maxChars: parseIntOpt(args.max_chars),
        limit: parseIntOpt(args.limit),
      })

      return {
        ref: res.ref,
        mode: res.mode,
        total_archived_events: res.totalArchivedEvents,
        matches: res.matches.map(m => ({
          seq: m.seq,
          event_type: m.eventType,
          role: m.role,
          ...(m.toolName ? { tool_name: m.toolName } : {}),
          total_chars: m.totalChars,
          offset: m.offset,
          snippet: m.snippet,
          has_more: m.hasMore,
          ...(m.nextOffset !== undefined ? { next_offset: m.nextOffset } : {}),
          ...(m.matchCount !== undefined ? { match_count: m.matchCount } : {}),
        })),
        ...(res.note ? { note: res.note } : {}),
      }
    },
  }
}
