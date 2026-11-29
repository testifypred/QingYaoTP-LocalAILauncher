# CONTRACT · v1.13.2 保存即审（增量审查 + 审查收件箱）

> 依赖 v1.13.1 的审查记忆（增量结果同样按记忆过滤）。状态：**已实现并已发布 v1.13.2**（2026-11-29，Release https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.13.2 ）；验收：probe-review-incremental 30/30、目标回归 177/177、全量 74 条 / 1,647 断言（有效 74/74）、发布包冒烟 7 项 244/244。

## 1. 目标

改几行就只审这几行：盯住 `workspace\code`，文件保存后计算「相对上次审查的变更段」，只把变更段（带上下文）发给模型，结果进「审查收件箱」；点击条目打开文件并铺出问题。

## 2. 非目标

- 不做跨重启的基线持久化（快照在内存，重启后第一轮只重建基线、不补审）；
- 不做子目录递归（只看 `code/` 顶层文件，与代码面板列表一致）；
- 不自动纠正（只出结论）；
- 不替代「模型审查」（全量审查仍走原流程）。

## 3. 变更段语义（`server/review-incremental.mjs`，纯函数）

- `hashText(text)`：sha256 前 16 hex（判断是否变化）；
- `computeHunks(oldText, newText, {context=3, maxLines=400})`：
  - 先裁公共前缀 / 后缀，剩余区域即变更区；`type` = add / delete / modify；
  - `from/to` 是**新文件**的 1 起始闭区间（纯删除时 `to = from - 1`）；`oldFrom/oldTo` 是旧文件区间；`added/removed` 计数；
  - 变更区超过 `maxLines` 时按 `maxLines` 切块；
  - **已知取舍**：区域内未改的中间行会一起进片段（不做完整 Myers diff）。
- `hunkExcerpt(codeLines, hunk, context)`：行号 + 代码片段，`changed` 标记变更行；
- `summarizeHunks(hunks)`：「N 处变更（+a / −r）」；
- `buildIncrementalPrompt({file,lang,intent,codeLines,hunks,context})`：带全文行号的片段（变更行 \`>>\` 标出）+ JSON 输出要求（行号必须是全文行号）；
- `clampIncrementalIssues(issues, lineCount)`：行号夹到全文范围。

## 4. watch 生命周期（app.mjs）

- 开关默认**关**（自动调模型，必须用户显式开）；开时先做一次基线（只记 hash/内容，不审历史文件）；
- 每 `REVIEW_WATCH_MS`（默认 4000，env `LOCALAI_REVIEW_WATCH_MS` 可调）跑一次 tick：列 `code/` 顶层文件 → 读内容 → 比 hash → 变了就计算变更段并入队；
- 入队上限 `REVIEW_WATCH_MAX_MS`… 实际 `LOCALAI_REVIEW_INBOX_MAX`（默认 50，超出丢最旧）；
- worker 串行跑 pending（**与审查共用 `codeJobLocked`**，锁忙就下个 tick 再试）；每项：小 context + `INCREMENTAL_SYSTEM` + 增量 prompt → `parseFindingsFromText` → `snapIssuesToCodeLines` → 审查记忆过滤 → 写回 item（status done/error、issues、seconds、model）；
- 文件被删：清快照即可（不为删除跑审查）。

## 5. API（均需 x-local-token）

| 方法 | 路径 | body | 返回 |
|---|---|---|---|
| GET | `/api/code/watch` | — | `{ok,enabled,intervalMs,lastTickAt,lastError,busy,watched,inbox[]}` |
| POST | `/api/code/watch` | `{enabled}` | 同 GET（开即做基线） |
| POST | `/api/code/watch/tick` | `{}` | 立刻跑一次 tick（未开启 → 409） |
| POST | `/api/code/watch/clear` | `{}` | 清空收件箱 |
| POST | `/api/code/review/incremental/plan` | `{path?,code,baseline,intent?}` | `{ok,hunks,summary,lineCount,promptChars,prompt}`（**不需要模型**） |

## 6. UI

- 代码面板顶部新增「保存即审」开关条（`#cwWatchChk` / `#cwWatchState` / `#cwInboxBtn`）+ 收件箱列表（`#cwInbox`，`.cwInboxItem`，按状态着色：pending/running ⏳、done ✓ N 个问题、error ⚠）；
- 面板打开后每 3s 轮询 `GET /api/code/watch`；
- 点收件箱条目：打开对应文件 → `cwApplyFindings`（摘要前缀「保存即审：」）→ 铺问题卡片与行高亮；
- 不写 `#cwReviewState` 之外的新状态（错误/排队会用状态行说明）。

## 7. 验收（探针 `probe-review-incremental`，约 26 条）

A 纯函数（hash/split/前缀后缀/新增/删除/修改/切块/摘要/片段标记/prompt 含全文行号/clamp）；
B plan API（403 无令牌、缺 code/baseline 400、正常返回 hunks+summary+promptChars）；
C watch API（403、开/关、未开时 tick 409、clear）；
D 检测（用 `/api/workspace/save` 造临时文件 → 开 watch → 改文件 → tick → inbox 出现该 path、hunks 非空、summary 匹配；收尾 clear+关+删文件）；
E UI（开关存在、切换后服务端 enabled 变化、注入一条 done item 后 `cwWatchRender` 渲染出 `.cwInboxItem` 且点它打开文件）。

## 8. 已知限制

- 快照只在内存：**重启后第一轮只重建基线**，不会补审停机期间的改动；
- 变更段是「前缀/后缀裁剪」级别，不精确到逐行（区域内中间未改行会一起进 prompt）；
- 只看 `code/` 顶层文件、单文件 ≤200KB；删除不审；
- 开着会周期性占用模型（默认关，用户负责）；
- 增量审查用当前模型、小 context（`CODE_REVIEW_CONTEXT_SIZES` 依次降档）。
