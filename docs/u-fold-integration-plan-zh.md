# U-Fold 集成收敛方案

## 1. 目标

本文将当前平台、论文 `U-Fold: Dynamic Intent-Aware Context Folding for User-Centric Agents` 的核心思想，以及 `100k` 工作上下文预算统一成一套可落地方案。

目标不是推翻现有平台，而是在保留当前 `task` 图、`summary`、`memory`、`artifact`、`graph-aware pruning` 的前提下，把上下文控制面升级为：

- 以 `task` 图作为长期结构骨架
- 以 `per-user-input folding` 作为当前轮上下文重组机制
- 以 `100k` 预算的分层装载作为最终 prompt 生成策略

一句话原则：

> 近处保真，当前聚焦，远处压缩。

这里需要明确一个关键澄清：

本文不是把“U-Fold”与“每次 LLM 调用前的 session 装载”视为同一个技术，而是把它们视为两个叠加层：

- `U-Fold Layer`：在用户新输入 / task 焦点变化时，维护用户意图与长程折叠上下文
- `Per-Call Session Assembly Layer`：在每次 LLM 调用前，基于当前 session 状态剔除无关内容并重新装载本次调用需要的上下文

最终每次调用送入模型的上下文不是单一来源，而是三块内容共同组成：

- 最近几轮完整对话
- 当前 session 内较早但仍相关、需要重新展开的组织化上下文
- 更早期经过 U-Fold 折叠后的长程上下文

这三块内容在后文分别对应：

- `Recent Raw`
- `Session-Relevant Expanded Context`
- `Folded Long-Range Context`

---

## 2. 三个层次

### 2.1 Long-Term Structure

这一层沿用当前平台已有能力，负责保存长期、稳定、可索引的结构化上下文：

- canonical `Session / Task / Run / Event`
- run / task / session summary
- task dependency graph
- memory hits 与 experience memory
- artifact refs
- tool-derived refs / evidence

这一层的职责不是直接喂给模型全部原始内容，而是提供可检索、可折叠、可裁剪的原料库。

### 2.2 Per-User-Input Folding

这一层对应论文的核心思想：

- 每次用户输入到来时
- 平台先更新当前工作态
- 再围绕这次用户输入的意图对 session 历史做一次折叠
- 生成本轮执行统一消费的 `FoldedTurnContext`

因此，平台的主触发粒度从“每次 LLM call 都重新从全局拼上下文”升级成：

- 用户输入触发一次全量 folding
- 同一轮内多次 LLM/tool 调用复用这份 folded context
- 只有重大方向变化时才做增量 refresh

这一层的职责是：

- 维护当前用户意图
- 维护长程工作态
- 对更早历史做 U-Fold 式折叠

它不等于“每次 LLM 调用前都重新装载全部 session 上下文”。

### 2.3 Budgeted Loading

最终送入模型的上下文不再是单一路径筛选结果，而是分 lane 装载：

- `Recent Raw Lane`
- `Session-Expanded Lane`
- `Folded Long-Range Lane`

每个 lane 有独立预算、独立优先级、独立裁剪规则。

为了和上面的澄清保持一致，推荐把最终 prompt 的三块内容理解为：

- `Recent Raw`：最近几轮完整对话，保真
- `Session-Relevant Expanded Context`：当前 session 内较早但仍相关、需要重新展开的组织化上下文
- `Folded Long-Range Context`：更早期的 U-Fold 折叠上下文

其中 `Budgeted Loading` 负责的就是“每次 LLM 调用前如何装这三块”，而不是重新承担意图建模本身。

这里还需要强调：

- `Session-Relevant Expanded Context` 不只是“对近期对话做裁剪”
- 它还负责把较早但当前仍相关的 task / run / evidence / decision 从 session 组织结构中重新展开出来

也就是说，session 组织层同时承担：

- 近处上下文的保留与裁剪
- 较早相关历史的重新展开

---

## 3. 仓库中的模块落点

以下是建议的模块职责分配，基于当前仓库结构增量演进。

### 3.1 `packages/client/src/internal/session-working-state.ts`

新增模块，负责维护当前轮工作态 `WorkingState`。

职责：

- 从最新用户输入、当前 task、recent raw events、task summary、native todo mirror、failure hints、recent file working set 中提取当前工作态
- 表示当前意图、活跃约束、活跃 todo、当前关注文件、被降级话题
- 作为 folding 和 budget loading 的统一输入

### 3.2 `packages/client/src/internal/session-folding.ts`

新增模块，负责从 `WorkingState + task graph + summaries + memory + evidence` 生成 `FoldedTurnContext`。

职责：

- 面向当前用户输入做 intent-aware folding
- 决定哪些 task / summary / evidence / memory 进入当前轮
- 给 block 标注 lane、优先级、保留级别、裁剪候选性

### 3.3 `packages/client/src/internal/recent-raw-context.ts`

新增模块，负责 recent raw thread 的收集与预算控制。

职责：

- 从 canonical event timeline 中提取最近连续真实线程
- 保留最近 user / assistant / tool-result 的关键原始衔接
- 不依赖 summary 替代
- 按 `recent raw budget` 做连续装载

### 3.4 `packages/client/src/internal/memory-context-snapshot.ts`

保留现有模块，但职责升级为多 lane snapshot assembler。

当前这里做的是：

- collector 汇总
- graph-aware selection
- token budget

升级后建议改为：

- 从 `WorkingState`
- 从 `RecentRawContext`
- 从 `FoldedTurnContext`
- 从现有 memory / artifact / summaries

共同组装一个分 lane 的 `ContextSnapshot`。

### 3.5 `packages/client/src/internal/session-graph.ts`

保留现有图索引和 scoring 框架，但定位调整。

当前：

- 通用 graph-aware pruning

升级后：

- 继续负责长期结构检索和基础评分
- 但最终选择不再只依赖通用 `focusMatch + freshness`
- 而是接受 `WorkingState` 注入的 `intentMatch / constraintMatch / todoMatch / workingSetMatch`

也就是说，这里从“图裁剪器”升级为“folding 的长期背景检索器”。

### 3.6 `packages/client/src/internal/run-derived-context.ts`

保留现有 run summary 与 tool refs 生成逻辑，但建议扩展为 evidence extraction 入口。

新增职责：

- 从工具结果中提取对未来仍有价值的 evidence
- 不再只保留 `isError || hasArtifact`
- 额外提炼：
  - 修复约束
  - 测试失败信号
  - 最近读到的重要 API / 文件 / 配置线索
  - 最近改动影响面

### 3.7 `packages/client/src/platform.ts`

这里负责串起新流程。

建议新增或调整职责：

- 在 run 准备阶段构建 `WorkingState`
- 根据 `WorkingState` 构建 `FoldedTurnContext`
- 再调用新的 snapshot assembler 做预算装载
- 将结果保存为当前 run 或当前 turn 的 snapshot

这里是用户输入驱动 folding 的主入口。

### 3.8 `packages/adapter-opencode/src/context-render.ts`

保留统一渲染入口，但需要识别 lane 语义。

职责升级：

- 按 lane 顺序渲染
- recent raw 不轻易压缩
- session-expanded 保留结构化标题
- folded long-range 默认 summary-first

---

## 4. 核心数据结构

### 4.1 `TurnContext`

建议新增 `TurnContextV1`，把“当前用户轮”提升为一等对象。

这样可以避免方案在概念上是 `per-user-input folding`，落到实现时又退回成“只有 run，没有 turn”。

```ts
interface TurnContextV1 {
  version: "1";
  turnId: string;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  anchorUserMessageId: string;
  anchorRunId?: string;
  status: "active" | "superseded" | "closed";
  workingStateId?: string;
  snapshotId?: string;
  refreshCount: number;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}
```

语义：

- `turnId` 表示当前这一轮用户交互的主键
- `anchorUserMessageId` 表示这轮折叠围绕的用户输入
- `anchorRunId` 表示如果当前 turn 绑定到了某次 run，可追溯到对应执行入口
- `refreshCount` 表示当前轮内发生了多少次增量 refresh
- `status` 用来表示这一轮是否仍是当前激活轮

生命周期建议：

- 新用户输入到来时新建 `TurnContext`
- 当前轮内多次 LLM/tool 调用默认复用同一 `TurnContext`
- 若出现重大方向变化，可在同一 `TurnContext` 内 refresh
- 若用户再次输入并改变意图，则将旧 turn 标记为 `superseded`，新建下一轮

### 4.2 `WorkingState`

建议定义一个 `WorkingStateV1`，表示当前用户轮的工作态。

建议字段：

