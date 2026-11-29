# v1.11.3 审查进度追踪（AI 正在读）契约

- 日期：2026-11-29（Asia/Shanghai）
- 状态：功能已实现并验证；**v1.12.0 版本已 bump（5 文件 7 处，TUI VER 仍 2.0.0），未打包、未提交**（按用户要求）。
- v1.12.0（2026-11-29）三项「同船」增强见 3.5（已读热图 / 浮条指标 / 暂停跟随+点击跳行）。
- 实现：后端 server/app.mjs（SSE progress 事件 + 提示词进度标记 + 阶段2 心跳）；前端 server/app.html（#cwReadBar 底栏浮条 + #cwTrackBox 编辑器追踪框）。
- 新探针：server/probe-read-tracker.mjs（**36 条**，确定性、不需要模型；27 条 v1.11.3 + 9 条 v1.12.0 增强）；已登记进 server/docs/run-full.ps1（71 条）。客户端分段偏移修复见 3.3 与第八节。
- 证据：server/docs/feature-review-tracker-2026-11-29/verify/（RESULT.md / RESULT-r2.md / RESULT-r3.md、sse-real-review-r2*、r3/r5 探针输出、track-1..4.png）。

## 一、目标

审查时让用户看得见「AI 正在读哪里」：读得越深，编辑器里的框越往下走；底栏浮条同步显示 **当前行/区间 + 该行代码 + 该处问题**。数据只从后端 SSE 的 progress 事件来，不改 findings 结果、不改既有状态行。

## 二、非目标

1. **多文件 / 整工作区审查暂不驱动追踪**（/api/code/review/multi 未加 progress）——已知限制。
2. 不改 #cwReviewState / #cwReviewBody / .cwLineErr|Warn|Info（4 个既有探针盯着；新 UI 全部用新 id）。
3. 不改 findings JSON 字段、不改行号校正（snapIssuesToCodeLines）、不改代码高亮与结果标签。
4. 追踪状态不持久化（不写 localStorage / 结果快照 / 导出），刷新即丢。
5. 不追求「模型每读一行都报」的确定性：模型不吐坐标时静默降级（见第五节）。

## 三、事件契约（SSE progress）

### 3.1 字段

| 字段 | 类型 | 说明 |
|---|---|---|
| type | string | 固定 "progress" |
| phase | "read" 或 "findings" | 阶段1 阅读进度 / 阶段2 整理结论心跳 |
| line | number | 1..lineCount；phase 为 findings 时为 0 |
| endLine | number | >= line；phase 为 findings 时为 0；区间行时 > line |
| note | string | 该坐标的问题说明（<=160 字符）；「读至」型为空串 |
| lineCount | number | 本次审查代码行数（code.split("\n").length，app.mjs:3832） |

示例（JSON）：

~~~json
{"type":"progress","phase":"read","line":4,"endLine":4,"note":"循环条件 i <= items.length 导致越界访问","lineCount":23}
{"type":"progress","phase":"read","line":20,"endLine":24,"note":"","lineCount":23}
{"type":"progress","phase":"findings","line":0,"endLine":0,"note":"","lineCount":23}
~~~

### 3.2 产生规则（app.mjs:3882-3948）

- **阶段1（read）**：在 onResponseChunk（3924-3932）把模型输出按 **行** 缓冲（trackBuf），逐行解析（3884-3917）：
  - 只处理以 - 开头的行（3896）：「- 读至第 N 行」→ line=endLine=N, note 空（3897-3900）；
  - 「- 第 N 行：说明」/「- 第 N–M 行：说明」→ line=N, endLine=M, note=说明（3902-3906），分隔符接受 ~ ～ – — -，冒号可省；
  - 行号 clamp 到 1..lineCount（3899/3904-3905）；note 截 160 字符（3891）；
  - **去重**：只发新坐标（line:endLine 相同则不再发，3886-3893）——同一行 note 变化不会再发；
  - 事件在对应 delta **之后**产生（同一 chunk 回调内），不改变 delta 流内容。
