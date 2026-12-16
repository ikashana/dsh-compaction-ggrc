// dsh-compaction-ggrc-repo/src/index.ts
import { existsSync as existsSync2, mkdirSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// dsh-compaction-ggrc-repo/src/config.ts
import { existsSync, readFileSync } from "node:fs";
var DEFAULT_COMPACTION_CONFIG_PATH = process.env.DSH_GGRC_CONFIG || "";
var DEFAULT_COMPACTION_STATUS_PATH = process.env.DSH_GGRC_STATUS || "";
var DEFAULT_EXECUTION_METER_CONFIG = {
  enabled: true,
  minStepsToEmit: 5,
  emitEverySteps: 4,
  elapsedThresholdsSec: [45, 120, 300],
  repeatLoopThreshold: 3,
  consecutiveFailureThreshold: 3
};
var DEFAULT_GGRC_CONFIG = {
  auto: true,
  mode: "ggrc",
  workingBudgetTokens: 24e4,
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
  retainTokens: 32e3,
  summarizationProvider: "",
  summarizationModel: "",
  fallbackSummarizerProvider: "",
  fallbackSummarizerModel: "",
  summarizerTimeoutMs: 9e4,
  maxOverflowRetries: 3,
  enableModelTools: true,
  modelRoutes: [],
  executionMeter: { ...DEFAULT_EXECUTION_METER_CONFIG }
};
function clampInt(val, fallback, min, max) {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, Math.round(val)));
}
function clampRatio(val, fallback, min, max) {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, val));
}
function cleanStr(val, fallback = "") {
  return typeof val === "string" ? val.trim() : fallback;
}
function normalizeRoutes(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item;
    const provider = cleanStr(rec.provider);
    const model = cleanStr(rec.model);
    const cw = typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow) ? Math.floor(rec.contextWindow) : 0;
    if (!provider || !model || cw <= 0) continue;
    const key = `${provider}\0${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const maxTokens = typeof rec.maxTokens === "number" && Number.isFinite(rec.maxTokens) && rec.maxTokens > 0 ? Math.floor(rec.maxTokens) : 0;
    out.push({ provider, model, contextWindow: cw, maxTokens });
  }
  return out;
}
function normalizeExecutionMeter(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawThresholds = Array.isArray(src.elapsedThresholdsSec) ? src.elapsedThresholdsSec.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 10).map((v) => Math.round(v)).sort((a, b) => a - b) : DEFAULT_EXECUTION_METER_CONFIG.elapsedThresholdsSec;
  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_EXECUTION_METER_CONFIG.enabled,
    minStepsToEmit: clampInt(src.minStepsToEmit, DEFAULT_EXECUTION_METER_CONFIG.minStepsToEmit, 2, 20),
    emitEverySteps: clampInt(src.emitEverySteps, DEFAULT_EXECUTION_METER_CONFIG.emitEverySteps, 2, 16),
    elapsedThresholdsSec: rawThresholds.length > 0 ? rawThresholds : [...DEFAULT_EXECUTION_METER_CONFIG.elapsedThresholdsSec],
    repeatLoopThreshold: clampInt(src.repeatLoopThreshold, DEFAULT_EXECUTION_METER_CONFIG.repeatLoopThreshold, 2, 8),
    consecutiveFailureThreshold: clampInt(
      src.consecutiveFailureThreshold,
      DEFAULT_EXECUTION_METER_CONFIG.consecutiveFailureThreshold,
      2,
      8
    )
  };
}
function normalizeGgrcConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  let workingBudgetTokens = DEFAULT_GGRC_CONFIG.workingBudgetTokens;
  if (typeof src.workingBudgetTokens === "number" && Number.isFinite(src.workingBudgetTokens)) {
    workingBudgetTokens = clampInt(src.workingBudgetTokens, DEFAULT_GGRC_CONFIG.workingBudgetTokens, 8e3, 15e5);
  } else if (typeof src.thresholdTokens === "number" && Number.isFinite(src.thresholdTokens)) {
    workingBudgetTokens = clampInt(src.thresholdTokens, DEFAULT_GGRC_CONFIG.workingBudgetTokens, 8e3, 15e5);
  }
  const greenCeilingRatio = clampRatio(src.greenCeilingRatio, DEFAULT_GGRC_CONFIG.greenCeilingRatio, 0.25, 0.8);
  const yellowCeilingRatio = clampRatio(
    src.yellowCeilingRatio,
    Math.max(greenCeilingRatio + 0.1, DEFAULT_GGRC_CONFIG.yellowCeilingRatio),
    greenCeilingRatio + 0.05,
    0.9
  );
  const redTriggerRatio = clampRatio(
    src.redTriggerRatio,
    Math.max(yellowCeilingRatio + 0.06, DEFAULT_GGRC_CONFIG.redTriggerRatio),
    yellowCeilingRatio + 0.03,
    0.95
  );
  const targetPostCompactRatio = clampRatio(
    src.targetPostCompactRatio,
    DEFAULT_GGRC_CONFIG.targetPostCompactRatio,
    0.12,
    Math.max(0.15, greenCeilingRatio - 0.08)
  );
  const sumProvider = cleanStr(src.summarizationProvider);
  const sumModel = cleanStr(src.summarizationModel);
  const fbProvider = cleanStr(src.fallbackSummarizerProvider, DEFAULT_GGRC_CONFIG.fallbackSummarizerProvider);
  const fbModel = cleanStr(src.fallbackSummarizerModel, DEFAULT_GGRC_CONFIG.fallbackSummarizerModel);
  return {
    auto: typeof src.auto === "boolean" ? src.auto : DEFAULT_GGRC_CONFIG.auto,
    mode: src.mode === "legacy" ? "legacy" : "ggrc",
    workingBudgetTokens,
    greenCeilingRatio,
    yellowCeilingRatio,
    redTriggerRatio,
    targetPostCompactRatio,
    cooldownSteps: clampInt(src.cooldownSteps, DEFAULT_GGRC_CONFIG.cooldownSteps, 1, 30),
    bucketStepPct: clampInt(src.bucketStepPct, DEFAULT_GGRC_CONFIG.bucketStepPct, 5, 25),
    receiptThresholdChars: clampInt(src.receiptThresholdChars, DEFAULT_GGRC_CONFIG.receiptThresholdChars, 800, 32e3),
    receiptKeepRecentSteps: clampInt(src.receiptKeepRecentSteps, DEFAULT_GGRC_CONFIG.receiptKeepRecentSteps, 1, 20),
    receiptHeadChars: clampInt(src.receiptHeadChars, DEFAULT_GGRC_CONFIG.receiptHeadChars, 120, 4096),
    receiptTailChars: clampInt(src.receiptTailChars, DEFAULT_GGRC_CONFIG.receiptTailChars, 80, 2048),
    retainTokens: clampInt(src.retainTokens, DEFAULT_GGRC_CONFIG.retainTokens, 2e3, 2e5),
    summarizationProvider: sumProvider && sumModel ? sumProvider : "",
    summarizationModel: sumProvider && sumModel ? sumModel : "",
    fallbackSummarizerProvider: fbProvider && fbModel ? fbProvider : "",
    fallbackSummarizerModel: fbProvider && fbModel ? fbModel : "",
    summarizerTimeoutMs: clampInt(src.summarizerTimeoutMs, DEFAULT_GGRC_CONFIG.summarizerTimeoutMs, 1e4, 3e5),
    maxOverflowRetries: clampInt(src.maxOverflowRetries, DEFAULT_GGRC_CONFIG.maxOverflowRetries, 1, 5),
    enableModelTools: typeof src.enableModelTools === "boolean" ? src.enableModelTools : true,
    modelRoutes: normalizeRoutes(src.modelRoutes ?? src.largeWindowRoutes),
    executionMeter: normalizeExecutionMeter(src.executionMeter)
  };
}
function loadGgrcConfigFromDisk(filePath = DEFAULT_COMPACTION_CONFIG_PATH, overrides) {
  let fileObj = {};
  if (filePath) {
    try {
      if (existsSync(filePath)) {
        const parsed = JSON.parse(readFileSync(filePath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          fileObj = parsed;
        }
      }
    } catch {
    }
  }
  return normalizeGgrcConfig({ ...fileObj, ...overrides ?? {} });
}
function findRouteMeta(config, provider, model) {
  return config.modelRoutes.find((r) => r.provider === provider && r.model === model);
}
function computeBudgetSnapshot(params) {
  const { config, provider, model, currentTokens } = params;
  const contextWindow = Math.max(4096, Math.floor(params.contextWindow));
  const rawMaxOut = typeof params.declaredMaxOutput === "number" && Number.isFinite(params.declaredMaxOutput) && params.declaredMaxOutput > 0 ? Math.floor(params.declaredMaxOutput) : 0;
  const defaultReserve = Math.min(16384, Math.max(2048, Math.floor(contextWindow * 0.08)));
  const reservedOutput = rawMaxOut > 0 ? Math.min(rawMaxOut, Math.floor(contextWindow * 0.35)) : defaultReserve;
  const safetyMargin = Math.min(16384, Math.max(1024, Math.floor(contextWindow * 0.05)));
  const physicalSafeWindow = Math.max(
    Math.floor(contextWindow * 0.5),
    contextWindow - reservedOutput - safetyMargin
  );
  const effectiveBudget = Math.max(
    4096,
    Math.min(physicalSafeWindow, config.workingBudgetTokens)
  );
  const greenTokens = Math.floor(effectiveBudget * config.greenCeilingRatio);
  const yellowTokens = Math.floor(effectiveBudget * config.yellowCeilingRatio);
  const redTokens = Math.min(
    Math.floor(effectiveBudget * config.redTriggerRatio),
    Math.floor(physicalSafeWindow * 0.88)
  );
  const targetTokens = Math.max(
    1024,
    Math.min(Math.floor(effectiveBudget * config.targetPostCompactRatio), Math.floor(redTokens * 0.55))
  );
  const retainTokens = Math.max(
    1024,
    Math.min(config.retainTokens, Math.floor(targetTokens * 0.85))
  );
  const safeCurrent = Math.max(0, Math.floor(currentTokens));
  const ratio = safeCurrent / effectiveBudget;
  const physicalRatio = safeCurrent / physicalSafeWindow;
  let zone;
  if (safeCurrent >= redTokens || physicalRatio >= 0.88) {
    zone = "red";
  } else if (safeCurrent >= yellowTokens || physicalRatio >= 0.78) {
    zone = "orange";
  } else if (safeCurrent >= greenTokens || physicalRatio >= 0.58) {
    zone = "yellow";
  } else {
    zone = "green";
  }
  const effectivePct = Math.min(100, Math.round(Math.max(ratio, physicalRatio) * 100));
  const step = Math.max(5, config.bucketStepPct);
  const bucketPct = zone === "green" ? 0 : zone === "red" ? Math.max(90, Math.floor(effectivePct / 5) * 5) : Math.floor(effectivePct / step) * step;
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
    retainTokens
  };
}

// dsh-compaction-ggrc-repo/src/fold.ts
import { randomUUID as randomUUID2 } from "node:crypto";

// dsh-compaction-ggrc-repo/src/surface-utils.ts
import { randomUUID } from "node:crypto";
var GGRC_RECEIPT_MARKER = "[GGRC-RECEIPT ";
var GGRC_FOLD_MARKER = "[GGRC-FOLD ";
function deepFreezeObj(value) {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeObj(item);
  } else {
    for (const key of Object.keys(value)) {
      deepFreezeObj(value[key]);
    }
  }
  return value;
}
function createFrozenUserMessage(params) {
  const blocks = params.content ?? [{ type: "text", text: params.text }];
  return deepFreezeObj(structuredClone({
    id: randomUUID(),
    role: "user",
    content: blocks,
    source: params.source
  }));
}
function freezeClonedMessage(message) {
  return deepFreezeObj(structuredClone(message));
}
function codePointLength(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 55296 && code <= 56319 && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 56320 && next <= 57343) i += 1;
    }
    count += 1;
  }
  return count;
}
function sliceCodePoints(text, start, end) {
  const pts = Array.from(text);
  return pts.slice(start, end).join("");
}
function extractBlocksText(blocks) {
  if (typeof blocks === "string") return blocks;
  if (!Array.isArray(blocks)) return "";
  const parts = [];
  for (const b of blocks) {
    if (typeof b === "string") {
      parts.push(b);
    } else if (b && typeof b === "object") {
      const rec = b;
      if (rec.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      } else if (rec.type === "tool-call" && typeof rec.name === "string") {
        const argsStr = typeof rec.arguments === "string" ? rec.arguments.slice(0, 180) : JSON.stringify(rec.arguments ?? {}).slice(0, 180);
        parts.push(`[call ${rec.name}(${argsStr})]`);
      } else if (rec.type === "thinking" && typeof rec.text === "string") {
      } else if (rec.type === "image") {
        parts.push("[image]");
      }
    }
  }
  return parts.join("\n");
}
function extractEventText(session, event) {
  try {
    const msg = session.deriveEventMessage(event);
    if (msg && msg.content !== void 0) return extractBlocksText(msg.content);
  } catch {
  }
  const data = event.data;
  if (!data) return "";
  if (Array.isArray(data.content)) return extractBlocksText(data.content);
  if (data.message && Array.isArray(data.message.content)) return extractBlocksText(data.message.content);
  return "";
}
function estimateTextTokens(text) {
  if (!text) return 0;
  let asciiChars = 0;
  let cjkChars = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c > 11904) cjkChars += 1;
    else asciiChars += 1;
  }
  return Math.max(1, Math.ceil(asciiChars / 4 + cjkChars * 0.72));
}
function estimateMessageSafe(meter, message) {
  if (meter && typeof meter.estimateMessage === "function") {
    try {
      return meter.estimateMessage(message);
    } catch {
    }
  }
  return estimateTextTokens(extractBlocksText(message?.content)) + 12;
}
function firstCompactableSurfaceIndex(session) {
  const nodes = session.surface.nodes;
  if (nodes.length === 0) return 0;
  const head = session.eventAt(nodes[0]);
  return head?.type === "system/message" ? 1 : 0;
}
function toolCallDelta(event) {
  if (!event) return 0;
  if (event.type === "assistant/message") {
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) return 0;
    let count = 0;
    for (const block of content) {
      if (block && typeof block === "object" && block.type === "tool-call") count += 1;
    }
    return count;
  }
  if (event.type === "tool/result") return -1;
  return 0;
}
function analyzeSurfaceBalance(session) {
  const nodes = [...session.surface.nodes];
  const firstCompactableIdx = firstCompactableSurfaceIndex(session);
  const indexBySeq = /* @__PURE__ */ new Map();
  const cutBalanced = [true];
  let inFlight = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const seq = nodes[i];
    indexBySeq.set(seq, i);
    const ev = session.eventAt(seq);
    inFlight = Math.max(0, inFlight + toolCallDelta(ev));
    cutBalanced.push(inFlight === 0);
  }
  let closedEndIdx = nodes.length;
  while (closedEndIdx > firstCompactableIdx && !cutBalanced[closedEndIdx]) {
    closedEndIdx -= 1;
  }
  return {
    nodes,
    firstCompactableIdx,
    cutBalanced,
    closedEndIdx,
    indexBySeq
  };
}
function resolveBalancedRange(balance, requestedStartSeq, requestedEndSeq, allowSnap = true) {
  const { nodes, firstCompactableIdx, cutBalanced, closedEndIdx, indexBySeq } = balance;
  let startIdx = indexBySeq.get(requestedStartSeq);
  let endIdx = indexBySeq.get(requestedEndSeq);
  if (startIdx === void 0) {
    if (!allowSnap) return { error: `start_seq ${requestedStartSeq} is not on the current surface` };
    startIdx = nodes.findIndex((s, idx) => idx >= firstCompactableIdx && idx < closedEndIdx && s >= requestedStartSeq);
    if (startIdx === -1) return { error: `start_seq ${requestedStartSeq} is not on the current surface` };
  }
  if (endIdx === void 0) {
    if (!allowSnap) return { error: `end_seq ${requestedEndSeq} is not on the current surface` };
    for (let i = closedEndIdx - 1; i >= firstCompactableIdx; i -= 1) {
      if (nodes[i] <= requestedEndSeq) {
        endIdx = i;
        break;
      }
    }
    if (endIdx === void 0) return { error: `end_seq ${requestedEndSeq} is not on the current surface` };
  }
  const origStart = startIdx;
  const origEnd = endIdx;
  if (startIdx < firstCompactableIdx) {
    if (!allowSnap) return { error: "range includes protected system head" };
    startIdx = firstCompactableIdx;
  }
  if (endIdx >= closedEndIdx) {
    if (!allowSnap) return { error: "range overlaps currently open tool-call step" };
    endIdx = closedEndIdx - 1;
  }
  if (startIdx > endIdx) {
    return { error: `empty or reversed range (${requestedStartSeq}..${requestedEndSeq})` };
  }
  while (startIdx > firstCompactableIdx && !cutBalanced[startIdx]) {
    startIdx -= 1;
  }
  while (startIdx <= endIdx && !cutBalanced[startIdx]) {
    startIdx += 1;
  }
  let endCut = endIdx + 1;
  while (endCut < closedEndIdx && !cutBalanced[endCut]) {
    endCut += 1;
  }
  if (!cutBalanced[endCut]) {
    endCut = endIdx + 1;
    while (endCut > startIdx && !cutBalanced[endCut]) {
      endCut -= 1;
    }
  }
  endIdx = endCut - 1;
  if (startIdx < firstCompactableIdx || endIdx >= closedEndIdx || startIdx > endIdx) {
    return { error: `cannot find a tool-pairing balanced span covering ${requestedStartSeq}..${requestedEndSeq}` };
  }
  if (!cutBalanced[startIdx] || !cutBalanced[endIdx + 1]) {
    return { error: `boundaries ${nodes[startIdx]}..${nodes[endIdx]} are not tool-pairing balanced` };
  }
  return {
    startSeq: nodes[startIdx],
    endSeq: nodes[endIdx],
    startIdx,
    endIdx,
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1),
    snapped: startIdx !== origStart || endIdx !== origEnd
  };
}
function inspectCompactionLock(session) {
  let openTurn = null;
  let openTurnKnown = false;
  let unmatchedStartSeq;
  let lockKnown = false;
  let latestEndSeedSeq;
  for (let seq = session.seq; seq >= 0; seq -= 1) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    if (latestEndSeedSeq === void 0 && ev.type === "session/end-seed") {
      latestEndSeedSeq = ev.seq;
    }
    if (!lockKnown) {
      if (ev.type === "compaction/start") {
        unmatchedStartSeq = ev.seq;
        lockKnown = true;
      } else if (ev.type === "compaction/end") {
        lockKnown = true;
      }
    }
    if (!openTurnKnown) {
      if (ev.type === "turn/start") {
        openTurn = typeof ev.data?.turn === "number" ? ev.data.turn : null;
        openTurnKnown = true;
      } else if (ev.type === "turn/end") {
        openTurnKnown = true;
      }
    }
    if (openTurnKnown && lockKnown && latestEndSeedSeq !== void 0) break;
  }
  const hasActiveLock = unmatchedStartSeq !== void 0 && (latestEndSeedSeq === void 0 || unmatchedStartSeq > latestEndSeedSeq);
  return {
    openTurn,
    hasActiveLock,
    ...hasActiveLock ? { activeStartSeq: unmatchedStartSeq } : {}
  };
}
function extractHighSignalAnchors(text, maxAnchors = 6) {
  if (!text) return [];
  const anchors = [];
  const seen = /* @__PURE__ */ new Set();
  const push = (val) => {
    const trimmed = val.trim().replace(/[,.;:)\]]+$/, "");
    if (!trimmed || trimmed.length < 3 || trimmed.length > 90) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    anchors.push(trimmed);
  };
  const pathRe = /(?:[A-Za-z]:\\[^\s"'<>|]{3,80}|(?:\/[\w.-]+){2,6}(?:\.[a-zA-Z0-9]{1,8})?|\b[\w.-]+\.(?:ts|tsx|js|mjs|py|json|yml|yaml|md|log|csv|sql)\b)/g;
  for (const m of text.matchAll(pathRe)) {
    push(m[0]);
    if (anchors.length >= maxAnchors) return anchors;
  }
  const errRe = /\b(?:exit code[:\s]*\d+|HTTP\s+[45]\d\d|[A-Z][A-Za-z0-9_]*Error|CONTEXT_WINDOW_EXCEEDED|TIMEOUT|ENOENT|EPERM|PASS|FAIL)\b/g;
  for (const m of text.matchAll(errRe)) {
    push(m[0]);
    if (anchors.length >= maxAnchors) return anchors;
  }
  const metricRe = /\b(?:score|elo|winrate|accuracy|f1|pass|tokens?|loss|ms)\s*[:=]\s*[-+]?\d+(?:\.\d+)?%?/gi;
  for (const m of text.matchAll(metricRe)) {
    push(m[0]);
    if (anchors.length >= maxAnchors) return anchors;
  }
  return anchors;
}
function isContextOverflowError(failureOrError) {
  if (!failureOrError) return false;
  const rec = failureOrError;
  if (rec.code === "CONTEXT_WINDOW_EXCEEDED") return true;
  const msg = String(rec.message ?? failureOrError);
  return /context_length_exceeded|context window|maximum context length|prompt \(\d+ tokens\) leaves no room|too many tokens|exceeds.*context|request too large|413/i.test(msg);
}
function resolveToolNameForResult(session, resultEvent) {
  const callId = resultEvent.data?.message?.toolCallId ?? resultEvent.data?.message?.source?.callId;
  if (!callId) return "tool";
  const sources = resultEvent.sourceEventSeqs;
  if (Array.isArray(sources)) {
    for (const seq of sources) {
      const ev = session.eventAt(seq);
      if (ev?.type === "tool/call" && typeof ev.data?.name === "string") return ev.data.name;
    }
  }
  for (let seq = resultEvent.seq - 1; seq >= Math.max(0, resultEvent.seq - 40); seq -= 1) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    if (ev.type === "tool/call" && ev.data?.callId === callId && typeof ev.data?.name === "string") {
      return ev.data.name;
    }
    if (ev.type === "assistant/message") {
      const content = ev.data?.message?.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b && b.type === "tool-call" && b.id === callId && typeof b.name === "string") {
            return b.name;
          }
        }
      }
    }
  }
  return "tool";
}

// dsh-compaction-ggrc-repo/src/fold.ts
var CHECKPOINT_PREAMBLE = "This is a reversible context checkpoint condensing an earlier span of the conversation. Treat captured facts as established background and continue directly without restating them. Every shadowed message remains archived verbatim in the session log and can be inspected on demand via context_recall.";
function makeShortFoldId(compactionId) {
  return `fold-${compactionId.replace(/-/g, "").slice(0, 8)}`;
}
function buildCheckpointMessage(params) {
  const {
    compactionId,
    foldId,
    startSeq,
    endSeq,
    shadowedCount,
    shadowedTokens,
    summaryText,
    label,
    anchors,
    sourceCommandId
  } = params;
  const headerParts = [
    `${GGRC_FOLD_MARKER}id=${foldId}`,
    `seqs=${startSeq}..${endSeq}`,
    `nodes=${shadowedCount}`,
    `reclaimed\u2248${shadowedTokens}tok`
  ];
  if (label) headerParts.push(`topic=${JSON.stringify(label.slice(0, 64))}`);
  const headerLine = `${headerParts.join(" ")}]`;
  const anchorLine = anchors && anchors.length > 0 ? `
