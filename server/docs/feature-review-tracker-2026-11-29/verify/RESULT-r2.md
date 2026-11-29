# v1.11.3 独立复验 r2（task-19）

- 时间：2026-11-29 09:54–10:02（Asia/Shanghai）
- 执行：runtime-env-auditor（独立复验；未改源码/探针/驱动、未 git 写、未打包；只写本 verify 目录）
- 证据：本目录各 .out.txt / sse-real-review.txt / diag-seq2.out.txt

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 源码 `node server\app.mjs`（工作目录 D:\LocalModels\server），起前 8099/9333/8299 均空闲 |
| /api/version | `version=1.11.2`、`commit=67d8be6`、`commitAt=2026-11-28T22:30:50+08:00`、`dirty=true`、`node=v24.21.0`、`dir=D:\LocalModels\server`、`pid=24148`、`port=8099`（**v1.11.3 未 bump 版本，仍报 1.11.2**） |
| 模型 | `qwen3-5-4B-Q4_K_M.gguf`、`context=16384`、`layers=33`、`gpu=vulkan`（load 5.3s） |
| Edge | 158.0.4370.45；`--headless=new --no-sandbox --remote-debugging-port=9333 --window-size=1440,900` 无 URL 启动 + CDP `PUT /json/new?http://127.0.0.1:8099/` |
| 探针版本 | `probe-read-tracker.mjs` 10,050B / mtime 2026-11-29 09:53:54（已含 #codeBtn/#codeClose/waitFor 修改）；run-full.ps1 首 3 字节 EF BB BF（BOM 在位） |

## 二、核心复验结果

### A. fresh 页跑 probe-read-tracker ×2（按 Lead 指定口径）

| 次 | 结果 | 关键真值 | 证据 |
|---|---|---|---|
| run1 | **25/25 PASS**（exit 0） | top1=226 → top2=278（下移）、区间 boxH=60、收尾绿、无 JS 异常 | `r2-read-tracker-run1.out.txt` |
| run2 | **25/25 PASS**（exit 0） | top1=228 → top2=289、区间 boxH=60、收尾绿、无 JS 异常 | `r2-read-tracker-run2.out.txt` |

结论：**探针修正有效，独立复现 Lead 的 25/25**（t17 的 21/25/4 红已消失）。

### B. 同一 Edge 页面按 run-full 相邻顺序串跑

| 顺序 | 探针 | 结果 | 证据 |
|---|---|---|---|
| 1 | probe-review-scroll | **10/10 PASS**（scrollTop 128 / scrollHeight 196 / clientHeight 68；上滚不被拽回、回底恢复、思路框 appendData 不重置） | `seq1-review-scroll.out.txt` |
| 2 | probe-code-window-ui | **10/10 PASS**（tab ∫≠、max 开关、拖拽 translate(60px,40px)、splitter 360→440） | `seq2-window-ui.out.txt` |
| 3 | probe-read-tracker | **25/25 PASS**（top1=230 → top2=289、区间 boxH=50、收尾绿） | `seq3-read-tracker.out.txt` |
| 4 | probe-review-scroll 再跑一次 | **9/10（1 红）**：第 7 项「思路框内部滚到中间后追加不重置」测得全 0 | `seq4-review-scroll-again.out.txt` |

**第 4 步 9/10 的根因（已用 diag-seq2.mjs 实测定位，非 tracker 污染）**：
- tracker 收尾会 `cwApplyReviewOpen(false)` + 点 `#codeClose`（合理还原用户状态），之后 `#cwReviewPanel` 的 **hidden 属性 = true**；
- probe-review-scroll 的 `pageSetup` 只设 inline style（`panel.style.cssText=display:flex;...`），**不清 hidden 属性**；Chromium 下 `[hidden]` 的 display:none 压过 inline display:flex → 实测 `panelHidden=true` 时 `panelDisplay="none"`，导致 `#cwReviewBody` 0×0、scrollHeight=0（diag-seq2.out.txt 的 A/B/C 三段）；
- fresh 页能过，是因为启动时 `cwApplyReviewOpen(cwReviewOpenPref())` 默认把 panel 打开（hidden=false），inline style 才生效；
- 判定：**这不是 tracker 收尾污染**（tracker 自身重复 25/25、window-ui 在它之后仍全绿、DOM 未被改写），而是 **probe-review-scroll 的潜在前置缺陷**（依赖页面初始 panel 可见）。全量 run-full 顺序是 review-scroll(162) → window-ui(164) → read-tracker(166)，review-scroll 在 tracker 之前，**不受影响**。
- 建议（探针侧 1 行，我未改）：`pageSetup()` 里补 `panel.hidden = false`（或改用 `cwApplyReviewOpen(true)` 再强制尺寸），即可做到顺序无关。

## 三、真模型 SSE 是否真的吐进度标记（最高优先，新增）

方法：`node sse-real-review.mjs http://127.0.0.1:8099 <verify目录>`，直接 POST `/api/code/review/stream`（x-local-token），代码 23 行含 2–3 个明显 bug（越界循环、rate 未校验负值、toFixed 返回字符串参与加法），逐条解析 SSE 并存原始流。

