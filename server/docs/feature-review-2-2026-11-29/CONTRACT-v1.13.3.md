# CONTRACT · v1.13.3 多文件 / 整工作区审查驱动追踪框

> 依赖 v1.11.3 起的 progress 事件与追踪框；本增量把同一套进度解析接进多文件审查。状态：**已实现并已发布 v1.13.3**（2026-11-29，Release https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.13.3 ）；验收：probe-review-multi-tracker 19/19（含 B7b dirty 修复）、目标回归 214/214（含真 4B 多文件 86/86）、全量 75 条 / 1,666 断言（有效 75/75）、发布包冒烟 244/244。

## 1. 目标

「审查选中 / 审查工作区」跑多文件时：
- 当前正在审的文件卡显示「已读 x/y 行」；
- 编辑器里（无未保存改动时）自动载入当前文件，追踪框/底栏浮条跟着该文件的阅读进度走；
- 结束时收起追踪 UI，不残留上一个文件的坐标。

## 2. 非目标

- 不在多文件流程里写「审查轨迹 / 已读热图 / 已发现计数」（这些属于单文件审查结果，见 v1.13.0）；
- 编辑器有未保存改动时不切换文件（避免打断编辑），此时只更新文件卡进度；
- 不改多文件 findings 契约。

## 3. 实现

1. **模块** `server/review-progress.mjs`：`parseProgressRow(row, lineCount)`（读至第 N 行 / 第 N 行[:：]说明，1 起、夹取）+ `createProgressParser({lineCount, path, emit})`（按行缓冲、坐标去重、`feed`/`finish`）。
2. **后端单文件** handler 改用它（行为等价，减少重复）。
3. **后端多文件** handler 每个文件创建 parser（带 `path`），阶段1 每个 chunk `feed`，prompt 结束 `finish`；事件形状：`{type:'progress', phase:'read', path, index, total, line, endLine, note, lineCount}`。
4. **前端多文件** handler 新增 `progress` 分支 → `cwMultiApplyProgress(ev)`：
   - 更新该文件卡 meta 为「行 N · 已读 x/y 行」（`metaEl.dataset.base` 保留原串）；
   - 若编辑器无未保存改动且 `cwCurrent === path` → 直接驱动 `cwTrack`（line/endLine/note/seg/segTotal + paint + 跟随滚动），**不写 trail/热图/计数**；
   - `file-start` 时若编辑器干净且目标文件不同 → 自动 `cwOpenFile(path)`；
   - 多文件流程 finally 里 `cwTrackReset()`。

## 4. 验收（探针 `probe-review-multi-tracker`，约 18 条）

A 模块（8）：读至行 / 问题行 / 区间 / 非 - 行忽略 / 越界夹取 / 分片行缓冲（一行拆两次喂）/ 去重（同坐标只发一次）/ finish 冲尾。
B 前端 DOM（8）：构造 plan → 卡片出现 → 模拟 `file-start` + 若干 `progress`：卡片 meta 含「已读 x/y 行」；编辑器干净时 `cwTrack.line` 跟上、`#cwReadBar` 出现；`cwDirty=true` 时不动 `cwTrack`；结束调 `cwTrackReset()` 后浮条隐藏、`#cwTrail` 仍空（不写轨迹）。
C 收尾（2）：清理合成卡片/状态，无未捕获异常。

## 5. 已知限制

- 编辑器有未保存改动时不自动切文件 → 多文件审查期间追踪框不动（文件卡进度仍更新）；
- 自动切文件会覆盖编辑器当前内容（未保存时才会切，且审查前已有「有未保存改动先保存」的既有提示逻辑）；
- 多文件不保留轨迹/热图（仍只有单文件有）。