# v1.14.0 全量 73 条回归（task-35）

- 时间：2026-11-29 16:51–17:13（Asia/Shanghai）；run-full 16:51:42 → 17:13:12（21m30s）
- 执行：runtime-env-auditor（未改源码/探针/驱动、未 git 写、未打包）
- 证据目录：server\docs\probe-full-2026-11-29-v1140\（summary.txt / logs / shots / full-run.out.txt / iso-*.out.txt）

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 起前 8099 空闲；以 LOCALAI_REVIEW_MEMORY 重启源码实例：/api/version **1.14.0**、commit=374b4c6、commitAt=2026-11-29T16:41:14+08:00、dirty=**true**、buildSource=git、node=v24.21.0、pid=32504、port=8099 |
| 记忆 env | 启动前 $env:LOCALAI_REVIEW_MEMORY="$env:TEMP\review-memory-fullrun2.json"（仅该 Start-Process 进程）；GET /api/code/review/memory 实测 file=**C:\Users\lenovo\AppData\Local\Temp\review-memory-fullrun2.json**、count=**0** |
| 模型 | qwen3-5-4B-Q4_K_M.gguf、context=16384、gpu=vulkan（load 4.9s ready） |
| run-full | 73 条（probe-review-memory 已登记 @170）；UTF-8 BOM 在位 |

## 二、总结果

| 项 | 值 |
|---|---|
| 探针数 | **73/73 全部执行** |
| PASS / FAIL | **72 PASS / 1 FAIL**（probe-ui-web） |
| 断言合计 | **1,617** = summary 明文 **1,608**（73 条）+ probe-func 9（其行无 RESULT）= 1,588+29 **与预期完全吻合** |
| 新增探针 | probe-review-memory **29/29 PASS** |
| 环境红 | **1 条**：probe-ui-web（百度反爬，见第四节） |
| run-full exit | 0（驱动 exit 不反映探针 FAIL，以 summary 为准） |

## 三、逐条结果（73 条）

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

## 四、唯一红项：probe-ui-web 37/39（环境红：百度反爬 + 一次布局 flake）

- 整跑 2 红均为 **百度反爬**：「卡片显示条数与引擎」「卡片列出结果标题与地址」→ 原文「搜索失败：baidu（百度返回安全验证页（反爬））」；A–D/F–H 其余 37 条全绿（含刷新后卡片恢复 2 张）。
- 隔离复跑（fresh Edge）：
  - ISO1 **33/39**：除 baidu 2 红外，另有 4 条布局 flake（「位于输入框下沿之下 0/0」「排在左侧 0<0」「联网开关被解锁」「弹出联网须知」——页面尚未完成布局/首启弹层时序）；
  - ISO2 **37/39**：只剩 baidu 2 红，其余全绿。
- 判定：**环境/网络红**（baidu 反爬为主，ISO1 额外布局时序 flake 未复现）→ 非 v1.14.0 回归；产品/探针未改。

## 五、有效 N/73 与断言口径

- 实测 **72/73**；断言 **1,617**（= 1,608 + 9，与 1,588+29 预期一致）。
- probe-ui-web 判环境红（百度反爬；隔离仍 2 红但均为网络侧）→ 按既往口径 **有效 N/73 = 73/73**；如需全绿证据，需网络环境允许或跳过 baidu 用例。

## 六、与 v1.13.0 对照

| 项 | v1.13.0（t29，72 条） | v1.14.0（本轮，73 条） |
|---|---|---|
| 结果 | 71 PASS / 1 FAIL | 72 PASS / 1 FAIL |
| 断言 | 1,588 | **1,617**（+29 = memory 探针） |
| 新增覆盖 | probe-review-trail 29 ✅ | probe-review-memory 29 ✅ |
| 红项 | probe-title-ui（状态 flake，隔离 13/13 绿） | probe-ui-web（百度反爬，环境红） |
| 记忆 env 验证 | — | probe-review-memory D6「GET.file=env 临时路径」✅ |

## 七、收尾与证据

- 按 Lead 要求**已停 8099**（pid 32504 已 kill；8099/9333/8299 均空闲、无 headless Edge 残留），可直接打包；
- 删除本轮临时记忆文件 %TEMP%\review-memory-fullrun2.json；
- 证据：summary.txt、full-run.out.txt、logs\（73 条逐条输出）、shots\、server.out/err.log、iso-probe-ui-web.out.txt、iso2-probe-ui-web.out.txt；
- 未 git 写、未打包、未改源码/探针。