Key anchors: ${anchors.join(", ")}` : "";
  const recallHint = `
[Originals archived verbatim. Call context_recall(ref="${foldId}", query="...") or ref="seq:<N>" if exact details are needed.]`;
  const cleanSummary = summaryText.trim();
  const bodyText = `${headerLine}
${cleanSummary}${anchorLine}${recallHint}`;
  const summaryBlocks = [{ type: "text", text: bodyText }];
  const framedBlocks = [
    { type: "text", text: `${CHECKPOINT_PREAMBLE}

<compacted-summary>` },
    ...summaryBlocks,
    { type: "text", text: "</compacted-summary>" }
  ];
  const source = {
    kind: "compact-checkpoint",
    compactionId,
    ...sourceCommandId ? { sourceCommandId } : {}
  };
  const checkpointMessage = createFrozenUserMessage({
    text: "",
    content: framedBlocks,
    source
  });
  return { checkpointMessage, summaryBlocks };
}
function commitSyncFold(params) {
  const {
    session,
    meter,
    startSeq,
    endSeq,
    summaryText,
    provider,
    model,
    label,
    sourceCommandId,
    requireShrink = true
  } = params;
  const cleanSummary = summaryText.trim();
  if (!cleanSummary) {
    return { error: "summary must be non-empty" };
  }
  const lock = inspectCompactionLock(session);
  if (lock.hasActiveLock) {
    return { error: `compaction lock is already active (compaction/start at seq ${lock.activeStartSeq})` };
  }
  const balance = analyzeSurfaceBalance(session);
  const resolved = resolveBalancedRange(balance, startSeq, endSeq, true);
  if ("error" in resolved) return resolved;
  const measurement = meter.measure(session);
  const priceBySeq = /* @__PURE__ */ new Map();
  for (const n of measurement.nodes) {
    priceBySeq.set(n.seq, { tokens: n.tokens, heuristicTokens: n.heuristicTokens });
  }
  let shadowedHeuristicTokens = 0;
  let shadowedRouteTokens = 0;
  let sampleAnchorText = "";
  for (const seq of resolved.shadowedSeqs) {
    const p = priceBySeq.get(seq);
    shadowedHeuristicTokens += p?.heuristicTokens ?? 0;
    shadowedRouteTokens += p?.tokens ?? 0;
    if (sampleAnchorText.length < 3e3) {
      const ev = session.eventAt(seq);
      if (ev) sampleAnchorText += "\n" + extractEventText(session, ev).slice(0, 600);
    }
  }
  const compactionId = randomUUID2();
  const foldId = makeShortFoldId(compactionId);
  const anchors = extractHighSignalAnchors(sampleAnchorText, 6);
  const { checkpointMessage, summaryBlocks } = buildCheckpointMessage({
    compactionId,
    foldId,
    startSeq: resolved.startSeq,
    endSeq: resolved.endSeq,
    shadowedCount: resolved.shadowedSeqs.length,
    shadowedTokens: shadowedRouteTokens || shadowedHeuristicTokens,
    summaryText: cleanSummary,
    label,
    anchors,
    sourceCommandId
  });
  const replacementTokens = estimateMessageSafe(meter, checkpointMessage);
  const baselineTokens = Math.max(shadowedRouteTokens, shadowedHeuristicTokens);
  if (requireShrink && replacementTokens >= baselineTokens) {
    return {
      error: `fold rejected: summary (~${replacementTokens} tok) is not smaller than target span (~${baselineTokens} tok). Write a more concise summary or select a larger span.`
    };
  }
  const turn = params.ownerTurn !== void 0 ? params.ownerTurn : lock.openTurn;
  const startEvent = session.append("compaction/start", {
    compactionId,
    turn,
    ...sourceCommandId ? { sourceCommandId } : {}
  });
  try {
    const callMeta = params.llmStreamCall === true && params.rawOutput ? { rawOutput: params.rawOutput, llmStreamCall: true } : params.rawOutput ? { rawOutput: params.rawOutput } : {};
    const summaryEvent = session.append("compaction/summary", {
      compactionId,
      ...sourceCommandId ? { sourceCommandId } : {},
      summary: summaryBlocks,
      ...callMeta,
      shadowedRange: { start: resolved.startSeq, end: resolved.endSeq },
      shadowedSeqs: [...resolved.shadowedSeqs],
      // Shadow-price protocol MUST use the fixed heuristic sum so token-meter's
      // O(1) surface fold subtracts the exact amount it originally added.
      shadowedTokenCount: shadowedHeuristicTokens,
      provider: provider || "ggrc-self",
      model: model || "model-driven",
      ...params.maxTokens !== void 0 ? { maxTokens: params.maxTokens } : {},
      ...params.usage !== void 0 ? { usage: params.usage } : {}
    });
    session.append("user/message", checkpointMessage, {
      surfaceOp: { op: "replace", startSeq: resolved.startSeq, endSeq: resolved.endSeq },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...resolved.shadowedSeqs]
    });
    session.append("compaction/end", {
      compactionId,
      turn,
      ...sourceCommandId ? { sourceCommandId } : {}
    });
    return {
      foldId,
      compactionId,
      startSeq: resolved.startSeq,
      endSeq: resolved.endSeq,
      shadowedCount: resolved.shadowedSeqs.length,
      tokensBefore: baselineTokens,
      tokensAfter: replacementTokens,
      tokensSaved: Math.max(0, baselineTokens - replacementTokens),
      summarySeq: summaryEvent.seq
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      session.append("compaction/end", {
        compactionId,
        turn,
        ...sourceCommandId ? { sourceCommandId } : {},
        error: msg
      });
    } catch {
    }
    return { error: `fold commit failed: ${msg}` };
  }
}
function executeBatchFold(params) {
  const { session, meter, ranges, spanDirectory, provider, model } = params;
  const balance = analyzeSurfaceBalance(session);
  const skipped = [];
  const planned = [];
  for (const input of ranges) {
    let reqStart = input.startSeq;
    let reqEnd = input.endSeq;
    let resolvedLabel = input.label;
    if (input.spanId) {
      const span = spanDirectory.get(input.spanId.toUpperCase()) ?? spanDirectory.get(input.spanId);
      if (!span) {
        if (reqStart === void 0 || reqEnd === void 0) {
          skipped.push({
            input,
            reason: `unknown span_id "${input.spanId}" (pass explicit start_seq & end_seq or a current span_id from <context-gauge>)`
          });
          continue;
        }
      } else {
        reqStart = span.startSeq;
        reqEnd = span.endSeq;
        if (!resolvedLabel) resolvedLabel = span.label;
      }
    }
    if (reqStart === void 0 || reqEnd === void 0) {
      skipped.push({ input, reason: "must specify either span_id or both start_seq and end_seq" });
      continue;
    }
    const sel = resolveBalancedRange(balance, reqStart, reqEnd, true);
    if ("error" in sel) {
      skipped.push({ input, reason: sel.error });
      continue;
    }
    planned.push({ input: { ...input, label: resolvedLabel }, selection: sel });
  }
  planned.sort((a, b) => b.selection.startIdx - a.selection.startIdx);
  const nonOverlapping = [];
  let lowestAcceptedStartIdx = Infinity;
  for (const item of planned) {
    if (item.selection.endIdx >= lowestAcceptedStartIdx) {
      skipped.push({
        input: item.input,
        reason: `range ${item.selection.startSeq}..${item.selection.endSeq} overlaps another range in the same batch`
      });
      continue;
    }
    nonOverlapping.push(item);
    lowestAcceptedStartIdx = item.selection.startIdx;
  }
  const landed = [];
  let totalTokensSaved = 0;
  let totalNodesShadowed = 0;
  for (const item of nonOverlapping) {
    const res = commitSyncFold({
      session,
      meter,
      startSeq: item.selection.startSeq,
      endSeq: item.selection.endSeq,
      summaryText: item.input.summary,
      provider,
      model,
      label: item.input.label,
      requireShrink: true
    });
    if ("error" in res) {
      skipped.push({ input: item.input, reason: res.error });
      continue;
    }
    landed.push(res);
    totalTokensSaved += res.tokensSaved;
    totalNodesShadowed += res.shadowedCount;
  }
  return {
    landed,
    skipped,
    totalTokensSaved,
    totalNodesShadowed
  };
}

// dsh-compaction-ggrc-repo/src/gauge.ts
function formatK(tokens) {
  if (tokens >= 1e3) return `${(tokens / 1e3).toFixed(tokens >= 1e5 ? 0 : 1)}K`;
  return `${tokens}`;
}
function renderProgressBar(ratio, width = 10) {
  const clamped = Math.min(1, Math.max(0, ratio));
  const filled = Math.round(clamped * width);
  return "\u2588".repeat(filled) + "\u2591".repeat(Math.max(0, width - filled));
}
function formatElapsed(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m${rem}s` : `${m}m`;
}
function evaluateExecutionMeter(params) {
  const { snapshot, config, state } = params;
  const mCfg = config.executionMeter;
  const currentIdx = state.lastElapsedThresholdIdx;
  if (!mCfg?.enabled) {
    return { shouldEmit: false, nextElapsedThresholdIdx: currentIdx };
  }
  const now = params.nowMs ?? Date.now();
  const elapsedSec = state.turnStartedAtMs > 0 ? Math.max(0, (now - state.turnStartedAtMs) / 1e3) : 0;
  let maxRepeat = 0;
  let latestToolName = "tool";
  let sameToolTailStreak = 0;
  if (state.recentToolSignatures.length > 0) {
    const latest = state.recentToolSignatures[state.recentToolSignatures.length - 1];
    if (latest) {
      latestToolName = latest.split(":")[0] || "tool";
      let exactCount = 0;
      for (const sig of state.recentToolSignatures) {
        if (sig === latest) exactCount += 1;
      }
      maxRepeat = exactCount;
      for (let i = state.recentToolSignatures.length - 1; i >= 0; i -= 1) {
        const t = state.recentToolSignatures[i]?.split(":")[0] || "";
        if (t === latestToolName) sameToolTailStreak += 1;
        else break;
      }
    }
  }
  const repeatAlert = (maxRepeat >= mCfg.repeatLoopThreshold || sameToolTailStreak >= mCfg.repeatLoopThreshold + 1 && state.consecutiveFailures >= 1) && state.turnToolSteps - state.lastLoopAlertStep >= 2;
  const failureAlert = state.consecutiveFailures >= mCfg.consecutiveFailureThreshold && state.turnToolSteps - state.lastLoopAlertStep >= 2;
  let nextIdx = currentIdx;
  const thresholds = mCfg.elapsedThresholdsSec ?? [];
  while (nextIdx < thresholds.length && elapsedSec >= thresholds[nextIdx]) {
    nextIdx += 1;
  }
  const crossedElapsed = nextIdx > currentIdx && state.turnToolSteps >= 2;
  const hitStepCadence = state.turnToolSteps >= mCfg.minStepsToEmit && (state.lastMeterStep === 0 || state.turnToolSteps - state.lastMeterStep >= mCfg.emitEverySteps);
  let reason;
  if (failureAlert) reason = "consecutive-failures";
  else if (repeatAlert) reason = "repeat-loop";
  else if (crossedElapsed) reason = "elapsed-threshold";
  else if (hitStepCadence) reason = "step-cadence";
  else return { shouldEmit: false, nextElapsedThresholdIdx: currentIdx };
  const displayRatio = Math.max(snapshot.ratio, snapshot.physicalRatio);
  const pct = Math.min(100, Math.round(displayRatio * 100));
  const parts = [
    `step=${state.turnToolSteps}`,
    `elapsed=${formatElapsed(elapsedSec)}`,
    `ctx=${pct}% (${formatK(snapshot.currentTokens)}/${formatK(snapshot.effectiveBudget)})`
  ];
  if (state.sessionInputTokens > 0) {
    const cachePct = Math.min(100, Math.round(state.sessionCachedTokens / state.sessionInputTokens * 100));
    parts.push(`cache=${cachePct}%`);
  }
  let body = `<execution-meter>[${parts.join(" | ")}]`;
  if (reason === "consecutive-failures") {
    body += ` Alert: ${state.consecutiveFailures} consecutive failures on \`${latestToolName}\` \u2014 STOP retrying this approach. Switch to a different tool/source (e.g., inspect config/log/doc files via glob/read/grep) or synthesize verified findings and conclude.`;
  } else if (reason === "repeat-loop") {
    const loopCount = Math.max(maxRepeat, sameToolTailStreak);
    body += ` Alert: ${loopCount} repetitive \`${latestToolName}\` calls detected \u2014 STOP looping. Pivot to a different evidence source or conclude now if you already verified the answer.`;
  } else {
    body += ` Checkpoint: avoid redundant checks \u2014 if you already have verified evidence to answer the request, synthesize and conclude concisely now.`;
  }
  body += "</execution-meter>";
  return {
    shouldEmit: true,
    text: body,
    summaryLabel: `Step ${state.turnToolSteps} \xB7 ${formatElapsed(elapsedSec)}`,
    reason,
    nextElapsedThresholdIdx: nextIdx
  };
}
function evaluateTailGauge(params) {
  const { snapshot, config, state, surfaceReplaceGeneration, topSpans } = params;
  if (!config.enableModelTools || !config.auto || config.mode !== "ggrc") {
    return { shouldEmit: false, bucketPct: 0 };
  }
  if (snapshot.zone === "green") {
    return { shouldEmit: false, bucketPct: 0 };
  }
  if (snapshot.zone === "yellow" && state.lastFoldStep > 0 && state.stepCounter - state.lastFoldStep < config.cooldownSteps) {
    return { shouldEmit: false, bucketPct: snapshot.bucketPct };
  }
  const generationChanged = state.lastGaugeGeneration !== surfaceReplaceGeneration;
  const zoneEscalated = state.lastGaugeZone === "green" && snapshot.zone !== "green" || state.lastGaugeZone === "yellow" && (snapshot.zone === "orange" || snapshot.zone === "red") || state.lastGaugeZone === "orange" && snapshot.zone === "red";
  if (!generationChanged && !zoneEscalated && snapshot.bucketPct <= state.lastGaugeBucket) {
    return { shouldEmit: false, bucketPct: snapshot.bucketPct };
  }
  if (topSpans.length === 0 && snapshot.zone !== "red") {
    return { shouldEmit: false, bucketPct: snapshot.bucketPct };
  }
  const displayRatio = Math.max(snapshot.ratio, snapshot.physicalRatio);
  const pct = Math.min(100, Math.round(displayRatio * 100));
  const bar = renderProgressBar(displayRatio, 10);
  const zoneTag = snapshot.zone.toUpperCase();
  const elapsedSec = state.turnStartedAtMs > 0 ? Math.max(0, (Date.now() - state.turnStartedAtMs) / 1e3) : 0;
  const meterSuffix = state.turnToolSteps > 0 ? ` | Step ${state.turnToolSteps}, ${formatElapsed(elapsedSec)}` : "";
  const lines = [
    "<context-gauge>",
    `[Ctx ${bar} ${pct}% (${formatK(snapshot.currentTokens)}/${formatK(snapshot.effectiveBudget)} tok, window ${formatK(snapshot.contextWindow)}) | Zone: ${zoneTag}${meterSuffix}]`
  ];
  if (snapshot.zone === "yellow") {
    lines.push(
      "Guidance: Do NOT interrupt your current sub-step. At the next natural milestone, batch-fold obsolete exploration spans in ONE `context_fold` call (originals stay archived for `context_recall`)."
    );
  } else if (snapshot.zone === "orange") {
    lines.push(
      `Action recommended: Approaching budget ceiling (${formatK(snapshot.redTokens)}). Call \`context_fold\` in ONE batch now to fold stale spans below and reclaim context back toward ~${formatK(snapshot.targetTokens)} (originals remain recoverable via \`context_recall\`).`
    );
  } else {
    lines.push(
      `Urgent: Context at limit. Fold stale spans immediately via \`context_fold\` or automatic safeguard will offload/summarize oldest history.`
    );
  }
  if (topSpans.length > 0) {
    lines.push("Top foldable spans (guaranteed balanced, safe to fold):");
    for (const sp of topSpans) {
      lines.push(`- ${sp.spanId}: seq=${sp.startSeq}..${sp.endSeq} (~${formatK(sp.tokens)} tok, ${sp.nodeCount} nodes) \u2014 ${sp.label}`);
    }
  }
  lines.push("</context-gauge>");
  return {
    shouldEmit: true,
    text: lines.join("\n"),
    summaryLabel: `Ctx ${pct}% (${zoneTag})`,
    bucketPct: snapshot.bucketPct
  };
}