```ts
interface BeliefItemV1 {
  id: string;
  text: string;
  source: "user" | "assistant" | "tool" | "summary" | "memory" | "policy";
  sourceRef?: string;
  confidence: number;
  updatedAt: string;
  expiresAt?: string;
}

interface WorkingStateV1 {
  version: "1";
  id: string;
  generatedAt: string;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  turnId: string;
  runId?: string;

  currentIntent: {
    userGoal: string;
    intentType?: "execute" | "analyze" | "plan" | "debug" | "review" | "switch";
    requestedAction?: string;
    priorityShift?: string[];
    continuationOf?: string;
    confidence: number;
    derivedFrom: string[];
  };

  activeConstraints: BeliefItemV1[];
  activeTodos: Array<BeliefItemV1 & {
    title: string;
    status: "pending" | "in_progress" | "blocked" | "completed";
  }>;
  suppressedTopics: BeliefItemV1[];
  openQuestions: BeliefItemV1[];
  workingSet: {
    filePaths: Array<{ path: string; source: "explicit" | "inferred"; confidence: number }>;
    artifactIds: Array<{ id: string; source: "explicit" | "inferred"; confidence: number }>;
    moduleHints: Array<{ name: string; source: "explicit" | "inferred"; confidence: number }>;
  };
  activeEvidenceRefs: string[];
  activeTaskIds: string[];
  dependencyTaskIds: string[];
  recentFailureHints: string[];
}
```

语义：

- `currentIntent` 表示这次用户输入要推动什么
- `activeConstraints` 不只是字符串列表，而是带来源、置信度、时效的 belief 项
- `activeTodos` 表示当前轮未完成步骤
- `suppressedTopics` 表示本轮应降级的话题
- `openQuestions` 表示当前仍未收敛的分支与待确认问题
- `workingSet` 区分显式提及与系统推断，避免把临时噪音误当成高置信焦点

### 4.3 `EvidenceRef`

建议把 evidence 单独结构化，而不是只当作“更丰富的 tool refs”。

```ts
interface EvidenceRefV1 {
  version: "1";
  id: string;
  kind: "failure" | "constraint" | "api-fact" | "config-fact" | "edit-impact" | "artifact";
  subject: string;
  claim: string;
  sourceRunId: string;
  sourceEventIds: string[];
  sourceToolName?: string;
  confidence: number;
  generatedAt: string;
  invalidatedAt?: string;
  supersedes?: string[];
  supersededBy?: string;
}
```

约束：

- evidence 必须能追溯到 source event，而不是纯文本摘要
- 同类 evidence 需要支持合并、去重、覆盖
- evidence 需要有失效语义，避免旧结论长期污染当前 belief

### 4.4 `FoldedTurnContext`

建议定义一个 `FoldedTurnContextV1`，表示当前用户轮折叠后的工作上下文。

```ts
interface FoldedTurnContextV1 {
  version: "1";
  turnId: string;
  generatedAt: string;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  anchorUserMessageId?: string;

  summaryText: string;
  activeTaskIds: string[];
  selectedBlockRefs: string[];
  droppedBlockRefs: string[];
  evidenceRefs: string[];
  memoryRefs: string[];
  laneHints: {
    recentRawBudget: number;
    foldedBudget: number;
    knowledgeBudget: number;
  };
}
```

语义：

- 这是本轮统一消费的折叠结果
- 不是长期 canonical truth
- 是面向本轮执行的工作副本

### 4.5 `ExpandedSessionSlice`

建议把“从当前 session 中较早但仍相关的 task / run / evidence / decision 重新展开”显式建模，而不是只把它隐含在 graph hit 或 summary 召回里。

```ts
interface ExpandedSessionSliceV1 {
  version: "1";
  id: string;
  sessionId: string;
  turnId: string;
  generatedAt: string;

  sourceTaskIds: string[];
  sourceRunIds: string[];
  sourceSpanIds: string[];
  evidenceRefs: string[];
  decisionRefs: string[];

  reason:
    | "intent-match"
    | "constraint-match"
    | "working-set-match"
    | "dependency-match"
    | "recent-thread-support";

  summaryText: string;
  selectedBlockRefs: string[];
}
```

语义：
- 它不是长程折叠结果，而是当前调用前从 session 结构中重新展开出来的一片“相关历史切片”
- 它主要服务于 `Session-Relevant Expanded Context`
- 它使“展开相关旧任务”成为显式对象，而不是模糊地混在 folded summary 里

### 4.6 `LongRangeFoldSnapshot`

建议为 U-Fold 层增加显式的长程折叠持久化对象，避免 `Folded Long-Range Context` 只在当轮现算、下轮丢失。

```ts
interface LongRangeFoldSnapshotV1 {
  version: "1";
  id: string;
  workspaceId: string;
  sessionId: string;
  taskId?: string;
  generatedAt: string;

  intentSummary: string;
  foldedSummary: string;
  sourceBlockRefs: string[];
  sourceTurnIds: string[];
  supersedes?: string[];
  supersededBy?: string;
  invalidatedAt?: string;
}
```

语义：
- 它承载更早期历史的 U-Fold 折叠结果
- 它是 `Folded Long-Range Context` 的主要持久化来源
- 它必须支持 supersede / invalidate，避免旧折叠结论长期污染后续 belief

### 4.7 `Context Lane`

建议给 `ContextBlock` 增加 lane 元数据：

```ts
type ContextLane = "recent-raw" | "session-expanded" | "folded-long-range";
```

在 metadata 中增加：

```ts
{
  lane: ContextLane;
  lanePriority: number;
  retentionAction: "expand" | "summary-only";
  budgetClass: "hard" | "soft";
}
```

这样后续 budget loader 和 renderer 都能明确区分“这是最近原话”还是“这是远处压缩知识”。

---

## 5. 100k 预算装载方案

基于当前实测甜点区，默认按 `100k` 工作预算设计。

但这里不建议把预算理解成固定配额，而更适合作为“动态预算策略”的默认起点。

推荐默认目标分配：

- `Recent Raw Lane`: `25k`
- `Current Intent / Task / Constraints`: `8k`
- `Session-Expanded Lane`: `42k`
- `Folded Long-Range / Evidence Lane`: `15k`
- `Buffer`: `10k`

其中：

- `Current Intent / Task / Constraints` 可以作为独立 hard section
- `Buffer` 用于模型系统提示、工具协议、不可预期膨胀

这里建议把旧语义彻底收口：
- 不再保留 `folded working` 这种旧 bucket 说法
- 预算层只讨论 `hard section / recent-raw / session-expanded / folded-long-range`

建议每个 lane 不是只有一个固定值，而是都有：

- `minBudget`
- `targetBudget`
- `maxBudget`

预算装载策略：

1. 先装所有 hard sections
2. 再按 lane 的 `targetBudget` 装载
3. 若某 lane 高价值候选不足，则把剩余预算借给其他 lane
4. 若某 lane 命中大量高价值片段，可在 `maxBudget` 内扩张
5. 最终仍受全局 `100k` 甜点区约束

这样才能让 budgeted loading 真正服务于“动态 folding”，而不是退化成静态切盘。

### 5.1 Recent Raw Lane

职责：

- 保留最近真实对话连续性
- 防止 recent intent / correction / subtle constraint 丢失

装载规则：

- 不建议按 event 单条倒序直接堆叠，而建议按语义片段（span）装载
- 优先保留最近一次用户纠偏 / 优先级切换形成的 `user pivot span`
- 然后保留与当前 working set 强相关的 `execution span`
- 再保留 assistant 最近承诺下一步并开始执行的 `handoff span`
- 装到 `targetBudget` 左右为止，必要时可扩到 `maxBudget`

建议把 `recent-raw-context.ts` 做成 `RecentRawSpanExtractor`，输出连续片段而不是零散 event。

典型 span：

- `user pivot span`：用户改变目标、加约束、否定上条方向时的完整前后文
- `execution span`：与当前问题直接相关的一组 tool/result/assistant thread
- `handoff span`：assistant 最近承诺的 next step 及其后续执行

### 5.2 Session-Expanded Lane

职责：

- 提供当前轮最核心的任务背景
- 这是论文式 folding 的主承载层

装载对象：

- current task
- current task summary
- dependency task summaries
- recent run summaries relevant to intent
- expanded session slices
- active constraints
- active todos
- working set
- currently selected evidence refs

这里建议再明确一条：
- `Session-Expanded Lane` 的核心输入不只是 summary 命中，而是 `ExpandedSessionSlice[]`
- 它承担的是“相关历史重新展开”，而不是“多拿几段相关摘要”

这一层在语义上更接近 `Session-Relevant Expanded Context + 当前轮工作背景`，而不是纯长程折叠层。

### 5.3 Folded Long-Range Lane

职责：

- 提供更远处但仍可能有价值的压缩信息

装载对象：

- session summary
- long-range fold snapshots
- memory hits
- old but still relevant evidence
- artifact refs
- cross-task reusable decisions / constraints

