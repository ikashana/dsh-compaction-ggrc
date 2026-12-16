# dsh-compaction-ggrc

English | [简体中文](README.zh.md)

**Gauge-Guided Reversible Compaction (GGRC)** — a zero-fork, prefix-KV-cache-preserving, model-controlled, zero-deadlock context compaction plugin bundle for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

![GGRC architecture overview](docs/preview.svg)

---

## Why GGRC?

Fixed-window automatic compaction (`compaction-basic`) works well for short sessions, but long-horizon multi-tool agent runs expose four structural failure modes:

1. **Local / Small-Window Deadlocks**: When a session running on a 32K–256K local model crosses its context ceiling, sending the oversized prompt back to the same slow local model for summarization repeatedly times out or hits `CONTEXT_WINDOW_EXCEEDED` (HTTP 400), permanently bricking the session.
2. **Irreversible Lossy Summaries**: Once older tool outputs and diagnostic logs are replaced by a plain-text summary, exact hashes, line numbers, error codes, and numeric parameters are permanently lost, degrading late-stage accuracy.
3. **High-Threshold Attention Decay & Token Waste**: Waiting until 80%–85% of a 1M-token window before compacting forces every step to pay for hundreds of thousands of stale tool-log tokens while diluting model attention.
4. **Prefix KV Cache Thrashing**: Mutating historical nodes incrementally or injecting dynamic status text on every turn invalidates provider prompt caches, increasing latency and input cost.

GGRC replaces legacy fixed-window compaction across all mounted DSH presets (`standard`, `ptc`, `cordis`, `minimal`, `headless`) as a **zero-fork, zero-runtime-dependency host plugin** that is 100% reversible when disabled or uninstalled.

---

## Architecture

```mermaid
flowchart TD
    A["Per-Step & Post-Tool Monitor<br/>(TokenMeter + ModelRoute)"] --> B{"4-Zone Dynamic Budget<br/>effectiveBudget = min(workingBudget, physicalSafeWindow)"}
    B -->|"< 55% GREEN"| C["Zero Injection · Zero Mutation<br/>100% Prefix KV Cache Preservation"]
    B -->|"55% – 78% YELLOW"| D["Sparse Bucketed Tail &lt;context-gauge&gt;<br/>Only on 10% crossings outside 6-step cooldown"]
    B -->|"78% – 88% ORANGE"| E["Active Fold Guidance + Top-5 Balanced Spans<br/>Batch-fold back toward ~32% sawtooth target"]
    B -->|">= 88% RED or Provider Overflow"| F["Zero-Deadlock 3-Phase Safeguard"]

    E --> G["Model-Controlled Reversible Tools<br/>context_fold (batch surgical fold + pairing snap)<br/>context_recall (bounded seq / fold-id / regex recovery)"]

    F --> R1["Phase R1: Zero-LLM Tool Receipt Offload<br/>Replace stale oversized tool/result with semantic receipt<br/>carrying exact ref=seq:N pointer"]
    R1 -->|"Still above target"| R2["Phase R2: Smart / Fallback Chunked Summarizer<br/>Reuse warm cache on healthy large-window models;<br/>auto-route local/small/overflowed sessions to fallback or bounded chunks"]
    R2 -->|"All LLM endpoints failed / timed out"| R3["Phase R3: Deterministic Extractive Fold<br/>Millisecond 0-LLM anchor-preserving fold — never deadlocks"]
```

### Five Core Engineering Invariants

1. **100% Prefix KV Cache Preservation**: Silent in `GREEN` (`<55%`). In `YELLOW`/`ORANGE`, `<context-gauge>` (`<180 tokens`) is appended exclusively at the tail and only on quantized bucket crossings (default `10%`), never mutating system prompts or earlier messages.
2. **Anti-Anxiety Hysteresis & Sawtooth Target**: Combines green-zone silence, a post-fold cooldown (`cooldownSteps: 6`), and single-batch folding back to `~32%` (`targetPostCompactRatio: 0.32`), preventing anxious per-turn micro-compactions.
3. **Balanced Tool-Call Pairing & DSH Shadow-Price Invariants**: Never shadows `system/message` head nodes; automatically snaps arbitrary fold boundaries to closed `assistant(tool-call)` + `tool/result` pairs; strictly preserves DSH's `compaction/prune` / `compaction/summary` adjacency accounting invariants.
4. **Lossless On-Demand Recall (`context_recall`)**: Every R1 receipt (`[GGRC-RECEIPT ref=seq:N]`) and folded checkpoint (`[GGRC-FOLD id=fold-xxxx]`) references verbatim originals preserved in DSH's append-only session log. Models retrieve exact slices by `seq:N`, `fold-id`, or `ref="all"` with regex filtering (`±2` context lines) and hard character caps (`4,000` default / `12,000` max) so recall never re-bloats context.
5. **Universal Window Safety & Model-Switch Protection**: Computes safe output reservations even when local endpoints declare `maxTokens: 0`, and pre-compacts on `agent/pre-step` when switching mid-session from a 1M cloud model to a tighter local window.

