![GGRC architecture: 4-zone sparse tail gauge with sawtooth reset, immutable prefix KV cache with reversible fold/recall loop, and 3-phase zero-deadlock safeguard](preview.svg)

## Overview

**GGRC (Gauge-Guided Reversible Compaction)** is a zero-fork DeepSeek Harness (DSH) host plugin that replaces legacy fixed-window automatic compaction across all mounted presets (`standard`, `ptc`, `cordis`, `minimal`, and `headless`).

- **Prefix KV Cache Safe**: Emits nothing and mutates nothing below `55%` budget (`GREEN`). In `YELLOW`/`ORANGE`, appends a compact `<context-gauge>` only on quantized bucket crossings at the conversation tail—never altering the system prompt or earlier prefix.
- **Model-Controlled & Losslessly Reversible**: Registers `context_fold` (batch surgical folding with automatic tool-call/tool-result pairing) and `context_recall` (bounded keyword/regex/paginated verbatim retrieval from DSH's append-only session log).
- **Zero-Deadlock 3-Phase Safeguard**: Protects 8K–2M context windows equally (including local 32K–256K models) through **R1** zero-LLM tool receipt offload → **R2** smart/fallback bounded chunked summarizer with hard timeout → **R3** millisecond deterministic extractive backstop.
- **Sparse Execution Meter & Anti-Loop Guardrails (v1.1)**: Stays 0-token silent on short tasks (`<5` steps) while tracking step cadence, elapsed milestones, prefix KV cache hit rate, repetitive tool loops, and consecutive tool failures on long turns.

## Research Lineage

GGRC synthesizes and extends five lines of published agent context-management research for DSH's append-only surface architecture:

| Mechanism in GGRC | Academic Inspiration | Reference |
|---|---|---|
| Autonomous model-driven folding (`context_fold`) | **Focus (Active Context Compression)**: model-initiated compression via dedicated tools | [arXiv:2601.07190](https://arxiv.org/abs/2601.07190) (2026) |
| Proactive multi-granularity trajectory folding | **AgentFold** & **Context-Folding**: folding completed sub-tasks while keeping active working steps | [arXiv:2510.24699](https://arxiv.org/abs/2510.24699), [arXiv:2510.11967](https://arxiv.org/abs/2510.11967) (2025) |
| **R1** zero-LLM stale tool output offload | **The Complexity Trap** (JetBrains Research): observation masking matches or outperforms LLM summarization | [arXiv:2508.21433](https://arxiv.org/abs/2508.21433) (2025) |
| Tiered archive + bounded on-demand retrieval (`context_recall`) | **MemGPT** & **Anthropic Context Engineering**: paging archival memory and managing attention budgets | [arXiv:2310.08560](https://arxiv.org/abs/2310.08560), [Anthropic](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) |
| Sparse tail gauge, hysteresis cooldown & R1→R2→R3 deadlock breaker | **GGRC DSH engineering contribution**: prefix-cache preservation, anti-anxiety throttling, and local-model safety | — |

## Benchmark Results

### 1. Real 298-Step Long-Horizon Trace Replay (2,370 Events, 256K Local Model Window)

| Metric | Legacy (Short-Window Bypass) | Legacy Fixed-Window (85%) | **GGRC** | Improvement |
|---|---:|---:|---:|---|
| Step Completion | 259 / 298 (86.91%) | 298 / 298 (100%) | **298 / 298 (100%)** | Eliminates step-260 permanent deadlock |
| Overflow / Timeout Failures | 1 (fatal deadlock) | 52 | **0** | Zero deadlocks, zero overflows |
| Avg Input Tokens / Step | 168,154 | 169,333 | **95,400** | **-43.27% / -43.66%** |
| Cumulative Input Tokens | 43.55M (stopped at 259) | 50.46M | **28.43M** | **-22.03M tokens saved** |
| Peak Prompt Tokens | 261,645 | 246,437 | **124,762** | **-49.4% to -52.3%** |
| Prefix KV Cache Hit Rate | 100% (until crash) | 99.66% | **98.65%** | Only 4 sawtooth batch resets |
| External Summarizer LLM Calls | 0 | 52 failed attempts | **0** | Closed via 12 self-folds + 28 R1 receipts |

### 2. Live Cloud LLM 16-Step Noisy Log Multi-Needle Recall (8 Buried Facts)

| Metric | Legacy Fixed-Window (Lossy) | **GGRC (Receipt + `context_recall`)** | Change |
|---|---:|---:|---|
| Exact Fact Recall Accuracy | 3 / 8 (37.5%) | **8 / 8 (100.0%)** | **+62.5 pp (+166.7% relative)** |
| `context_recall` Calls | 0 | **2** | Targeted verbatim recovery |
| Cumulative Input Tokens | 315,484 | **204,454** | **-35.19%** (incl. recall turns) |
| Final-Turn Prompt Tokens | 27,049 | **12,368** | **-54.28%** |

## Configuration & Reversibility

Configure options under the `compaction-ggrc` row in your profile's `cordis.patch.yml` (key options: `workingBudgetTokens`, `greenCeilingRatio`, `yellowCeilingRatio`, `redTriggerRatio`, `targetPostCompactRatio`, `cooldownSteps`, `fallbackSummarizerProvider`, `fallbackSummarizerModel`, `enableModelTools`).

Disabling or uninstalling this bundle cleanly removes all hooks and tools and restores DSH's default `compaction-basic` behavior without affecting existing sessions.