- **阶段2（findings 心跳）**：进入 JSON 整理阶段先立即发 1 条（3948），此后每 **20s** 一条（3945-3947），直到 JSON 阶段结束（finally 清 timer，3978）；line=endLine=0, note 空。目的：让前端知道「还在整理」，顺带修掉「阶段2 静默 512s → 前端 120s 空闲闸误判」（2026-11-22 实测）。
- **不产生 progress 的路由**：/api/code/fix、/api/code/review/multi、质询 / 他人复审 / 云端复审（均未改）。

### 3.3 客户端分段偏移（第二轮已修复）

后端仍是「一次请求一段代码」，分段审查时 progress 里的 line/endLine 是**段内相对行号**；全文行号由前端换算：

- offset 来源：分段循环把本段起点 from 写入 cwTrack.offset（app.html:6801-6804），multi 时同时设 seg=ci+1、segTotal=chunks.length；
- 传递：cwTrackProgress 里 line = raw + offset、endLine = (endLine || raw) + offset（app.html:5930-5936）；单文件 offset=0；
- 归零：分段成功走完后 offset=0（app.html:6841）；cwTrackReset 也把 offset 置 0（app.html:5808），异常中断由下次开始审查的 reset 兜底。

### 3.4 事件顺序

meta（3861）→ delta* 与 progress(read)* 交错（real 4B 实测首个 read 在第 36 个事件）→ phase:"findings"（3942）→ progress(findings)* → findings（3984）→ done（3985）。done 仍是最后一个事件；新增事件**只能出现在 done 之前**（probe 断言 done 最后）。

### 3.5 三项「同船」增强（v1.12.0，2026-11-29）

#### 3.5.1 已读热图 .cwReadDone + 悬停结论 #cwTrackTip

- 数据收集：cwTrack.reviewed（Map 行→结论，按 progress 的 line..endLine 扩张，最多约 520 行）与 cwTrack.issueLines（Set，有 note 的行，用于计数），在 cwTrackProgress 里维护（app.html:5940-5946）。
- 上色时机：只在 **findings 心跳**到达时 cwTrackApplyHeat()（app.html:5920-5925 → 5757-5770）：取 reviewed 的行号升序前 500 行，用 CodeMirror addLineClass(line-1, 'background', 'cwReadDone') 加淡色底；读阶段只记录、不上色（避免每个 delta 重画）。
- 独立 class：.cwReadDone（CSS 1520，accent-soft→transparent 92% 线性渐变），**不复用** .cwLineErr/Warn/Info；句柄存 cwTrack.heat，cwTrackClearHeat（5772-5779）用 removeLineClass 清；reset（5800-5815）同时清 reviewed/issueLines 与热图。
- 悬停提示：有 reviewed 后，CodeMirror mousemove（5715-5721）用 coordsChar 取行号，命中 reviewed 就 cwTrackTipShow（5728-5749）显示该行结论（≤240 字符），未命中/离开编辑器 hide（5723、5751-5754）；cwTrackHide 与 reset 也会收起。
- #cwTrackTip 动态创建（5732-5737）并 append 到 .cwCenter；CSS position:absolute、z-index 4、max-width 340、pointer-events:none、display 默认 none（CSS 1521）。**不要改 fixed**：.modal 的 backdrop-filter 会创建包含块，fixed 会相对弹层定位而错位。
- 生命周期：读阶段记录 → findings 阶段上色保留 → 下一次 reset/新审查清空；上限 500 行防 DOM 爆。

#### 3.5.2 浮条指标 #cwReadEst / #cwReadCount

- DOM：两者在浮条顶行（app.html:2097）；CSS #cwReadEst（dim、mono 10.5、margin-left 8px）与 #cwReadCount（warn、mono 10.5）（CSS 1515-1516）。
- 计时起点：第一次 read progress 时 t0=Date.now()（app.html:5927）。
- 估算（仅 phase=read 且有 line/t0/cwCM 时显示，app.html:5873-5884）：total=cwCM.lineCount()；elapsed=max(0.5,(now-t0)/1000)；read=max(1,line)；remain=max(0,round(elapsed × max(0,total-read) / read))；文案固定 `已读 {read}/{total} 行 · 约剩 {remain}s`。**线性假设、必须带「约」**；findings 或隐藏时清空，不显示伪精确值。
- 计数（app.html:5885-5887）：issueLines.size>0 时显示 `· 已发现 N 个可疑点`（N = 有结论的 distinct 行数），否则空串。
- 口径：两者都只是展示层外推/统计，不写 #cwReviewState、不参与 findings 结果。

