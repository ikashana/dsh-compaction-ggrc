/**
 * Zero-Bloat Reversible Archive Recall (`context_recall`).
 *
 * Reads directly from DSH's immutable append-only session event log (`session.eventAt(seq)`),
 * so every offloaded `tool/result` receipt (`seq:<N>`) and every folded checkpoint (`fold-<id>`)
 * is 100% recoverable across restarts, forks, and resumptions — with zero external database!
 *
 * Anti-Rebloat Safeguards:
 * - Bounded `maxChars` (default 4000, hard cap 12000) with explicit `offset` pagination.
 * - Optional `query` substring/regex filter returning only matched windows with ±2 lines of context.
 */

import type { RecallMatch, SessionEventLike, SessionLike } from './types'
import { extractBlocksText, resolveToolNameForResult } from './surface-utils'
import { makeShortFoldId as makeShortFoldIdPlaceholder } from './fold'

const DEFAULT_MAX_CHARS = 4_000
const HARD_MAX_CHARS = 12_000

export interface RecallRequest {
  /** `"seq:145"`, `"fold-a1b2c3d4"`, full compactionId UUID, or `"all"` (search all archived items). */
  ref?: string
  /** Optional keyword or regex filter inside the archived content. */
  query?: string
  /** Character offset for pagination (default 0). */
  offset?: number
  /** Maximum characters to return (default 4000, capped at 12000). */
  maxChars?: number
  /** Max matching events when searching a fold or `"all"` (default 6, capped at 15). */
  limit?: number
}

export interface RecallResponse {
  readonly ref: string
  readonly mode: 'seq' | 'fold' | 'search'
  readonly totalArchivedEvents: number
  readonly matches: readonly RecallMatch[]
  readonly note?: string
}

function getRawEventContentText(ev: SessionEventLike): { role: string; text: string } {
  if (ev.type === 'user/message') {
    return { role: 'user', text: extractBlocksText(ev.data?.content ?? ev.data?.message?.content) }
  }
  if (ev.type === 'assistant/message') {
    return { role: 'assistant', text: extractBlocksText(ev.data?.message?.content) }
  }
  if (ev.type === 'tool/result') {
    return { role: 'tool', text: extractBlocksText(ev.data?.message?.content) }
  }
  if (ev.type === 'system/message') {
    return { role: 'system', text: extractBlocksText(ev.data?.message?.content) }
  }
  if (ev.type === 'developer/message') {
    return { role: 'developer', text: extractBlocksText(ev.data?.message?.content) }
  }
  return { role: ev.type, text: '' }
}

function sliceWithQuery(params: {
  text: string
  query?: string
  offset: number
  maxChars: number
}): { snippet: string; hasMore: boolean; nextOffset?: number; matchCount?: number } {
  const { text, query, offset, maxChars } = params
  const total = text.length

  if (!query || !query.trim()) {
    const start = Math.min(total, Math.max(0, offset))
    const end = Math.min(total, start + maxChars)
    const snippet = text.slice(start, end)
    const hasMore = end < total
    return {
      snippet,
      hasMore,
      ...(hasMore ? { nextOffset: end } : {}),
    }
  }

  const trimmed = query.trim()
  let matcher: RegExp
  try {
    matcher = new RegExp(trimmed, 'i')
  } catch {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    matcher = new RegExp(escaped, 'i')
  }

  const lines = text.split(/\r?\n/)
  const hitIndices: number[] = []
  for (let i = 0; i < lines.length; i += 1) {
    if (matcher.test(lines[i]!)) hitIndices.push(i)
  }
  if (hitIndices.length === 0) {
    return { snippet: '', hasMore: false, matchCount: 0 }
  }

  // Merge ±2 context line windows around hits
  const ranges: [number, number][] = []
  for (const idx of hitIndices) {
    const lo = Math.max(0, idx - 2)
    const hi = Math.min(lines.length - 1, idx + 2)
    if (ranges.length > 0 && lo <= ranges[ranges.length - 1]![1] + 1) {
      ranges[ranges.length - 1]![1] = Math.max(ranges[ranges.length - 1]![1], hi)
    } else {
      ranges.push([lo, hi])
    }
  }

  const hitSet = new Set<number>(hitIndices)
  const formatLine = (lineIdx: number, raw: string): string => {
    const prefix = `L${lineIdx + 1}: `
    if (!hitSet.has(lineIdx)) {
      return raw.length > 260 ? `${prefix}${raw.slice(0, 260)}…` : `${prefix}${raw}`
    }
    if (raw.length <= 600) return `${prefix}${raw}`
    const m = matcher.exec(raw)
    const pos = m?.index ?? 0
    const winStart = Math.max(0, pos - 180)
    const winEnd = Math.min(raw.length, pos + 420)
    const lead = winStart > 0 ? '…' : ''
    const trail = winEnd < raw.length ? '…' : ''
    return `${prefix}${lead}${raw.slice(winStart, winEnd)}${trail}`
  }

  const chunks: string[] = []
  let len = 0
  let truncated = false
  for (const [lo, hi] of ranges) {
    const block = lines
      .slice(lo, hi + 1)
      .map((line, i) => formatLine(lo + i, line))
      .join('\n')
    if (len + block.length > maxChars && chunks.length > 0) {
      truncated = true
      break
    }
    const piece = block.length > maxChars ? block.slice(0, maxChars) : block
    chunks.push(piece)
    len += piece.length + 6
    if (piece.length < block.length) {
      truncated = true
      break
    }
  }

  return {
    snippet: chunks.join('\n---\n'),
    hasMore: truncated,
    matchCount: hitIndices.length,
  }
}

