# v1.13.0 目标回归（task-28）

- 时间：2026-11-29 15:59–16:03（Asia/Shanghai）
- 执行：runtime-env-auditor（只跑探针取证；未改源码/探针、未 git 写）
- 证据目录：server\docs\feature-review-2-2026-11-29\verify\（逐条 .out.txt + shots\）

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | Lead 已起的**源码实例**（保持不动）：/api/version v1.12.0（**v1.13.0 未 bump**）、commit=9f96144、builtAt=""、buildSource=git、dirty=**true**、node=v24.21.0、dir=D:\LocalModels\server、pid=20068、port=8099 |
| 模型 | 本轮由我按 Lead 要求 POST /api/load：qwen3-5-4B-Q4_K_M.gguf、context=16384（7.3s ready）、gpu=vulkan |
| Edge | 158 headless，由 run-probe-with-edge.ps1 每条独立起（无 URL + CDP PUT /json/new），跑完清理 |
| run-full | 72 条（probe-review-trail 已登记 @168）；BOM 在位；probe-review-trail.mjs 13,104B / 29 check |

## 二、5 条目标结果

| # | 探针 | 结果 | 断言 | 原始输出 |
|---|---|---|---|---|
| 1 | **probe-review-trail**（新） | **29/29 PASS** | 29 | probe-review-trail.out.txt |
| 2 | probe-code-panel-v2（真 4B） | **44/44 PASS** | 44 | probe-code-panel-v2.out.txt |
| 3 | probe-code-review-export | **66/66 PASS** | 66 | probe-code-review-export.out.txt |
| 4 | probe-code-window-ui | **10/10 PASS** | 10 | probe-code-window-ui.out.txt |
| 5 | probe-review-scroll | **10/10 PASS** | 10 | probe-review-scroll.out.txt |
| | **合计** | **159/159 全绿** | **159** | 29+44+66+10+10 |

无红项、无需隔离复跑。

## 三、重点验证点（按 Lead 指定）

### 1) probe-review-trail 29/29（A–F 全绿）

- A 空态：#cwTrail 隐藏、0 行、trail 数据空；
- B findings 后：#cwTrail 显示，表头「审查轨迹（3 段 · x.xs）」，行数 **3**（重复第 7 行去重），首行「01 · 读至第 3 行 · 0.0s」，带 note 行含判断文本，区间行「3–5」，每行 data-i/data-line 齐全；
- C 点第 2 条 → 光标到第 7 行（cursorLine=6）、该行 .sel；#cwThinkText 存在可滚；
- D 回放：▶ 回放 → ■ 停止 → #cwTrackBox.on 出现 → 再点回「▶ 回放」、cwTrailTimer===null；
- E 证据链：问题卡片 .cwIssueTrace「依据」→ 对应轨迹行 .sel + toast「依据：第 7 行…」；越界 issue（line 999）→ toast 含「最近依据」；
- F cwResetReviewView：面板隐藏、行/数据清空、.cwLineErr/Warn/Info=0、#cwReviewState 与基线一致；全程无未捕获异常，收尾干净。

### 2) probe-code-panel-v2 44/44（新增「依据」按钮未伤既有卡片断言）

- 问题卡片断言全绿：≥1 张、data-line/data-severity、头「行 N · 严重度 · 标题」、detail+fix、每条一键更改、点卡跳行、.cwLineErr 一致、.cwLineChanged、状态行「已修改/已写回文件」、#cwSaveRun、#cwSendChat、颜色设置/复位、自复位。
- 真模型审查 31.4s / 一键纠正写回，均通过。

### 3) probe-code-review-export 66/66（不传 trail 时与旧版一致）

- 探针 66/66 全绿，其中 D4「六个小节 + 说明齐全」通过（A 令牌/参数、B compare3 恒等式、C challenge.md、D review.md 六节、E UI 三方对照/导出/存进会话）。
- **额外直测**（check-export-trail.mjs，直接 POST /api/code/review/export）：
  - **不传 trail**：导出 986 B，无「## 六、审查轨迹」，旧六节（一~五 + 说明）齐全 → **与 v1.12.0 行为一致**；
  - **传 3 条 trail**：1,362 B（+376 B），出现「## 六、审查轨迹」+ 表头 + 3 行，note 里的竖线正确转义，说明节仍在；
  - 结论：后端 buildReviewMarkdown 的可选 trail 分支正确，旧客户端不传时零变化。

### 4/5) probe-code-window-ui 10/10、probe-review-scroll 10/10

- 结果标签/分隔条/最大化/拖拽/拖宽、滚动跟随/上滚不拽回/回底恢复/思路框 appendData 均未受 v1.13.0 影响。

## 四、收尾状态（按 Lead 要求保留实例）

- **8099 保留运行**：pid 20068、version 1.12.0、4B 已加载 ctx=16384，可直接接着跑全量；
- **9333 / 8299 空闲**，无 headless Edge 残留；
- 证据：本文件 + 5 个 probe-*.out.txt + check-export-trail.mjs/.out.txt + shots\4 张（panel-v2×2、export×2）；
- 未改源码/探针、未 git 写；未动 Lead 的 8099 进程。

## 五、备注

- 版本仍报 1.12.0（v1.13.0 未 bump），符合本轮背景；server\docs\run-full.ps1 已含 probe-review-trail（72 条）。
- 全量时留意：新增「依据」按钮只新增 DOM/类，不改既有 id；#cwTrail 为新增块，不影响 #cwReviewState/#cwReviewBody 断言（本轮已验证）。