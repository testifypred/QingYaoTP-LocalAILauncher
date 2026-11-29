# v1.11.3 审查进度追踪验证（task-17）

- 时间：2026-11-29 09:46–09:55（Asia/Shanghai）
- 执行：runtime-env-auditor（只读验证；未改源码/探针/驱动，未 git 写、未打包；只写本 verify 目录）
- 证据：本目录（各探针 .out.txt / server 日志 / 截图）

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 源码 `node server\app.mjs`（工作目录 D:\LocalModels\server），起前 8099/9333/8299 均空闲 |
| /api/version | `version=1.11.2`、`commit=67d8be6`、`commitAt=2026-11-28T22:30:50+08:00`、`dirty=true`、`buildSource=git`、`node=v24.21.0`、`dir=D:\LocalModels\server`、`pid=15108`、`port=8099`（**v1.11.3 改动未 bump 版本，故仍报 1.11.2**） |
| /health | `{"status":"ok","model":null,"context":0,"gpu":"vulkan"}`（加载模型前） |
| 模型 | `qwen3-5-4B-Q4_K_M.gguf`，`context=16384`，`layers=33`，`gpu=vulkan`，load 7.5s |
| Edge | 158.0.4370.45，`--headless=new --no-sandbox --remote-debugging-port=9333 --window-size=1440,900`，无 URL 启动 + CDP `PUT /json/new?http://127.0.0.1:8099/`；内视口实测 **1408x770** |
| 驱动 | UI 类单跑用 `server\docs\feature-review-watchdog-2026-11-22\run-probe-with-edge.ps1`；`PROBE_SKIP_SWITCH=1` |
| run-full.ps1 | 首 3 字节 `EF BB BF`（UTF-8 BOM 在位）；新探针已在列表：`probe-read-tracker` @166（顺序：review-scroll 162 → window-ui 164 → **read-tracker 166**） |

## 二、逐项结果

| # | 项 | 命令/参数 | 结果 | 断言 | 退出码 |
|---|---|---|---|---|---|
| 1 | **probe-read-tracker**（按指定口径，fresh 页） | `node probe-read-tracker.mjs http://127.0.0.1:8099 http://127.0.0.1:9333` | **21 通过 / 4 失败**（总 25） | 见下 §三 | 1 |
| 2 | 同探针 + 先按用户流程点开 #codeModal（临时 wrapper，探针文件未改） | `run-tracker-panelopen.mjs` → 子进程跑原探针 | **24 通过 / 1 失败**（总 25） | 唯一失败＝收尾「面板已关」 | 1 |
| 3 | **probe-review-scroll**（cdp base） | 独立起 Edge 单跑 | **10/10 PASS** | 10 | 0 |
| 3b | 同上，在连续序列中（先跑 tracker） | 同一条后台命令串跑 | 9/10（1 项思路框滚位测量全 0） | — | 1（**顺序状态污染，非回归；见 §四**） |
| 4 | **probe-code-window-ui**（cdp base） | 单跑 | **10/10 PASS** | 10 | 0 |
| 5 | **probe-code-panel-v2**（base cdp shots，真模型 4B） | 单跑 | **44/44 PASS**（审查 36.2s、修复写回、颜色设置/复位、自复位全绿） | 44 | 0 |
| 6 | **probe-code-review-stream**（base，`PROBE_SKIP_SWITCH=1`） | 单跑 | **45/45 PASS（跳过 3）**（审查 40.2s、fix 9.0s） | 45 | 0 |
| 7 | **截图脚本**（verify\shot-tracker.mjs） | 开面板→setValue 10 行有 bug JS→依次喂 4 个 progress | **全成功**，4 张 1408x770 PNG，无 JS 异常 | — | 0 |

**断言合计（权威/独立口径）**：①tracker 21/25（4 红，探针缺陷）②review-scroll 10/10 ③window-ui 10/10 ④panel-v2 44/44 ⑤review-stream 45/45 → **130 通过 / 4 失败**。
**敏感回归（4 条，不含新探针）**：**109/109 全绿**（10+10+44+45）。
**tracker 预开面板口径**：24 通过 / 1 失败（仅探针自身收尾断言）。

## 三、probe-read-tracker 的 4 条 FAIL 与根因（未改断言）

原始输出：`probe-read-tracker.out.txt` / `iso-probe-read-tracker.out.txt`

| FAIL | 输出 | 原因 |
|---|---|---|
| 代码面板已打开 | 空 | 探针只调 `cwApplyReviewOpen(true)`（只开审查栏），**从未打开 #codeModal**（应先 `document.getElementById('codeModal').hidden=false` 或点 `#codeBtn` 并等待） |
| B 追踪框已显示且有高度 | boxH=0 top=0 | 面板 display:none → `#cwTrackBox` 的 `charCoords` 为 0 → `cwTrackBoxPaint()` 判「不可见」移除 `.on` |
| C 追踪框随进度下移 | top1=0 top2=0 | 同上 |
| E 区间高度覆盖多行 | boxH=0 | 同上 |

