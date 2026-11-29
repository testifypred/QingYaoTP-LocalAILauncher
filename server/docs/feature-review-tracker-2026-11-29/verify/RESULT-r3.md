# v1.11.3 复验 r3（task-20，正则 + hidden 修复后）

- 时间：2026-11-29 10:01–10:07（Asia/Shanghai）
- 执行：runtime-env-auditor（独立复验；未改源码/探针/驱动、未 git 写、未打包；只写本 verify 目录）
- 修复核对：`server/app.mjs:3897` = `/^-\s*读至第\s*(\d+)\s*行/`、`:3902` = `/^-\s*第\s*(\d+)\s*(?:[~～–—\-]\s*(\d+))?\s*行\s*[:：]?\s*(.*)$/`（反斜杠已还原）；`server/probe-review-scroll.mjs:55` 已补 `panel.hidden = false`。两者 `node --check` = 0。

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 源码 `node server\app.mjs`（D:\LocalModels\server），起前 8099/9333/8299 空闲 |
| /api/version | `version=1.11.2`、`commit=67d8be6`、`dirty=true`、`node=v24.21.0`、`pid=17444`、`port=8099`（v1.11.3 仍未 bump） |
| 模型 | qwen3-5-4B-Q4_K_M.gguf、ctx=16384、layers=33、gpu=vulkan（load 6.0s） |
| Edge | 158.0.4370.45 headless 无 URL + CDP `PUT /json/new`；内视口 1408×770 |

## 二、A. 真模型 SSE 进度复验（修复后）——**功能真正生效**

命令：`node verify\sse-real-review-r2.mjs http://127.0.0.1:8099 <verify> sse-real-review-r2`；原始 SSE：`sse-real-review-r2.txt`（26,450B）。

| 指标 | t19（修复前） | **r3（修复后）** |
|---|---|---|
| progress 事件总数 | 3 | **20** |
| **phase:"read" 条数** | **0** ❌ | **18** ✅（期望 ≥2） |
| line 覆盖（min–max） | 无 | **1 – 18**（distinct = 1,2,…,18 按序） |
| note 非空 / 非空条数 | 0 / 0 | **18 / 18**（全为「第 N 行：说明」型；本轮无「读至」型，模型逐行给问题） |
| findings 心跳 | 3 | 2 |
| delta 事件 | 907 | 605 |
| meta→findings 秒数 | 124.7s | **77.7s**（总 78.4s） |
| 事件时序 | — | meta=0，**firstRead=36**，phase=624，findings=627，done=628，lastProgress=626 → **read 进度确实在阶段 1 随 delta 输出逐个产生** |

- 采样（前 12 条 read）：line 1→12 连续、note 为该行问题说明（如 line 4：「循环条件 i <= items.length 导致越界访问…」）。
- 判定：**后端解析修复生效、真实审查已能驱动追踪框/浮条**（覆盖 1–18 行、随输出增长）；前端由 `cwTrackProgress` 消费同名事件（t17 已用确定性探针验过 UI）。
- 旁注：该证据脚本尾部残留一行 `ws.close()`（从 WebSocket 脚本复制），Node 在**统计与文件写完后**才抛 TypeError、exit=1；不影响数据（`sse-real-review-r2-stats.json` / `-deltas.txt` 均已落盘，本次已顺手删掉该行）。

## 三、B. fresh 页 probe-read-tracker（期望 25/25）

| 运行 | 结果 | 备注 |
|---|---|---|
| fresh run1（`r3-read-tracker-fresh.out.txt`） | **24/25（1 红）** | 仅 E「区间高度覆盖多行」boxH=20；track 里 line=3/endLine=5 正确，**codeCache=「function b(){return 2}」** → 编辑器被覆盖成 2 行 |
| fresh run2（`r3-read-tracker-fresh-extra1.out.txt`） | **25/25 PASS** | boxH=60、top1=228→293 |
| fresh run3（`r3-read-tracker-fresh-extra2.out.txt`） | **25/25 PASS** | boxH=60、top1=230→282 |