// dsh-compaction-ggrc-repo/src/receipt.ts
function isAlreadyReceipt(blocks) {
  if (!Array.isArray(blocks)) return false;
  for (const b of blocks) {
    if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") {
      if (b.text.includes(GGRC_RECEIPT_MARKER)) return true;
    }
  }
  return false;
}
function measureTextCodePoints(blocks) {
  if (!Array.isArray(blocks)) return 0;
  let total = 0;
  for (const b of blocks) {
    if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") {
      total += codePointLength(b.text);
    }
  }
  return total;
}
function buildReceiptContent(params) {
  const { blocks, seq, toolName, origTokens, headChars, tailChars, thresholdChars } = params;
  if (isAlreadyReceipt(blocks)) return null;
  const charsBefore = measureTextCodePoints(blocks);
  if (charsBefore <= thresholdChars) return null;
  const fullText = extractBlocksText(blocks);
  const anchors = extractHighSignalAnchors(fullText, 5);
  const head = sliceCodePoints(fullText, 0, headChars).trimEnd();
  const tail = tailChars > 0 ? sliceCodePoints(fullText, Math.max(headChars, charsBefore - tailChars)).trimStart() : "";
  const omitted = Math.max(0, charsBefore - codePointLength(head) - codePointLength(tail));
  const anchorSuffix = anchors.length > 0 ? ` | anchors: ${anchors.join(", ")}` : "";
  const receiptText = [
    `${GGRC_RECEIPT_MARKER}ref=seq:${seq} tool=${toolName} orig_chars=${charsBefore} orig_tok\u2248${origTokens}]`,
    head ? head : "",
    `... [omitted ${omitted} chars${anchorSuffix}] ...`,
    tail ? tail : "",
    `[Archived verbatim in session log. Call context_recall(ref="seq:${seq}", query="...") to inspect details.]`
  ].filter(Boolean).join("\n");
  const charsAfter = codePointLength(receiptText);
  if (charsAfter >= Math.floor(charsBefore * 0.75)) return null;
  const out = [];
  let inserted = false;
  for (const b of blocks) {
    if (b.type === "text") {
      if (!inserted) {
        out.push({ type: "text", text: receiptText });
        inserted = true;
      }
    } else {
      out.push(b);
    }
  }
  if (!inserted) out.unshift({ type: "text", text: receiptText });
  return { content: out, charsBefore, charsAfter };
}
function offloadStaleToolReceipts(params) {
  const { session, meter, config } = params;
  const keepRecentSteps = params.keepRecentStepsOverride ?? config.receiptKeepRecentSteps;
  const thresholdChars = params.thresholdCharsOverride ?? config.receiptThresholdChars;
  const balance = analyzeSurfaceBalance(session);
  const { nodes, firstCompactableIdx, closedEndIdx } = balance;
  if (closedEndIdx <= firstCompactableIdx) {
    return { pruned: [], charsSaved: 0, tokensSaved: 0 };
  }
  let protectedStartIdx = closedEndIdx;
  let assistantStepsSeen = 0;
  for (let i = closedEndIdx - 1; i >= firstCompactableIdx; i -= 1) {
    const ev = session.eventAt(nodes[i]);
    if (ev?.type === "assistant/message") {
      assistantStepsSeen += 1;
      if (assistantStepsSeen >= keepRecentSteps) {
        protectedStartIdx = i;
        break;
      }
    }
  }
  if (assistantStepsSeen < keepRecentSteps) {
    if (keepRecentSteps > 0) return { pruned: [], charsSaved: 0, tokensSaved: 0 };
    protectedStartIdx = closedEndIdx;
  }
  const candidates = [];
  for (let i = firstCompactableIdx; i < protectedStartIdx; i += 1) {
    const seq = nodes[i];
    const ev = session.eventAt(seq);
    if (ev?.type === "tool/result") {
      candidates.push({ seq, event: ev });
    }
  }
  const pruned = [];
  let charsSaved = 0;
  let tokensSaved = 0;
  for (const { seq, event } of candidates) {
    const original = session.deriveEventMessage(event);
    if (!original || !Array.isArray(original.content)) continue;
    const tokensBefore = estimateMessageSafe(meter, original);
    const toolName = resolveToolNameForResult(session, event);
    const built = buildReceiptContent({
      blocks: original.content,
      seq,
      toolName,
      origTokens: tokensBefore,
      headChars: config.receiptHeadChars,
      tailChars: config.receiptTailChars,
      thresholdChars
    });
    if (!built) continue;
    const replacementMsg = freezeClonedMessage({
      ...original,
      content: built.content
    });
    const tokensAfter = estimateMessageSafe(meter, replacementMsg);
    if (tokensAfter >= tokensBefore) continue;
    session.append("compaction/prune", {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: tokensBefore
    });
    const landed = session.append(
      "tool/result",
      {
        ...event.data,
        message: replacementMsg
      },
      {
        surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq]
      }
    );
    const callId = String(original.toolCallId ?? original.source?.callId ?? "");
    pruned.push({
      originalSeq: seq,
      replacementSeq: landed.seq,
      callId,
      toolName,
      charsBefore: built.charsBefore,
      charsAfter: built.charsAfter,
      tokensBefore,
      tokensAfter
    });
    charsSaved += built.charsBefore - built.charsAfter;
    tokensSaved += tokensBefore - tokensAfter;
    if (params.stopAfterTokensSaved !== void 0 && tokensSaved >= params.stopAfterTokensSaved) {
      break;
    }
  }
  return { pruned, charsSaved, tokensSaved };
}

