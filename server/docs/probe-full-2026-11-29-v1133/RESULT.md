# v1.13.3 全量 75 条回归（task-46）

- 时间：2026-11-29 18:48–19:12（Asia/Shanghai）；run-full 18:48:59 → 19:12:34（23m35s）
- 执行：runtime-env-auditor（未改源码/探针/驱动、未 git 写、未打包）
- 证据目录：server\docs\probe-full-2026-11-29-v1133\（summary.txt / logs / shots / full-run.out.txt / iso-*.out.txt）

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 起前 8099 空闲；以 env 启动源码实例：/api/version **1.13.3**、commit=a1475dc、commitAt=2026-11-29T18:30:04+08:00、dirty=**true**、buildSource=git、node=v24.21.0、pid=16044、port=8099 |
| 记忆 env | $env:LOCALAI_REVIEW_MEMORY="$env:TEMP\review-memory-v1133run.json"（basename 合规）；GET /api/code/review/memory 实测 file 同值、count=0 |
| 模型 | qwen3-5-4B-Q4_K_M.gguf、context=16384、gpu=vulkan（load 6.9s ready） |
| run-full | 75 条（probe-review-multi-tracker @174）；UTF-8 BOM 在位 |

## 二、总结果

| 项 | 值 |
|---|---|
| 探针数 | **75/75 全部执行** |
| PASS / FAIL | **74 PASS / 1 FAIL**（probe-ui-web） |
| 断言合计 | **1,666** = summary 明文 **1,657**（75 条）+ probe-func 9（其行无 RESULT）= 1,647+19 **与预期完全吻合** |
| 新探针 | probe-review-multi-tracker **19/19 PASS** |
| 其他新探针 | read-tracker 36、trail 29、memory 29、incremental 30 全绿 |
| 环境红 | **1 条**：probe-ui-web（百度反爬，见第四节） |
| run-full exit | 0（驱动 exit 不反映探针 FAIL，以 summary 为准） |

## 三、逐条结果（75 条）

| 探针 | 结果 | 断言 |
|---|---|---|
| probe-sessions | PASS | 33 |
| probe-workspace-api | PASS | 9 |
| probe-code-run | PASS | 13 |
| probe-code-workspace | PASS | 21 |
| probe-code-review-stream | PASS | 45 |
| probe-review-watchdog | PASS | 56 |
| probe-code-panel-v2 | PASS | 44 |
| probe-tui-tools | PASS | 52 |
| probe-code-review-verify | PASS | 87 |
| probe-code-review-export | PASS | 66 |
| probe-code-review-multi | PASS | 86 |
| probe-cloud-upstream-stream | PASS | 24 |
| probe-gpu | PASS | 14 |
| probe-ui-gpu | PASS | 7 |
| probe-ui-metric | PASS | — |
| probe-backup | PASS | 38 |
| probe-rag | PASS | 16 |
| probe-plugins | PASS | 11 |
| probe-version | PASS | 14 |
| probe-firstrun | PASS | 22 |
| probe-debug | PASS | 54 |
| probe-func | PASS | — |
| probe-ui-new | PASS | 30 |
| probe-readme | PASS | 21 |
| probe-start-screen | PASS | 12 |
| probe-start-flow | PASS | 8 |
| probe-model-add | PASS | 4 |
| probe-model-delete | PASS | 20 |
| probe-menu-stacking | PASS | 2 |
| probe-status | PASS | 6 |
| probe-code-panel | PASS | 17 |
| probe-settings-tools | PASS | 9 |
| probe-workspace-ui | PASS | 7 |
| probe-hero-modes | PASS | 10 |
| probe-input-extras | PASS | 8 |
| probe-formula-panel | PASS | 7 |
| probe-stream-render | PASS | 15 |
| probe-review-scroll | PASS | 10 |
| probe-code-window-ui | PASS | 10 |
| probe-read-tracker | PASS | 36 |
| probe-review-trail | PASS | 29 |
| probe-review-memory | PASS | 29 |
| probe-review-incremental | PASS | 30 |
| probe-review-multi-tracker | PASS | 19 |
| probe-formula-find | PASS | 8 |
| probe-timestamps | PASS | 4 |
| probe-small-features | PASS | 6 |
| probe-title-ui | PASS | 13 |
| probe-session-jump | PASS | 4 |
| probe-session-race | PASS | 3 |
| probe-ctx-panel | PASS | 25 |
| probe-code-run-ui | PASS | 9 |
| probe-ui-tools | PASS | 12 |
| **probe-ui-web** | **FAIL(exit 1)** | **39（37 通过 / 2 失败）** |
| probe-ui-rag | PASS | 6 |
| probe-ui-version | PASS | 9 |
| probe-ui-debug | PASS | 33 |
| probe-download-ui | PASS | 35 |
| probe-ui-backup | PASS | 20 |
| probe-sidebar-search | PASS | 11 |
| probe-auto-title | PASS | 5 |
| probe-ui-sessions | PASS | 28 |
| probe-chat-plain | PASS | 11 |
| probe-tool-stream | PASS | 9 |
| probe-tools-agent | PASS | 24 |
| probe-web-tools | PASS | 19 |
| probe-kv-long | PASS | — |
| probe-context-switch | PASS | 3 |
| probe-ui-preload | PASS | 35 |
| probe-preload | PASS | 26 |
| probe-second-opinion | PASS | 11 |
| probe-ui-vision-pack | PASS | 42 |
| probe-ui-vision | PASS | 19 |
| probe-vision-pack | PASS | 110 |
| probe-vision-api | PASS | 27 |