/**
 * Find all shadowed/archived seqs from `compaction/summary` and `compaction/prune` records.
 */
function collectArchivedSeqs(session: SessionLike): {
  allArchived: number[]
  foldsById: Map<string, { compactionId: string; summarySeq: number; shadowedSeqs: number[] }>
} {
  const archivedSet = new Set<number>()
  const foldsById = new Map<string, { compactionId: string; summarySeq: number; shadowedSeqs: number[] }>()

  for (let seq = 0; seq <= session.seq; seq += 1) {
    const ev = session.eventAt(seq)
    if (!ev) continue
    if (ev.type === 'compaction/summary') {
      const shadowed = Array.isArray(ev.data?.shadowedSeqs)
        ? ev.data.shadowedSeqs.filter((n: unknown): n is number => typeof n === 'number')
        : []
      for (const s of shadowed) archivedSet.add(s)
      const cid = typeof ev.data?.compactionId === 'string' ? ev.data.compactionId : ''
      if (cid) {
        const shortId = makeShortFoldIdPlaceholder(cid)
        const rec = { compactionId: cid, summarySeq: ev.seq, shadowedSeqs: shadowed }
        foldsById.set(cid.toLowerCase(), rec)
        foldsById.set(shortId.toLowerCase(), rec)
      }
    } else if (ev.type === 'compaction/prune') {
      const shadowed = Array.isArray(ev.data?.shadowedSeqs)
        ? ev.data.shadowedSeqs.filter((n: unknown): n is number => typeof n === 'number')
        : []
      for (const s of shadowed) archivedSet.add(s)
    }
  }

  const allArchived = [...archivedSet].sort((a, b) => a - b)
  return { allArchived, foldsById }
}