// dsh-compaction-ggrc-repo/src/spans.ts
function isHumanUserMessage(ev) {
  if (!ev || ev.type !== "user/message") return false;
  const kind = ev.data?.source?.kind;
  return kind === "user";
}
function isFoldCheckpointEvent(ev) {
  if (!ev || ev.type !== "user/message") return false;
  if (ev.data?.source?.kind === "compact-checkpoint") return true;
  const text = Array.isArray(ev.data?.content) ? ev.data.content.map((b) => b?.type === "text" ? b.text : "").join("") : "";
  return text.includes(GGRC_FOLD_MARKER) || text.includes("<compacted-summary>");
}
function buildAtomicUnits(session, balance, measurement, protectedTailTokens) {
  const { nodes, firstCompactableIdx, cutBalanced, closedEndIdx } = balance;
  const priceBySeq = /* @__PURE__ */ new Map();
  for (const n of measurement.nodes) {
    priceBySeq.set(n.seq, { tokens: n.tokens, heuristicTokens: n.heuristicTokens });
  }
  const effectiveProtectedTail = Math.min(
    protectedTailTokens,
    Math.floor(measurement.totalTokens * 0.35)
  );
  let tailAccum = 0;
  let cutoffIdx = closedEndIdx;
  for (let i2 = closedEndIdx - 1; i2 >= firstCompactableIdx; i2 -= 1) {
    const p = priceBySeq.get(nodes[i2])?.tokens ?? 0;
    tailAccum += p;
    cutoffIdx = i2;
    if (tailAccum >= effectiveProtectedTail) break;
  }
  if (cutoffIdx === closedEndIdx && closedEndIdx - firstCompactableIdx > 4) {
    cutoffIdx = closedEndIdx - 2;
  }
  while (cutoffIdx > firstCompactableIdx && !cutBalanced[cutoffIdx]) {
    cutoffIdx -= 1;
  }
  if (cutoffIdx <= firstCompactableIdx) return [];
  const units = [];
  let i = firstCompactableIdx;
  while (i < cutoffIdx) {
    const startIdx = i;
    let endIdx = i;
    while (endIdx + 1 < cutoffIdx && !cutBalanced[endIdx + 1]) {
      endIdx += 1;
    }
    if (!cutBalanced[endIdx + 1]) break;
    let tokens = 0;
    let heuristicTokens = 0;
    const toolNames = [];
    let toolResultCount = 0;
    let isUserTurn = false;
    let isExistingFold = false;
    let sampleText = "";
    for (let k = startIdx; k <= endIdx; k += 1) {
      const seq = nodes[k];
      const p = priceBySeq.get(seq);
      tokens += p?.tokens ?? 0;
      heuristicTokens += p?.heuristicTokens ?? 0;
      const ev = session.eventAt(seq);
      if (!ev) continue;
      if (k === startIdx && isHumanUserMessage(ev)) isUserTurn = true;
      if (isFoldCheckpointEvent(ev)) isExistingFold = true;
      if (ev.type === "tool/result") {
        toolResultCount += 1;
        toolNames.push(resolveToolNameForResult(session, ev));
      }
      if (!sampleText && (ev.type === "user/message" || ev.type === "assistant/message" || ev.type === "tool/result")) {
        const raw = extractEventText(session, ev).replace(/\s+/g, " ").trim();
        if (raw && !raw.startsWith("<system-reminder>") && !raw.startsWith("<context-gauge>")) {
          sampleText = raw.slice(0, 260);
        }
      }
    }
    units.push({
      startIdx,
      endIdx,
      startSeq: nodes[startIdx],
      endSeq: nodes[endIdx],
      tokens,
      heuristicTokens,
      toolNames,
      toolResultCount,
      isUserTurn,
      isExistingFold,
      sampleText
    });
    i = endIdx + 1;
  }
  return units;
}
function summarizeSpanLabel(units) {
  const toolCounts = /* @__PURE__ */ new Map();
  let combinedSample = "";
  let foldCount = 0;
  for (const u of units) {
    if (u.isExistingFold) foldCount += 1;
    for (const t of u.toolNames) {
      toolCounts.set(t, (toolCounts.get(t) ?? 0) + 1);
    }
    if (combinedSample.length < 600 && u.sampleText) {
      combinedSample += " " + u.sampleText;
    }
  }
  const topTools = [...toolCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, c]) => c > 1 ? `${t}\xD7${c}` : t);
  const anchors = extractHighSignalAnchors(combinedSample, 3);
  const parts = [];
  if (foldCount > 0) parts.push("prior-fold");
  if (topTools.length > 0) parts.push(topTools.join(", "));
  if (anchors.length > 0) parts.push(anchors.join(", "));
  if (parts.length === 0) {
    const clean = combinedSample.replace(/\s+/g, " ").trim().slice(0, 56);
    return clean || "conversation span";
  }
  return parts.join(" \xB7 ").slice(0, 92);
}
function buildTopFoldableSpans(params) {
  const { session, measurement, protectedTailTokens, maxSpans = 5, minSpanTokens = 1200 } = params;
  const balance = analyzeSurfaceBalance(session);
  const units = buildAtomicUnits(session, balance, measurement, protectedTailTokens);
  if (units.length === 0) return [];
  const grouped = [];
  let bucket = [];
  let bucketTokens = 0;
  const flush = () => {
    if (bucket.length > 0) {
      grouped.push(bucket);
      bucket = [];
      bucketTokens = 0;
    }
  };
  for (const unit of units) {
    const shouldBreakBefore = bucket.length > 0 && (unit.isUserTurn && bucketTokens >= 2500 || unit.isExistingFold && bucketTokens >= 2500 || bucket.length >= 8 || bucketTokens >= 28e3);
    if (shouldBreakBefore) flush();
    bucket.push(unit);
    bucketTokens += unit.tokens;
  }
  flush();
  const candidates = [];
  for (const grp of grouped) {
    const first = grp[0];
    const last = grp[grp.length - 1];
    const tokens = grp.reduce((s, u) => s + u.tokens, 0);
    const heuristicTokens = grp.reduce((s, u) => s + u.heuristicTokens, 0);
    const toolResultCount = grp.reduce((s, u) => s + u.toolResultCount, 0);
    const nodeCount = last.endIdx - first.startIdx + 1;
    if (tokens < minSpanTokens && grouped.length > 1) continue;
    candidates.push({
      startSeq: first.startSeq,
      endSeq: last.endSeq,
      startIdx: first.startIdx,
      endIdx: last.endIdx,
      nodeCount,
      tokens,
      heuristicTokens,
      toolResultCount,
      label: summarizeSpanLabel(grp)
    });
  }
  candidates.sort((a, b) => b.tokens - a.tokens);
  return candidates.slice(0, maxSpans).map((c, idx) => ({
    spanId: `S${idx + 1}`,
    ...c
  }));
}

