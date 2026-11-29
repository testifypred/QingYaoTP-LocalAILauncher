# v1.13.3 目标回归（task-45）

- 时间：2026-11-29 18:40–18:50（Asia/Shanghai）
- 执行：runtime-env-auditor（未改源码/探针/驱动、未 git 写、未打包）
- 证据目录：server\docs\feature-review-2-2026-11-29\verify\（逐条 .out.txt + 本文件 + server-v1133*.log）

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 起前 8099 空闲；以 env 启动源码实例：/api/version **1.13.3**、commit=a1475dc、commitAt=2026-11-29T18:30:04+08:00、dirty=**true**、node=v24.21.0、pid=25892、port=8099 |
| 记忆 env | $env:LOCALAI_REVIEW_MEMORY="$env:TEMP\review-memory-v1133.json"（fresh）；GET /api/code/review/memory 实测 file 同值、count=0（避免旧记忆干扰 findings） |
| 模型 | qwen3-5-4B-Q4_K_M.gguf、context=16384、gpu=vulkan（load 6.2s ready） |
| 版本 bump | app.mjs:60 / package.json / localai.mjs:19 = 1.13.3；build-portable.ps1 两处清单已含 review-progress.mjs（L115 / L198） |
| run-full | 75 条（probe-review-multi-tracker 登记 @174）；BOM 在位 |
| 新模块引用 | app.mjs L23 import createProgressParser；L3897（单文件）/ L4151（多文件）建 parser |

## 二、5 条目标结果

| # | 探针 | 结果 | 断言 | 原始输出 |
|---|---|---|---|---|
| 1 | **probe-review-multi-tracker**（新） | **19/19 PASS** | 19 | probe-review-multi-tracker.out.txt |
| 2 | **probe-code-review-multi**（真 4B，本版重点） | **86/86 PASS** | 86 | probe-code-review-multi-v1133.out.txt |
| 3 | probe-code-panel-v2（真 4B） | **44/44 PASS** | 44 | probe-code-panel-v2-v1133.out.txt |
| 4 | probe-review-trail | **29/29 PASS** | 29 | probe-review-trail-v1133.out.txt |
| 5 | probe-read-tracker | **36/36 PASS** | 36 | probe-read-tracker-v1133.out.txt |
| | **合计** | **214/214 全绿** | **214** | 19+86+44+29+36 |

无红项、无需隔离复跑。

## 三、重点验证（按 v1.13.3 改动面）

### 1) probe-review-multi-tracker 19/19（新模块 + 多文件前端驱动）
- A 模块 8 条：parseProgressRow/createProgressParser —— 读至行/问题行/区间（-/–）/非 - 行忽略/越界夹取/分片行缓冲（无换行不发、拆两次能拼）/同坐标去重/finish 冲尾且幂等，全绿；
- B 前端 9 条：plan 建 2 张卡（meta「行 12 · 待审查」）→ file-start 卡 `.on` + meta「审查中…」+ cwMultiProgress → progress 更新「已读 5/12 行」并驱动 cwTrack（line=5/seg=1/segTotal=2、#cwReadBar 出现）→ cwDirty=true 时只更新卡 meta 不动 cwTrack（B5）→ 多文件 progress 不写 trail/热图（B6）→ **B7b：自动 cwOpenFile 之后 cwDirty===false（本版修的真 bug）** → B7 file-start 自动切文件并驱动 cwTrack → B8 cwTrackReset 收浮条；
- C 收尾 2 条：合成卡片/状态清空、临时文件删除、面板关闭、无未捕获异常。

### 2) probe-code-review-multi 86/86（真模型多文件主链路，本版重点）
- A 纯函数 39 条（路径归一/dedup/非法/预算/上限/跨文件 findings 归一/markdown）全绿；
- B API plan 15 条（403/400/limit/穿越/dropped/40 边界）全绿；
- **C 真模型 SSE 14 条**：`/api/code/review/multi` HTTP 200 / text-event-stream（**106.5s**），事件顺序 meta→plan→file-start→delta…→**progress**→…→file-findings→cross→done（共 471 事件，delta 448、无 error）；plan 2 文件、file-start 2 个字段齐全、每文件 file-findings 2 个且行号在范围内；cross 在 file-findings 后 done 前；done.stats 自洽（files=2 / issues=3 / error3）；**审查中并发 POST /api/load → 409（共用 codeJobLocked）**，跑完模型仍是 4B；
  - 关键：多文件 SSE 序列里出现 **progress 事件**（位于 file-start 之后、delta 流中间）→ 多文件/整工作区追踪在真模型主链路已生效；
- D 导出 kind=multi 8 条（文件名/四节/跨文件/跳过清单/令牌/bytes）全绿；
- E UI 9 条（勾选 2 文件→审查选中→2 张文件卡→#cwMultiState「完成：2 个文件 · 3 个问题 · 跳过 0 · 139.2s」→点卡打开文件→导出多文件复审「已导出」）全绿；F1 夹具清理干净。

### 3) 其余 3 条（未受影响）
- probe-code-panel-v2 **44/44**（真模型审查 38.6s；一键纠正写回、颜色设置/复位、自复位均绿）；
- probe-review-trail **29/29**（轨迹面板/回放/依据/reset 均正常）；
- probe-read-tracker **36/36**（含 v1.12.0 增强断言：D2 可疑点/已读估算、E2 offset、E3 暂停跟随/点浮条恢复、F2 热图保留）。

## 四、收尾与证据

- 按 Lead 要求**已停 8099**（pid 25892 已 kill；8099/9333/8299 均空闲、无 headless Edge 残留），可继续跑全量；
- 删除本轮临时记忆文件 %TEMP%\review-memory-v1133.json；
- 证据：5 个 .out.txt（multi-tracker 无后缀，其余 -v1133）+ server-v1133.out/err.log + shots\ 更新（panel-v2×2、multi-ui×1）；
- 未 git 写、未打包、未改源码/探针。