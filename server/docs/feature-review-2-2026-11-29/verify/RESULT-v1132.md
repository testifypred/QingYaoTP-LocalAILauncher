# v1.13.2 目标回归（task-39）

- 时间：2026-11-29 17:36–17:46（Asia/Shanghai）
- 执行：runtime-env-auditor（未改源码/探针/驱动、未 git 写、未打包）
- 证据目录：server\docs\feature-review-2-2026-11-29\verify\（逐条 .out.txt + 本文件 + server-v1132*.log）

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 先停旧 8099（v1.13.1，pid 6204）→ 以 env 重启源码实例：/api/version **1.13.2**、commit=22a2460、commitAt=2026-11-29T17:28:07+08:00、dirty=**true**、node=v24.21.0、port=8099 |
| 记忆 env | $env:LOCALAI_REVIEW_MEMORY="$env:TEMP\review-memory-v1132.json"（仅该 Start-Process 进程）；GET /api/code/review/memory 实测 file=**C:\Users\lenovo\AppData\Local\Temp\review-memory-v1132.json**、count=0 |
| Watch env | $env:LOCALAI_REVIEW_WATCH_MS='2000'；GET /api/code/watch 实测 `intervalMs:2000`、`enabled:false`（默认关） |
| 模型 | qwen3-5-4B-Q4_K_M.gguf、context=16384、gpu=vulkan（load 5.1s ready） |
| 版本 bump | app.mjs:58 / package.json / localai.mjs:19 / localai-tui.mjs:1570 = 1.13.2；build-portable.ps1 两处清单已含 review-memory.mjs + **review-incremental.mjs**（L111/113 与 L192/194） |
| run-full | 74 条（probe-review-incremental 登记 @172，a=@($base,$cdp)） |

**注（env 文件名）**：Lead 建议的 `%TEMP%\rm-v1132.json` 会触发 probe-review-memory D6 的文件名断言（要求 basename 匹配 `review-memory.*\.json`）；本轮改用 `review-memory-v1132.json`（同为 %TEMP% 临时路径，语义不变），D6 绿。

## 二、5 条目标结果

| # | 探针 | 结果 | 断言 | 原始输出 |
|---|---|---|---|---|
| 1 | **probe-review-incremental**（新，按作者设计=无模型实例） | **30/30 PASS** | 30 | probe-review-incremental.out.txt |
| 2 | probe-code-panel-v2（真 4B） | **44/44 PASS** | 44 | probe-code-panel-v2-v1132.out.txt |
| 3 | probe-review-memory | **29/29 PASS** | 29 | probe-review-memory-v1132.out.txt |
| 4 | probe-review-trail | **29/29 PASS** | 29 | probe-review-trail-v1132.out.txt |
| 5 | probe-code-review-stream（PROBE_SKIP_SWITCH=1） | **45/45 PASS（跳过 3）** | 45 | probe-code-review-stream-v1132.out.txt |
| | **合计** | **177/177 全绿** | **177** | 30+44+29+29+45 |

无红项（过程说明见下）。

## 三、过程说明：incremental 探针先 29/30 的原因（非产品问题）

- 首轮按 Lead 步骤先把 4B 加载后再跑：**29/30**，唯一红 D5「条目字段…；无模型时 worker 变 error（预期）」——实测 `{"status":"running","workerError":false}`。
  - 原因：probe 头部注释明确要求「8099 … env LOCALAI_REVIEW_WATCH_MS=2000，**未加载模型**」；D5 的 `workerErr` 断言会 waitFor `status==='error' && error 含「还没有加载模型」`。模型已加载时 worker 会真的开审（status=running，>5s 不结束），所以 D5 必然红；这不是产品缺陷。
- 按 probe 设计重启（同 env、**不加载模型**）再跑：**30/30**（D5 `workerError:true`，status=running 但 error 已写「还没有加载模型」→ 断言通过），随后再 load 4B 跑其余 4 条。
- 两份原始输出均保留：`probe-review-incremental-withmodel.out.txt`（29/30）与 `probe-review-incremental.out.txt`（30/30）。

## 四、重点验证（按 v1.13.2 改动面）

- incremental A 纯函数 10 条：hashText/splitLines、add/delete/modify、前后缀裁剪、maxLines 切块、hunkExcerpt、summarizeHunks、buildIncrementalPrompt（全文行号 + `>>`）、clamp——全绿；
- B plan API 4 条：403 / 400 / 正常结构 / prompt 行号口径；
- C watch API 5 条：三端点 403、未开 tick 409、开→enabled true 且 intervalMs≥1500、关→false、clear 形状稳定；
- D 检测 5 条：save 造文件 → 开 watch 建基线（lastTickAt > 开启时刻、watched=4）→ 改内容 → tick → inbox 出现 path + hunks + summary；无模型时 worker error 文案「还没有加载模型」；
- E UI 3 条：开关条/收件箱元素就位；勾选 #cwWatchChk 服务端 enabled=true（文案「已开启」）、再点 false；cwWatchRender 合成 done 条目渲染；点收件箱条目打开文件并铺 findings（问题卡片 ≥1、摘要含「保存即审」）；收尾清 inbox/关 watch/删临时文件/关面板，JS 异常 0。
- panel-v2 44/44：代码面板新增开关条/收件箱 DOM **未影响**既有断言（审查 58.0s，2 个问题、一键纠正写回正常）；
- review-stream 45/45：审查主链路未受新 import/worker 影响（审查 42.7s / fix 9.5s，SSE 序列含 progress）；
- memory 29/29（D6 env 路径绿）、trail 29/29 均保持。

## 五、收尾与证据

- 按 Lead 要求**已停 8099**（pid 32360 已 kill；8099/9333/8299 均空闲、无 headless Edge 残留），可继续跑全量；
- 删除本轮临时记忆文件 %TEMP%\review-memory-v1132.json；
- 证据：5 个 .out.txt（含 incremental 两份）+ server-v1132*.out/err.log + shots\ 更新；
- 未 git 写、未打包、未改源码/探针。