这意味着：
- `Folded Long-Range Lane` 的一等输入应是 `LongRangeFoldSnapshot`
- `session summary / memory / old evidence` 更适合作为补充背景，而不是主承载体

如果引入 U-Fold 长程折叠结果，建议把其中“更早历史的折叠摘要”优先归入这一层，作为 `Folded Long-Range Context` 的主承载区。

### 5.4 动态预算策略

建议把预算决策显式做成 `BudgetPolicy`，而不是散落在 snapshot assembler 里。

```ts
interface LaneBudgetPolicyV1 {
  lane: ContextLane;
  minBudget: number;
  targetBudget: number;
  maxBudget: number;
  borrowPriority: number;
}
```

默认建议：

- `recent-raw`: 高 `minBudget`，高 `borrowPriority`
- `session-expanded`: 中高 `minBudget`，最高 `targetBudget`
- `folded-long-range`: 低 `minBudget`，低 `borrowPriority`

这样既保住最近真实线程，也不会让远处 knowledge 抢占掉当前轮的工作空间。

---

## 6. 裁剪与优先级原则

最终裁剪顺序建议固定为：

1. 先保证 `Recent Raw Lane`
2. 再保证 `Current Intent / Task / Constraints`
3. 再保证 `Session-Expanded Lane`
4. 最后补 `Folded Long-Range Lane`

超预算时的裁剪顺序：

1. 先裁 `Folded Long-Range Lane` 的 `expand`
2. 再把更多 knowledge blocks 降为 `summary-only`
3. 再裁远处 evidence 的原始大输出
4. 再裁 session-expanded lane 的低优先级块
5. 最后才裁 recent raw

这一点必须硬编码到策略里：

> 最近原始线程的生存优先级应高于远处 summary / memory / graph 背景。

---

## 7. 一次用户输入到一次执行轮的完整时序

下面是建议的新时序。

### Step 1：用户输入到来

平台接收到新的用户输入。

输入包括：

- 当前 `sessionId`
- 当前 `taskId`
- 当前 user message
- 最近事件流

### Step 2：构建 `WorkingState`

平台从以下信息中提取当前工作态：

- 用户最新输入
- 当前 task
- task summary
- native todo mirror
- recent failure hints
- recent working set
- recent raw thread

生成：

- 当前用户目标
- 活跃约束
- 当前 todo
- 需降级的话题
- 当前关注文件与 evidence

同时写入或更新当前 `TurnContext`：

- 若这是新用户输入，创建新 turn
- 若这是当前轮内 refresh，则更新已有 turn 的 `workingStateId`

### Step 3：执行 session folding

平台基于 `WorkingState` 从长期结构层里选出当前轮需要的背景：

- 当前 task 及依赖 task
- 命中当前意图的 run summaries
- 命中当前约束的 evidence
- 命中当前 working set 的 memory / artifact

生成：

- `FoldedTurnContext`
- `ExpandedSessionSlice[]`

### Step 4：装载 recent raw

平台从最近 canonical event timeline 中，先提取 span，再按连续性和预算装载 `Recent Raw Lane`。

保留重点：

- 最近 user turns
- 最近 assistant turns
- 最近关键 tool/result 事件簇
- 最近纠偏和优先级切换

### Step 5：执行 budgeted loading

平台将以下三类内容合并：

- recent raw
- session-expanded
- folded-long-range

按 lane 预算与裁剪规则生成最终 `ContextSnapshot`。

### Step 6：本轮内多次 LLM/tool 调用复用

同一用户轮内：

- 多次 LLM 调用默认复用同一份 `WorkingState` 与 `FoldedTurnContext`
- 但 `Per-Call Session Assembly` 仍会在每次调用前重新装载 `Recent Raw / Session-Expanded / Folded Long-Range`
- 不再每次从全 session 全量重拼，但也不把整轮完全锁死成一份永不变化的 snapshot
- 只在方向显著变化时做更重的 folding / belief refresh

这里建议把两类 refresh 明确分开：
- `call snapshot refresh`：每次 LLM 调用前都允许发生，只重算本次装载结果，不重做 belief / folding
- `belief/folding refresh`：只在用户新增约束、任务切换、关键 tool 结果推翻当前假设、明显方向漂移时触发
- 默认应优先走轻量的 `call snapshot refresh`，避免把每次调用都升级成重 folding

这里建议用 `TurnContext.refreshCount` 和 `snapshotId` 显式记录复用与 refresh 行为，避免 turn 级和 run 级状态混淆。

### Step 7：run 完成后回写长期结构

run 结束后继续沿用当前平台已有流程，并扩展 evidence extraction：

- 写 run summary
- 写 tool refs / extracted evidence
- 写 task summary
- 在满足条件时生成或更新 `LongRangeFoldSnapshot`
- 更新 graph index
- 写 memory / experience

建议把 `LongRangeFoldSnapshot` 的生命周期规则也写死：
- 当当前轮完成了稳定的 intent 收敛或阶段性结论时生成
- 当新一轮折叠明确覆盖旧结论时，用 `supersedes / supersededBy` 串联
- 当关键 observation 推翻旧折叠时，标记 `invalidatedAt`

这样长期结构层持续增长，但当前轮上下文始终按最新用户输入折叠。

---

## 8. 与当前实现的关系

这个方案不是推翻现有平台，而是在当前实现上分层升级。

当前平台保留：

- canonical timeline ownership
- `Session / Task / Run / Event`
- run / task / session summary
- task graph / session graph
- memory preload / retrieval / extraction
- artifact capture
- adapter boundary

升级部分：

- 把 `per-call assemble` 升级为 `per-user-input fold + per-call assembly`
- 新增 `WorkingState`
- 新增 `FoldedTurnContext`
- 新增 `ExpandedSessionSlice`
- 新增 `LongRangeFoldSnapshot`
- 新增 `Recent Raw Lane`
- 把 graph scoring 升级为 intent-aware folding scoring
- 把 run-derived tool refs 升级为 richer evidence extraction

### 8.1 当前 Plugin 能力边界

当前 `opencode` plugin 已经支持：

- 在 `experimental.chat.system.transform` hook 内动态回调平台
- 在一次真实请求内被多次触发
- 每次触发时重新获取一段最新的 `system` block

这意味着：

- transport 层已经具备“per-call-ish 动态取 context”的能力
- plugin 本身不是当前设计的主要瓶颈

但当前 plugin 并不等于已经实现了本文目标中的三层上下文体系。

原因是当前平台侧 `/v1/context/system` 仍然只是原型：

- 主要返回 `workspace / task / memory`
- 还没有完整实现 `Recent Raw`
- 还没有完整实现 `Session-Relevant Expanded Context`
- 还没有完整实现 `Folded Long-Range Context`
- 还没有把 `WorkingState / TurnContext / U-Fold / per-call pruning` 真正接入到返回结果里

因此当前阶段最需要演进的是：

- 平台侧 system context 生成逻辑

而不是：

- plugin transport 机制本身

因此整体演进路径是：

1. 先引入 lane 和 working state
2. 再把 snapshot assembly 改成分层装载
3. 再把 scoring 改成 intent-aware
4. 最后再决定是否引入更强的 model-based / POMDP-like folding policy

---

## 9. 最终结论

整体方案可以定为：

> 以 `task` 图作为长期结构骨架，以论文的 `per-user-input folding` 作为当前轮重组机制，以 `100k` 预算的多 lane 装载作为最终上下文生成策略。

这套方案同时解决三类问题：

- 解决累计对话导致的无关 token 混杂
- 解决纯 summary / pure folding 漏掉最近完整对话的问题
- 解决大上下文模型下如何稳定利用 `100k` 甜点区的问题

最终平台将具备三种能力：

- 长期结构化组织
- 当前轮意图驱动折叠
- 大预算条件下的稳定装载

---

## 10. POMDP 映射与实现

论文中的 POMDP 思想不建议在当前系统里实现为一个独立的通用求解器，而更适合落成：

- 一个显式的 `belief state`
- 一个持续接收 observation 的 `belief update`
- 一个基于 belief state 做上下文装载决策的 `policy`

也就是说，POMDP 在当前平台里的价值主要是作为“上下文控制面”的建模方式，而不是作为一个单独的数学求解模块。

### 10.1 POMDP 元素到当前系统的映射

#### `State`

隐藏状态表示“当前这一轮 agent 真正应该围绕什么工作”。

在当前平台里，它不等于 canonical event timeline，也不等于 task graph 本身，而是对以下信息的压缩表示：

- 用户当前真实目标
- 当前 task 的活跃子问题
- 当前仍有效的约束
- 哪些过去信息已经过时
- 当前最值得关注的文件、模块、artifact、tool evidence
- 哪些话题应在当前轮被压制