**run1 的 1 红根因（探针/环境竞态，非追踪功能缺陷）**：探针用 `#codeBtn` 打开面板后立即 `cwCM.setValue(CODE)`，而 `openCodePanel()` 是异步的（`cwLoadLangs`→`cwLoadList`→自动打开上次文件）；当「自动打开上次文件」晚于 setValue 时，编辑器会被旧文件内容覆盖（本次是 2 行的 `function a(){...}\nfunction b(){...}`），随后 line 3–5 被 clamp 成 2 行 → boxH=20。run2/run3 时序落在 setValue 之前完成，故 25/25。**建议（探针侧，我未改）**：打开面板后等 `cwLoadList`/首文件就绪再 setValue（或 setValue 前 `await sleep(300)`），即可消掉这个 flaky。

**顺带发现的副作用**：探针点 `#codeClose` 会触发 `closeCodePanel→cwSaveFile` 自动保存，把编辑器内容写回被自动打开的历史文件 `workspace\code\code-135301-1.txt`（现 186B、mtime 10:03:55；t17 时该文件 1138B）。这是「探针在真实 workspace 上跑」的既有副作用（非本次代码改动引入），我不会动 workspace；建议后续探针改用临时文件或清 `cwDirty` 后再关面板。

## 四、C. 同一 Edge 页按 run-full 顺序串跑（验证 hidden 修复）

| 顺序 | 探针 | 结果 | 证据 |
|---|---|---|---|
| 1 | probe-review-scroll | **10/10 PASS**（scrollTop 128 / scrollHeight 196 / clientHeight 68） | `r3-seq1-review-scroll.out.txt` |
| 2 | probe-code-window-ui | **10/10 PASS**（tab ∫≠、translate(60px,40px)、splitter 360→440） | `r3-seq2-window-ui.out.txt` |
| 3 | probe-read-tracker | **25/25 PASS**（top1=228→289、区间 boxH=60、收尾绿） | `r3-seq3-read-tracker.out.txt` |
| 4 | **probe-review-scroll 再跑** | **10/10 PASS** ✅（scrollTop 140 / 196 / 56；上滚不拽回、回底恢复） | `r3-seq4-review-scroll-again.out.txt` |

- 对比 t19：同一顺序第 4 步为 **9/10**（panel hidden 未清 → 0×0）。本次 **10/10** → `panel.hidden=false` 修复有效，review-scroll 已顺序无关。

## 五、与 t19 差异 / 判定

| 项 | t19 | r3 |
|---|---|---|
| 真模型 read progress | 0 条（后端正则丢转义，硬阻断） | **18 条**、覆盖 1–18、note 18 条、阶段 1 内按序产生 → **已生效** |
| fresh tracker | 25/25 ×2 | 24/25、25/25、25/25（1 次 flaky，根因=openCodePanel 异步覆盖，建议探针加等待） |
| 顺序串跑 | review-scroll 9/10（hidden 坑） | **10/10 → 10/10 → 25/25 → 10/10 全绿** |
| 结论 | 阻挡真实追踪 | **A/B/C 主判据全部达标：功能真正生效**；剩余 1 个 flaky（探针时序）与 1 个 workspace 副作用（探针自动保存），都不影响产品功能 |

## 六、文件与现场

- r3 证据：`sse-real-review-r2.txt`(26,450B) / `-stats.json` / `-deltas.txt` / `.out.txt`、`r3-read-tracker-fresh*.out.txt`（3 次）、`r3-seq1..4-*.out.txt`、`server4.out.log`（err 0 字节）。
- 收尾：源码实例已停，**8099 空闲、9333 空闲**，无 headless Edge 残留；未 git 写、未打包、未改源码/探针/驱动。
- 待 Lead 决策：①probe-read-tracker 是否加「等面板加载完再 setValue」消 flaky（1 行级）②workspace\code\code-135301-1.txt 被探针自动保存覆盖（历史遗留测试文件，可删）③v1.11.3 版本 bump。