#### 3.5.3 暂停跟随 + 点击跳行

- 状态：cwTrack.follow（默认 true，是否自动跟随）、cwTrack.autoScroll（程序滚动标记）；一次性绑定 cwTrackBindOnce（5701-5725）挂 CodeMirror scroll/mousemove。
- 滚动判定（5705-5713）：autoScroll 为真 → 消费并清零（程序滚动不算用户滚动）；否则若浮条可见、phase=read、follow=true → 判定用户手动滚动 → follow=false + cwTrackPaint()。
- 程序滚动（cwTrackScrollFollow 5846-5858、cwTrackGoToCurrent 5782-5791）在 scrollTo/setCursor 之前置 autoScroll=true，避免被当成用户滚动。
- 暂停视觉：标题追加「（已暂停跟随 · 点此恢复）」（5897）；浮条 .paused（虚线边框 + opacity .9，CSS 1518/5866）；.clickable 光标（1517/5865）与 title 提示（5867）。
- 恢复并跳行：点击浮条任意位置 → cwTrackGoToCurrent：follow=true、autoScroll=true、setCursor(line-1,0)、scrollIntoView、repaint（5782-5791；点击绑定 5868-5871）。
- reset（5812）恢复 follow=true；hide 不动状态（下次 reset 兜底）。

## 四、交互与视觉规格

### 4.1 底栏浮条 #cwReadBar（app.html:2096-2100，CSS 1500-1510）

- 位置：审查栏内、#cwReviewBody 之后的 footer 位（.cwCenter 内，随审查栏高度占位）；隐藏时 [hidden]{display:none}，不占位。
- 三行结构：
  1. 顶行：脉冲圆点 + #cwReadTitle + 右侧 #cwReadSeg + #cwReadEst + #cwReadCount（后两者 v1.12.0，见 3.5.2）；
  2. #cwReadCode：当前行（或区间首行）代码，单行省略，<=200 字符；区间追加 空格…空格 + 区间末行（<=120 字符）；空行显示「（空行）」，编辑器未开显示「（编辑器未打开）」；
  3. #cwReadIssue：固定标签「发现的问题：」+ #cwReadIssueText（2 行截断）；无 note 时显示「暂无问题（正在通读）」。
- 文案：
  - 标题「AI 正在读：第 N 行」；区间「AI 正在读：第 N–M 行」（en dash，与标题一致）；
  - 段号「第 N 段」（segTotal 有值时为「第 N/M 段」；当前后端不发 chunk，正常只见分母缺省形态）；
  - 阶段2：标题「AI 正在整理审查结论…」、代码沿用最后一行缓存（无缓存显示「（思路已读完，正在归纳成问题清单）」）、问题行「已读完，正在归纳问题清单」。
- 样式：border 1px solid var(--accent)、border-radius 8px、background var(--accent-soft)、box-shadow 0 6px 18px rgba(0,0,0,.22)、font 11.5px/1.6 var(--sans)；入场动画 cwReadIn .22s ease-out；圆点 cwReadPulse 1.1s。
- 显示条件：line>0 或 phase 为 findings；否则隐藏（cwTrackPaint 5742）。

### 4.2 编辑器追踪框 #cwTrackBox（CSS 1511-1512；JS 5687-5844）

- 独立 overlay：position:absolute 挂在 .cwCenter（1499 position:relative）下；pointer-events:none；z-index:3；不写 CodeMirror 的行 class。
- 几何：left/width = CodeMirror wrapper；top = charCoords({line: line-1, ch:0})；height = max(16, endBottom - startTop)；区间（如 20–24 行）覆盖多行；top/height 过渡 .16s ease-out，opacity .15s（.on 时 0.9）。
- 只画在编辑器可视区内：目标行完全在 wrapper 可视范围外时只隐藏框，浮条照常（5833-5837）；用户滚动/改代码会重画（5705-5714），跟随阈值：距顶 <24px 或距底 <48px 才滚动（5846-5858），不强制拽回。
- 样式：border 1.5px solid var(--accent)、border-radius 4px、background var(--accent-soft)、box-shadow 0 0 0 1px var(--accent)。
- 隐藏：阶段2（phase 为 findings）即隐藏框；流程结束（成功/失败/停止）在 finally 隐藏框与浮条。

