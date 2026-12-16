# dsh-compaction-ggrc

[English](README.md) | 简体中文

**GGRC（Gauge-Guided Reversible Compaction，仪表引导式可逆上下文压缩）** — 面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的零 Fork、前缀 KV Cache 零破坏、模型自控、防死锁上下文压缩插件。

![GGRC 架构总览](docs/preview.svg)

---

## 为什么需要 GGRC？

传统的固定窗口自动压缩（`compaction-basic`）在短会话中运行良好，但在长程多工具 Agent 任务中会暴露出四类结构性短板：

1. **本地 / 小窗模型永久死锁**：当 32K–256K 本地模型冲破上下文上限时，如果紧急压缩仍把超长 Prompt 发回同一个本地慢模型做摘要，就会反复超时或直接撞上 `CONTEXT_WINDOW_EXCEEDED`（HTTP 400），导致整个会话永久卡死。
2. **不可逆信息丢失（Lossy Compaction）**：历史工具输出与诊断日志一旦被压缩成一段无锚点摘要文本，其中的精确哈希、行号、报错码、实验数值便永久消失，直接拉低长程任务后半段准确率。
3. **高阈值注意力腐烂与 Token 浪费**：在 1M 窗口下等到 80%–85% 才触发被动压缩，会让模型长期在数十万过时工具日志中推理，既浪费大量输入费用，又显著稀释注意力。
4. **前缀 KV Cache 击穿**：逐轮原地篡改历史消息或每步动态插入变化文本，会反复击穿服务商的 Prefix Prompt Cache，导致首字延迟上升、实际推理成本反增。

GGRC 以**零 Fork、零外部运行时依赖的宿主插件**形式，全面接管 DSH 全部已挂载预设（`standard`、`ptc`、`cordis`、`minimal`、`headless`）的自动压缩与 `/compact`，停用或卸载即可 100% 无损还原。

---

## 核心架构

```mermaid
flowchart TD
    A["每步前 / 工具后监测<br/>(TokenMeter + ModelRoute)"] --> B{"四区段动态预算判定<br/>effectiveBudget = min(workingBudget, physicalSafeWindow)"}
    B -->|"< 55% GREEN"| C["零注入 · 零改动<br/>100% 保持 Prefix KV Cache"]
    B -->|"55% – 78% YELLOW"| D["仅在 10% 桶跃迁且非冷却期<br/>尾挂稀疏 &lt;context-gauge&gt; 与候选 Span"]
    B -->|"78% – 88% ORANGE"| E["主动折叠引导 + Top-5 合法 Span<br/>单次批量折叠回落至 ~32% 锯齿目标"]
    B -->|">= 88% RED 或上游溢出"| F["防死锁三级熔断管线"]

    E --> G["模型自控可逆工具<br/>context_fold（单次批量折叠 + 工具配对对齐）<br/>context_recall（按 seq / fold-id / 正则有界召回）"]

    F --> R1["Phase R1：零 LLM 工具回执卸荷<br/>将陈旧超大 tool/result 压为紧凑语义回执<br/>附带精确 ref=seq:N 检索指针"]
    R1 -->|"仍超目标线"| R2["Phase R2：智能 / 大窗分块摘要<br/>大窗健康模型复用热前缀缓存；<br/>本地/小窗/溢出自动切至备用大窗模型或分块摘要"]
    R2 -->|"所有 LLM 端点均失败/超时"| R3["Phase R3：确定性抽取式兜底折叠<br/>毫秒级 0-LLM 保留锚点折叠，永不死锁"]
```

### 五项核心工程不变式

1. **Prefix KV Cache 零破坏**：绿区（`<55%`）完全静默，不注入任何字符；黄/橙区仅在跨越量化分桶（默认 `10%`）且结束冷却期后，在对话尾部追加紧凑 `<context-gauge>`（`<180 tokens`），绝不修改系统提示词或历史前缀。
2. **防焦虑迟滞与锯齿回落**：通过「绿区静默 + 折叠后 `6` 步冷却 + 单次批量折回 `~32%`」的迟滞策略，杜绝模型每步碎步折叠导致缓存频繁失效。
3. **严格工具配对与 DSH 影子记账保护**：强制保护 `system/message` 头部；任意折叠边界自动对齐到闭合的 `assistant(tool-call)` + `tool/result` 成对切点；严格遵守 DSH `compaction/prune` / `compaction/summary` 紧邻 `surfaceOp: replace` 的记账不变式。
4. **全可逆按需召回（`context_recall`）**：所有被 R1 卸荷（`[GGRC-RECEIPT ref=seq:N]`）或被 `context_fold` 折叠（`[GGRC-FOLD id=fold-xxxx]`）的原文均完整留存在 DSH append-only 会话日志中。模型可按 `seq:N`、`fold-id` 或 `ref="all"` 搭配关键词/正则（`±2` 行上下文）及有界分页（默认 `4,000` 字符、硬顶 `12,000` 字符）无损回查，既保证 100% 精确召回，又防止二次撑爆上下文。
5. **全尺度窗口保护与切模型预压**：即使本地服务端声明 `maxTokens: 0`，也自动预留合理输出缓冲（8%，2K–16K）；会话中途从 1M 云端模型切回 256K 本地模型时，`agent/pre-step` 自动提前压至安全水位。

