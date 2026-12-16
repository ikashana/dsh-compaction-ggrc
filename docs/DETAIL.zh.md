![GGRC 架构示意：四区段稀疏尾挂状态条与锯齿回落、不可变前缀 KV 缓存与可逆折叠/召回闭环、以及三级防死锁熔断管线](preview.svg)

## 概述

**GGRC（Gauge-Guided Reversible Compaction，仪表引导式可逆上下文压缩）** 是一款面向 DeepSeek Harness（DSH）的零 Fork 宿主插件，无侵入接管全部已挂载预设（`standard`、`ptc`、`cordis`、`minimal`、`headless`）的自动与手动 `/compact` 压缩生命周期。

- **Prefix KV Cache 零破坏**：绿区（`<55%`）完全静默、零注入、零改动；黄/橙区仅在跨越分桶边界且结束冷却期后于对话尾部追加紧凑 `<context-gauge>`，绝不修改系统提示词或历史前缀。
- **模型自控且无损可逆**：向模型注册 `context_fold`（单次批量折叠，自动对齐工具调用/返回配对）与 `context_recall`（基于 DSH append-only 会话日志的有界关键词/正则/分页原文召回）。
- **三级防死锁熔断**：平等保护 8K–2M 全尺度窗口（含本地 32K–256K 模型），依次执行 **R1 零 LLM 工具回执卸荷** → **R2 智能/大窗分块摘要（带硬超时）** → **R3 毫秒级确定性抽取兜底**，杜绝超窗死锁。
- **稀疏执行遥测与反死循环护栏（v1.1）**：短任务（`<5` 步）保持 0 token 静默，长程任务稀疏汇报步数、耗时、前缀 KV 缓存命中率，并对重复工具死循环与连续报错即时触发收敛提醒。

## 学术思想与论文溯源

GGRC 融合并拓展了五项已发表的 Agent 上下文管理研究，并针对 DSH 的 append-only 会话表面完成了工程化落地：

| GGRC 核心机制 | 借鉴的学术思想 | 论文 / 文献来源 |
|---|---|---|
| 模型自主触发批量折叠（`context_fold`） | **Focus（Active Context Compression）**：赋予模型专用工具自主决定压缩时机与区间 | [arXiv:2601.07190](https://arxiv.org/abs/2601.07190) (2026) |
| 多粒度主动式轨迹折叠 | **AgentFold** 与 **Context-Folding**：整段折叠已完成探索子轨迹，保留近期细粒度工作步 | [arXiv:2510.24699](https://arxiv.org/abs/2510.24699)、[arXiv:2510.11967](https://arxiv.org/abs/2510.11967) (2025) |
| **R1** 零 LLM 陈旧工具输出卸荷 | **The Complexity Trap**（JetBrains Research）：简单观察屏蔽即可媲美甚至优于 LLM 摘要 | [arXiv:2508.21433](https://arxiv.org/abs/2508.21433) (2025) |
| 分层归档与按需有界召回（`context_recall`） | **MemGPT** 与 **Anthropic Context Engineering**：分页调阅外部归档与注意力预算管理 | [arXiv:2310.08560](https://arxiv.org/abs/2310.08560)、[Anthropic](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) |
| 稀疏尾挂状态条、防焦虑冷却与 R1→R2→R3 熔断 | **GGRC 针对 DSH 的工程原创**：前缀缓存零破坏、迟滞锯齿回落与本地小窗零死锁保障 | — |

## 实测对比数据

### 1. 真实 298 步长程会话回放（2,370 事件，256K 本地模型硬上限）

| 核心指标 | 旧版策略（短窗误跳过） | 旧版固定窗口（85%） | **GGRC（新引擎）** | 相对改进 |
|---|---:|---:|---:|---|
| 任务步数完成度 | 259 / 298 (86.91%) | 298 / 298 (100%) | **298 / 298 (100%)** | 彻底消除第 260 步永久死锁 |
| 溢出 / 本地摘要超时次数 | 1（即刻死锁） | 52 次 | **0 次** | 零死锁、零溢出 |
| 步均输入 Token | 168,154 | 169,333 | **95,400** | **↓ 43.27% / ↓ 43.66%** |
| 全程累计输入 Token | 43.55M（停于 259 步） | 50.46M | **28.43M** | **净省 22.03M Token** |
| 峰值 Prompt 大小 | 261,645 | 246,437 | **124,762** | **峰值压降 49.4%–52.3%** |
| Prefix KV Cache 命中率 | 100%（直至崩溃） | 99.66% | **98.65%** | 全程仅 4 次批量锯齿重置 |
| 外部摘要 LLM 调用次数 | 0 | 52 次失败 | **0 次** | 12 次自折 + 28 次 R1 回执闭环 |

### 2. 真实云端 LLM 16 步高噪声多针精确事实召回（8 项隐蔽指标）

| 核心指标 | 旧版固定窗口（不可逆摘要） | **GGRC（回执卸荷 + `context_recall`）** | 相对变化 |
|---|---:|---:|---|
| 8 项精确指标完成率 | 3 / 8 (37.5%) | **8 / 8 (100.0%)** | **+62.5 pp（相对 +166.7%）** |
| `context_recall` 调用次数 | 0 | **2 次** | 按需定向恢复原文 |
| 全程累计输入 Token | 315,484 | **204,454** | **↓ 35.19%**（已含召回轮开销） |
| 终轮推理 Prompt 大小 | 27,049 | **12,368** | **↓ 54.28%** |

## 配置与可逆性

可在 profile 的 `cordis.patch.yml` 中配置 `compaction-ggrc` 行参数（常用项：`workingBudgetTokens`、`greenCeilingRatio`、`yellowCeilingRatio`、`redTriggerRatio`、`targetPostCompactRatio`、`cooldownSteps`、`fallbackSummarizerProvider`、`fallbackSummarizerModel`、`enableModelTools`）。

停用或卸载本组合包后，所有钩子与工具会完整卸载并自动恢复 DSH 原生 `compaction-basic` 行为，对历史会话零残留。