工程上，对应本文定义的 `WorkingStateV1`。

#### `Observation`

可观测信号来自平台已经拥有的事件与派生信息：

- 新 user input
- recent raw dialogue
- assistant 最近输出
- tool.call / tool.result
- native todo mirror
- failing tests / failure hints
- recent read / edit file set
- run / task / session summaries
- artifact refs
- memory hits

这些 observation 会驱动 `WorkingState` 的更新。

#### `Action`

在当前平台里，action 不是环境动作，而是上下文控制动作：

- 哪些 block 被选入当前轮
- block 落入哪个 lane
- `expand / summary-only / drop`
- 各 lane 的预算分配
- 是否触发当前轮 context refresh
- 是否切换当前 task focus

当前系统里的 `drop / summary-only / expand` 已经是 action 空间的一部分，升级后还会加入 lane 分配和预算决策。

#### `Transition`

状态转移由以下事件驱动：

- 用户新输入
- tool result 改变当前假设
- 测试失败或通过
- native todo 状态推进
- assistant 形成新的局部结论
- task 完成或焦点切换

也就是说，每一轮执行过程中的 observation 都可能让 belief state 演化。

#### `Reward`

reward 在工程上不需要显式写成一个统一求解目标，但可以由 benchmark 指标近似：

- 更少的无关 token
- 更低的 repeated read ratio
- 更少的无效工具往返
- 更低的用户纠偏次数
- 更高的任务完成率
- 更少的方向漂移

这些都可以作为 policy 质量的 proxy signal。

### 10.2 工程实现方式

建议在当前仓库中把 POMDP 思想拆成 3 个实现部件。

#### A. `ObservationExtractor`

建议新增模块：

- `packages/client/src/internal/session-observation.ts`

职责：

- 从 user input、recent raw thread、tool results、run-derived context、native todo mirror 中提取 observation
- 标准化成结构化 observation 项，供 belief update 消费

典型 observation 包括：

- priority shift
- newly added constraint
- topic suppression
- recent failure signal
- current focus file
- unresolved branch
- recently confirmed decision

同时建议额外产出：

- `turnBoundary`
- `userPivot`
- `confidenceAdjustment`
- `evidenceInvalidation`

#### B. `BeliefStateUpdater`

建议新增模块：

- `packages/client/src/internal/session-working-state.ts`

职责：

- 接收 observation
- 更新 `WorkingStateV1`
- 产出当前轮 belief state

同时维护 belief item 的：

- `source`
- `confidence`
- `updatedAt`
- `expiresAt`

这一步就是 POMDP 的 belief update。

建议第一版采用规则更新：

- 用户说“先不要测了” -> 加入 `suppressedTopics`
- 用户说“优先修复 refresh token” -> 更新 `currentIntent`
- 最近测试失败 -> 更新 `activeConstraints`
- 最近频繁读某些文件 -> 更新 `workingSet`
- todo tool 更新 -> 更新 `activeTodos`

后续可以再替换为 LLM-based `WorkingStatePatch` 生成。

#### C. `ContextActionPolicy`

建议新增模块：

- `packages/client/src/internal/session-folding-policy.ts`

职责：

- 接收 `WorkingState + candidate blocks`
- 决定：
  - lane 分配
  - `expand / summary-only / drop`
  - lane 内排序
  - lane 预算分配

这一步就是 POMDP 的 policy。

建议第一版沿用透明打分思路，但把现有 scoring 升级为：

- `intentMatch`
- `constraintMatch`
- `todoMatch`
- `workingSetMatch`
- `recentThreadSupport`
- `graphProximity`
- `freshness`

并增加：

- `laneMinTargetMax`
- `borrowBudgetDecision`
- `spanPreservation`

### 10.3 与现有模块的关系

当前模块的角色建议调整如下。

#### `session-graph.ts`

继续负责：

- 长期结构检索
- task / session graph 辅助召回
- 基础 graph proximity / freshness scoring

不再单独承担全部上下文选择语义，而是变成 policy 的候选召回层。

#### `memory-context-snapshot.ts`

继续负责：

- collector assembling
- token accounting
- snapshot materialization

但不再把“全局策略判断”都放在这里，而是消费上游生成的：

- `WorkingState`
- `FoldedTurnContext`
- lane decisions

#### `run-derived-context.ts`

继续负责：

- run summary
- tool refs

同时扩展为 observation / evidence 的重要来源，并输出结构化 `EvidenceRefV1`。

#### `recent-raw-context.ts`

建议新增为 recent raw 的专属语义提取层：

- 从 canonical timeline 中切出 span
- 识别用户 pivot、assistant handoff、执行 thread
- 输出可被 lane loader 直接消费的连续片段

#### `platform.ts`

在用户输入到来或 run 准备时，串起完整流程：

1. observation extraction
2. belief update
3. folding policy
4. budgeted loading
5. snapshot render

### 10.4 推荐的实现阶段

#### 阶段 1：显式 POMDP 映射

先把系统语义补完整：

- `WorkingState`
- `Observation`
- `ContextAction`
- lane / budget policy

#### 阶段 2：规则版 belief update + policy

先做透明可解释版本。

目标：

- 快速验证架构有效性
- 让 benchmark 能清楚区分收益来源
- 降低热路径复杂度

同时建议把评估做成分层 ablation：

- baseline：当前 graph-aware snapshot
- baseline + recent raw spans
- baseline + recent raw + working state
- full folding policy

#### 阶段 3：LLM-based belief update

后续可让模型输出结构化 `WorkingStatePatch`，提高对隐含意图、弱指代、优先级变化的理解。

#### 阶段 4：自适应 policy / learned policy

如果后续 benchmark 数据足够，再尝试：

- 自适应 lane 预算
- 学习式 block selection
- 更接近论文风格的 policy 优化

### 10.5 最终定位

POMDP 在当前平台里的推荐实现方式是：

> 把平台升级成一个显式的 belief-state 上下文控制系统。

对应关系为：

- `WorkingState` = belief state
- user / tool / recent raw thread = observations
- lane allocation + retention decisions = actions
- benchmark 指标 = reward proxies

这样可以把论文中的 POMDP 思想完整地融入系统设计，同时保持当前平台的工程可控性和渐进演进能力。
---

## 11. 开发落地设计

本节的目标不是再补理念，而是把方案压到“可以开始开发”的粒度。
默认前提：

- `opencode` plugin transport 已经可用
- `/v1/context/system` 是主要演进入口
- 第一阶段不改 `opencode` 核心，只升级平台侧上下文生成逻辑

### 11.1 总体执行链路

建议把平台侧的 system 生成链路固定成下面 8 步：

1. 接收本次 `/v1/context/system` 请求
2. 解析请求上下文，定位 `workspace / session / task / current run`
3. 读取最近 observation 与长期结构数据
4. 计算或复用当前 `TurnContext`
5. 计算或更新 `WorkingState`
6. 生成 `FoldedTurnContext` 与 `ExpandedSessionSlice[]`
7. 执行 per-call assembly，生成 `ContextSnapshot`
8. 渲染为最终 system block 返回给 plugin

其中：

- 第 4-6 步属于较重的 belief / folding 层
- 第 7 步属于轻量的 per-call assembly 层
- 同一 turn 内允许多次重复第 7 步，而不必每次重做第 4-6 步

### 11.2 `/v1/context/system` 建议输入

建议把 daemon 的 system 接口输入结构化，至少支持：

```ts
interface BuildSystemContextRequestV1 {
  version: "1";
  workspacePath: string;
  sessionId?: string;
  taskId?: string;
  runId?: string;
  model?: string;
  cwd?: string;
  callId?: string;
  messageId?: string;
  requestStartedAt?: string;
  metadata?: Record<string, string>;
}
```

设计意图：

- `workspacePath` 用于做 workspace/session 绑定
- `sessionId / taskId / runId` 用于精确定位当前控制面对象
- `callId` 用于区分“同一 turn 内的多次调用”
- `model` 用于动态预算策略

### 11.3 `/v1/context/system` 建议输出

平台不应直接在 handler 里拼字符串，建议先产结构化结果，再单独 render：

```ts
interface BuildSystemContextResultV1 {
  version: "1";
  turnId: string;
  workingStateId: string;
  foldedTurnContextId: string;
  snapshotId: string;

  systemText: string;
  budgetUsed: {
    hardSection: number;
    recentRaw: number;
    sessionExpanded: number;
    foldedLongRange: number;
    total: number;
  };

  debug: {
    recentRawSpanIds: string[];
    expandedSliceIds: string[];
    longRangeFoldIds: string[];
    droppedBlockRefs: string[];
  };
}
```

这样做的好处：

- handler 只负责 orchestration
- renderer 只负责文本拼接
- 后面做 benchmark/debug 时能直接看到每次调用到底装了什么