### 4.3 挂点（前端）

| 位置 | 行为 |
|---|---|
| app.html:6894 cwRunReviewStream 的 progress 分支 | → cwTrackProgress(ev) |
| app.html:5917-5949 cwTrackProgress | findings → 切阶段+上热图；read → 更新 line/endLine/note、段号、reviewed/issueLines、滚动跟随、重绘 |
| app.html:6156 cwResetReviewView | → cwTrackReset()（开始新审查时清空） |
| app.html:6876 review finally / 7622 fix finally | → cwTrackHide() |
| app.html:5793-5798 / 5800-5815 | cwTrackHide / cwTrackReset 实现（reset 含 offset=0、清 reviewed/issueLines/热图、follow=true） |
| app.html:6801-6804 分段循环 | cwTrack.offset = from；multi 时 seg=ci+1 / segTotal=chunks.length |
| app.html:6841 / 5808 | 分段成功结束 offset=0；cwTrackReset 也归零 |
| app.html:5930-5936 cwTrackProgress | line=raw+offset、endLine=(endLine||raw)+offset |
| app.html:5701-5725 cwTrackBindOnce | scroll（follow 暂停/框重画）、mousemove（热图悬停）、mouseleave（收 tip） |
| app.html:5757-5779 | cwTrackApplyHeat / cwTrackClearHeat（.cwReadDone，独立于 .cwLine*） |
| app.html:5728-5754 | cwTrackTipShow / cwTrackTipHide（#cwTrackTip 动态创建于 .cwCenter） |
| app.html:5782-5791 | cwTrackGoToCurrent（点击浮条：跳当前行 + follow=true + autoScroll=true） |
| app.html:5866-5887、5897 | paint：.paused / 指标文案 / 暂停标题后缀 |

## 五、失败与降级

| 情况 | 行为 |
|---|---|
| 模型不吐「读至」也不吐「- 第 N 行：」 | 阶段1 无 progress → 浮条/框都不出现，审查照常；阶段2 心跳到达时浮条显示「正在整理审查结论…」、框隐藏（t19 实测：0 条 read，功能静默） |
| 只吐问题行（最常见） | 每个问题行一条 read；坐标可能跳跃/非连续；框随问题行跳（r3 实测 18 条覆盖 1–18，天然连续） |
| 模型吐「读至第 N 行」 | 一条 read（note 空），浮条显示「暂无问题（正在通读）」 |
| 行号越界/负数 | 后端 clamp 到 1..lineCount；前端再 clamp |
| 同一坐标重复 | 后端按 line:endLine 去重，不再发（note 变化也不重发） |
| 模型行不以 - 开头 / 标记格式不符 | 该行忽略，不影响其他行解析 |
| 编辑器未打开/面板关闭 | 无 .cwCenter → 框画不出（静默）；浮条代码显示「（编辑器未打开）」；面板关闭即流程结束，finally 隐藏 |
| 目标行不在可视区 | 框隐藏，浮条保留 |
| 用户停止/关闭面板 | 客户端断开 → 后端 abort；前端 finally 隐藏 |
| 客户端分段审查（>150 行或 >8KB，app.html:6785-6847） | **第二轮已修复**：分段循环设 cwTrack.offset=from（:6802），cwTrackProgress 换算全文行号（:5930-5936），成功走完归零（:6841）、reset 也归零（:5808）；E2 两条断言钉住 |
| 多文件审查 | 不产生 progress，追踪 UI 不出现（已知限制） |

## 六、验收断言清单（probe-read-tracker，36 条 = 2 前置 + 34 主断言）

