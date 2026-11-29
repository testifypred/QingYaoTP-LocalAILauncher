# CONTRACT · v1.13.1 审查记忆 / 误报抑制

> 依赖 v1.13.0 的轨迹/证据链；本增量新增本地记忆库与过滤。**编号说明**：原标 v1.14.0，按用户要求改为 **v1.13.1**（1.13 线补丁号）。
> 状态：**已实现并已发布 v1.13.1**（2026-11-29，Release https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.13.1 ）。验收：probe-review-memory 29/29、目标回归 213/213、全量 73 条 / 1,617 断言（有效 73/73）、改号后 probe-version 14/14 + probe-tui-tools 52/52。

## 1. 目标

同一处问题被标过「误报」后，后续审查不再重复报；标记按「文件 + 归一化标题 + 归一化代码片段」生成指纹，代码/标题/文件变了就自然失效，避免误抑制。

## 2. 非目标

- 不做跨机器同步 / 云端记忆；
- 不做自动学习（不猜哪条是误报，只按用户显式标记）；
- 不改 findings 契约既有字段（只加可选 `memorySkipped`）。

## 3. 数据与存储

- 文件：`<程序目录>\data\review-memory.json`，可用 env `LOCALAI_REVIEW_MEMORY` 覆盖（探针/测试用临时路径）；
- 结构：`{version:1, entries:{<fp>:{file,title,line,action,at}}}`，action ∈ `ignore`（误报）|`fixed`（已修）；
- 指纹：`sha256(fileBasename 小写 + \u0000 + 归一化标题 + \u0000 + 归一化代码片段).hex.slice(0,16)`；
- 归一化：逐行 trim、内部空白折叠、去空行、标题 ≤160 / 片段 ≤240 字符。

## 4. API（均需 x-local-token）

| 方法 | 路径 | body | 返回 |
|---|---|---|---|
| GET | `/api/code/review/memory` | — | `{ok,version,file,count,entries[]}` |
| POST | `/api/code/review/memory/mark` | `{file,title,snippet,line,action}` | `{ok,fp,entry,count}`；缺 file 或缺 title+snippet → 400 |
| POST | `/api/code/review/memory/clear` | `{fp}` 或 `{all:true}` | `{ok,cleared,count}`；未知 fp → 404 |

审查接口自动应用：`/api/code/review/stream` 与多文件的 `file-findings` 在 findings 后按指纹过滤，命中项从 issues 移除，事件里带 `memorySkipped`（条数）。

## 5. UI

- 问题卡片新增「误报」按钮（`.cwIssueMem`）→ 写入记忆 + 移除卡片 + toast「已记为误报：下次同类问题不再提示」；
- 摘要下灰字「已按审查记忆忽略 N 条（标过误报 / 已修的问题）」；状态行追加「· 另按记忆忽略 N 条」；
- 重置审查时清空该计数（记忆本身保留）。

## 6. 验收（探针 `probe-review-memory`，~22 条）

A 纯函数 5、B 存储 4、C applyReviewMemory 语义 5、D API 6、E UI 4（+前置/收尾）。
另需：全量 **73 条**；目标回归（panel-v2 44、review-stream 45、export 66、trail 29）全绿。

## 7. 已知限制

- 只按「同文件 + 同标题 + 同代码」抑制；模型换了措辞（标题不同）仍会再报；
- 记忆是本机文件，删 `data/review-memory.json` 或调 clear(all) 即清空；
- 多文件审查逐文件应用同一记忆；
- 云端复审 / 他人复审暂不应用（后续增量）。