### 11.4 模块分层建议

建议把平台侧实现收成下面几层。

#### A. Request Resolver

文件建议：
- `scripts/opencode-platform-daemon.mjs`
- `packages/client/src/internal/system-context-service.ts`

职责：
- 接收 `/v1/context/system`
- 把 `workspacePath` 解析成 `workspaceId / sessionId / taskId`
- 组装 `BuildSystemContextRequestV1`
- 调用 client/internal 层服务

注意：
- daemon 层不直接实现 belief / folding 逻辑
- daemon 只做 IO、参数校验、错误兜底

#### B. Turn Resolver

文件建议：
- `packages/client/src/internal/session-turn-context.ts`

职责：
- 查找当前 active `TurnContext`
- 判断当前请求是：
  - 复用现有 turn
  - 创建新 turn
  - 在现有 turn 上 refresh
- 返回：
  - `turn`
  - `turnDecision`

建议输出：

```ts
interface ResolveTurnResultV1 {
  turn: TurnContextV1;
  decision: "reuse" | "create" | "refresh";
  reason: "new-user-input" | "same-turn-call" | "task-shift" | "major-drift";
}
```

#### C. Observation Layer

文件建议：
- `packages/client/src/internal/session-observation.ts`

职责：
- 从这些来源抽 observation：
  - recent raw thread
  - current task metadata
  - run-derived context
  - native todo mirror
  - latest tool/evidence refs
- 输出标准 observation 列表

建议输出：

```ts
interface ObservationV1 {
  kind:
    | "user-goal"
    | "constraint"
    | "suppression"
    | "working-set"
    | "failure"
    | "decision"
    | "task-shift"
    | "recent-thread-support";
  text: string;
  sourceRef?: string;
  confidence: number;
  observedAt: string;
}
```

#### D. Belief Layer

文件建议：
- `packages/client/src/internal/session-working-state.ts`

职责：
- 吃 `ObservationV1[]`
- 决定是否复用旧 `WorkingState`
- 或生成新 `WorkingStateV1`

关键规则建议写死：

- 同一 turn 且没有 major drift 时，优先 patch 旧 `WorkingState`
- 用户新增硬约束时，必须更新 `activeConstraints`
- tool failure 推翻当前路径时，必须更新 `openQuestions / suppressedTopics / recentFailureHints`

建议增加 patch 接口：

```ts
interface WorkingStatePatchV1 {
  updateIntent?: boolean;
  addConstraints?: BeliefItemV1[];
  addSuppressedTopics?: BeliefItemV1[];
  addOpenQuestions?: BeliefItemV1[];
  updateWorkingSet?: WorkingStateV1["workingSet"];
  addEvidenceRefs?: string[];
}
```

#### E. Folding Layer

文件建议：
- `packages/client/src/internal/session-folding.ts`
- `packages/client/src/internal/session-folding-policy.ts`

职责分开：

- `session-folding.ts`
  - 负责 orchestration
  - 输入 `WorkingState`
  - 输出 `FoldedTurnContext + ExpandedSessionSlice[]`

- `session-folding-policy.ts`
  - 负责具体策略
  - 做召回、打分、lane 归类、drop/summary-only/expand 决策

建议 `session-folding.ts` 的核心输出函数是：

```ts
interface BuildFoldedTurnResultV1 {
  foldedTurn: FoldedTurnContextV1;
  expandedSlices: ExpandedSessionSliceV1[];
  selectedEvidenceRefs: string[];
  selectedMemoryRefs: string[];
}
```

#### F. Recent Raw Layer

文件建议：
- `packages/client/src/internal/recent-raw-context.ts`

职责：
- 从 canonical timeline 切 span
- 不直接做全局策略判断
- 只负责输出“最近真实线程”的候选片段

建议输出：

```ts
interface RecentRawSpanV1 {
  id: string;
  kind: "user-pivot" | "execution" | "handoff";
  eventIds: string[];
  tokenEstimate: number;
  summaryText?: string;
}
```

#### G. Snapshot Assembly Layer

文件建议：
- `packages/client/src/internal/memory-context-snapshot.ts`

职责：
- 接受：
  - `WorkingState`
  - `FoldedTurnContext`
  - `ExpandedSessionSlice[]`
  - `RecentRawSpan[]`
  - `LongRangeFoldSnapshot[]`
- 输出：
  - `ContextSnapshot`

这里不再承担“解释意图”职责，只做：
- block materialization
- lane budget loading
- token accounting
- final snapshot shape

### 11.5 `ContextSnapshot` 建议结构

建议把当前 snapshot 结构补成真正的多层结果：

```ts
interface ContextSnapshotV2 {
  version: "2";
  snapshotId: string;
  turnId: string;
  workingStateId: string;
  generatedAt: string;

  hardSections: ContextBlock[];
  recentRawBlocks: ContextBlock[];
  sessionExpandedBlocks: ContextBlock[];
  foldedLongRangeBlocks: ContextBlock[];

  droppedBlockRefs: string[];
  tokenUsage: {
    hardSections: number;
    recentRaw: number;
    sessionExpanded: number;
    foldedLongRange: number;
    total: number;
  };
}
```

建议保留 `droppedBlockRefs`，因为这对调试“为什么没带上某段上下文”很重要。

### 11.6 `/v1/context/system` 内部伪代码

建议把整条链路实现成下面这种结构：

```ts
async function buildSystemContext(req: BuildSystemContextRequestV1): Promise<BuildSystemContextResultV1> {
  const scope = await resolveWorkspaceSessionTask(req);
  const turn = await resolveTurnContext(scope, req);

  const observations = await extractObservations({
    scope,
    turn,
    req,
  });

  const workingState = await buildOrRefreshWorkingState({
    scope,
    turn,
    observations,
  });

  const folded = await buildFoldedTurnContext({
    scope,
    turn,
    workingState,
  });

  const recentRaw = await buildRecentRawSpans({
    scope,
    turn,
    workingState,
  });

  const longRangeFolds = await loadLongRangeFoldSnapshots({
    scope,
    workingState,
  });

  const snapshot = await buildContextSnapshotV2({
    scope,
    turn,
    workingState,
    foldedTurn: folded.foldedTurn,
    expandedSlices: folded.expandedSlices,
    recentRaw,
    longRangeFolds,
  });

  const systemText = renderContextSnapshot(snapshot);

  return {
    version: "1",
    turnId: turn.turnId,
    workingStateId: workingState.id,
    foldedTurnContextId: folded.foldedTurn.turnId,
    snapshotId: snapshot.snapshotId,
    systemText,
    budgetUsed: snapshot.tokenUsage,
    debug: {
      recentRawSpanIds: recentRaw.map(x => x.id),
      expandedSliceIds: folded.expandedSlices.map(x => x.id),
      longRangeFoldIds: longRangeFolds.map(x => x.id),
      droppedBlockRefs: snapshot.droppedBlockRefs,
    },
  };
}
```

### 11.7 Render 顺序建议

最终 system text 建议固定顺序，避免模型每次看到的结构不稳定：

1. platform header / guardrails
2. current task + intent + constraints
3. recent raw
4. session-expanded
5. folded long-range
6. optional memory / artifact appendix

建议每段都带固定标题：

- `[CURRENT INTENT]`
- `[RECENT RAW]`
- `[SESSION-EXPANDED CONTEXT]`
- `[FOLDED LONG-RANGE CONTEXT]`

这样一方面便于模型读取，另一方面也便于日志和 benchmark 对齐。

### 11.8 需要持久化的对象

为了让后续开发不纠结“哪些只在内存里，哪些要存库”，建议先定死：

必须持久化：
- `TurnContextV1`
- `WorkingStateV1`
- `EvidenceRefV1`
- `LongRangeFoldSnapshotV1`

可以只做短期缓存：
- `RecentRawSpanV1`
- `ContextSnapshotV2`
- `ExpandedSessionSliceV1`

原因：
- `Turn / WorkingState / LongRangeFold` 都涉及跨调用连续性
- `Snapshot / RecentRaw / ExpandedSlice` 更像调用期产物，可缓存但不一定要长期存档

### 11.9 与当前代码的直接映射

建议按下面方式改现有仓库：

- [platform.ts](/e:/vibecoding/sdk/v2/ContextWeave/packages/client/src/platform.ts)
  - 增加统一入口 `buildSystemContextForCall()`
  - 不再把全部策略散在 run prepare 中

- [memory-context-snapshot.ts](/e:/vibecoding/sdk/v2/ContextWeave/packages/client/src/internal/memory-context-snapshot.ts)
  - 升级成 `ContextSnapshotV2` assembler
  - 明确 lane block 输入

- [session-graph.ts](/e:/vibecoding/sdk/v2/ContextWeave/packages/client/src/internal/session-graph.ts)
  - 保留召回和基础评分
  - 不再独自承担最终装载逻辑