- **前置 2**：代码面板已打开（:77）；编辑器已载入 10 行测试代码、面板异步加载已就绪（:87）。
- **A 初始隐藏（1）**：浮条隐藏、无追踪框（:93）。
- **B 第一条 read（6）**：浮条出现（:99）；标题「AI 正在读：第 3 行」（:100）；段号第 1 段（:101）；代码=第 3 行原文（:102）；无说明显示「暂无问题」（:103）；框显示且有高度（:104）。
- **C 前进到第 7 行（3）**：标题更新（:120）；段号第 2 段（:121）；框下移或编辑器滚动（:122，轮询等 transition 落定）。
- **D 说明文案（1）**：note 写入「发现的问题」（:128）。
- **D2 浮条指标（2，v1.12.0 新增）**：计数文案「已发现 1 个可疑点」（:131）；估算文案格式「已读 n/总 行 · 约剩 ns」（:132）。
- **E 区间（2）**：标题「第 3–5 行」（:140）；框高 >=50px（:141，等 transition）。
- **E2 分段偏移（2，第二轮新增）**：设 cwTrack.offset=10 喂段内 line 3 → 标题「第 13 行」（:147）；offset 复位 0 再喂 line 3 → 回到「第 3 行」（:151）。
- **E3 暂停跟随 + 点击跳行（4，v1.12.0 新增）**：暂停时标题含「已暂停跟随」（:157）；浮条 .paused 态（:158）；点浮条后 follow=true（:161）；光标跳到正在读的行（:162，cursorLine=2 即第 3 行）。探针用直接置 follow=false 模拟暂停，真实滚动路径靠 autoScroll 标记（见 3.5.3）。
- **F findings 心跳（2）**：标题「正在整理审查结论」（:168）；框隐藏（:169）。
- **F2 已读热图（2，v1.12.0 新增）**：findings 后 .cwReadDone 行数 ≥3（:172）；#cwTrackTip 默认 display=none（:173）。
- **G 收干净（4）**：cwTrackHide 收浮条（:178）；再喂进度浮条复现（:181）；cwResetReviewView 清浮条+框（:185）；reset 后 .cwReadDone 清零（:187）。
- **H 不污染既有 DOM（3）**：#cwReviewState 未改写（:191）；.cwLineErr/Warn/Info 计数不变（:192）；#cwReviewBody.scrollTop 不变（:193）。
- **I 无未捕获 JS 异常（1）**（:196）。
- **收尾（1）**：面板已关、追踪 UI 已清（:202）；收尾先 cwDirty=false 再关面板，避免 closeCodePanel 自动保存测试代码。

## 七、探针清单与运行方式

| 探针 | 条数 | 命令 | 说明 |
|---|---|---|---|
| probe-read-tracker | **36** | node probe-read-tracker.mjs http://127.0.0.1:8099 http://127.0.0.1:9333 [shotDir] | 确定性 CDP UI，不需要模型；页面须已在 9333 打开 8099；在前端全局作用域直接调 cwTrackProgress |
| probe-review-scroll | 10 | node probe-review-scroll.mjs http://127.0.0.1:9333 http://127.0.0.1:8099 | 本轮补 panel.hidden=false（:55），顺序无关 |
| probe-code-window-ui | 10 | node probe-code-window-ui.mjs http://127.0.0.1:9333 http://127.0.0.1:8099 | 敏感回归 |
| probe-code-panel-v2 | 44 | node probe-code-panel-v2.mjs http://127.0.0.1:8099 http://127.0.0.1:9333 <shots> | 敏感回归（真模型） |
| probe-code-review-stream | 45（跳 3） | PROBE_SKIP_SWITCH=1 node probe-code-review-stream.mjs http://127.0.0.1:8099 | 敏感回归（真模型） |

- 全量位置：server/docs/run-full.ps1:166 probe-read-tracker（a=@($base,$cdp)，t=120），当前 **71 条**；该 .ps1 必须保持 **UTF-8 BOM**（当前前三字节 EF BB BF 在位）。
- 驱动顺序：review-scroll(162) → code-window-ui(164) → read-tracker(166)；probe 收尾会关代码面板，顺序串跑已验证 10/10 → 10/10 → 25/25（偏移修复前；修复后 27/27，见第九节）→ 10/10。

## 八、已知限制与已修复项