---

## 学术思想与论文溯源

GGRC 的设计融合了五项已发表的 LLM Agent 上下文管理研究成果，并在此基础上针对 DSH 架构补全了前缀缓存保护与防死锁工程机制：

| GGRC 核心模块 | 借鉴的学术思想 | 论文 / 文献来源 |
|---|---|---|
| **模型自主批量折叠（`context_fold`）** | **Focus（Active Context Compression）**：验证了前沿模型在配备专用压缩工具后，能够自主决定何时压缩哪段探索历史，在保持任务准确率的同时节省 22.7%–57% Token。 | *Active Context Compression: Autonomous Memory Management in LLM Agents*, [arXiv:2601.07190](https://arxiv.org/abs/2601.07190) (2026) |
| **主动式多粒度轨迹折叠** | **AgentFold** 与 **Context-Folding**：提出将已完成子任务的冗长轨迹折叠为紧凑工作记忆、同时保留近期细粒度操作，是支撑超长程 Agent 稳定推进的关键范式。 | Rui Ye et al., *AgentFold: Long-Horizon Web Agents with Proactive Context Management*, [arXiv:2510.24699](https://arxiv.org/abs/2510.24699) (2025); *Scaling Long-Horizon LLM Agent via Context-Folding*, [arXiv:2510.11967](https://arxiv.org/abs/2510.11967) (2025) |
| **Phase R1 零 LLM 工具回执卸荷** | **The Complexity Trap（JetBrains Research）**：实证表明对陈旧工具观察结果做简单屏蔽（Observation Masking），在成本与任务表现上均可媲美甚至优于昂贵的 LLM 摘要。 | Tobias Lindenbauer et al., *The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management*, [arXiv:2508.21433](https://arxiv.org/abs/2508.21433) (2025) |
| **归档分层与有界原文召回（`context_recall`）** | **MemGPT** 与 **Anthropic Context Engineering**：将上下文视为受控工作内存，把冷数据下沉至可检索外部归档并按需分页调回，兼顾注意力质量与精确记忆。 | Charles Packer et al., *MemGPT: Towards LLMs as Operating Systems*, [arXiv:2310.08560](https://arxiv.org/abs/2310.08560) (2023); Anthropic, *Effective Context Engineering for AI Agents* ([原文链接](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents), 2025) |
| **稀疏尾挂状态条、防焦虑冷却与 R1→R2→R3 熔断** | **GGRC 针对 DSH 的工程原创**：解决前缀 KV Cache 击穿、模型频繁碎步折叠振荡、工具配对边界破坏以及本地小窗超限永久死锁问题。 | 见 `src/gauge.ts`、`src/surface-utils.ts`、`src/summarizer.ts`、`src/engine.ts` |

---

## 实测对比结果

以下两项受控 A/B 评测在相同对话轨迹与任务目标下，将 **GGRC** 与传统固定窗口压缩进行横向实测对比。

### 实测 1：真实 298 步长程开发会话完整回放（2,370 事件，256K 本地模型硬上限）

回放一条真实长程多工具会话（共 2,370 条日志事件，剥离旧压缩记录后为 704 条规范对话事件 / 298 个推理步），目标运行环境为 256K 窗口本地模型（硬上限 `262,144 tokens`）：

- **Legacy（短窗保护盲区）**：旧版过高 `minContextWindowTokens` 配置跳过 256K 模型保护直至硬溢出。
- **Legacy Fixed-Window（85%）**：标准 85% 固定窗口阈值 + 弱裁剪 + 回发同一本地模型做摘要。
- **GGRC**：适配 256K 窗口的 160K 工作预算 + 稀疏状态条 + `context_fold` + R1 回执卸荷 + R2/R3 防死锁熔断。

| 核心指标 | Legacy（短窗盲区） | Legacy 固定窗口（85%） | **GGRC（新引擎）** | GGRC 相对改进 |
|---|---:|---:|---:|---|
| 任务步数完成度 | 259 / 298 (86.91%) | 298 / 298 (100%) | **298 / 298 (100%)** | **彻底消除第 260 步永久死锁** |
| 溢出 / 本地摘要超时次数 | 1（即刻死锁） | 52 次 | **0 次** | **零死锁、零溢出、零超时** |
| **步均输入 Token** | 168,154 tok | 169,333 tok | **95,400 tok** | **↓ 43.27%（vs 盲区） / ↓ 43.66%（vs Fixed85）** |
| 全程累计输入 Token | 43.55M（停于 259 步；折算 298 步 ~50.11M） | 50.46M tok | **28.43M tok** | **净省 22.03M 输入 Token** |
| 峰值 Prompt 大小 | 261,645 tok | 246,437 tok | **124,762 tok** | **峰值压降 49.4%–52.3%** |
| **Prefix KV Cache 命中率** | 100%（未压缩至崩溃） | 99.66% | **98.65%** | **298 步全程仅 4 次批量锯齿重置** |
| 外部摘要 LLM 调用次数 | 0 | 52 次尝试失败 | **0 次** | **12 次自折 + 28 次零 LLM 回执即闭环** |
| 早期关键锚点可恢复率 | 8 / 8（未压缩） | 8 / 8 | **8 / 8 (100%)** | **无损可逆检索** |

### 实测 2：真实云端 LLM 16 步高噪声多针精确事实召回（A/B 实测）

调用真实云端推理模型连续执行 16 步高噪声工具诊断（每步返回 140 行日志），在单数步骤日志正中埋入 **8 项精确审计指标**（`PIPELINE_SEED`、`FAILING_COMMIT`、`MAX_DEPTH_CAP`、`OUTLIER_SAMPLE`、`TIMEOUT_PORT`、`MIN_ANI_THRESHOLD`、`RETRY_BACKOFF_MS`、`CHECKSUM_DIGEST`），终轮要求输出严格 JSON，禁止任何猜测。

| 核心指标 | Legacy 固定窗口（不可逆，42K 模拟窗） | **GGRC（20K 压测预算 + `context_recall`）** | 相对变化 |
|---|---:|---:|---|
| **8 项精确指标任务完成率** | **3 / 8 (37.5%)**（仅尾部 N6–N8 存活，早期 N1–N5 永久丢失） | **8 / 8 (100.0%)**（N1–N8 全部精确命中） | **+62.5 pp（相对 +166.7%）** |
| `context_recall` 召回调用 | 0（无此能力） | **2 次** | 按需定向精准取回，不重灌全量日志 |
| **全程累计输入 Token** | 315,484 tok | **204,454 tok**（已含 2 轮召回开销） | **↓ 35.19%** |
| **终轮推理 Prompt 大小** | 27,049 tok | **12,368 tok** | **↓ 54.28%** |

> **评测边界透明说明**：实测 2 为在短短 16 步内强行触发多轮压缩，人为设定了极小的 20K 压测预算（单步工具日志即占预算 28%），因此该高压微型场景下 GGRC 的 KV 命中率为 60%；而在真实生产尺度的 160K–240K 预算下（实测 1 的 298 步完整回放），GGRC 全程仅触发 4 次锯齿重置，Prefix KV Cache 命中率稳定保持在 **98.65%**。

### 核心不变式单元测试

执行 `npm test` 运行 10 项确定性不变式与边界压测，覆盖 32K / 256K（含 `maxTokens: 0`）/ 1M 多窗口动态预算、四区段状态条静默与冷却、工具配对边界对齐与系统头保护、R1 影子记账幂等性、批量 `context_fold` + `context_recall` 闭环、262K 溢出死锁脱困（R2 备用模型 + R3 离线抽取）、中途切模型预压、插件干净卸载，以及 v1.1 稀疏 `<execution-meter>` 遥测与反死循环护栏（**10 / 10 全部通过**）。

### v1.1.0 新增特性

- **稀疏零缓存破坏执行遥测（`<execution-meter>`）**：短任务（`< minStepsToEmit`，默认 `5` 步）在绿区保持 100% 静默（0 token）；长程多工具任务仅按步数节拍（`emitEverySteps`，默认每 `4` 步）或耗时里程碑（`45s / 120s / 300s`）在尾部追加单行状态，汇报步数、耗时、上下文水位与会话实时前缀 KV 缓存命中率（`cache=XX%`）。
- **反死循环与连续报错收敛护栏**：即时识别滚动窗口内的重复工具调用签名（`repeatLoopThreshold`，默认 `3` 次）或连续工具报错（`consecutiveFailureThreshold`，默认 `3` 次），触发收敛提示促使模型换路或及时收口。
- **增强 `<context-gauge>` 头信息**：黄/橙/红区状态条同步附带当前轮次步数与耗时。

---

## 安装方式

### 方式一：DSH 插件管理器 / 发现页安装（推荐）

在 DeepSeek Harness（`>= 0.2.3-alpha.4`）中打开 **插件（Plugins）**，可直接通过 GitHub 仓库地址或 npm 包名安装：

- **GitHub 仓库**：`https://github.com/ikashana/dsh-compaction-ggrc`
- **npm 包名**：`dsh-compaction-ggrc`

或直接调用 `plugin_manager` 工具：

```json
{
  "action": "install_bundle",
  "target": "https://github.com/ikashana/dsh-compaction-ggrc",
  "enabled": true
}
```

### 方式二：本地开发链接安装

```json
{
  "action": "install_bundle",
  "target": "link:/path/to/dsh-compaction-ggrc",
  "enabled": true
}
```

---

## 配置说明

所有参数均为可选，默认即可开箱即用。如需调优，可在当前 profile 的 `cordis.patch.yml` 中配置 `compaction-ggrc` 行（或通过 `configPath` / `DSH_GGRC_CONFIG` 指向外部 JSON 文件实现热重载）：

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
    # 可选：为本地/小窗模型配置大窗快速备用摘要模型
    fallbackSummarizerProvider: ""
    fallbackSummarizerModel: ""
    summarizerTimeoutMs: 90000
```

| 参数 | 默认值 | 说明 |
|---|---|---|
| `auto` | `true` | 开启自动状态条、R1/R2/R3 防死锁熔断与溢出自愈。 |
| `mode` | `"ggrc"` | `"ggrc"` 启用 GGRC；设为 `"legacy"` 可临时退回原生 `compaction-basic`。 |
| `workingBudgetTokens` | `240000` | 软工作集预算上限（tokens），小窗口模型会自动按物理安全上限向下钳制。 |
| `greenCeilingRatio` | `0.55` | 低于此比例处于 `GREEN` 绿区（零注入、100% 保持前缀 KV 缓存）。 |
| `yellowCeilingRatio` | `0.78` | `YELLOW` 黄区上限（仅跨桶稀疏提醒）。 |
| `redTriggerRatio` | `0.88` | 触发自动 R1→R2→R3 熔断保护线。 |
| `targetPostCompactRatio` | `0.32` | 压缩后锯齿回落目标比例（回到绿区）。 |
| `cooldownSteps` | `6` | 折叠后的冷却步数，冷却期内不重复弹出黄区提醒。 |
| `bucketStepPct` | `10` | 状态条分桶步长（百分比）。 |
| `receiptThresholdChars` | `3200` | R1 回执卸荷触发的陈旧 `tool/result` 最小字符数。 |
| `receiptKeepRecentSteps` | `4` | R1 卸荷时强制原文保留的最近工具步骤数。 |
| `retainTokens` | `32000` | R2/R3 兜底摘要时保留的尾部原文 Token 目标（小窗自动钳制）。 |
| `enableModelTools` | `true` | 是否向模型注册 `context_fold` 与 `context_recall` 工具。 |
| `summarizationProvider` / `Model` | `""` | 指定主摘要模型（留空为智能自动：健康大窗主模型直接复用热缓存）。 |
| `fallbackSummarizerProvider` / `Model` | `""` | 可选的 R2 大窗快速备用摘要模型，专供本地/小窗/溢出场景兜底。 |
| `summarizerTimeoutMs` | `90000` | 单次摘要硬超时（毫秒），超时自动切备用或降级 R3 确定性抽取折叠。 |
| `configPath` | `""` | 可选外部 JSON 配置文件路径，支持文件监听热生效。 |
| `executionMeter.enabled` | `true` | 开启 v1.1 稀疏 `<execution-meter>` 步数/耗时/缓存遥测与反死循环护栏。 |
| `executionMeter.minStepsToEmit` | `5` | 常规执行遥测的最小工具步数门槛（短任务 100% 静默）。 |
| `executionMeter.emitEverySteps` | `4` | 常规 `<execution-meter>` 的步数发送间隔。 |
| `executionMeter.elapsedThresholdsSec` | `[45, 120, 300]` | 触发稀疏耗时检查点的秒级里程碑列表。 |
| `executionMeter.repeatLoopThreshold` | `3` | 滚动窗口内重复工具签名触发反死循环告警的次数阈值。 |
| `executionMeter.consecutiveFailureThreshold` | `3` | 连续工具报错触发换路/收敛告警的次数阈值。 |

---

## 可逆性与卸载

GGRC 不修改任何 DSH 核心代码，也不破坏历史会话日志。在 **插件（Plugins）** 中禁用或卸载 `dsh-compaction-ggrc` 后，所有钩子与工具都会自动注销，原 `compactNow` 处理器与 `compaction-basic` 行为立即完整恢复。

---

## 本地测试

```bash
npm test
```

## 开源协议

[MIT](LICENSE) © 2026 ikashana