- [run-derived-context.ts](/e:/vibecoding/sdk/v2/ContextWeave/packages/client/src/internal/run-derived-context.ts)
  - 增加 `EvidenceRefV1` 提取

- [opencode-platform-daemon.mjs](/e:/vibecoding/sdk/v2/ContextWeave/scripts/opencode-platform-daemon.mjs)
  - 把 `/v1/context/system` 从 `workspace/task/memory` 原型升级成调用 client service 的薄入口

### 11.10 开发顺序建议

建议按下面顺序开发，避免一上来把所有层一起改炸：

1. 定义类型：
   - `WorkingStateV1`
   - `ExpandedSessionSliceV1`
   - `LongRangeFoldSnapshotV1`
   - `ContextSnapshotV2`

2. 改 `/v1/context/system`：
   - 先接入 `WorkingState + Recent Raw + basic session-expanded`

3. 改 snapshot assembler：
   - 让 lane 真正落地

4. 改 render：
   - 让 system text 结构稳定

5. 补 `LongRangeFoldSnapshot` 回写：
   - 形成 U-Fold 长程闭环

6. 最后再增强 policy：
   - 提高召回和预算决策质量

### 11.11 开发完成标准

做到下面几点，才算这一版真正落地：

- 同一 turn 内连续多次 hook 调用时，`WorkingState` 大多复用，但 `snapshotId` 会变化
- system text 中能稳定看到三块内容
- 较早但相关的 task/run/evidence 能以 `Session-Expanded` 形式重现，而不是只留摘要
- 更早期历史不再直接堆积，而是通过 `LongRangeFoldSnapshot` 进入上下文
- `/v1/context/system` 的 debug 输出能解释“带了什么、没带什么、为什么”

---

## 12. 实施清单

本节把前面的设计收成可执行改造项。
建议按“先通链路，再提质量”的原则推进。

### 12.1 第一阶段目标

第一阶段只要求把下面这条链路真正跑通：

1. plugin 多次调用 `/v1/context/system`
2. 平台能够定位当前 turn
3. 平台能够构建/复用 `WorkingState`
4. 平台能够装出三层上下文：
   - `Recent Raw`
   - `Session-Expanded`
   - `Folded Long-Range`
5. 最终 render 出结构稳定的 system text

这一阶段不要求：

- learned policy
- LLM-based belief update
- 非常复杂的 budget 自适应
- 完整的 evidence 智能归并

### 12.2 文件级实施列表

#### 1. `scripts/opencode-platform-daemon.mjs`

目标：
- 把 `/v1/context/system` 从原型升级成真正的服务入口

需要做的事：
- 定义 request parse 逻辑
- 从 `workspacePath` 映射到 `workspace/session/task`
- 调用 client 层的 `buildSystemContextForCall()`
- 返回 `BuildSystemContextResultV1.systemText`
- 可选返回 debug 日志到本地文件

验收标准：
- daemon 不再直接拼 `workspace/task/memory`
- daemon 自己不承担 folding/budget 逻辑

#### 2. `packages/client/src/platform.ts`

目标：
- 提供统一入口 `buildSystemContextForCall()`

建议新增接口：

```ts
async function buildSystemContextForCall(
  input: BuildSystemContextRequestV1,
): Promise<BuildSystemContextResultV1>
```

需要做的事：
- 串起 turn resolver
- 串起 observation extractor
- 串起 working state updater
- 串起 folding builder
- 串起 recent raw builder
- 串起 snapshot assembler
- 串起 renderer

验收标准：
- `/v1/context/system` 不再自己东拼西凑
- 平台有单一入口可以做单测

#### 3. `packages/client/src/internal/session-turn-context.ts`

目标：
- 新增 turn 生命周期管理

需要做的事：
- 查当前 active turn
- 判定 `reuse/create/refresh`
- 维护 `workingStateId / snapshotId / refreshCount`

建议优先规则：
- 新用户输入 -> `create`
- 同一 turn 内多次 hook -> `reuse`
- task shift / major drift -> `refresh`

验收标准：
- 同一轮多次调用能复用 turn
- turn 与 run 不再混淆

#### 4. `packages/client/src/internal/session-observation.ts`

目标：
- 新增 observation 抽取层

需要做的事：
- 从 recent raw thread 抽 observation
- 从 native todo mirror 抽 observation
- 从 run-derived context 抽 failure/decision/evidence observation
- 输出 `ObservationV1[]`

第一阶段最小支持：
- `user-goal`
- `constraint`
- `working-set`
- `failure`
- `task-shift`

验收标准：
- `WorkingState` 构建不再直接散读多个来源
- observation 成为统一输入

#### 5. `packages/client/src/internal/session-working-state.ts`

目标：
- 新增 `WorkingState` 构建与 patch

需要做的事：
- 定义 `WorkingStateV1`
- 实现 `buildOrRefreshWorkingState()`
- 实现基于 observation 的 patch 逻辑

第一阶段建议规则：
- 用户新目标更新 `currentIntent`
- 新约束进入 `activeConstraints`
- 最近失败进入 `recentFailureHints`
- 最近频繁读写进入 `workingSet`

验收标准：
- 同一 turn 内，多次调用通常复用同一 `WorkingState`
- 只有重大变化才产生新的 belief refresh

#### 6. `packages/client/src/internal/session-folding.ts`

目标：
- 基于 `WorkingState` 生成 `FoldedTurnContext + ExpandedSessionSlice[]`

需要做的事：
- 整合 task graph / summaries / memory / evidence
- 生成当前 turn 的折叠结果
- 输出显式的 expanded slices

第一阶段最小支持：
- 当前 task
- dependency summaries
- relevant recent run summaries
- evidence refs

验收标准：
- `ExpandedSessionSlice[]` 真正出现
- session 相关历史不再只靠 summary 命中

#### 7. `packages/client/src/internal/session-folding-policy.ts`

目标：
- 集中做候选打分与 lane 决策

需要做的事：
- 输入 `WorkingState + candidates`
- 输出 lane、priority、retentionAction

第一阶段最小分数：
- `intentMatch`
- `constraintMatch`
- `workingSetMatch`
- `graphProximity`
- `freshness`

验收标准：
- 决策逻辑不散在 snapshot assembler 里

#### 8. `packages/client/src/internal/recent-raw-context.ts`

目标：
- 构建 recent raw spans

需要做的事：
- 从 canonical timeline 切 `user-pivot / execution / handoff`
- 给 span 估 token
- 输出 `RecentRawSpanV1[]`

第一阶段最小支持：
- 最近 user turn
- 最近 assistant turn
- 最近关键 tool/result thread

验收标准：
- recent raw 不再只是“取最后几条 event”

#### 9. `packages/client/src/internal/memory-context-snapshot.ts`

目标：
- 升级成 `ContextSnapshotV2` assembler

需要做的事：
- 接收三层输入
- 做 lane budget 装载
- 产出 token usage
- 记录 dropped refs

验收标准：
- snapshot 不再是单一路径 collector 结果
- 三层 block 清晰分区

#### 10. `packages/client/src/internal/run-derived-context.ts`

目标：
- 让它从“tool refs 提取”升级成“evidence 来源层”

需要做的事：
- 定义 `EvidenceRefV1`
- 提取 failure / constraint / api-fact / config-fact / edit-impact

第一阶段最小支持：
- failure
- constraint
- artifact

验收标准：
- evidence 可以被 folding 和 working state 消费

#### 11. `packages/adapter-opencode/src/context-render.ts`

目标：
- 让 render 真正理解三层结构

需要做的事：
- 固定 section 顺序
- 固定标题
- recent raw 尽量保真
- folded long-range 默认 summary-first

验收标准：
- system text 结构稳定
- benchmark 中 prompt 结构便于对比

### 12.3 类型定义优先级

建议先把这些类型集中落地，避免实现时边写边漂：

P0：
- `BuildSystemContextRequestV1`
- `BuildSystemContextResultV1`
- `TurnContextV1`
- `WorkingStateV1`
- `ExpandedSessionSliceV1`
- `LongRangeFoldSnapshotV1`
- `ContextSnapshotV2`

P1：
- `ObservationV1`
- `WorkingStatePatchV1`
- `RecentRawSpanV1`
- `LaneBudgetPolicyV1`

### 12.4 推荐开发顺序

建议严格按下面顺序推进：

1. 先定义类型与 service 入口  
   目标：平台有 `buildSystemContextForCall()`

2. 再打通 daemon -> platform -> render  
   目标：`/v1/context/system` 走新链路

3. 再落 recent raw 与 session-expanded  
   目标：先看到三层结构成型

4. 再补 long-range fold 持久化  
   目标：形成 U-Fold 长程闭环