1. **多文件审查不驱动追踪**（未加 progress；multi 路由零改动）。
2. **（第二轮已修复）客户端分段审查的行号偏移**：>150 行 / >8KB 时每段是切片、行号段内 1 起；现由 cwTrack.offset（来源 from、传递 raw+offset、结束/重置归零）换算成全文行号，见 3.3 与 4.3。E2 两条断言覆盖。原「可能指错行」的缺陷已关闭。
3. chunk SSE 事件后端从未发送（前端 :6731-6734 分支为遗留），#cwReadSeg 的总段数正常为空；显示的「第 N 段」实际是**进度序号**（坐标变化 +1），不是代码分段。
4. 进度完全取决于模型是否按提示词吐坐标（4B 实测会吐问题行；「读至」型是否稳定吐取决于模型，需真机验证）。
5. 阶段2 只有心跳、没有行号（设计如此：结论整理阶段不假装知道读到哪）。
6. 追踪 UI 只在代码面板/编辑器打开时可见；关闭即结束。
7. 探针在真实 workspace 上跑会触发 closeCodePanel 自动保存（既有效应，非本功能引入）；探针收尾先 cwDirty=false。
8. 热图只在 **findings 阶段**上色（读阶段只记录），且最多 500 行；读阶段看不到热图是设计，不是丢数据。
9. 浮条指标是**线性外推**（elapsed×剩余/已读），慢段/停顿会使「约剩」偏小或偏大；只在 read 阶段显示，不用于对外承诺。
10. 暂停跟随的判定依赖 CodeMirror scroll 事件 + autoScroll 标记：程序滚动必须前置标记，否则会被误判成用户滚动；探针 E3 用直接置 follow=false 模拟，未覆盖真实滚动路径。

## 九、验证数字（2026-11-29）

- 真 4B（ctx=16384，23 行代码）：SSE **progress 20 条 = read 18 + findings 心跳 2**；read 行覆盖 **1–18**（按序）、note 非空 **18/18**、meta→findings **77.7s**（总 78.4s）；首个 read 在第 36 个事件（在阶段1 内）。修前（t19）read=**0**（正则转义被工具吃掉，见日志第九十一节）。证据 verify/sse-real-review-r2-stats.json。
- probe-read-tracker：v1.11.3 阶段为 27 条（r6 27/27 ×2）；v1.12.0 三项增强后 **36 条**（27+9），本地 **36/36**（verify/v1120-read-tracker-run1.out.txt，10:44）。历史：修复分段偏移前 r5 25/25 ×3；早期独立 fresh 24/25、25/25、25/25（面板异步竞态，探针已修）。
- 敏感回归全绿：review-scroll **10/10**（顺序串跑再次 10/10）、code-window-ui **10/10**、code-panel-v2 **44/44**、code-review-stream **45/45（跳 3，PROBE_SKIP_SWITCH=1）**；合计 109/109。
- 截图（1408x770）：track-1.png 第 3 行 top=228；track-2.png 第 7 行 top=308；track-3.png 区间 3–5 boxH=60；track-4.png 整理结论阶段 box=false。
- **全量回归（v1.12.0）**：71 条 / **1,559 断言** = 69 PASS + 2（probe-ui-web 百度反爬 → 隔离 39/39；probe-ui-debug 亮色断言过期 → 改按亮度判定后隔离 33/33）= **有效 71/71**。
- **打包**：终版 `dist\QingYaoTP-AILauncher-v1.12.0.zip` **127,992,763 B / 122.1 MB / 3,955 条目 / SHA256 `1D519C05A8F308D71CB82EAEE73354DBC47F4780BE59784A65C08CBDE407F60E`**；构建 258.9 MB / 3,453 文件；包内 README 与仓库同哈希。
- **Release 已发布（2026-11-29）**：https://github.com/testifypred/QingYaoTP-LocalAILauncher/releases/tag/v1.12.0 （commit `ed558fb`、tag `v1.12.0`、CI success；主包 digest `sha256:1d519c05…f60e`、视觉包 `sha256:d7924534…a11d3`，均与本地一致）。正文 `.github/RELEASE-v1.12.0.md`。

## 十、证据与相关文档

- 契约：本文件。
- 验证：verify/RESULT.md（t17 首验）、RESULT-r2.md（t19 发现正则 bug）、RESULT-r3.md（修复后复验，A/B/C 全达标）、r5-*（偏移修复前 25/25 ×3）、r6-*（偏移修复后 27/27 ×2）、v1120-read-tracker-run1.out.txt（v1.12.0 36/36）、sse-real-review-r2.txt / -stats.json / -deltas.txt。
- 日志：DeveloperRealtimeLog.md 第九十一节。
- 约定：technique/07-坑与约定.md「审查进度追踪（v1.11.3）」。