---

## Research Inspiration & Paper Lineage

GGRC builds directly upon five peer-reviewed / technical-report ideas in LLM agent context management, while adding DSH-specific prefix-cache and anti-deadlock engineering:

| Component | Academic / Engineering Origin | Reference |
|---|---|---|
| **Model-Controlled Active Folding (`context_fold`)** | **Focus — Active Context Compression**: demonstrated that frontier LLMs can autonomously regulate working context via explicit compression tools, saving 22.7%–57% tokens without losing accuracy. | *Active Context Compression: Autonomous Memory Management in LLM Agents*, [arXiv:2601.07190](https://arxiv.org/abs/2601.07190) (2026) |
| **Proactive Multi-Granularity Trajectory Folding** | **AgentFold** & **Context-Folding**: showed that folding completed sub-task trajectories into concise working memory while preserving fine-grained recent steps enables stable long-horizon execution. | Rui Ye et al., *AgentFold: Long-Horizon Web Agents with Proactive Context Management*, [arXiv:2510.24699](https://arxiv.org/abs/2510.24699) (2025); *Scaling Long-Horizon LLM Agent via Context-Folding*, [arXiv:2510.11967](https://arxiv.org/abs/2510.11967) (2025) |
| **Phase R1 Zero-LLM Tool Receipt Offload** | **The Complexity Trap (JetBrains Research)**: proved that simple observation masking of stale tool outputs matches or beats expensive LLM summarization in both cost and downstream task score. | Tobias Lindenbauer et al., *The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management*, [arXiv:2508.21433](https://arxiv.org/abs/2508.21433) (2025) |
| **Archival Memory & Bounded Recall (`context_recall`)** | **MemGPT** & **Anthropic Context Engineering**: introduced OS-style paging over archival memory and principled context-budget curation so agents retain exact recall without keeping every byte resident. | Charles Packer et al., *MemGPT: Towards LLMs as Operating Systems*, [arXiv:2310.08560](https://arxiv.org/abs/2310.08560) (2023); Anthropic, *Effective Context Engineering for AI Agents* ([link](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents), 2025) |
| **Sparse Tail Gauge, Hysteresis Cooldown & R1→R2→R3 Deadlock Breaker** | **GGRC original engineering for DSH**: solves prefix KV cache invalidation, premature self-folding oscillation, tool-pairing boundary corruption, and local-model context-overflow deadlocks. | Implemented in `src/gauge.ts`, `src/surface-utils.ts`, `src/summarizer.ts`, `src/engine.ts` |

---

## Benchmark Results

All benchmarks compare **GGRC** against legacy fixed-window compaction under controlled A/B conditions.

### Benchmark 1: Real 298-Step Long-Horizon Agent Trace Replay (2,370 Events, 256K Local Window)

Replays a real 2,370-event / 298-step multi-tool development session (704 canonical conversation events after stripping prior compaction traces) against a 256K-window local model (`262,144` hard token ceiling):

- **Legacy (Short-Window Bypass)**: Misconfigured high `minContextWindowTokens` skips protection on 256K models until hard overflow.
- **Legacy Fixed-Window (85%)**: Standard 85% fixed-window threshold + weak truncation + summarizing back on the same local model.
- **GGRC**: 160K working budget for 256K window, sparse tail gauge, `context_fold`, R1 receipt offload, and R2/R3 safeguard.

| Metric | Legacy (Short-Window Bypass) | Legacy Fixed-Window (85%) | **GGRC** | GGRC Improvement |
|---|---:|---:|---:|---|
| Step Completion | 259 / 298 (86.91%) | 298 / 298 (100%) | **298 / 298 (100%)** | **Eliminates step-260 permanent deadlock** |
| Overflow / Timeout Failures | 1 (fatal deadlock) | 52 | **0** | **Zero deadlocks, zero overflows** |
| **Avg Input Tokens / Step** | 168,154 tok | 169,333 tok | **95,400 tok** | **-43.27% (vs Bypass) / -43.66% (vs Fixed85)** |
| Cumulative Input Tokens | 43.55M (stopped at 259; ~50.11M extrapolated) | 50.46M tok | **28.43M tok** | **-22.03M tokens saved** |
| Peak Prompt Size | 261,645 tok | 246,437 tok | **124,762 tok** | **-49.4% to -52.3% peak reduction** |
| **Prefix KV Cache Hit Rate** | 100% (until crash) | 99.66% | **98.65%** | **Only 4 sawtooth batch resets in 298 steps** |
| Auxiliary Summarizer LLM Calls | 0 | 52 failed attempts | **0** | **Closed via 12 self-folds + 28 R1 receipts** |
| Early Anchor Recoverability | 8 / 8 (uncompacted) | 8 / 8 | **8 / 8 (100%)** | **Lossless verbatim recovery** |

### Benchmark 2: Live Cloud LLM 16-Step Noisy Log Multi-Needle Recall (A/B Evaluation)

Executes 16 consecutive diagnostic tool steps (140 log lines per step) with **8 exact audit values** buried at the midpoint of odd-numbered tool logs (`PIPELINE_SEED`, `FAILING_COMMIT`, `MAX_DEPTH_CAP`, `OUTLIER_SAMPLE`, `TIMEOUT_PORT`, `MIN_ANI_THRESHOLD`, `RETRY_BACKOFF_MS`, `CHECKSUM_DIGEST`). On the final turn, the LLM must output strict JSON with zero guessing.

| Metric | Legacy Fixed-Window (Lossy, 42K window) | **GGRC (20K stress budget + `context_recall`)** | Relative Change |
|---|---:|---:|---|
| **Exact Fact Recall Accuracy** | **3 / 8 (37.5%)** (only tail N6–N8 survived; N1–N5 lost) | **8 / 8 (100.0%)** (all N1–N8 exact match) | **+62.5 pp (+166.7% relative)** |
| `context_recall` Calls | 0 (unsupported) | **2** | Targeted bounded retrieval |
| **Cumulative Input Tokens** | 315,484 tok | **204,454 tok** (includes recall turns) | **-35.19%** |
| **Final-Turn Prompt Tokens** | 27,049 tok | **12,368 tok** | **-54.28%** |

> **Methodology transparency**: Benchmark 2 intentionally used a compressed 20K stress budget so multiple compaction cycles trigger within 16 steps (yielding a 60% KV hit rate under synthetic stress where a single tool log consumes 28% of budget). Under realistic production budgets (160K–240K in Benchmark 1's 298-step replay), GGRC triggers only 4 sawtooth resets and maintains a **98.65%** prefix KV cache hit rate.

### Unit & Invariant Verification

`npm test` runs 10 deterministic invariant suites covering multi-window budget clamping (32K / 256K with `maxTokens: 0` / 1M), 4-zone gauge silence & cooldown, balanced tool-pairing snapping & system-head protection, R1 shadow-price idempotency, batch `context_fold` + `context_recall` round-trips, 262K overflow deadlock recovery (R2 fallback + R3 offline extractive), mid-session model-switch pre-compaction, full plugin unload cleanup, and v1.1 sparse `<execution-meter>` telemetry + anti-loop convergence alerts (**10 / 10 passing**).

### What's New in v1.1.0

- **Sparse Prefix-Cache-Safe Execution Meter (`<execution-meter>`)**: Short tasks (`< minStepsToEmit`, default `5`) stay 100% silent in `GREEN` (0 tokens). Longer multi-tool turns emit an append-only tail line only on step cadence (`emitEverySteps`, default `4`) or elapsed-time milestones (`45s / 120s / 300s`), reporting live step count, elapsed time, context occupancy, and session prefix KV cache hit rate (`cache=XX%`).
- **Anti-Loop & Consecutive-Failure Safeguard**: Immediately detects repetitive tool-call signatures (`repeatLoopThreshold`, default `3`) or consecutive tool errors (`consecutiveFailureThreshold`, default `3`) and injects a concise convergence nudge so agents pivot or conclude instead of spinning.
- **Enriched `<context-gauge>` Header**: Displays turn step count and elapsed time alongside token budget when triggered in `YELLOW` / `ORANGE` / `RED`.

---

## Installation

### Option A: DSH Plugin Manager / Discover (Recommended)

In DeepSeek Harness (`>= 0.2.3-alpha.4`), open **Plugins** and install by package name (once published to npm) or GitHub repository URL:

- **GitHub URL**: `https://github.com/ikashana/dsh-compaction-ggrc`
- **npm package**: `dsh-compaction-ggrc`

Or via the DSH `plugin_manager` tool:

```json
{
  "action": "install_bundle",
  "target": "https://github.com/ikashana/dsh-compaction-ggrc",
  "enabled": true
}
```

### Option B: Local Link (Development)

```json
{
  "action": "install_bundle",
  "target": "link:/path/to/dsh-compaction-ggrc",
  "enabled": true
}
```

---

## Configuration

All fields are optional and come with production-tested defaults. Override them in your profile's `cordis.patch.yml` under the `compaction-ggrc` row (or point `configPath` / `DSH_GGRC_CONFIG` to a JSON file for live hot-reload without restarting DSH):

```yaml
- id: compaction-ggrc
  config:
    workingBudgetTokens: 240000
    greenCeilingRatio: 0.55
    yellowCeilingRatio: 0.78
    redTriggerRatio: 0.88
    targetPostCompactRatio: 0.32
    cooldownSteps: 6
    enableModelTools: true
    # Optional large-window fallback summarizer for local/small-window models:
    fallbackSummarizerProvider: ""
    fallbackSummarizerModel: ""
    summarizerTimeoutMs: 90000
```

| Field | Default | Description |
|---|---|---|
| `auto` | `true` | Enable automatic gauge, R1/R2/R3 safeguard, and overflow recovery. |
| `mode` | `"ggrc"` | `"ggrc"` enables GGRC; `"legacy"` cleanly yields back to `compaction-basic`. |
| `workingBudgetTokens` | `240000` | Soft working-set ceiling (tokens). Automatically clamped below smaller physical windows. |
| `greenCeilingRatio` | `0.55` | Below this ratio: silent `GREEN` zone (zero injection, 100% prefix KV cache). |
| `yellowCeilingRatio` | `0.78` | Upper bound of `YELLOW` zone (sparse milestone gauge). |
| `redTriggerRatio` | `0.88` | Triggers automatic R1→R2→R3 safeguard. |
| `targetPostCompactRatio` | `0.32` | Post-compaction sawtooth target ratio back inside `GREEN`. |
| `cooldownSteps` | `6` | Minimum steps after a fold before emitting another `YELLOW` gauge. |
| `bucketStepPct` | `10` | Quantized percentage step for sparse gauge emission. |
| `receiptThresholdChars` | `3200` | Minimum character length of stale `tool/result` eligible for R1 receipt offload. |
| `receiptKeepRecentSteps` | `4` | Recent balanced tool steps preserved verbatim during R1 offload. |
| `retainTokens` | `32000` | Verbatim tail tokens retained during R2/R3 safeguard compaction (auto-clamped on small windows). |
| `enableModelTools` | `true` | Register `context_fold` and `context_recall` on `ctx.tools`. |
| `summarizationProvider` / `Model` | `""` | Explicit primary summarizer route (empty = smart auto: reuse healthy large-window main model). |
| `fallbackSummarizerProvider` / `Model` | `""` | Optional large-window fast fallback summarizer for local/small/overflowed sessions. |
| `summarizerTimeoutMs` | `90000` | Hard per-call timeout (ms) before falling back to R3 deterministic extractive fold. |
| `configPath` | `""` | Optional external JSON config path for file-watched hot-reloading. |
| `executionMeter.enabled` | `true` | Enable sparse `<execution-meter>` step/elapsed/cache telemetry and anti-loop alerts (v1.1). |
| `executionMeter.minStepsToEmit` | `5` | Minimum tool steps in a turn before routine meter lines begin (short tasks stay silent). |
| `executionMeter.emitEverySteps` | `4` | Step cadence between routine `<execution-meter>` emissions. |
| `executionMeter.elapsedThresholdsSec` | `[45, 120, 300]` | Elapsed-second milestones that emit a sparse progress checkpoint. |
| `executionMeter.repeatLoopThreshold` | `3` | Repetitive tool-signature count within a rolling window that triggers an anti-loop alert. |
| `executionMeter.consecutiveFailureThreshold` | `3` | Consecutive failing tool calls that trigger a pivot/convergence alert. |

---

## Reversibility & Uninstall

GGRC never forks DSH core and never rewrites session history destructively. Disabling or removing `dsh-compaction-ggrc` in **Plugins** immediately disposes all event listeners, unregisters `context_fold` / `context_recall`, restores original `compactNow` handlers, and returns the profile to default DSH compaction.

---

## Local Verification

```bash
npm test
```

## License

[MIT](LICENSE) © 2026 ikashana