## 四、唯一红项：probe-ui-web 37/39（环境红：百度反爬）

- 整跑 2 红：「卡片显示条数与引擎」「卡片列出结果标题与地址」→ 原文「搜索失败：baidu（百度返回安全验证页（反爬））」；其余 37 条（含刷新恢复 4 张卡片）全绿。
- 隔离复跑 ×2（fresh Edge）：均 **37/39**，同样只剩 baidu 2 红 → 稳定环境/网络红，非 v1.13.3 回归。

## 五、有效 N/75 与断言口径

- 实测 **74/75**；断言 **1,666**（= 1,657 + 9，与 1,647+19 预期一致）。
- probe-ui-web 判环境红（百度反爬，隔离仍 2 红且均为网络侧）→ 按既往口径 **有效 N/75 = 75/75**；如需全绿证据，需网络允许或跳过 baidu 用例。

## 六、与 v1.13.2 对照 / 本轮重点

| 项 | v1.13.2（74 条） | v1.13.3（本轮，75 条） |
|---|---|---|
| 结果 | 73 PASS / 1 FAIL | 74 PASS / 1 FAIL |
| 断言 | 1,647 | **1,666**（+19 = multi-tracker 探针） |
| 新增覆盖 | probe-review-incremental 30 ✅ | **probe-review-multi-tracker 19 ✅** |
| 红项 | probe-ui-web（百度反爬） | probe-ui-web（百度反爬，同因） |

- 本轮确认：multi-tracker 19/19 在全量里绿（A 模块 8 + B 前端 9 + C 收尾 2）；单文件链路（panel-v2 / read-tracker / trail）在 handler 改用 review-progress.mjs 后仍全绿；多文件主链路 probe-code-review-multi 86/86（真模型 151s，SSE 含 progress 事件）也绿。

## 七、收尾与证据

- 按 Lead 要求**已停 8099**（pid 16044 已 kill；8099/9333/8299 均空闲、无 headless Edge 残留），可继续打包；
- 删除本轮临时记忆文件 %TEMP%\review-memory-v1133run.json；
- 证据：summary.txt、full-run.out.txt、logs\（75 条逐条输出）、shots\、server.out/err.log、iso-probe-ui-web.out.txt、iso2-probe-ui-web.out.txt；
- 未 git 写、未打包、未改源码/探针。