// dsh-compaction-ggrc-repo/src/summarizer.ts
var STRUCTURED_SUMMARY_INSTRUCTION = [
  "You are performing a REVERSIBLE CONTEXT CHECKPOINT for an ongoing agent session.",
  "Write a compact, high-density handoff summary covering ONLY the conversation span above so the agent can seamlessly continue with zero lost constraints.",
  "",
  "Structure concisely:",
  "1. Objective & Active Constraints (user requirements, hard rules, targets)",
  "2. Verified Facts & Completed Actions (exact file paths, symbols, commands, test/metric numbers)",
  "3. Dead Ends / Failed Attempts to Avoid Repeating",
  "4. Pending Next Steps & Open Questions",
  "",
  "Rules:",
  "- Be ultra-concise (aim for <= 10% of the span length). Do NOT call any tools.",
  "- Preserve exact identifiers, paths, error codes, and numeric metrics; omit verbose logs (originals stay archived for context_recall).",
  "- If earlier <compacted-summary> checkpoints appear, merge still-valid facts cleanly instead of duplicating them."
].join("\n");
function selectOldestCompactableRange(params) {
  const { session, measurement, retainTokens } = params;
  const balance = analyzeSurfaceBalance(session);
  const { nodes, firstCompactableIdx, cutBalanced, closedEndIdx } = balance;
  if (closedEndIdx <= firstCompactableIdx) return null;
  const priceBySeq = /* @__PURE__ */ new Map();
  for (const n of measurement.nodes) priceBySeq.set(n.seq, n.tokens);
  let tailAccum = 0;
  let keepFromIdx = closedEndIdx;
  for (let i = closedEndIdx - 1; i >= firstCompactableIdx; i -= 1) {
    tailAccum += priceBySeq.get(nodes[i]) ?? 0;
    keepFromIdx = i;
    if (tailAccum >= retainTokens) break;
  }
  if (retainTokens <= 0 && keepFromIdx === firstCompactableIdx && closedEndIdx - firstCompactableIdx >= 2) {
    keepFromIdx = closedEndIdx - 1;
  }
  while (keepFromIdx > firstCompactableIdx && !cutBalanced[keepFromIdx]) {
    keepFromIdx -= 1;
  }
  if (keepFromIdx <= firstCompactableIdx) return null;
  const shadowedSeqs = nodes.slice(firstCompactableIdx, keepFromIdx);
  const tokens = shadowedSeqs.reduce((s, seq) => s + (priceBySeq.get(seq) ?? 0), 0);
  return {
    startSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    shadowedSeqs,
    tokens
  };
}
function chooseSummarizerRoute(params) {
  const {
    config,
    mainProvider,
    mainModel,
    mainContextWindow,
    spanTokens,
    isOverflow,
    mainRecentlyFailed
  } = params;
  if (config.summarizationProvider && config.summarizationModel) {
    const meta = findRouteMeta(config, config.summarizationProvider, config.summarizationModel);
    return {
      provider: config.summarizationProvider,
      model: config.summarizationModel,
      contextWindow: meta?.contextWindow ?? 1e6,
      isFallback: config.summarizationProvider !== mainProvider || config.summarizationModel !== mainModel
    };
  }
  const fbAvailable = Boolean(config.fallbackSummarizerProvider && config.fallbackSummarizerModel);
  const fbMeta = fbAvailable ? findRouteMeta(config, config.fallbackSummarizerProvider, config.fallbackSummarizerModel) : void 0;
  const fbWindow = fbMeta?.contextWindow ?? 1e6;
  const isLocalOrSmall = mainContextWindow < 3e5 || /local|ollama|llama|vllm|lmstudio/i.test(mainModel);
  const fitsMainSafely = !isOverflow && !mainRecentlyFailed && spanTokens <= Math.floor(mainContextWindow * 0.65);
  if (!isLocalOrSmall && fitsMainSafely) {
    return {
      provider: mainProvider,
      model: mainModel,
      contextWindow: mainContextWindow,
      isFallback: false
    };
  }
  if (fbAvailable && fbWindow >= mainContextWindow) {
    return {
      provider: config.fallbackSummarizerProvider,
      model: config.fallbackSummarizerModel,
      contextWindow: fbWindow,
      isFallback: true
    };
  }
  return {
    provider: mainProvider,
    model: mainModel,
    contextWindow: mainContextWindow,
    isFallback: false
  };
}
function chunkShadowedSeqs(session, meter, shadowedSeqs, maxChunkTokens) {
  const chunks = [];
  let cur = [];
  let curTokens = 0;
  for (const seq of shadowedSeqs) {
    const ev = session.eventAt(seq);
    const msg = ev ? session.deriveEventMessage(ev) : null;
    const tok = msg ? estimateMessageSafe(meter, msg) : 0;
    if (cur.length > 0 && curTokens + tok > maxChunkTokens) {
      chunks.push(cur);
      cur = [];
      curTokens = 0;
    }
    cur.push(seq);
    curTokens += tok;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}
function buildDeterministicExtractiveSummary(session, shadowedSeqs, maxTotalChars = 2400) {
  const userLines = [];
  const assistantDecisions = [];
  const toolOutcomes = [];
  const allAnchors = /* @__PURE__ */ new Set();
  for (const seq of shadowedSeqs) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    const raw = extractEventText(session, ev).replace(/\s+/g, " ").trim();
    if (!raw || raw.startsWith("<system-reminder>") || raw.startsWith("<context-gauge>")) continue;
    for (const a of extractHighSignalAnchors(raw, 3)) {
      if (allAnchors.size < 12) allAnchors.add(a);
    }
    if (ev.type === "user/message") {
      const kind = ev.data?.source?.kind;
      if (kind === "user") {
        userLines.push(`- [seq:${seq}] ${raw.slice(0, 180)}`);
      } else if (kind === "compact-checkpoint") {
        const inner = raw.replace(/[\s\S]*?<compacted-summary>/i, "").replace(/<\/compacted-summary>[\s\S]*/i, "").trim();
        assistantDecisions.push(`- [prior checkpoint seq:${seq}] ${inner.slice(0, 260)}`);
      }
    } else if (ev.type === "assistant/message") {
      assistantDecisions.push(`- [seq:${seq}] ${raw.slice(0, 150)}`);
    } else if (ev.type === "tool/result") {
      const toolName = resolveToolNameForResult(session, ev);
      const isErr = Boolean(ev.data?.message?.isError || ev.data?.error);
      toolOutcomes.push(`- [seq:${seq}] ${toolName}${isErr ? " (ERR)" : ""}: ${raw.slice(0, 110)}`);
    }
  }
  const sections = [];
  sections.push("### Extractive Structural Checkpoint (Zero-Deadlock Safeguard)");
  if (userLines.length > 0) {
    sections.push("**User Objectives & Inputs:**\n" + userLines.slice(-4).join("\n"));
  }
  if (assistantDecisions.length > 0) {
    sections.push("**Key Steps & Decisions:**\n" + assistantDecisions.slice(-6).join("\n"));
  }
  if (toolOutcomes.length > 0) {
    sections.push("**Notable Tool Outputs (recallable by seq):**\n" + toolOutcomes.slice(-8).join("\n"));
  }
  if (allAnchors.size > 0) {
    sections.push("**Preserved Anchors:** " + [...allAnchors].join(", "));
  }
  const joined = sections.join("\n\n");
  return joined.length > maxTotalChars ? joined.slice(0, maxTotalChars) + "\n... [truncated]" : joined;
}
async function runSingleLlmSummaryCall(params) {
  const { llm, session, route, messages, tools, maxOutputTokens, timeoutMs, parentSignal } = params;
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => {
    timeoutCtrl.abort(new Error(`GGRC summarizer timed out after ${timeoutMs}ms (${route.provider}/${route.model})`));
  }, timeoutMs);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeoutCtrl.signal]) : timeoutCtrl.signal;
  try {
    const reqMessages = [
      ...messages,
      {
        role: "user",
        content: [{ type: "text", text: STRUCTURED_SUMMARY_INSTRUCTION }]
      }
    ];
    const options = {
      provider: route.provider,
      model: route.model,
      messages: reqMessages,
      toolHistory: session.toolHistory(),
      maxTokens: maxOutputTokens,
      sessionId: session.id,
      purpose: "compaction",
      signal
    };
    if (!route.isFallback && tools && tools.length > 0) {
      options.tools = [...tools];
    }
    const textParts = [];
    const fallbackBlockTexts = [];
    let usage;
    let finishError;
    for await (const chunk of llm.stream(options)) {
      if (!chunk || typeof chunk !== "object") continue;
      if (chunk.type === "text-delta" && typeof chunk.text === "string") {
        textParts.push(chunk.text);
      } else if (chunk.type === "text" && typeof chunk.text === "string") {
        textParts.push(chunk.text);
      } else if (chunk.type === "block-end" && chunk.block?.type === "text" && typeof chunk.block?.text === "string") {
        fallbackBlockTexts.push(chunk.block.text);
      } else if (chunk.type === "usage" && chunk.usage) {
        usage = chunk.usage;
      } else if (chunk.type === "finish") {
        if (chunk.reason?.kind === "error" || chunk.reason?.kind === "aborted") {
          finishError = String(chunk.reason?.failure?.message ?? chunk.reason?.kind);
        }
      }
    }
    if (finishError) throw new Error(finishError);
    const text = (textParts.length > 0 ? textParts.join("") : fallbackBlockTexts.join("")).trim();
    if (!text) throw new Error("summarizer returned empty summary");
    const rawOutput = [{ type: "text", text }];
    return { text, rawOutput, ...usage ? { usage } : {} };
  } finally {
    clearTimeout(timer);
  }
}
async function summarizeSpanSafely(params) {
  const {
    llm,
    session,
    meter,
    config,
    shadowedSeqs,
    spanTokens,
    mainProvider,
    mainModel,
    mainContextWindow,
    isOverflow,
    mainRecentlyFailed,
    signal,
    logger
  } = params;
  const route = chooseSummarizerRoute({
    config,
    mainProvider,
    mainModel,
    mainContextWindow,
    spanTokens,
    isOverflow,
    mainRecentlyFailed
  });
  const candidates = [route];
  if (!route.isFallback && config.fallbackSummarizerProvider && config.fallbackSummarizerModel && (config.fallbackSummarizerProvider !== route.provider || config.fallbackSummarizerModel !== route.model)) {
    const fbMeta = findRouteMeta(config, config.fallbackSummarizerProvider, config.fallbackSummarizerModel);
    candidates.push({
      provider: config.fallbackSummarizerProvider,
      model: config.fallbackSummarizerModel,
      contextWindow: fbMeta?.contextWindow ?? 1e6,
      isFallback: true
    });
  }
  const header = session.requestHeader();
  const surfaceNodes = session.surface.nodes;
  const headEvent = surfaceNodes.length > 0 ? session.eventAt(surfaceNodes[0]) : void 0;
  const systemMsg = headEvent?.type === "system/message" ? session.deriveEventMessage(headEvent) : null;
  for (const cand of candidates) {
    if (signal?.aborted) break;
    const maxOutputTokens = Math.min(4096, Math.max(1024, Math.floor(cand.contextWindow * 0.06)));
    const maxInputTokens = Math.max(4096, Math.floor(cand.contextWindow * 0.52));
    try {
      const chunks = chunkShadowedSeqs(session, meter, shadowedSeqs, maxInputTokens);
      if (chunks.length === 1) {
        const chunkMsgs = chunks[0].map((seq) => session.eventAt(seq)).filter((ev) => Boolean(ev)).map((ev) => session.deriveEventMessage(ev)).filter((m) => m !== null && m !== void 0);
        const messages = systemMsg ? [systemMsg, ...chunkMsgs] : chunkMsgs;
        const res = await runSingleLlmSummaryCall({
          llm,
          session,
          route: cand,
          messages,
          tools: header?.tools,
          maxOutputTokens,
          timeoutMs: config.summarizerTimeoutMs,
          parentSignal: signal
        });
        return {
          summaryText: res.text,
          provider: cand.provider,
          model: cand.model,
          rawOutput: res.rawOutput,
          llmStreamCall: true,
          maxTokens: maxOutputTokens,
          usage: res.usage,
          usedFallback: cand.isFallback,
          usedExtractive: false
        };
      }
      const partials = [];
      for (let i = 0; i < chunks.length; i += 1) {
        if (signal?.aborted) throw new Error("aborted");
        const seqChunk = chunks[i];
        const lines = [`[Chunk ${i + 1}/${chunks.length}, seqs ${seqChunk[0]}..${seqChunk[seqChunk.length - 1]}]`];
        for (const seq of seqChunk) {
          const ev = session.eventAt(seq);
          if (!ev) continue;
          const txt = extractEventText(session, ev);
          if (!txt) continue;
          const cap = Math.min(txt.length, Math.max(2e3, Math.floor(maxInputTokens * 3 / Math.max(1, seqChunk.length))));
          lines.push(`[seq:${seq} ${ev.type}] ${txt.slice(0, cap)}`);
        }
        const mapRes = await runSingleLlmSummaryCall({
          llm,
          session,
          route: cand,
          messages: [{ role: "user", content: [{ type: "text", text: lines.join("\n\n") }] }],
          maxOutputTokens: Math.min(2048, maxOutputTokens),
          timeoutMs: config.summarizerTimeoutMs,
          parentSignal: signal
        });
        partials.push(`### Segment ${i + 1} (seqs ${seqChunk[0]}..${seqChunk[seqChunk.length - 1]})
${mapRes.text}`);
      }
      return {
        summaryText: partials.join("\n\n"),
        provider: cand.provider,
        model: cand.model,
        usedFallback: cand.isFallback,
        usedExtractive: false
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger?.warn?.(`[dsh-compaction-ggrc] summarizer route ${cand.provider}/${cand.model} failed: ${msg}`);
    }
  }
  const extractive = buildDeterministicExtractiveSummary(session, shadowedSeqs);
  return {
    summaryText: extractive,
    provider: "ggrc-extractive",
    model: "deterministic-v1",
    usedFallback: true,
    usedExtractive: true
  };
}

// dsh-compaction-ggrc-repo/src/engine.ts
var GgrcEngine = class {
  constructor(deps) {
    this.deps = deps;
  }
  sessionStates = /* @__PURE__ */ new WeakMap();
  /** Track sessions currently undergoing GGRC safeguard to prevent re-entrant loops. */
  inFlightSessions = /* @__PURE__ */ new WeakSet();
  getState(session) {
    let st = this.sessionStates.get(session);
    if (!st) {
      st = {
        stepCounter: 0,
        lastFoldStep: 0,
        lastGaugeBucket: 0,
        lastGaugeGeneration: session.surface.replaceGeneration,
        lastGaugeZone: "green",
        foldCount: 0,
        receiptCount: 0,
        recallCount: 0,
        overflowRetries: 0,
        summarizerFallbackCount: 0,
        extractiveFallbackCount: 0,
        totalTokensReclaimed: 0,
        lastSpans: /* @__PURE__ */ new Map(),
        turnStartedAtMs: 0,
        turnToolSteps: 0,
        lastMeterStep: 0,
        lastElapsedThresholdIdx: 0,
        recentToolSignatures: [],
        consecutiveFailures: 0,
        lastLoopAlertStep: 0,
        sessionInputTokens: 0,
        sessionCachedTokens: 0
      };
      this.sessionStates.set(session, st);
    }
    return st;
  }
  /**
   * Reset per-turn execution meter counters when a new user turn begins or agent finishes idle.
   */
  resetTurnMeter(session, nowMs = Date.now()) {
    const st = this.getState(session);
    st.turnStartedAtMs = nowMs;
    st.turnToolSteps = 0;
    st.lastMeterStep = 0;
    st.lastElapsedThresholdIdx = 0;
    st.recentToolSignatures = [];
    st.consecutiveFailures = 0;
    st.lastLoopAlertStep = 0;
  }
  /**
   * Record provider-reported input / cached token usage from completed assistant messages.
   */
  recordUsageTelemetry(session, usage) {
    if (!usage || typeof usage !== "object") return;
    const st = this.getState(session);
    const input = typeof usage.inputTokens === "number" ? usage.inputTokens : typeof usage.promptTokens === "number" ? usage.promptTokens : typeof usage.input === "number" ? usage.input : 0;
    const cached = typeof usage.cacheReadTokens === "number" ? usage.cacheReadTokens : typeof usage.cachedInputTokens === "number" ? usage.cachedInputTokens : typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
    if (input > 0 && Number.isFinite(input)) {
      st.sessionInputTokens += Math.round(input);
      if (cached > 0 && Number.isFinite(cached)) {
        st.sessionCachedTokens += Math.min(Math.round(input), Math.round(cached));
      }
    }
  }
  /**
   * Resolve authoritative route capacity and live token occupancy for a session
   * (optionally targeting an upcoming switched route `overrideRoute`).
   */
  async resolveBudget(session, overrideRoute, signal) {
    const config = this.deps.getConfig();
    const header = session.requestHeader();
    const reqCtx = session.requestContext();
    const provider = overrideRoute?.provider || header?.config?.provider || reqCtx?.provider || "unknown";
    const model = overrideRoute?.model || header?.config?.model || reqCtx?.model || "unknown";
    let contextWindow;
    let declaredMaxOutput = header?.config?.maxTokens;
    if (provider !== "unknown" && model !== "unknown" && typeof this.deps.llm?.resolveModelInfo === "function") {
      try {
        const info = await this.deps.llm.resolveModelInfo(provider, model, signal);
        if (typeof info?.context?.contextWindow === "number" && info.context.contextWindow > 0) {
          contextWindow = info.context.contextWindow;
        }
        if (declaredMaxOutput === void 0 && typeof info?.defaultMaxTokens === "number" && info.defaultMaxTokens > 0) {
          declaredMaxOutput = info.defaultMaxTokens;
        }
      } catch {
      }
    }
    const routeMeta = findRouteMeta(config, provider, model);
    if (contextWindow === void 0 && routeMeta?.contextWindow) {
      contextWindow = routeMeta.contextWindow;
    }
    if (contextWindow === void 0 && typeof reqCtx?.contextWindow === "number" && reqCtx.contextWindow > 0) {
      contextWindow = reqCtx.contextWindow;
    }
    if (declaredMaxOutput === void 0 && routeMeta?.maxTokens) {
      declaredMaxOutput = routeMeta.maxTokens;
    }
    const measureHeader = overrideRoute && header ? { ...header, config: { ...header.config, provider: overrideRoute.provider, model: overrideRoute.model } } : header;
    const measured = this.deps.tokenMeter.measure(session, measureHeader);
    let currentTokens = measured.totalTokens;
    if (!overrideRoute && typeof this.deps.tokenMeter.contextPressure === "function") {
      try {
        const cp = this.deps.tokenMeter.contextPressure(session);
        if (typeof cp?.projectedTokens === "number" && Number.isFinite(cp.projectedTokens)) {
          currentTokens = Math.max(currentTokens, cp.projectedTokens);
        }
      } catch {
      }
    }
    return computeBudgetSnapshot({
      config,
      provider,
      model,
      contextWindow: contextWindow ?? 128e3,
      declaredMaxOutput,
      currentTokens
    });
  }
  buildToolSignature(toolName, args) {
    if (!args || typeof args !== "object") return toolName;
    const rec = args;
    const keyPart = typeof rec.command === "string" ? rec.command.trim().slice(0, 80) : typeof rec.file_path === "string" ? `${rec.file_path}:${rec.offset ?? 0}` : typeof rec.pattern === "string" ? `${rec.pattern}@${rec.path ?? ""}`.slice(0, 80) : typeof rec.url === "string" ? rec.url.slice(0, 80) : typeof rec.query === "string" ? rec.query.slice(0, 80) : "";
    return keyPart ? `${toolName}:${keyPart}` : toolName;
  }
  /**
   * Sparse, prefix-cache-safe tail gauge + execution meter evaluation after a tool completes (`tools/post-execute`).
   * Emits NOTHING for short GREEN tasks (< minStepsToEmit) or during cooldown or between bucket crossings!
   */
  async evaluatePostToolGauge(session, toolName, meta) {
    const config = this.deps.getConfig();
    if (!config.auto || config.mode !== "ggrc") return void 0;
    const state = this.getState(session);
    const nowMs = meta?.nowMs ?? Date.now();
    if (state.turnStartedAtMs === 0) state.turnStartedAtMs = nowMs;
    state.stepCounter += 1;
    state.turnToolSteps += 1;
    const sig = this.buildToolSignature(toolName, meta?.args);
    state.recentToolSignatures.push(sig);
    if (state.recentToolSignatures.length > 8) {
      state.recentToolSignatures.shift();
    }
    if (meta?.isError) state.consecutiveFailures += 1;
    else state.consecutiveFailures = 0;
    if (toolName === "context_fold" || toolName === "context_recall") return void 0;
    const snapshot = await this.resolveBudget(session);
    if (snapshot.zone === "green") {
      state.lastGaugeZone = "green";
      state.lastGaugeBucket = 0;
      const meterDecision2 = evaluateExecutionMeter({ snapshot, config, state, nowMs });
      if (!meterDecision2.shouldEmit || !meterDecision2.text) return void 0;
      state.lastMeterStep = state.turnToolSteps;
      state.lastElapsedThresholdIdx = meterDecision2.nextElapsedThresholdIdx;
      if (meterDecision2.reason === "repeat-loop" || meterDecision2.reason === "consecutive-failures") {
        state.lastLoopAlertStep = state.turnToolSteps;
      }
      return createFrozenUserMessage({
        text: meterDecision2.text,
        source: {
          kind: "ggrc-execution-meter",
          form: "notice",
          summary: meterDecision2.summaryLabel ?? "Execution meter"
        }
      });
    }
    const measurement = this.deps.tokenMeter.measure(session);
    const topSpans = buildTopFoldableSpans({
      session,
      measurement,
      protectedTailTokens: Math.min(snapshot.retainTokens, Math.floor(snapshot.effectiveBudget * 0.2)),
      maxSpans: 5,
      minSpanTokens: Math.max(600, Math.floor(snapshot.effectiveBudget * 0.025))
    });
    const decision = evaluateTailGauge({
      snapshot,
      config,
      state,
      surfaceReplaceGeneration: session.surface.replaceGeneration,
      topSpans
    });
    if (decision.shouldEmit && decision.text) {
      state.lastSpans.clear();
      for (const sp of topSpans) state.lastSpans.set(sp.spanId, sp);
      state.lastGaugeBucket = decision.bucketPct;
      state.lastGaugeGeneration = session.surface.replaceGeneration;
      state.lastGaugeZone = snapshot.zone;
      state.lastMeterStep = state.turnToolSteps;
      return createFrozenUserMessage({
        text: decision.text,
        source: {
          kind: "ggrc-context-gauge",
          form: "notice",
          summary: decision.summaryLabel ?? "Context gauge"
        }
      });
    }
    const meterDecision = evaluateExecutionMeter({ snapshot, config, state, nowMs });
    if (!meterDecision.shouldEmit || !meterDecision.text) return void 0;
    state.lastMeterStep = state.turnToolSteps;
    state.lastElapsedThresholdIdx = meterDecision.nextElapsedThresholdIdx;
    if (meterDecision.reason === "repeat-loop" || meterDecision.reason === "consecutive-failures") {
      state.lastLoopAlertStep = state.turnToolSteps;
    }
    return createFrozenUserMessage({
      text: meterDecision.text,
      source: {
        kind: "ggrc-execution-meter",
        form: "notice",
        summary: meterDecision.summaryLabel ?? "Execution meter"
      }
    });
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
  async runSafeguardCompaction(params) {
    const { session, trigger, overrideRoute, ownerTurn, sourceCommandId, signal } = params;
    const config = this.deps.getConfig();
    const state = this.getState(session);
    const meter = this.deps.tokenMeter;
    const noop = (tokens) => ({
      compacted: false,
      receiptsOffloaded: 0,
      foldedNodes: 0,
      tokensBefore: tokens,
      tokensAfter: tokens,
      tokensSaved: 0,
      usedFallbackSummarizer: false,
      usedExtractiveFallback: false
    });
    if (this.inFlightSessions.has(session)) {
      const snap = await this.resolveBudget(session, overrideRoute, signal);
      return noop(snap.currentTokens);
    }
    const lock = inspectCompactionLock(session);
    if (lock.hasActiveLock) {
      const snap = await this.resolveBudget(session, overrideRoute, signal);
      return noop(snap.currentTokens);
    }
    this.inFlightSessions.add(session);
    try {
      const snapBefore = await this.resolveBudget(session, overrideRoute, signal);
      const tokensBefore = snapBefore.currentTokens;
      if (trigger === "red-pressure" && snapBefore.zone !== "red") {
        return noop(tokensBefore);
      }
      if (trigger === "model-switch" && snapBefore.currentTokens < snapBefore.redTokens) {
        return noop(tokensBefore);
      }
      const isEmergency = trigger === "overflow";
      const isManual = trigger === "manual";
      const receiptRes = offloadStaleToolReceipts({
        session,
        meter,
        config,
        keepRecentStepsOverride: isEmergency ? 1 : isManual ? 2 : config.receiptKeepRecentSteps,
        thresholdCharsOverride: isEmergency ? 1200 : isManual ? 2e3 : config.receiptThresholdChars
      });
      let receiptsOffloaded = receiptRes.pruned.length;
      if (receiptsOffloaded > 0) {
        state.receiptCount += receiptsOffloaded;
        state.totalTokensReclaimed += receiptRes.tokensSaved;
      }
      const snapAfterR1 = await this.resolveBudget(session, overrideRoute, signal);
      const targetLine = isEmergency ? Math.floor(snapAfterR1.physicalSafeWindow * 0.6) : snapAfterR1.yellowTokens;
      if (!isManual && snapAfterR1.currentTokens < targetLine) {
        state.lastFoldStep = state.stepCounter;
        state.lastGaugeBucket = 0;
        state.lastGaugeGeneration = session.surface.replaceGeneration;
        state.lastGaugeZone = snapAfterR1.zone;
        this.deps.logger?.info?.(
          `[dsh-compaction-ggrc] R1 receipt offload (${trigger}): ${receiptsOffloaded} tool result(s), ${tokensBefore} -> ${snapAfterR1.currentTokens} tok (saved ${tokensBefore - snapAfterR1.currentTokens}, 0 LLM calls)`
        );
        const prunedSeqs = receiptRes.pruned.map((p) => p.seq);
        const lastPrunedSeq = receiptRes.pruned[receiptRes.pruned.length - 1]?.replacementSeq;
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
          shadowedRange: prunedSeqs.length > 0 ? { start: prunedSeqs[0], end: prunedSeqs[prunedSeqs.length - 1] } : void 0
        };
      }
      const measurement = meter.measure(session);
      const retainBudget = isEmergency ? Math.floor(snapAfterR1.retainTokens * 0.25) : isManual ? Math.floor(snapAfterR1.retainTokens * 0.5) : snapAfterR1.retainTokens;
      const range = selectOldestCompactableRange({
        session,
        measurement,
        retainTokens: retainBudget
      });
      if (!range) {
        const saved = Math.max(0, tokensBefore - snapAfterR1.currentTokens);
        const prunedSeqs = receiptRes.pruned.map((p) => p.seq);
        const lastPrunedSeq = receiptRes.pruned[receiptRes.pruned.length - 1]?.replacementSeq;
        return {
          compacted: receiptsOffloaded > 0,
          receiptsOffloaded,
          foldedNodes: 0,
          tokensBefore,
          tokensAfter: snapAfterR1.currentTokens,
          tokensSaved: saved,
          usedFallbackSummarizer: false,
          usedExtractiveFallback: false,
          ...lastPrunedSeq !== void 0 ? { summarySeq: lastPrunedSeq } : {},
          ...prunedSeqs.length > 0 ? {
            shadowedSeqs: prunedSeqs,
            shadowedRange: { start: prunedSeqs[0], end: prunedSeqs[prunedSeqs.length - 1] }
          } : {}
        };
      }
      const mainRecentlyFailed = state.mainSummarizerFailedAt !== void 0 && Date.now() - state.mainSummarizerFailedAt < 10 * 6e4;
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
        logger: this.deps.logger
      });
      if (sumOutcome.usedFallback) {
        state.summarizerFallbackCount += 1;
        if (!sumOutcome.usedExtractive && !config.summarizationModel) {
          state.mainSummarizerFailedAt = Date.now();
        }
      }
      if (sumOutcome.usedExtractive) {
        state.extractiveFallbackCount += 1;
        state.mainSummarizerFailedAt = Date.now();
      }
      const landed = commitSyncFold({
        session,
        meter,
        startSeq: range.startSeq,
        endSeq: range.endSeq,
        summaryText: sumOutcome.summaryText,
        provider: sumOutcome.provider,
        model: sumOutcome.model,
        label: trigger === "overflow" ? "overflow-recovery" : trigger === "manual" ? "manual-compact" : "safeguard-checkpoint",
        ownerTurn,
        sourceCommandId,
        rawOutput: sumOutcome.rawOutput,
        llmStreamCall: sumOutcome.llmStreamCall,
        maxTokens: sumOutcome.maxTokens,
        usage: sumOutcome.usage,
        // During emergency overflow, accept any valid replacement even on small spans
        requireShrink: !isEmergency
      });
      if ("error" in landed) {
        this.deps.logger?.warn?.(`[dsh-compaction-ggrc] fold commit skipped (${trigger}): ${landed.error}`);
        const saved = Math.max(0, tokensBefore - snapAfterR1.currentTokens);
        return {
          compacted: receiptsOffloaded > 0,
          receiptsOffloaded,
          foldedNodes: 0,
          tokensBefore,
          tokensAfter: snapAfterR1.currentTokens,
          tokensSaved: saved,
          usedFallbackSummarizer: sumOutcome.usedFallback,
          usedExtractiveFallback: sumOutcome.usedExtractive
        };
      }
      const snapFinal = await this.resolveBudget(session, overrideRoute, signal);
      state.foldCount += 1;
      state.lastFoldStep = state.stepCounter;
      state.lastGaugeBucket = 0;
      state.lastGaugeGeneration = session.surface.replaceGeneration;
      state.lastGaugeZone = snapFinal.zone;
      state.totalTokensReclaimed += landed.tokensSaved;
      this.deps.logger?.info?.(
        `[dsh-compaction-ggrc] safeguard (${trigger}) landed ${landed.foldId}: ${receiptsOffloaded} receipts + ${landed.shadowedCount} folded nodes (${tokensBefore} -> ${snapFinal.currentTokens} tok, saved ${Math.max(0, tokensBefore - snapFinal.currentTokens)}, route=${sumOutcome.provider}/${sumOutcome.model}${sumOutcome.usedExtractive ? " [extractive]" : ""})`
      );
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
        summaryText: sumOutcome.summaryText
      };
    } finally {
      this.inFlightSessions.delete(session);
    }
  }
  /**
   * `agent/pre-step` handler:
   *  1. Model-switch safety (seamless compaction before switching to a tighter window)
   *  2. Red-zone safeguard (prevents ever hitting provider overflow!)
   *  3. Sparse tail gauge for multi-turn non-tool chats (appended cleanly to `decision.messages`)
   */
  async handlePreStep(params) {
    const { agent, signal, modelSelection, next } = params;
    const config = this.deps.getConfig();
    if (!config.auto || config.mode !== "ggrc" || signal.aborted) {
      return next();
    }
    const session = agent?.session;
    if (!session) return next();
    const prevRoute = session.requestHeader()?.config;
    const isModelSwitch = Boolean(prevRoute?.provider && prevRoute?.model && modelSelection?.provider && modelSelection?.model) && (prevRoute.provider !== modelSelection.provider || prevRoute.model !== modelSelection.model);
    try {
      if (isModelSwitch) {
        await this.runSafeguardCompaction({
          session,
          trigger: "model-switch",
          overrideRoute: { provider: modelSelection.provider, model: modelSelection.model },
          signal
        });
      } else {
        await this.runSafeguardCompaction({
          session,
          trigger: "red-pressure",
          signal
        });
      }
    } catch (err) {
      if (signal.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger?.warn?.(`[dsh-compaction-ggrc] pre-step safeguard warning: ${msg}`);
    }
    const decision = await next();
    if (!decision || decision.kind === "reject" || signal.aborted) return decision;
    const hasHumanUserMsg = Array.isArray(decision.messages) && decision.messages.some((m) => m?.source?.kind === "user");
    if (hasHumanUserMsg && config.enableModelTools) {
      try {
        const state = this.getState(session);
        const snapshot = await this.resolveBudget(session);
        if (snapshot.zone !== "green") {
          const measurement = this.deps.tokenMeter.measure(session);
          const topSpans = buildTopFoldableSpans({
            session,
            measurement,
            protectedTailTokens: Math.min(snapshot.retainTokens, Math.floor(snapshot.effectiveBudget * 0.2)),
            maxSpans: 5,
            minSpanTokens: Math.max(600, Math.floor(snapshot.effectiveBudget * 0.025))
          });
          const gauge = evaluateTailGauge({
            snapshot,
            config,
            state,
            surfaceReplaceGeneration: session.surface.replaceGeneration,
            topSpans
          });
          if (gauge.shouldEmit && gauge.text) {
            state.lastSpans.clear();
            for (const sp of topSpans) state.lastSpans.set(sp.spanId, sp);
            state.lastGaugeBucket = gauge.bucketPct;
            state.lastGaugeGeneration = session.surface.replaceGeneration;
            state.lastGaugeZone = snapshot.zone;
            return {
              ...decision,
              messages: [
                ...decision.messages,
                createFrozenUserMessage({
                  text: gauge.text,
                  source: {
                    kind: "ggrc-context-gauge",
                    form: "notice",
                    summary: gauge.summaryLabel ?? "Context gauge"
                  }
                })
              ]
            };
          }
        }
      } catch {
      }
    }
    return decision;
  }
  /**
   * `agent/request-error` handler: emergency overflow recovery (catches both
   * normalized `CONTEXT_WINDOW_EXCEEDED` and raw provider 400 context errors!).
   */
  async handleRequestError(params) {
    const { agent, failure, signal, next } = params;
    const config = this.deps.getConfig();
    if (!config.auto || config.mode !== "ggrc" || signal.aborted) return next();
    if (!isContextOverflowError(failure)) return next();
    const session = agent?.session;
    if (!session) return next();
    const state = this.getState(session);
    if (state.overflowRetries >= config.maxOverflowRetries) {
      return next();
    }
    const genBefore = session.surface.replaceGeneration;
    try {
      await this.runSafeguardCompaction({
        session,
        trigger: "overflow",
        signal
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger?.warn?.(`[dsh-compaction-ggrc] overflow recovery error: ${msg}`);
    }
    if (!signal.aborted && session.surface.replaceGeneration > genBefore) {
      state.overflowRetries += 1;
      return { kind: "retry" };
    }
    return next();
  }
  /**
   * Drop-in replacement for `/compact` (`CompactionEngine.compactNow`).
   */
  async handleManualCompact(agent, signal, sourceCommandId) {
    signal.throwIfAborted();
    const run = async (opSignal) => {
      const outcome = await this.runSafeguardCompaction({
        session: agent.session,
        trigger: "manual",
        ownerTurn: null,
        sourceCommandId,
        signal: opSignal
      });
      if (typeof this.deps.sessions?.flush === "function") {
        await this.deps.sessions.flush(agent.session);
      }
      if (!outcome.compacted) return null;
      return {
        compactionId: outcome.compactionId ?? `ggrc-${Date.now()}`,
        ...sourceCommandId ? { sourceCommandId } : {},
        startSeq: outcome.summarySeq ?? 0,
        summarySeq: outcome.summarySeq ?? 0,
        endSeq: outcome.summarySeq ?? 0,
        summary: [{ type: "text", text: outcome.summaryText ?? `Offloaded ${outcome.receiptsOffloaded} tool receipt(s).` }],
        shadowedRange: outcome.shadowedRange ?? { start: 0, end: 0 },
        shadowedSeqs: outcome.shadowedSeqs ?? [],
        shadowedTokenCount: outcome.tokensSaved
      };
    };
    if (typeof agent?.runMaintenance === "function") {
      return agent.runMaintenance((agentSignal) => run(AbortSignal.any([agentSignal, signal])));
    }
    return run(signal);
  }
};

// dsh-compaction-ggrc-repo/src/recall.ts
var DEFAULT_MAX_CHARS = 4e3;
var HARD_MAX_CHARS = 12e3;
function getRawEventContentText(ev) {
  if (ev.type === "user/message") {
    return { role: "user", text: extractBlocksText(ev.data?.content ?? ev.data?.message?.content) };
  }
  if (ev.type === "assistant/message") {
    return { role: "assistant", text: extractBlocksText(ev.data?.message?.content) };
  }
  if (ev.type === "tool/result") {
    return { role: "tool", text: extractBlocksText(ev.data?.message?.content) };
  }
  if (ev.type === "system/message") {
    return { role: "system", text: extractBlocksText(ev.data?.message?.content) };
  }
  if (ev.type === "developer/message") {
    return { role: "developer", text: extractBlocksText(ev.data?.message?.content) };
  }
  return { role: ev.type, text: "" };
}
function sliceWithQuery(params) {
  const { text, query, offset, maxChars } = params;
  const total = text.length;
  if (!query || !query.trim()) {
    const start = Math.min(total, Math.max(0, offset));
    const end = Math.min(total, start + maxChars);
    const snippet = text.slice(start, end);
    const hasMore = end < total;
    return {
      snippet,
      hasMore,
      ...hasMore ? { nextOffset: end } : {}
    };
  }
  const trimmed = query.trim();
  let matcher;
  try {
    matcher = new RegExp(trimmed, "i");
  } catch {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    matcher = new RegExp(escaped, "i");
  }
  const lines = text.split(/\r?\n/);
  const hitIndices = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (matcher.test(lines[i])) hitIndices.push(i);
  }
  if (hitIndices.length === 0) {
    return { snippet: "", hasMore: false, matchCount: 0 };
  }
  const ranges = [];
  for (const idx of hitIndices) {
    const lo = Math.max(0, idx - 2);
    const hi = Math.min(lines.length - 1, idx + 2);
    if (ranges.length > 0 && lo <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], hi);
    } else {
      ranges.push([lo, hi]);
    }
  }
  const hitSet = new Set(hitIndices);
  const formatLine = (lineIdx, raw) => {
    const prefix = `L${lineIdx + 1}: `;
    if (!hitSet.has(lineIdx)) {
      return raw.length > 260 ? `${prefix}${raw.slice(0, 260)}\u2026` : `${prefix}${raw}`;
    }
    if (raw.length <= 600) return `${prefix}${raw}`;
    const m = matcher.exec(raw);
    const pos = m?.index ?? 0;
    const winStart = Math.max(0, pos - 180);
    const winEnd = Math.min(raw.length, pos + 420);
    const lead = winStart > 0 ? "\u2026" : "";
    const trail = winEnd < raw.length ? "\u2026" : "";
    return `${prefix}${lead}${raw.slice(winStart, winEnd)}${trail}`;
  };
  const chunks = [];
  let len = 0;
  let truncated = false;
  for (const [lo, hi] of ranges) {
    const block = lines.slice(lo, hi + 1).map((line, i) => formatLine(lo + i, line)).join("\n");
    if (len + block.length > maxChars && chunks.length > 0) {
      truncated = true;
      break;
    }
    const piece = block.length > maxChars ? block.slice(0, maxChars) : block;
    chunks.push(piece);
    len += piece.length + 6;
    if (piece.length < block.length) {
      truncated = true;
      break;
    }
  }
  return {
    snippet: chunks.join("\n---\n"),
    hasMore: truncated,
    matchCount: hitIndices.length
  };
}
function collectArchivedSeqs(session) {
  const archivedSet = /* @__PURE__ */ new Set();
  const foldsById = /* @__PURE__ */ new Map();
  for (let seq = 0; seq <= session.seq; seq += 1) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    if (ev.type === "compaction/summary") {
      const shadowed = Array.isArray(ev.data?.shadowedSeqs) ? ev.data.shadowedSeqs.filter((n) => typeof n === "number") : [];
      for (const s of shadowed) archivedSet.add(s);
      const cid = typeof ev.data?.compactionId === "string" ? ev.data.compactionId : "";
      if (cid) {
        const shortId = makeShortFoldId(cid);
        const rec = { compactionId: cid, summarySeq: ev.seq, shadowedSeqs: shadowed };
        foldsById.set(cid.toLowerCase(), rec);
        foldsById.set(shortId.toLowerCase(), rec);
      }
    } else if (ev.type === "compaction/prune") {
      const shadowed = Array.isArray(ev.data?.shadowedSeqs) ? ev.data.shadowedSeqs.filter((n) => typeof n === "number") : [];
      for (const s of shadowed) archivedSet.add(s);
    }
  }
  const allArchived = [...archivedSet].sort((a, b) => a - b);
  return { allArchived, foldsById };
}
function executeRecall(session, req) {
  const refRaw = (req.ref ?? "all").trim() || "all";
  const offset = typeof req.offset === "number" && Number.isFinite(req.offset) && req.offset >= 0 ? Math.floor(req.offset) : 0;
  const maxChars = typeof req.maxChars === "number" && Number.isFinite(req.maxChars) && req.maxChars > 0 ? Math.min(HARD_MAX_CHARS, Math.max(200, Math.floor(req.maxChars))) : DEFAULT_MAX_CHARS;
  const limit = typeof req.limit === "number" && Number.isFinite(req.limit) && req.limit > 0 ? Math.min(15, Math.max(1, Math.floor(req.limit))) : 6;
  const seqMatch = /^(?:seq:)?(\d+)$/i.exec(refRaw);
  if (seqMatch) {
    const seqNum = Number(seqMatch[1]);
    const ev = session.eventAt(seqNum);
    if (!ev) {
      return {
        ref: refRaw,
        mode: "seq",
        totalArchivedEvents: 0,
        matches: [],
        note: `No event found at seq ${seqNum}.`
      };
    }
    const { role, text } = getRawEventContentText(ev);
    const toolName = ev.type === "tool/result" ? resolveToolNameForResult(session, ev) : void 0;
    const sliced = sliceWithQuery({ text, query: req.query, offset, maxChars });
    return {
      ref: `seq:${seqNum}`,
      mode: "seq",
      totalArchivedEvents: 1,
      matches: [
        {
          seq: seqNum,
          eventType: ev.type,
          role,
          ...toolName ? { toolName } : {},
          totalChars: text.length,
          offset,
          snippet: sliced.snippet,
          hasMore: sliced.hasMore,
          ...sliced.nextOffset !== void 0 ? { nextOffset: sliced.nextOffset } : {},
          ...sliced.matchCount !== void 0 ? { matchCount: sliced.matchCount } : {}
        }
      ],
      ...req.query && sliced.matchCount === 0 ? { note: `Query ${JSON.stringify(req.query)} had 0 matches in seq:${seqNum} (${text.length} chars). Retry without query or with a broader keyword.` } : {}
    };
  }
  const { allArchived, foldsById } = collectArchivedSeqs(session);
  const foldRec = foldsById.get(refRaw.toLowerCase());
  if (foldRec) {
    const targetSeqs = foldRec.shadowedSeqs;
    const perEventBudget2 = Math.max(400, Math.floor(maxChars / Math.min(limit, Math.max(1, targetSeqs.length))));
    const matches2 = [];
    for (const seq of targetSeqs) {
      const ev = session.eventAt(seq);
      if (!ev) continue;
      const { role, text } = getRawEventContentText(ev);
      if (!text) continue;
      const toolName = ev.type === "tool/result" ? resolveToolNameForResult(session, ev) : void 0;
      if (req.query && req.query.trim()) {
        const sliced = sliceWithQuery({ text, query: req.query, offset: 0, maxChars: perEventBudget2 });
        if (!sliced.matchCount) continue;
        matches2.push({
          seq,
          eventType: ev.type,
          role,
          ...toolName ? { toolName } : {},
          totalChars: text.length,
          offset: 0,
          snippet: sliced.snippet,
          hasMore: sliced.hasMore,
          matchCount: sliced.matchCount
        });
      } else {
        const sliced = sliceWithQuery({ text, offset, maxChars: perEventBudget2 });
        matches2.push({
          seq,
          eventType: ev.type,
          role,
          ...toolName ? { toolName } : {},
          totalChars: text.length,
          offset,
          snippet: sliced.snippet,
          hasMore: sliced.hasMore,
          ...sliced.nextOffset !== void 0 ? { nextOffset: sliced.nextOffset } : {}
        });
      }
      if (matches2.length >= limit) break;
    }
    return {
      ref: refRaw,
      mode: "fold",
      totalArchivedEvents: targetSeqs.length,
      matches: matches2,
      ...matches2.length === 0 ? {
        note: req.query ? `No matches for ${JSON.stringify(req.query)} inside ${refRaw} (${targetSeqs.length} archived events: seqs ${targetSeqs[0]}..${targetSeqs[targetSeqs.length - 1]}).` : `${refRaw} contains ${targetSeqs.length} archived events with no extractable text.`
      } : {}
    };
  }
  if (allArchived.length === 0) {
    return {
      ref: refRaw,
      mode: "search",
      totalArchivedEvents: 0,
      matches: [],
      note: "No archived or offloaded events exist in this session yet."
    };
  }
  const effectiveQuery = req.query?.trim() || (refRaw !== "all" ? refRaw : "");
  const perEventBudget = Math.max(500, Math.floor(maxChars / limit));
  const matches = [];
  for (let i = allArchived.length - 1; i >= 0; i -= 1) {
    const seq = allArchived[i];
    const ev = session.eventAt(seq);
    if (!ev) continue;
    const { role, text } = getRawEventContentText(ev);
    if (!text) continue;
    const toolName = ev.type === "tool/result" ? resolveToolNameForResult(session, ev) : void 0;
    if (effectiveQuery) {
      const sliced = sliceWithQuery({ text, query: effectiveQuery, offset: 0, maxChars: perEventBudget });
      if (!sliced.matchCount) continue;
      matches.push({
        seq,
        eventType: ev.type,
        role,
        ...toolName ? { toolName } : {},
        totalChars: text.length,
        offset: 0,
        snippet: sliced.snippet,
        hasMore: sliced.hasMore,
        matchCount: sliced.matchCount
      });
    } else {
      matches.push({
        seq,
        eventType: ev.type,
        role,
        ...toolName ? { toolName } : {},
        totalChars: text.length,
        offset: 0,
        snippet: text.slice(0, Math.min(240, perEventBudget)),
        hasMore: text.length > 240,
        ...text.length > 240 ? { nextOffset: 240 } : {}
      });
    }
    if (matches.length >= limit) break;
  }
  const foldList = [...new Set([...foldsById.values()].map((f) => makeShortFoldId(f.compactionId)))];
  return {
    ref: refRaw,
    mode: "search",
    totalArchivedEvents: allArchived.length,
    matches,
    ...matches.length === 0 ? {
      note: `No matches found across ${allArchived.length} archived events. Known folds: ${foldList.join(", ") || "none"}.`
    } : {}
  };
}