export function executeRecall(session: SessionLike, req: RecallRequest): RecallResponse {
  const refRaw = (req.ref ?? 'all').trim() || 'all'
  const offset = typeof req.offset === 'number' && Number.isFinite(req.offset) && req.offset >= 0
    ? Math.floor(req.offset)
    : 0
  const maxChars = typeof req.maxChars === 'number' && Number.isFinite(req.maxChars) && req.maxChars > 0
    ? Math.min(HARD_MAX_CHARS, Math.max(200, Math.floor(req.maxChars)))
    : DEFAULT_MAX_CHARS
  const limit = typeof req.limit === 'number' && Number.isFinite(req.limit) && req.limit > 0
    ? Math.min(15, Math.max(1, Math.floor(req.limit)))
    : 6

  // Mode 1: exact sequence ref ("seq:145" or "145")
  const seqMatch = /^(?:seq:)?(\d+)$/i.exec(refRaw)
  if (seqMatch) {
    const seqNum = Number(seqMatch[1])
    const ev = session.eventAt(seqNum)
    if (!ev) {
      return {
        ref: refRaw,
        mode: 'seq',
        totalArchivedEvents: 0,
        matches: [],
        note: `No event found at seq ${seqNum}.`,
      }
    }
    const { role, text } = getRawEventContentText(ev)
    const toolName = ev.type === 'tool/result' ? resolveToolNameForResult(session, ev) : undefined
    const sliced = sliceWithQuery({ text, query: req.query, offset, maxChars })
    return {
      ref: `seq:${seqNum}`,
      mode: 'seq',
      totalArchivedEvents: 1,
      matches: [
        {
          seq: seqNum,
          eventType: ev.type,
          role,
          ...(toolName ? { toolName } : {}),
          totalChars: text.length,
          offset,
          snippet: sliced.snippet,
          hasMore: sliced.hasMore,
          ...(sliced.nextOffset !== undefined ? { nextOffset: sliced.nextOffset } : {}),
          ...(sliced.matchCount !== undefined ? { matchCount: sliced.matchCount } : {}),
        },
      ],
      ...(req.query && sliced.matchCount === 0
        ? { note: `Query ${JSON.stringify(req.query)} had 0 matches in seq:${seqNum} (${text.length} chars). Retry without query or with a broader keyword.` }
        : {}),
    }
  }

  const { allArchived, foldsById } = collectArchivedSeqs(session)

  // Mode 2: specific fold ref ("fold-xxxx" or compactionId UUID)
  const foldRec = foldsById.get(refRaw.toLowerCase())
  if (foldRec) {
    const targetSeqs = foldRec.shadowedSeqs
    const perEventBudget = Math.max(400, Math.floor(maxChars / Math.min(limit, Math.max(1, targetSeqs.length))))
    const matches: RecallMatch[] = []

    for (const seq of targetSeqs) {
      const ev = session.eventAt(seq)
      if (!ev) continue
      const { role, text } = getRawEventContentText(ev)
      if (!text) continue
      const toolName = ev.type === 'tool/result' ? resolveToolNameForResult(session, ev) : undefined

      if (req.query && req.query.trim()) {
        const sliced = sliceWithQuery({ text, query: req.query, offset: 0, maxChars: perEventBudget })
        if (!sliced.matchCount) continue
        matches.push({
          seq,
          eventType: ev.type,
          role,
          ...(toolName ? { toolName } : {}),
          totalChars: text.length,
          offset: 0,
          snippet: sliced.snippet,
          hasMore: sliced.hasMore,
          matchCount: sliced.matchCount,
        })
      } else {
        const sliced = sliceWithQuery({ text, offset, maxChars: perEventBudget })
        matches.push({
          seq,
          eventType: ev.type,
          role,
          ...(toolName ? { toolName } : {}),
          totalChars: text.length,
          offset,
          snippet: sliced.snippet,
          hasMore: sliced.hasMore,
          ...(sliced.nextOffset !== undefined ? { nextOffset: sliced.nextOffset } : {}),
        })
      }
      if (matches.length >= limit) break
    }

    return {
      ref: refRaw,
      mode: 'fold',
      totalArchivedEvents: targetSeqs.length,
      matches,
      ...(matches.length === 0
        ? {
          note: req.query
            ? `No matches for ${JSON.stringify(req.query)} inside ${refRaw} (${targetSeqs.length} archived events: seqs ${targetSeqs[0]}..${targetSeqs[targetSeqs.length - 1]}).`
            : `${refRaw} contains ${targetSeqs.length} archived events with no extractable text.`,
        }
        : {}),
    }
  }

  // Mode 3: global archive search (`ref="all"` or unrecognized ref treated as fallback search if query present)
  if (allArchived.length === 0) {
    return {
      ref: refRaw,
      mode: 'search',
      totalArchivedEvents: 0,
      matches: [],
      note: 'No archived or offloaded events exist in this session yet.',
    }
  }

  const effectiveQuery = req.query?.trim() || (refRaw !== 'all' ? refRaw : '')
  const perEventBudget = Math.max(500, Math.floor(maxChars / limit))
  const matches: RecallMatch[] = []

  // Search newest archived first (most likely relevant)
  for (let i = allArchived.length - 1; i >= 0; i -= 1) {
    const seq = allArchived[i]!
    const ev = session.eventAt(seq)
    if (!ev) continue
    const { role, text } = getRawEventContentText(ev)
    if (!text) continue
    const toolName = ev.type === 'tool/result' ? resolveToolNameForResult(session, ev) : undefined

    if (effectiveQuery) {
      const sliced = sliceWithQuery({ text, query: effectiveQuery, offset: 0, maxChars: perEventBudget })
      if (!sliced.matchCount) continue
      matches.push({
        seq,
        eventType: ev.type,
        role,
        ...(toolName ? { toolName } : {}),
        totalChars: text.length,
        offset: 0,
        snippet: sliced.snippet,
        hasMore: sliced.hasMore,
        matchCount: sliced.matchCount,
      })
    } else {
      matches.push({
        seq,
        eventType: ev.type,
        role,
        ...(toolName ? { toolName } : {}),
        totalChars: text.length,
        offset: 0,
        snippet: text.slice(0, Math.min(240, perEventBudget)),
        hasMore: text.length > 240,
        ...(text.length > 240 ? { nextOffset: 240 } : {}),
      })
    }
    if (matches.length >= limit) break
  }

  const foldList = [...new Set([...foldsById.values()].map(f => makeShortFoldIdPlaceholder(f.compactionId)))]
  return {
    ref: refRaw,
    mode: 'search',
    totalArchivedEvents: allArchived.length,
    matches,
    ...(matches.length === 0
      ? {
        note: `No matches found across ${allArchived.length} archived events. Known folds: ${foldList.join(', ') || 'none'}.`,
      }
      : {}),
  }
}