5. 最后补 richer evidence 与 scoring  
   目标：提高质量，而不是先做复杂

### 12.5 第一阶段验收用例

建议至少跑 4 类用例：

1. 单轮简单任务  
   验证：Recent Raw 存在，session-expanded 很少，long-range 很少

2. 同一 turn 内多次 hook 调用  
   验证：`WorkingState` 复用，`snapshotId` 变化

3. 多 task 历史里回捞旧任务  
   验证：较早 task/run 以 `ExpandedSessionSlice` 形式回到 system

4. 长会话后继续新任务  
   验证：更早历史进入 `LongRangeFoldSnapshot`，而不是直接堆原话

### 12.6 第一阶段完成定义

以下条件同时满足时，可以认为“基于文档开始开发”的第一阶段结束：

- `/v1/context/system` 已完全切到新服务链路
- system text 中稳定存在三层内容
- `TurnContext / WorkingState / ContextSnapshotV2` 都能被实际产出
- `ExpandedSessionSlice` 能在真实用例中出现
- `LongRangeFoldSnapshot` 能生成并参与后续装载
- debug 信息能解释每次调用的上下文装载结果

---

## 13. 逐项任务列表

本节把实施清单继续压成可以直接排期和开发的任务粒度。
建议按 `T1 -> T10` 顺序推进，尽量不要并行改太多核心链路。

### T1. 定义 system context 新类型

目标：
- 先把跨模块共享的数据结构定下来

涉及文件：
- `packages/client/src/internal/session-working-state.ts`
- `packages/client/src/internal/session-turn-context.ts`
- `packages/client/src/internal/session-observation.ts`
- `packages/client/src/internal/recent-raw-context.ts`
- `packages/client/src/internal/memory-context-snapshot.ts`
- 如有必要，新增 `packages/client/src/internal/system-context-types.ts`

需要落地的类型：
- `BuildSystemContextRequestV1`
- `BuildSystemContextResultV1`
- `ResolveTurnResultV1`
- `ObservationV1`
- `WorkingStatePatchV1`
- `RecentRawSpanV1`
- `ContextSnapshotV2`

建议先做的函数签名：

```ts
export interface BuildSystemContextRequestV1 {}
export interface BuildSystemContextResultV1 {}
export interface ContextSnapshotV2 {}
```

完成标准：
- 核心类型都能被 import
- 没有实现逻辑也没关系，但签名已经稳定

### T2. 新增 turn 生命周期管理

目标：
- 让“当前用户轮”成为真正的一等对象

涉及文件：
- 新增 `packages/client/src/internal/session-turn-context.ts`
- 如有必要修改 `platform.ts`

需要落地的函数：

```ts
export async function resolveTurnContext(
  input: BuildSystemContextRequestV1,
): Promise<ResolveTurnResultV1>
```

第一版规则：
- 新用户输入 -> 创建新 turn
- 同一 turn 内重复 hook -> 复用 turn
- task 明显切换 -> refresh 当前 turn 或新建 turn

完成标准：
- 多次 hook 调用能稳定复用同一 `turnId`
- 新用户输入到来时会切出新 `turnId`

### T3. 建 observation 抽取层

目标：
- 统一 `WorkingState` 的输入来源

涉及文件：
- 新增 `packages/client/src/internal/session-observation.ts`

需要落地的函数：

```ts
export async function extractObservations(input: {
  turn: TurnContextV1;
  request: BuildSystemContextRequestV1;
}): Promise<ObservationV1[]>
```

第一版 observation 来源：
- 最新 user 输入
- 最近 assistant 响应
- 最近 tool/result
- native todo mirror
- 当前 task summary

第一版最小 kind：
- `user-goal`
- `constraint`
- `working-set`
- `failure`
- `task-shift`

完成标准：
- `extractObservations()` 能返回结构化 observation 列表
- 不再需要在 `WorkingState` 里直接东读西读

### T4. 建 WorkingState 构建与 patch

目标：
- 让 belief state 成为显式中间层

涉及文件：
- `packages/client/src/internal/session-working-state.ts`

需要落地的函数：

```ts
export async function buildOrRefreshWorkingState(input: {
  turn: TurnContextV1;
  observations: ObservationV1[];
}): Promise<WorkingStateV1>
```

建议拆成两个子函数：

```ts
function buildInitialWorkingState(...)
function patchWorkingState(...)
```

第一版规则：
- 新目标更新 `currentIntent`
- 新约束更新 `activeConstraints`
- 新失败更新 `recentFailureHints`
- 最近读写更新 `workingSet`

完成标准：
- 同一 turn 内，大多数情况返回同一个 `WorkingState.id`
- 重大变化时会出现新的 state 版本

### T5. 建 Recent Raw Span 抽取器

目标：
- 不再只靠“最后几条 event”

涉及文件：
- `packages/client/src/internal/recent-raw-context.ts`

需要落地的函数：

```ts
export async function buildRecentRawSpans(input: {
  turn: TurnContextV1;
  workingState: WorkingStateV1;
}): Promise<RecentRawSpanV1[]>
```

第一版支持：
- `user-pivot`
- `execution`
- `handoff`

完成标准：
- 能输出 span，而不是零散 event
- 每个 span 有 token estimate

### T6. 建 folding orchestration

目标：
- 产出 `FoldedTurnContext + ExpandedSessionSlice[]`

涉及文件：
- 新增 `packages/client/src/internal/session-folding.ts`
- 新增 `packages/client/src/internal/session-folding-policy.ts`
- 可能复用 `session-graph.ts`

需要落地的函数：

```ts
export async function buildFoldedTurnContext(input: {
  turn: TurnContextV1;
  workingState: WorkingStateV1;
}): Promise<BuildFoldedTurnResultV1>
```

第一版最小候选来源：
- current task
- dependency tasks
- recent relevant run summaries
- selected evidence refs
- selected memory refs

完成标准：
- `ExpandedSessionSlice[]` 在真实输入下可产出
- 相关旧任务能被重新展开

### T7. 升级 snapshot assembler 为 V2

目标：
- 真正落地三层上下文装载

涉及文件：
- `packages/client/src/internal/memory-context-snapshot.ts`

需要落地的函数：

```ts
export async function buildContextSnapshotV2(input: {
  turn: TurnContextV1;
  workingState: WorkingStateV1;
  foldedTurn: FoldedTurnContextV1;
  expandedSlices: ExpandedSessionSliceV1[];
  recentRaw: RecentRawSpanV1[];
  longRangeFolds: LongRangeFoldSnapshotV1[];
}): Promise<ContextSnapshotV2>
```

第一版需要做的事：
- hard section 装载
- lane 分桶
- token 预算统计
- dropped refs 记录

完成标准：
- `ContextSnapshotV2` 能稳定产出
- 三层 block 明确分区

### T8. 升级 render 为三层结构

目标：
- 让模型看到稳定格式的 system text

涉及文件：
- `packages/adapter-opencode/src/context-render.ts`

需要落地的函数：

```ts
export function renderContextSnapshot(snapshot: ContextSnapshotV2): string
```

第一版固定 section：
- `[CURRENT INTENT]`
- `[RECENT RAW]`
- `[SESSION-EXPANDED CONTEXT]`
- `[FOLDED LONG-RANGE CONTEXT]`

完成标准：
- system text 结构稳定
- recent raw 和 folded long-range 语义明显区分

### T9. 打通 `/v1/context/system` 新链路

目标：
- 让真实 plugin 请求走到新服务

涉及文件：
- `scripts/opencode-platform-daemon.mjs`
- `packages/client/src/platform.ts`

需要落地的函数：

```ts
export async function buildSystemContextForCall(
  input: BuildSystemContextRequestV1,
): Promise<BuildSystemContextResultV1>
```

内部顺序：
- resolve turn
- extract observations
- build/patch working state
- build folded turn
- build recent raw
- load long-range folds
- build snapshot
- render

完成标准：
- daemon 不再返回旧的 `workspace/task/memory` 原型文本
- plugin 真实请求可拿到三层 system text

### T10. 补 long-range fold 回写

目标：
- 形成 U-Fold 长程闭环

涉及文件：
- `packages/client/src/internal/run-derived-context.ts`
- `packages/client/src/platform.ts`
- 如有必要新增 `packages/client/src/internal/long-range-fold-store.ts`

需要落地的函数：

```ts
export async function maybePersistLongRangeFoldSnapshot(input: {
  turn: TurnContextV1;
  workingState: WorkingStateV1;
  foldedTurn: FoldedTurnContextV1;
}): Promise<LongRangeFoldSnapshotV1 | null>
```

第一版生成条件：
- 当前轮已经形成稳定意图
- 已有阶段性结论
- 不是纯噪音调用

完成标准：
- `LongRangeFoldSnapshot` 可生成
- 后续 `/v1/context/system` 能把它重新装回 `Folded Long-Range`