- **实现本身验证为绿**：用临时 wrapper 先按用户流程点开 #codeModal 再跑**原探针（零改动）** → 24/25，几何断言全过：`boxH=20 top=228`（第 3 行）→ `top=308`（第 7 行，单调下移）→ `boxH=60`（区间 3–5）。
- 唯一剩余失败＝探针收尾「面板已关」：探针开头没开 #codeModal，收尾也没关（只 `cwApplyReviewOpen(false)`），所以「预开→收尾必红、不开→开头+几何必红」，**按现状无法全绿**。
- 建议（探针侧，各 1 行，我未改）：开头加 `document.getElementById('codeModal').hidden = false`（或 click #codeBtn + 等 500ms）；收尾加 `document.getElementById('codeModal').hidden = true`。改后预计 **25/25**。
- 对全量的影响：run-full 现有顺序 review-scroll(162)→window-ui(164)→**read-tracker(166)**，前面无人打开 #codeModal（window-ui 收尾还会把它关掉）→ 全量跑到这里会 **21/25 红**，需先修探针再跑全量。

## 四、probe-review-scroll 顺序污染说明

- 串跑（tracker→review-scroll）时 9/10：`#cwReviewBody` scrollHeight/clientHeight 全 0，导致「思路框内部滚到中间」一项测量为 0 而红。
- 独立起 Edge 单跑 **10/10 PASS**（`iso-probe-review-scroll.out.txt`，含 scrollTop/scrollHeight 正常值 128/196/68）。
- 判定：**顺序状态污染**（tracker 跑完把面板/编辑器留在特定状态），不是 v1.11.3 回归；全量里 review-scroll 在 tracker 之前，不受影响。本次以独立单跑为准。

## 五、截图（视觉验收）

| 步骤 | 喂入 | 截图 | 观测（真值） |
|---|---|---|---|
| 1 | `{phase:'read', line:3}` | `track-1.png` | 浮条「AI 正在读：第 3 行」/「第 1 段」/ 该行原文；问题「暂无问题（正在通读）」；追踪框 on，top=228、高 20 |
| 2 | `{phase:'read', line:7, note:'循环条件 i <= list.length 会越界访问 list[i]'}` | `track-2.png` | 标题第 7 行 / 第 2 段；发现的问题=越界说明；框下移 top=308 |
| 3 | `{phase:'read', line:3, endLine:5}` | `track-3.png` | 标题「第 3–5 行」/ 第 3 段；框覆盖 3 行，高 60 |
| 4 | `{phase:'findings'}` | `track-4.png` | 「AI 正在整理审查结论…」；追踪框隐藏（设计如此）；问题行「已读完，正在归纳问题清单」；浮条仍在 |

- 截图均为 **1408x770**（Edge 窗口 1440x900 的内视口），文件 140–142 KB；`shot-tracker.out.txt` 记录了每步的 bar/box 真值。
- `#cwReadBar` 位于 `.cwReview` 内、`#cwReviewBody` 之后的 footer 位（app.html:2086-2091），实测未被裁切、不遮挡状态行（状态行在 body 滚动区内）；`#cwTrackBox` 叠加在编辑器行上（`.cwCenter{position:relative}`，CSS 1499/1511-1512），聚焦/滚动跟随正常。

## 六、污染检查与判据

- tracker 探针 H 段：`#cwReviewState` 前后均空、`.cwLineErr/Warn/Info` 计数 0→0、`#cwReviewBody.scrollTop` 0→0 → **未污染既有 DOM**。
- 全程 `Runtime.exceptionThrown` = 0（tracker/window-ui/panel-v2/review-stream 均无 JS 异常）。
- 判据：实现功能与视觉均通过（rapper 预开 + 截图 + 敏感回归全绿）；**唯一红点在新探针自身的前置/收尾**，非产品代码。

## 七、现场与遗留

- 服务收尾已停止（见进程记录），**8099 恢复空闲**；Edge 与临时 user-data-dir 已清理。
- 本目录文件：`probe-*.out.txt`（5 条原始输出）、`iso-probe-review-scroll.out.txt`、`iso-probe-read-tracker.out.txt`、`iso-probe-read-tracker-panelopen.out.txt`、`shot-tracker.out.txt`、`track-1..4.png`、临时脚本 `shot-tracker.mjs` / `run-tracker-panelopen.mjs`、`server.out.log` / `server.err.log`（0 字节）。
- 提醒：源码仍报 **1.11.2**（v1.11.3 未 bump）；`run-full.ps1` 现有顺序下新探针会红，需先修探针（见 §三）再跑全量。