### 3.1 统计（原始 SSE：`sse-real-review.txt` 35,647B；stats：`sse-real-review-stats.json`）

| 指标 | 实测值 |
|---|---|
| 代码行数 / 事件总数 | 23 / 914 |
| delta 事件 | **907** |
| progress 事件总数 | **3**（全部为 phase:"findings" 心跳） |
| phase:"read" 进度 | **0 条** ❌ |
| line 覆盖范围 | 无（readCount=0） |
| 「读至」型（note 空）/「问题」型（note 非空） | 0 / 0 |
| findings 心跳 | 3 条（20s 一条，符合设计） |
| meta→findings 秒数 | **124.7s**（总 125.4s） |

### 3.2 模型是否遵循提示词：**遵循了**

原始 delta 里确实出现：
- `- 读至第 10 行`
- `- 读至第 20 行`
- 以及 23 条 `- 第 N 行：判断依据…` 问题行（逐行覆盖 1–23）

**但后端 0 条 read progress → 界面阶段 1 完全不动，只有阶段 2 的「正在整理审查结论…」心跳。**

### 3.3 根因（产品代码 bug，非模型不听话）：app.mjs 正则丢了反斜杠转义

- `server/app.mjs:3897`：`const mRead = /^-s*读至第s*(d+)s*行/.exec(t);` ← 应为 `/^-\s*读至第\s*(\d+)\s*行/`
- `server/app.mjs:3902`：`const mIssue = /^-s*第s*(d+)s*(?:[~～–—-]s*(d+))?s*行s*[:：]?s*(.*)$/.exec(t);` ← `\s` 全丢、`(d+)` 应为 `(\d+)`
- 用 node 从 app.mjs 提取这两条正则、对真实 delta 行实测：**hitsRead=0、hitsIssue=0**（`check-parser2.out.txt`）；把 `\s`/`\d` 还原后模拟 → read 标记 2 条（第 10、20 行）+ 问题行 23 条、唯一 progress 坐标 **23 条**、覆盖 **1–23 行** → 功能本应生效。
- 影响：真实审查中「追踪框/浮条」永远收不到 read 进度；只有 findings 心跳。**t17 用确定性探针直接调 `cwTrackProgress()` 绕过了后端 SSE 解析，所以没暴露**。
- 修复建议（产品侧，由 Lead 决定）：把 3897/3902 两行正则中的 `s*`→`\s*`、`(d+)`→`(\d+)`（同类转义丢失建议全文扫一遍），修完用 `sse-real-review.mjs` 复跑，期望 readProgress ≥2、line 覆盖随输出增长。

### 3.4 原始 delta 摘录（2 段，供判定）

1) `- 第 1 行：函数注释声称包含"2–3 个明显 bug"，但实际代码中仅发现 1 个逻辑错误（循环边界），其余为冗余或风格问题，存在误导性描述风险。`
2) `- 第 2 行：参数 \`items\` 未做空值或类型校验，若传入 \`null\` 或 \`undefined\` 将直接导致运行时错误。`
（结尾进度标记原文：`- 读至第 10 行`、`- 读至第 20 行`；完整见 `sse-real-review-deltas.txt`）

## 四、与 t17 的差异

| 项 | t17 | 本次 r2 |
|---|---|---|
| probe-read-tracker（fresh） | 21 通过 / 4 失败 | **25/25 ×2 全绿**（#codeModal 前置 + 收尾 + waitFor 修复生效） |
| probe-review-scroll（独立） | 10/10 | 10/10（一致） |
| probe-code-window-ui（独立） | 10/10 | 10/10（一致） |
| 顺序串跑 review-scroll→window-ui→tracker | 未做 | 10/10 → 10/10 → 25/25；**再加跑一次 review-scroll = 9/10**，根因定位为 review-scroll 自身不清 hidden（非 tracker） |
| 真模型 SSE progress | 未验证 | **发现产品 bug：read progress 0 条**（app.mjs 正则丢转义）；模型本身有输出 2 条「读至」+ 23 条问题行 |
| 截图 | track-1..4 | 沿用 t17（本轮无需重截） |

## 五、文件与现场

- 新增/更新证据：`r2-read-tracker-run1/2.out.txt`、`seq1..seq4-*.out.txt`、`sse-real-review.txt`（原始 SSE 35,647B）、`sse-real-review-stats.json`、`sse-real-review-deltas.txt`、`sse-real-review.out.txt`、`check-parser2.mjs/.out.txt`、`diag-seq2.mjs/.out.txt`、`server3.out.log`（/err.log 0 字节）。
- 收尾：源码实例已停止，**8099 空闲、9333 空闲**；未触碰用户 Edge 进程；未 git 写、未打包、未改源码/探针/驱动。
- 待 Lead 决策：①app.mjs 两处正则转义（阻断真实追踪）②probe-review-scroll 是否补 `panel.hidden=false`（顺序健壮性）③v1.11.3 版本 bump。