// dsh-compaction-ggrc-repo/src/tools.ts
function asRecord(val) {
  return val && typeof val === "object" && !Array.isArray(val) ? val : {};
}
function parseIntOpt(val) {
  if (typeof val === "number" && Number.isInteger(val) && val >= 0) return val;
  if (typeof val === "string" && /^\d+$/.test(val.trim())) return Number(val.trim());
  return void 0;
}
function createContextFoldTool(deps) {
  return {
    name: "context_fold",
    description: "Fold one or more completed, obsolete conversation spans into compact reversible checkpoints in a single batch to free context budget and eliminate distraction. Every folded message remains archived verbatim in the session log and can be retrieved anytime via `context_recall`. Use at natural task milestones when `<context-gauge>` indicates YELLOW/ORANGE pressure (never mid-edit or prematurely). Set `offload_stale_receipts=true` to also replace old oversized tool outputs with compact receipts in the same batch.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        spans: {
          type: "array",
          description: 'List of disjoint spans to fold in one batch. Reference either `span_id` from `<context-gauge>` (e.g. "S1") or explicit `start_seq` & `end_seq`.',
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              span_id: {
                type: "string",
                description: 'Span ID advertised by `<context-gauge>` (e.g. "S1", "S2").'
              },
              start_seq: {
                type: "integer",
                description: "Inclusive start sequence number (optional when `span_id` is supplied)."
              },
              end_seq: {
                type: "integer",
                description: "Inclusive end sequence number (optional when `span_id` is supplied)."
              },
              summary: {
                type: "string",
                description: "Concise, high-signal handoff summary preserving exact decisions, file paths, metrics, dead ends, and remaining constraints."
              },
              label: {
                type: "string",
                description: "Optional short topic label for this folded checkpoint."
              }
            },
            required: ["summary"]
          }
        },
        offload_stale_receipts: {
          type: "boolean",
          description: "When true (default), also replace stale oversized tool results outside the recent working tail with compact reversible receipts in the same batch."
        },
        list_spans: {
          type: "boolean",
          description: "When true, only inspect and return the current top foldable spans and budget without modifying context."
        }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          mode: { type: "string", enum: ["folded", "inspect", "noop"] },
          tokens_before: { type: "integer" },
          tokens_after: { type: "integer" },
          tokens_saved: { type: "integer" },
          budget_tokens: { type: "integer" },
          receipts_offloaded: { type: "integer" },
          folds: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                fold_id: { type: "string" },
                start_seq: { type: "integer" },
                end_seq: { type: "integer" },
                nodes: { type: "integer" },
                tokens_saved: { type: "integer" }
              },
              required: ["fold_id", "start_seq", "end_seq", "nodes", "tokens_saved"]
            }
          },
          available_spans: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                span_id: { type: "string" },
                start_seq: { type: "integer" },
                end_seq: { type: "integer" },
                tokens: { type: "integer" },
                nodes: { type: "integer" },
                label: { type: "string" }
              },
              required: ["span_id", "start_seq", "end_seq", "tokens", "nodes", "label"]
            }
          },
          warnings: {
            type: "array",
            items: { type: "string" }
          }
        },
        required: [
          "ok",
          "mode",
          "tokens_before",
          "tokens_after",
          "tokens_saved",
          "budget_tokens",
          "receipts_offloaded",
          "folds",
          "available_spans",
          "warnings"
        ]
      },
      render(_args, val) {
        const lines = [];
        if (val.mode === "inspect") {
          lines.push(
            `Context status: ${val.tokens_before} / ${val.budget_tokens} tok (${Math.round(val.tokens_before / Math.max(1, val.budget_tokens) * 100)}%).`
          );
        } else {
          lines.push(
            `Fold complete: ${val.tokens_before} -> ${val.tokens_after} tok (reclaimed ${val.tokens_saved} tok; ${val.folds.length} fold(s), ${val.receipts_offloaded} receipt(s)).`
          );
          for (const f of val.folds) {
            lines.push(`- ${f.fold_id}: seq=${f.start_seq}..${f.end_seq} (${f.nodes} nodes, -${f.tokens_saved} tok)`);
          }
        }
        if (val.available_spans.length > 0) {
          lines.push("Current foldable spans:");
          for (const sp of val.available_spans) {
            lines.push(`- ${sp.span_id}: seq=${sp.start_seq}..${sp.end_seq} (~${sp.tokens} tok, ${sp.nodes} nodes) \u2014 ${sp.label}`);
          }
        }
        if (val.warnings.length > 0) {
          lines.push("Notes: " + val.warnings.join("; "));
        }
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    isConcurrencySafe() {
      return false;
    },
    async execute(rawArgs, exec) {
      const session = exec?.agent?.session;
      if (!session) {
        throw new Error("context_fold requires an active agent session");
      }
      const args = asRecord(rawArgs);
      const config = deps.getConfig();
      const meter = deps.getMeter();
      const state = deps.getState(session);
      const budgetBefore = await deps.resolveBudget(session);
      const tokensBefore = budgetBefore.currentTokens;
      const rawSpans = Array.isArray(args.spans) ? args.spans : [];
      const listOnly = args.list_spans === true || rawSpans.length === 0 && args.offload_stale_receipts === false;
      if (listOnly) {
        const measurement = meter.measure(session);
        const spans = buildTopFoldableSpans({
          session,
          measurement,
          protectedTailTokens: Math.min(budgetBefore.retainTokens, Math.floor(budgetBefore.effectiveBudget * 0.2)),
          maxSpans: 6,
          minSpanTokens: 500
        });
        state.lastSpans.clear();
        for (const sp of spans) state.lastSpans.set(sp.spanId, sp);
        return {
          ok: true,
          mode: "inspect",
          tokens_before: tokensBefore,
          tokens_after: tokensBefore,
          tokens_saved: 0,
          budget_tokens: budgetBefore.effectiveBudget,
          receipts_offloaded: 0,
          folds: [],
          available_spans: spans.map((sp) => ({
            span_id: sp.spanId,
            start_seq: sp.startSeq,
            end_seq: sp.endSeq,
            tokens: sp.tokens,
            nodes: sp.nodeCount,
            label: sp.label
          })),
          warnings: []
        };
      }
      const warnings = [];
      let receiptsOffloaded = 0;
      const parsedRanges = [];
      for (const item of rawSpans) {
        const rec = asRecord(item);
        const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
        if (!summary) {
          warnings.push("skipped span with empty summary");
          continue;
        }
        const spanId = typeof rec.span_id === "string" ? rec.span_id.trim() : void 0;
        const startSeq = parseIntOpt(rec.start_seq);
        const endSeq = parseIntOpt(rec.end_seq);
        const label = typeof rec.label === "string" ? rec.label.trim() : void 0;
        parsedRanges.push({
          ...spanId ? { spanId } : {},
          ...startSeq !== void 0 ? { startSeq } : {},
          ...endSeq !== void 0 ? { endSeq } : {},
          summary,
          ...label ? { label } : {}
        });
      }
      if (state.lastSpans.size === 0 && parsedRanges.some((r) => r.spanId)) {
        const measurement = meter.measure(session);
        const spans = buildTopFoldableSpans({
          session,
          measurement,
          protectedTailTokens: Math.min(budgetBefore.retainTokens, Math.floor(budgetBefore.effectiveBudget * 0.2)),
          maxSpans: 6,
          minSpanTokens: 500
        });
        for (const sp of spans) state.lastSpans.set(sp.spanId, sp);
      }
      const batchRes = parsedRanges.length > 0 ? executeBatchFold({
        session,
        meter,
        ranges: parsedRanges,
        spanDirectory: state.lastSpans,
        provider: budgetBefore.provider,
        model: budgetBefore.model
      }) : { landed: [], skipped: [], totalTokensSaved: 0, totalNodesShadowed: 0 };
      for (const sk of batchRes.skipped) warnings.push(sk.reason);
      const shouldOffloadReceipts = args.offload_stale_receipts !== false;
      if (shouldOffloadReceipts) {
        const receiptRes = offloadStaleToolReceipts({
          session,
          meter,
          config
        });
        receiptsOffloaded = receiptRes.pruned.length;
        if (receiptsOffloaded > 0) {
          state.receiptCount += receiptsOffloaded;
          state.totalTokensReclaimed += receiptRes.tokensSaved;
        }
      }
      const budgetAfter = await deps.resolveBudget(session);
      const tokensAfter = budgetAfter.currentTokens;
      const tokensSaved = Math.max(0, tokensBefore - tokensAfter);
      if (batchRes.landed.length > 0 || receiptsOffloaded > 0) {
        state.foldCount += batchRes.landed.length;
        state.lastFoldStep = state.stepCounter;
        state.lastGaugeBucket = 0;
        state.lastGaugeGeneration = session.surface.replaceGeneration;
        state.totalTokensReclaimed += batchRes.totalTokensSaved;
      }
      const postMeasurement = meter.measure(session);
      const remainingSpans = buildTopFoldableSpans({
        session,
        measurement: postMeasurement,
        protectedTailTokens: Math.min(budgetAfter.retainTokens, Math.floor(budgetAfter.effectiveBudget * 0.2)),
        maxSpans: 5,
        minSpanTokens: 800
      });
      state.lastSpans.clear();
      for (const sp of remainingSpans) state.lastSpans.set(sp.spanId, sp);
      return {
        ok: batchRes.landed.length > 0 || receiptsOffloaded > 0 || warnings.length === 0,
        mode: batchRes.landed.length > 0 || receiptsOffloaded > 0 ? "folded" : "noop",
        tokens_before: tokensBefore,
        tokens_after: tokensAfter,
        tokens_saved: tokensSaved,
        budget_tokens: budgetAfter.effectiveBudget,
        receipts_offloaded: receiptsOffloaded,
        folds: batchRes.landed.map((f) => ({
          fold_id: f.foldId,
          start_seq: f.startSeq,
          end_seq: f.endSeq,
          nodes: f.shadowedCount,
          tokens_saved: f.tokensSaved
        })),
        available_spans: remainingSpans.map((sp) => ({
          span_id: sp.spanId,
          start_seq: sp.startSeq,
          end_seq: sp.endSeq,
          tokens: sp.tokens,
          nodes: sp.nodeCount,
          label: sp.label
        })),
        warnings
      };
    }
  };
}
function createContextRecallTool(deps) {
  return {
    name: "context_recall",
    description: "Retrieve verbatim archived originals that were previously offloaded to a `[GGRC-RECEIPT ref=seq:<N>]` or folded into a `[GGRC-FOLD id=fold-<id>]` checkpoint. Supports exact `ref` lookup, regex/keyword `query` filtering with context lines, and bounded `offset`/`max_chars` pagination so recalling never re-bloats the context window.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        ref: {
          type: "string",
          description: 'Archive target: `"seq:<N>"` for an offloaded tool result/message, `"fold-<id>"` for a folded checkpoint, or `"all"` to search across all archived events.'
        },
        query: {
          type: "string",
          description: "Optional substring or regex to filter matching lines (\xB12 lines context). Strongly recommended for large outputs."
        },
        offset: {
          type: "integer",
          description: "Character offset for paginated reading when `query` is omitted (default 0)."
        },
        max_chars: {
          type: "integer",
          description: "Maximum characters to return (default 4000, hard cap 12000)."
        },
        limit: {
          type: "integer",
          description: 'Maximum archived events to return when searching a fold or `"all"` (default 6, cap 15).'
        }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ref: { type: "string" },
          mode: { type: "string", enum: ["seq", "fold", "search"] },
          total_archived_events: { type: "integer" },
          matches: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                seq: { type: "integer" },
                event_type: { type: "string" },
                role: { type: "string" },
                tool_name: { type: "string" },
                total_chars: { type: "integer" },
                offset: { type: "integer" },
                snippet: { type: "string" },
                has_more: { type: "boolean" },
                next_offset: { type: "integer" },
                match_count: { type: "integer" }
              },
              required: ["seq", "event_type", "role", "total_chars", "offset", "snippet", "has_more"]
            }
          },
          note: { type: "string" }
        },
        required: ["ref", "mode", "total_archived_events", "matches"]
      },
      render(_args, val) {
        const lines = [
          `Recall (${val.mode} ref=${val.ref}, archived=${val.total_archived_events}, returned=${val.matches.length}):`
        ];
        for (const m of val.matches) {
          const tag = m.tool_name ? ` ${m.tool_name}` : "";
          const meta = m.match_count !== void 0 ? `matches=${m.match_count}, total=${m.total_chars} chars` : `offset=${m.offset}/${m.total_chars}${m.has_more && m.next_offset !== void 0 ? `, next_offset=${m.next_offset}` : ""}`;
          lines.push(`
--- [seq:${m.seq} ${m.role}${tag} | ${meta}] ---
${m.snippet}`);
        }
        if (val.note) lines.push(`
Note: ${val.note}`);
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    isConcurrencySafe() {
      return true;
    },
    async execute(rawArgs, exec) {
      const session = exec?.agent?.session;
      if (!session) {
        throw new Error("context_recall requires an active agent session");
      }
      const args = asRecord(rawArgs);
      const state = deps.getState(session);
      state.recallCount += 1;
      const res = executeRecall(session, {
        ref: typeof args.ref === "string" ? args.ref : void 0,
        query: typeof args.query === "string" ? args.query : void 0,
        offset: parseIntOpt(args.offset),
        maxChars: parseIntOpt(args.max_chars),
        limit: parseIntOpt(args.limit)
      });
      return {
        ref: res.ref,
        mode: res.mode,
        total_archived_events: res.totalArchivedEvents,
        matches: res.matches.map((m) => ({
          seq: m.seq,
          event_type: m.eventType,
          role: m.role,
          ...m.toolName ? { tool_name: m.toolName } : {},
          total_chars: m.totalChars,
          offset: m.offset,
          snippet: m.snippet,
          has_more: m.hasMore,
          ...m.nextOffset !== void 0 ? { next_offset: m.nextOffset } : {},
          ...m.matchCount !== void 0 ? { match_count: m.matchCount } : {}
        })),
        ...res.note ? { note: res.note } : {}
      };
    }
  };
}