### 13.1 推荐任务边界

为了避免大任务失控，建议按下面方式切分：

- 一个人先做 `T1 + T2 + T3`
- 再做 `T4 + T5`
- 再做 `T6 + T7`
- 最后做 `T8 + T9 + T10`

如果多人并行，建议以文件边界切：

- Worker A：turn / working state / observation
- Worker B：recent raw / snapshot assembler / render
- Worker C：folding / long-range fold / evidence

### 13.2 每个任务的最小自测

T1：
- TypeScript 编译通过

T2：
- 同一 turn 两次调用返回相同 `turnId`

T3：
- 输入一段 recent thread，能抽出至少 1 条 `user-goal`

T4：
- observation 变化后，`WorkingState` 字段会跟着更新

T5：
- timeline 中至少能切出一个 `user-pivot` span

T6：
- 能生成至少一个 `ExpandedSessionSlice`

T7：
- snapshot 中三层 block 非空或至少结构存在

T8：
- render 后 system text 包含 4 个固定 section title

T9：
- daemon 返回的新 system text 不再只是 `workspace/task/memory`

T10：
- 长程折叠快照能写入并在下次调用被读取

### 13.3 建议的开发记录方式

建议每完成一个任务，就在开发记录里固定记 4 项：

- 改了哪些文件
- 新增了哪些类型/函数
- 跑了什么自测
- 当前还缺什么

这样后面就算中断开发，也能很快恢复现场。

---

## 14. 工程化 Checklist

本节不是再讲设计，而是把 `T1-T10` 翻成真正可以照着执行的开工清单。
默认使用顺序开发，不建议一开始并行太多核心模块。

### 14.1 开工前 Checklist

- 确认当前分支可开发
- 确认 `opencode` plugin 仍走 `/v1/context/system`
- 确认 daemon 可本地启动
- 确认当前 `workspace -> session/task` 映射仍有效
- 记录当前 `/v1/context/system` 输出样例，作为改造前 baseline

### 14.2 T1 Checklist：先把类型定下来

先做什么：
- 新增或集中放置 system context 相关类型
- 确保类型能被 daemon、platform、internal 层共同引用

先改哪些文件：
- `packages/client/src/internal/system-context-types.ts` 或等价类型文件
- `packages/client/src/internal/session-working-state.ts`
- `packages/client/src/internal/recent-raw-context.ts`
- `packages/client/src/internal/memory-context-snapshot.ts`

先建什么：
- `BuildSystemContextRequestV1`
- `BuildSystemContextResultV1`
- `ObservationV1`
- `RecentRawSpanV1`
- `ContextSnapshotV2`

先测什么：
- TypeScript 编译通过
- 各文件 import 不循环

完成打勾条件：
- 所有核心类型都已落地
- 后续任务不再边写边发明新名字

### 14.3 T2 Checklist：turn 生命周期

先做什么：
- 新建 `session-turn-context.ts`
- 写 `resolveTurnContext()`

先改哪些文件：
- `packages/client/src/internal/session-turn-context.ts`
- `packages/client/src/platform.ts`

先实现哪些规则：
- 新用户输入 -> create
- 同一 turn 内多次 hook -> reuse
- task shift -> refresh

先测什么：
- 连续两次同一 turn 请求返回同一个 `turnId`
- 模拟新用户输入后得到新 `turnId`

完成打勾条件：
- `turnId` 已成为后续链路稳定主键

### 14.4 T3 Checklist：observation 抽取

先做什么：
- 把 scattered inputs 收成 `ObservationV1[]`

先改哪些文件：
- `packages/client/src/internal/session-observation.ts`

先实现哪些 observation：
- `user-goal`
- `constraint`
- `working-set`
- `failure`
- `task-shift`

先测什么：
- 给一段 mock 输入，能抽出至少一条 `user-goal`
- 给一条失败工具结果，能抽出 `failure`

完成打勾条件：
- `WorkingState` 构建不再直接读取零散源

### 14.5 T4 Checklist：WorkingState

先做什么：
- 写 `buildInitialWorkingState()`
- 写 `patchWorkingState()`
- 写 `buildOrRefreshWorkingState()`

先改哪些文件：
- `packages/client/src/internal/session-working-state.ts`

先实现哪些字段：
- `currentIntent`
- `activeConstraints`
- `workingSet`
- `recentFailureHints`
- `activeTodos`

先测什么：
- observation 更新后，`WorkingState` 中对应字段同步变化
- 同一 turn 内轻微变化时复用旧 state

完成打勾条件：
- belief state 成为真实中间层，而不是概念名词

### 14.6 T5 Checklist：Recent Raw

先做什么：
- 写 `buildRecentRawSpans()`
- 从 timeline 切出 `user-pivot / execution / handoff`

先改哪些文件：
- `packages/client/src/internal/recent-raw-context.ts`

先做哪三个 span：
- 最近 user pivot
- 最近一组 execution thread
- 最近 assistant handoff

先测什么：
- 不同输入下，至少能切出 1-2 个 span
- span 有 token estimate

完成打勾条件：
- recent raw 不再依赖“最后几条 event”

### 14.7 T6 Checklist：folding 层

先做什么：
- 写 `buildFoldedTurnContext()`
- 写基础版 `session-folding-policy.ts`

先改哪些文件：
- `packages/client/src/internal/session-folding.ts`
- `packages/client/src/internal/session-folding-policy.ts`
- `packages/client/src/internal/session-graph.ts`

先实现哪些召回来源：
- current task
- dependency summaries
- relevant recent runs
- selected evidence

先测什么：
- 能产出 `FoldedTurnContext`
- 能产出至少一个 `ExpandedSessionSlice`

完成打勾条件：
- 相关旧任务/旧 run 已可重展开

### 14.8 T7 Checklist：Snapshot V2

先做什么：
- 把 snapshot assembler 改成三层输入

先改哪些文件：
- `packages/client/src/internal/memory-context-snapshot.ts`

先实现哪些分区：
- `hardSections`
- `recentRawBlocks`
- `sessionExpandedBlocks`
- `foldedLongRangeBlocks`

先测什么：
- snapshot 输出里四个区都存在
- tokenUsage 有值
- dropped refs 会记录

完成打勾条件：
- 三层上下文真正进入统一装载流程

### 14.9 T8 Checklist：Render

先做什么：
- 写 `renderContextSnapshot()`
- 固定 section 顺序

先改哪些文件：
- `packages/adapter-opencode/src/context-render.ts`

固定标题：
- `[CURRENT INTENT]`
- `[RECENT RAW]`
- `[SESSION-EXPANDED CONTEXT]`
- `[FOLDED LONG-RANGE CONTEXT]`

先测什么：
- render 字符串中能稳定看到四个标题
- recent raw 与 folded long-range 的内容不会混段

完成打勾条件：
- 输出文本结构稳定，适合 benchmark

### 14.10 T9 Checklist：打通 daemon 新链路

先做什么：
- 写 `buildSystemContextForCall()`
- daemon 改为调用新服务

先改哪些文件：
- `packages/client/src/platform.ts`
- `scripts/opencode-platform-daemon.mjs`

先打通哪条链路：
- daemon -> platform -> snapshot -> render

先测什么：
- 实际调 `/v1/context/system` 返回新结构文本
- 返回内容不再只是 `workspace/task/memory`

完成打勾条件：
- plugin 真实请求已走新 system 生成链路

### 14.11 T10 Checklist：长程折叠回写

先做什么：
- 写 `maybePersistLongRangeFoldSnapshot()`
- 在 run 完成路径挂回写逻辑

先改哪些文件：
- `packages/client/src/internal/run-derived-context.ts`
- `packages/client/src/platform.ts`
- 如有必要新增 long-range fold store

先实现什么规则：
- 阶段性结论可持久化
- 新折叠可 supersede 旧折叠
- 被推翻的旧折叠可 invalidated

先测什么：
- 一次任务结束后产生 `LongRangeFoldSnapshot`
- 下一次 system 构建能把它读回来

完成打勾条件：
- U-Fold 长程闭环真正形成

### 14.12 每日推进 Checklist

每天开工前：
- 看当天要做的 `Tn`
- 看上次开发记录
- 跑最小 smoke test

每天收工前：
- 记录改动文件
- 记录新增函数/类型
- 记录已通过的自测
- 记录未完成点

### 14.13 合并前 Checklist

- 类型命名没有再引入旧术语
- `folded working / persistent knowledge` 旧 bucket 没有死灰复燃
- `/v1/context/system` 返回结构可解释
- 同一 turn 多次调用时 `WorkingState` 与 `snapshotId` 行为符合预期
- 至少有一条真实用例能看到：
  - recent raw
  - session-expanded
  - folded long-range
