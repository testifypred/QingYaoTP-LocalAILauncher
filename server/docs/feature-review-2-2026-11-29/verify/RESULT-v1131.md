> 版本号说明（2026-11-29）：本次改动最初标为 1.14.0，按用户要求改为 **1.13.1**（1.13 线补丁号）。下面的证据是在改号前跑的，二进制版本字符串为 1.14.0，代码除版本号外完全相同；改号后已单独复验版本一致性（probe-version / probe-tui-tools）。

# v1.14.0 目标回归（task-34）

- 时间：2026-11-29 16:47–16:52（Asia/Shanghai）
- 执行：runtime-env-auditor（未改源码/探针/驱动、未 git 写、未打包）
- 证据目录：server\docs\feature-review-2-2026-11-29\verify\（逐条 .out.txt + 本文件）

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 先停旧 8099 owner（v1.13.0，pid 30112）→ 以 LOCALAI_REVIEW_MEMORY 重启源码实例：/api/version **1.14.0**、commit=374b4c6、commitAt=2026-11-29T16:41:14+08:00、dirty=**true**、node=v24.21.0、pid=35404、port=8099 |
| 记忆文件 | 启动前设 $env:LOCALAI_REVIEW_MEMORY="$env:TEMP\review-memory-fullrun.json"（仅该 Start-Process 进程生效）；GET /api/code/review/memory 实测 file=**C:\Users\lenovo\AppData\Local\Temp\review-memory-fullrun.json**、count=**0**（全新） |
| 模型 | qwen3-5-4B-Q4_K_M.gguf、context=16384、layers=33、gpu=vulkan（load 3.1s ready） |
| 版本 bump 核对 | app.mjs (=1.14.0，APP_VERSION 在第 51 行)、package.json、localai.mjs、localai-tui.mjs 均为 1.14.0 |
| run-full | 73 条（probe-review-memory 登记于第 170 行，a=@($base,$cdp)） |

## 二、5 条目标结果

| # | 探针 | 结果 | 断言 | 原始输出 |
|---|---|---|---|---|
| 1 | **probe-review-memory**（新） | **29/29 PASS** | 29 | probe-review-memory.out.txt |
| 2 | probe-code-panel-v2（真 4B） | **44/44 PASS** | 44 | probe-code-panel-v2-v1140.out.txt |
| 3 | probe-code-review-stream（PROBE_SKIP_SWITCH=1） | **45/45 PASS（跳过 3）** | 45 | probe-code-review-stream-v1140.out.txt |
| 4 | probe-code-review-export | **66/66 PASS** | 66 | probe-code-review-export-v1140.out.txt |
| 5 | probe-review-trail | **29/29 PASS** | 29 | probe-review-trail-v1140.out.txt |
| | **合计** | **213/213 全绿** | **213** | 29+44+45+66+29 |

无红项、无需隔离复跑。

## 三、重点观察（按 v1.14.0 改动面）

### 1) probe-review-memory 29/29
- A 纯函数 5 条：normalizeText/normalizeFile/fingerprint 稳定性与差异/lineSnippet 边界，全绿（fp 16 hex，e5bb6a353b4a3669 等）；
- B 存储 4 条：空记忆、save→load 往返、同指纹覆盖、clearMemory true/false；
- C 过滤 5 条：命中过滤 skipped 字段齐全、代码/标题变化不误抑制、line=0 保留、不改原数组；
- D API 6 条：无令牌 403、mark 缺参 400、mark→200 + GET 归一化小写/line/action、clear 未知 fp 404、clear all→count 0（beforeCount=0 走 destructive 分支）、**GET.file = env 临时路径**（D6 绿）；
- E UI 4 条：卡片带 .cwIssueMem「误报」×2、摘要下灰字「已按审查记忆忽略 2 条」、状态行「· 另按记忆忽略 2 条」、点「误报」后卡片 2→1 + toast「已记为误报」；收尾只清本探针 fp、面板关闭、JS 异常 0。

### 2) probe-code-panel-v2 44/44
- 问题卡片新增「误报」按钮**未影响既有卡片断言**（张数/data-line/severity/头/detail+fix/一键更改/点卡跳行/行高亮/写回/颜色/自复位全绿）；真模型审查 28.8s，一键纠正写回正常。

### 3) probe-code-review-stream 45/45（跳 3）
- findings 事件与顺序（meta→delta→progress→phase→findings→done）不变；本实例记忆为空 → memorySkipped 未触发，旧断言零影响；审查 26.3s / fix 6.8s。

### 4) probe-code-review-export 66/66
- D4「六个小节 + 说明」通过，markdown 导出未受 v1.14.0 影响。

### 5) probe-review-trail 29/29
- 轨迹面板/回放/依据/reset 全绿（与 v1.13.0 一致）。

## 四、收尾与说明

- 按 Lead 要求**已停 8099**（pid 35404 已 kill；launcher 12656 亦清）；8099/9333/8299 均空闲、无 headless Edge 残留；
- 删除本轮的临时记忆文件 %TEMP%\review-memory-fullrun.json（我创建的，属临时证据，不留给后续全量误用）；
- 未 git 写、未打包、未改源码/探针；仅写本证据目录与 %TEMP% 临时记忆；
- 备注：probe-review-memory 的 D 段依赖服务端启动时的 LOCALAI_REVIEW_MEMORY；全量 73 条请确保 run-full 的 8099 实例同样带该 env（否则 D6 会红）。