// dsh-compaction-ggrc-repo/src/index.ts
var name = "dsh-compaction-ggrc";
var inject = ["llm", "tokenMeter", "sessions", "tools", "agents"];
function apply(ctx, pluginConfig = {}) {
  const logger = ctx?.logger;
  const {
    configPath: cfgPathInput,
    statusPath: statusPathInput,
    overrides: explicitOverrides,
    ...directConfig
  } = pluginConfig;
  const configPath = typeof cfgPathInput === "string" && cfgPathInput.trim() ? cfgPathInput.trim() : DEFAULT_COMPACTION_CONFIG_PATH;
  const statusPath = typeof statusPathInput === "string" && statusPathInput.trim() ? statusPathInput.trim() : DEFAULT_COMPACTION_STATUS_PATH;
  const mergedOverrides = {
    ...directConfig,
    ...explicitOverrides ?? {}
  };
  let currentConfig = loadGgrcConfigFromDisk(configPath, mergedOverrides);
  let disposed = false;
  let syncing = false;
  let pendingSync = false;
  const engine = new GgrcEngine({
    llm: ctx.llm,
    tokenMeter: ctx.tokenMeter,
    sessions: ctx.sessions,
    logger,
    getConfig: () => currentConfig
  });
  const patchedCompactionEngines = /* @__PURE__ */ new Map();
  let toolDisposers = [];
  function syncTools() {
    for (const dispose of toolDisposers) {
      try {
        dispose();
      } catch {
      }
    }
    toolDisposers = [];
    if (disposed || !currentConfig.enableModelTools || currentConfig.mode !== "ggrc") return;
    const toolDeps = {
      getConfig: () => currentConfig,
      getState: (session) => engine.getState(session),
      getMeter: () => ctx.tokenMeter,
      resolveBudget: (session) => engine.resolveBudget(session),
      logger
    };
    try {
      const d1 = ctx.tools.register(createContextFoldTool(toolDeps));
      const d2 = ctx.tools.register(createContextRecallTool(toolDeps));
      toolDisposers.push(d1, d2);
    } catch (err) {
      logger?.warn?.(`[dsh-compaction-ggrc] failed registering context tools: ${String(err)}`);
    }
  }
  async function syncMountedPresets() {
    if (disposed) return;
    if (syncing) {
      pendingSync = true;
      return;
    }
    currentConfig = loadGgrcConfigFromDisk(configPath, mergedOverrides);
    const store = ctx?.reflect?.store;
    if (!store || typeof store !== "object") return;
    syncing = true;
    try {
      const seenEntries = /* @__PURE__ */ new Set();
      let matchedPresets = 0;
      let updatedPresets = 0;
      const errors = [];
      const patchAllCompactNow = () => {
        const liveImpls = /* @__PURE__ */ new Set();
        for (const sym of Object.getOwnPropertySymbols(store)) {
          const impl = store[sym];
          if (!impl || impl.name !== "compaction") continue;
          liveImpls.add(impl);
          if (typeof impl.compactNow === "function" && !patchedCompactionEngines.has(impl)) {
            const originalCompactNow = impl.compactNow.bind(impl);
            patchedCompactionEngines.set(impl, { originalCompactNow });
            impl.compactNow = (agent, signal, sourceCommandId) => {
              if (!disposed && currentConfig.mode === "ggrc") {
                return engine.handleManualCompact(agent, signal, sourceCommandId);
              }
              return originalCompactNow(agent, signal, sourceCommandId);
            };
          }
        }
        for (const oldImpl of [...patchedCompactionEngines.keys()]) {
          if (!liveImpls.has(oldImpl)) patchedCompactionEngines.delete(oldImpl);
        }
      };
      patchAllCompactNow();
      for (const sym of Object.getOwnPropertySymbols(store)) {
        const impl = store[sym];
        if (!impl || impl.name !== "compaction") continue;
        const entry = impl.ctx?.fiber?.entry;
        if (!entry || seenEntries.has(entry)) continue;
        if (entry.options?.id !== "compaction-basic") continue;
        if (typeof entry.update !== "function") continue;
        seenEntries.add(entry);
        matchedPresets += 1;
        if (currentConfig.mode === "ggrc") {
          const desired = { auto: false };
          const curCfg = entry.options?.config ?? {};
          if (curCfg.auto !== false || Object.keys(curCfg).length > 1) {
            try {
              await entry.update({ config: desired });
              updatedPresets += 1;
            } catch (err) {
              const msg = String(err);
              errors.push(msg);
              logger?.warn?.(`[dsh-compaction-ggrc] failed disabling legacy compaction-basic auto: ${msg}`);
            }
          }
        }
      }
      if (updatedPresets > 0) {
        patchAllCompactNow();
      }
      if (statusPath) {
        try {
          mkdirSync(dirname(statusPath), { recursive: true });
          writeFileSync(
            statusPath,
            JSON.stringify(
              {
                ok: errors.length === 0,
                engine: "ggrc",
                version: "1.0.0",
                appliedAt: (/* @__PURE__ */ new Date()).toISOString(),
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
                  summarization: currentConfig.summarizationProvider ? `${currentConfig.summarizationProvider}/${currentConfig.summarizationModel}` : "smart-auto",
                  fallbackSummarizer: currentConfig.fallbackSummarizerProvider ? `${currentConfig.fallbackSummarizerProvider}/${currentConfig.fallbackSummarizerModel}` : "chunked-local",
                  activeRouteCount: currentConfig.modelRoutes.length
                }
              },
              null,
              2
            ) + "\n",
            "utf8"
          );
        } catch {
        }
      }
      if (updatedPresets > 0) {
        logger?.info?.(
          `[dsh-compaction-ggrc] active across ${matchedPresets} preset(s) (budget=${currentConfig.workingBudgetTokens}, zones=${Math.round(currentConfig.greenCeilingRatio * 100)}%/${Math.round(currentConfig.yellowCeilingRatio * 100)}%/${Math.round(currentConfig.redTriggerRatio * 100)}%, tools=${currentConfig.enableModelTools}, fallback=${currentConfig.fallbackSummarizerProvider ? `${currentConfig.fallbackSummarizerProvider}/${currentConfig.fallbackSummarizerModel}` : "chunked-auto"})`
        );
      }
    } finally {
      syncing = false;
      if (pendingSync && !disposed) {
        pendingSync = false;
        void syncMountedPresets();
      }
    }
  }
  syncTools();
  ctx.on("tools/post-execute", async (exec, result, next) => {
    const downstream = await next();
    if (disposed || !exec?.agent?.session || exec?.parent !== void 0) return downstream;
    try {
      const isError = Boolean(
        result?.isError === true || result?.ok === false || result?.error != null || typeof result?.exitCode === "number" && result.exitCode !== 0
      );
      const gaugeMsg = await engine.evaluatePostToolGauge(exec.agent.session, String(exec.name ?? ""), {
        args: exec.arguments,
        isError
      });
      if (!gaugeMsg) return downstream;
      const existing = Array.isArray(downstream?.additionalContexts) ? downstream.additionalContexts : [];
      return {
        ...downstream,
        additionalContexts: [...existing, gaugeMsg]
      };
    } catch {
      return downstream;
    }
  });
  ctx.on("agent/pre-step", (payload, next) => {
    if (disposed) return next();
    return engine.handlePreStep({
      agent: payload.agent,
      messages: payload.messages,
      signal: payload.signal,
      modelSelection: payload.modelSelection,
      next
    });
  });
  ctx.on("agent/request-error", (payload, next) => {
    if (disposed) return next();
    return engine.handleRequestError({
      agent: payload.agent,
      failure: payload.failure,
      signal: payload.signal,
      next
    });
  });
  ctx.on("agent/inbox/claimed", ({ agent }) => {
    if (!disposed && agent?.session) {
      engine.resetTurnMeter(agent.session);
    }
  });
  ctx.on("agent/status", ({ agent, status }) => {
    if (status === "idle" && agent?.session) {
      engine.getState(agent.session).overflowRetries = 0;
      engine.resetTurnMeter(agent.session, 0);
    }
  });
  ctx.on("session/event", (session, event) => {
    if (event?.type === "assistant/message" && session) {
      engine.getState(session).overflowRetries = 0;
      const usage = event?.data?.usage ?? event?.data?.metadata?.usage;
      if (usage) engine.recordUsageTelemetry(session, usage);
    }
  });
  let debounceTimer;
  const scheduleSync = (delayMs = 250) => {
    if (disposed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = void 0;
      currentConfig = loadGgrcConfigFromDisk(configPath, mergedOverrides);
      syncTools();
      void syncMountedPresets();
    }, delayMs);
  };
  const t1 = setTimeout(() => void syncMountedPresets(), 800);
  const t2 = setTimeout(() => void syncMountedPresets(), 3200);
  const offService = ctx?.on?.("internal/service", (serviceName) => {
    if (serviceName === "compaction") scheduleSync(300);
  });
  let watcher;
  if (configPath) {
    try {
      const dir = dirname(configPath);
      const targetFile = join(dir, basename(configPath)).toLowerCase();
      if (existsSync2(dir)) {
        watcher = watch(dir, (_eventType, filename) => {
          if (!filename || join(dir, String(filename)).toLowerCase() === targetFile) {
            scheduleSync(250);
          }
        });
        watcher.on("error", () => {
        });
      }
    } catch {
    }
  }
  ctx?.effect?.(() => () => {
    disposed = true;
    clearTimeout(t1);
    clearTimeout(t2);
    if (debounceTimer) clearTimeout(debounceTimer);
    if (typeof offService === "function") offService();
    for (const dispose of toolDisposers) {
      try {
        dispose();
      } catch {
      }
    }
    toolDisposers = [];
    for (const [impl, rec] of patchedCompactionEngines.entries()) {
      try {
        impl.compactNow = rec.originalCompactNow;
      } catch {
      }
    }
    patchedCompactionEngines.clear();
    try {
      watcher?.close();
    } catch {
    }
  }, "dsh-compaction-ggrc lifecycle");
}
export {
  DEFAULT_COMPACTION_CONFIG_PATH,
  DEFAULT_COMPACTION_STATUS_PATH,
  DEFAULT_EXECUTION_METER_CONFIG,
  DEFAULT_GGRC_CONFIG,
  GGRC_FOLD_MARKER,
  GGRC_RECEIPT_MARKER,
  GgrcEngine,
  analyzeSurfaceBalance,
  apply,
  buildCheckpointMessage,
  buildDeterministicExtractiveSummary,
  buildReceiptContent,
  buildTopFoldableSpans,
  chooseSummarizerRoute,
  codePointLength,
  commitSyncFold,
  computeBudgetSnapshot,
  createContextFoldTool,
  createContextRecallTool,
  createFrozenUserMessage,
  deepFreezeObj,
  estimateMessageSafe,
  estimateTextTokens,
  evaluateExecutionMeter,
  evaluateTailGauge,
  executeBatchFold,
  executeRecall,
  extractBlocksText,
  extractEventText,
  extractHighSignalAnchors,
  findRouteMeta,
  firstCompactableSurfaceIndex,
  freezeClonedMessage,
  inject,
  inspectCompactionLock,
  isAlreadyReceipt,
  isContextOverflowError,
  loadGgrcConfigFromDisk,
  makeShortFoldId,
  measureTextCodePoints,
  name,
  normalizeGgrcConfig,
  offloadStaleToolReceipts,
  resolveBalancedRange,
  resolveToolNameForResult,
  selectOldestCompactableRange,
  sliceCodePoints,
  summarizeSpanSafely
};
//# sourceMappingURL=index.js.map
