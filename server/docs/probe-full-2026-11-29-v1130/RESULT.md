# v1.13.0 全量 72 条回归（task-29）

- 时间：2026-11-29 16:03–16:29（Asia/Shanghai）；run-full 16:04:09 → 16:29:12（25m03s）
- 执行：runtime-env-auditor（未改源码/探针/驱动、未 git 写、未打包）
- 证据目录：server\docs\probe-full-2026-11-29-v1130\（summary.txt / logs / shots / full-run.out.txt / iso-*.out.txt）

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 先停旧 1.12.0 实例（pid 20068，Version 未 bump 前遗留）→ 重启源码实例（D:\LocalModels\server）：/api/version **1.13.0**、commit=9f96144、commitAt=2026-11-28T22:30:50+08:00、dirty=**true**、buildSource=git、node=v24.21.0、pid=15852、port=8099 |
| 模型 | qwen3-5-4B-Q4_K_M.gguf、context=16384、layers=33、gpu=vulkan（load 5.3s） |
| Edge | 158.0.4370.45 headless 无 URL + CDP PUT /json/new?http://127.0.0.1:8099/，内视口 1408x770 |
| run-full | 72 条（probe-review-trail 已登记 @168）；UTF-8 BOM 在位 |
| 版本 bump 核对 | app.mjs:47 / package.json:3 / localai.mjs:19 / localai-tui.mjs:1570 / probe-tui-tools 均为 1.13.0 |

## 二、总结果

| 项 | 值 |
|---|---|
| 探针数 | **72/72 全部执行** |
| PASS / FAIL | **71 PASS / 1 FAIL**（probe-title-ui） |
| 断言合计 | **1,588** = summary 明文 **1,566**（71 条，title-ui 因崩溃无 RESULT 行）+ probe-func 9 + probe-title-ui 13 = 1,559+29 **与预期完全吻合** |
| 新增探针 | probe-read-tracker **36/36 PASS**、probe-review-trail **29/29 PASS** |
| 环境红 | 本轮**无**：ui-web 39/39、web-tools 19/19、vision 四连全 PASS、ui-debug 33/33（v1.12.0 那轮亮色断言红未复现） |
| run-full exit | 0（注：驱动 exit 不反映探针 FAIL，以 summary 为准） |

## 三、逐条结果（72 条）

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
| probe-formula-find | PASS | 8 |
| probe-timestamps | PASS | 4 |
| probe-small-features | PASS | 6 |
| **probe-title-ui** | **FAIL(exit 1)** | —（13 未计入 summary） |
| probe-session-jump | PASS | 4 |
| probe-session-race | PASS | 3 |
| probe-ctx-panel | PASS | 25 |
| probe-code-run-ui | PASS | 9 |
| probe-ui-tools | PASS | 12 |
| probe-ui-web | PASS | 39 |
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

## 四、唯一红项：probe-title-ui（隔离复跑全绿 → 非回归）

- 整跑原始输出（logs\probe-title-ui.out.txt）：
  - 前 9 条 ok（状态栏 w=98 亮色、无 ⋯、重命名按钮隐藏、右键菜单 5 项、出现输入框）；
  - **FAIL「改名落到服务端」**：[{"t":"","r":false}]（服务端 title 空、renamed=false）；侧栏标题即时更新 ok（本地 UI 已改）；
  - 随后 **Uncaught**（probe-title-ui.mjs:79 `i.dispatchEvent`，i=null：第二次打开的重命名输入框没找到）→ exit 1，**未打印 RESULT**（其 13 条断言未进 summary）。
- 隔离复跑（run-probe-with-edge.ps1，fresh Edge，各 1 次 ×2）：**13/13 PASS ×2**，改名服务端返回 {"t":"手动改的标题","r":true}，Esc 取消也正常（iso-probe-title-ui.out.txt / iso2-probe-title-ui.out.txt）。
- 判定：**共享页 72 条连跑下的时序/状态级联 flake**（改名 Enter 提交未落库 → 二次改名输入框缺失 → 探针 NPE 崩溃），**不是 v1.13.0 产品回归**（隔离 13/13 稳定）；原始输出已保留，未改断言。

## 五、与 v1.12.0 对照 / 有效 N

| 项 | v1.12.0（t22，71 条） | v1.13.0（本轮，72 条） |
|---|---|---|
| 结果 | 69 PASS / 2 FAIL | 71 PASS / 1 FAIL |
| 断言 | 1,559 | **1,588** |
| 红项 | ui-web（百度反爬+存档竞态，环境红）· ui-debug（亮色主题断言过期） | probe-title-ui（状态 flake，隔离 13/13 绿） |
| 环境红 | 1（ui-web） | 0（本轮 ui-web/web-tools/vision 全绿） |
| 新增覆盖 | — | probe-review-trail 29/29（轨迹面板/回放/依据/reset），probe-read-tracker 36/36 |

- **实测**：71/72；**有效 N/72 = 72/72**（唯一红项隔离复跑 13/13 全绿，判 flake 非回归）。
- 断言口径：1,588 = 1,566（summary）+ 9（probe-func，其行无 RESULT）+ 13（probe-title-ui，崩溃前未打印 RESULT）。

## 六、收尾与证据

- 按 Lead 要求**已停 8099**（源码实例 pid 15852 已 kill；8099/9333 均空闲、无 headless Edge 残留），可直接打包。
- 证据：summary.txt、full-run.out.txt、logs\（72 条逐条输出 + .err）、shots\、server.out/err.log、iso-probe-title-ui.out.txt、iso2-probe-title-ui.out.txt。
- 未 git 写、未打包、未改源码/探针；仅写本证据目录。