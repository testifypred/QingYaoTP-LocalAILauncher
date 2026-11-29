# v1.12.0 全量回归 71 条 + 增强截图（task-22）

- 时间：2026-11-29 10:44–11:30（Asia/Shanghai）
- 执行：runtime-env-auditor（未改源码/探针/驱动、未 git 写、未打包）
- 证据目录：server\docs\probe-full-2026-11-29-v1120\（summary.txt / logs / shots / full-run.out.txt / iso-*.out.txt）

## 一、环境真值

| 项 | 值 |
|---|---|
| 实例 | 源码 node server\app.mjs（D:\LocalModels\server） |
| /api/version | version=**1.12.0**、commit=67d8be6、commitAt=2026-11-28T22:30:50+08:00、dirty=**true**、buildSource=git、node=v24.21.0、dir=D:\LocalModels\server、pid=17004、port=8099 |
| 模型 | qwen3-5-4B-Q4_K_M.gguf、context=16384、layers=33、gpu=vulkan（load 7.3s） |
| Edge | 158.0.4370.45 headless 无 URL + CDP PUT /json/new?http://127.0.0.1:8099/，内视口 1408x770 |
| run-full.ps1 | UTF-8 BOM 在位；71 条；probe-read-tracker @166（36 断言） |
| 起跑前异常 | 8099 上有一个**残留的旧实例**（pid 22728，源码目录，报 1.11.2，10:36:54 启动）→ 已用 POST /api/shutdown（x-local-token）优雅关闭后再起 v1.12.0；未影响 dist/用户程序 |

## 二、总结果

| 项 | 值 |
|---|---|
| 探针数 | **71/71 全部执行** |
| PASS / FAIL | **69 PASS / 2 FAIL** |
| 断言合计 | summary 明文 **1,550** + probe-func 9（其 summary 行无 RESULT，log 计 9）= **1,559**，与预期 1,523+36=1,559 **完全吻合** |
| FAIL | probe-ui-web 37/39（2 红）· probe-ui-debug 32/33（1 红） |
| v1.12.0 新探针 | **probe-read-tracker 36/36 PASS**（在整跑第 166 位，enhancements 一并被全量验证） |
| 时长 | 10:45:45 → 11:08:58（23m13s），run-full 进程 exit=0（注：驱动 exit 不反映探针 FAIL，以 summary 为准） |

## 三、逐条结果（71 条，取自 summary.txt）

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
| probe-ui-metric | PASS | 0（信息型） |
| probe-backup | PASS | 38 |
| probe-rag | PASS | 16 |
| probe-plugins | PASS | 11 |
| probe-version | PASS | 14 |
| probe-firstrun | PASS | 22 |
| probe-debug | PASS | 54 |
| probe-func | PASS | 0（log 计 9） |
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
| **probe-read-tracker** | **PASS** | **36** |
| probe-formula-find | PASS | 8 |
| probe-timestamps | PASS | 4 |
| probe-small-features | PASS | 6 |
| probe-title-ui | PASS | 13 |
| probe-session-jump | PASS | 4 |
| probe-session-race | PASS | 3 |
| probe-ctx-panel | PASS | 25 |
| probe-code-run-ui | PASS | 9 |
| probe-ui-tools | PASS | 12 |
| **probe-ui-web** | **FAIL(exit 1)** | **39**（37 通过 / 2 失败） |
| probe-ui-rag | PASS | 6 |
| probe-ui-version | PASS | 9 |
| **probe-ui-debug** | **FAIL(exit 1)** | **33**（32 通过 / 1 失败） |
| probe-download-ui | PASS | 35 |
| probe-ui-backup | PASS | 20 |
| probe-sidebar-search | PASS | 11 |
| probe-auto-title | PASS | 5 |
| probe-ui-sessions | PASS | 28 |
| probe-chat-plain | PASS | 11 |
| probe-tool-stream | PASS | 9 |
| probe-tools-agent | PASS | 24 |
| probe-web-tools | PASS | 19 |
| probe-kv-long | PASS | 0（信息型） |
| probe-context-switch | PASS | 3 |
| probe-ui-preload | PASS | 35 |
| probe-preload | PASS | 26 |
| probe-second-opinion | PASS | 11 |
| probe-ui-vision-pack | PASS | 42 |
| probe-ui-vision | PASS | 19 |
| probe-vision-pack | PASS | 110 |
| probe-vision-api | PASS | 27 |

## 四、2 条 FAIL 的隔离复跑与定性

### 4.1 probe-ui-web（整跑 37/39）→ 环境红（网络反爬 + 存档竞态），非回归

- 整跑 2 红均为 **百度反爬**：卡片「显示条数与引擎」与「列出结果标题与地址」失败，原始输出：`搜索失败：baidu（百度返回安全验证页（反爬））`（logs\probe-ui-web.out.txt）。
- 隔离复跑（run-probe-with-edge.ps1，独立 Edge，fresh 页）：
  - 第 1 次 **38/39**：baidu 正常（7 条·引擎 baidu），但 F 段「刷新后联网卡片被恢复 — 0 张」红（会话 400ms 防抖+PUT 的已知竞态，同 t19 probe-ui-tools 同类）。
  - 第 2 次 **39/39 PASS**（iso2-probe-ui-web.out.txt）。
- 判定：**环境/网络红**（百度反爬 + 存档时序），非 v1.12.0 回归。

### 4.2 probe-ui-debug（整跑 32/33，隔离复跑仍 32/33）→ 亮色主题下的过期断言，非回归

- FAIL 项：「品牌图标不套黑底（回退标记此时隐藏）」，实测 bg=rgb(247, 247, 244)。
- 根因：主题默认按时段切换（app.html:10-11：6:00–18:00 亮色，其余暗色；该逻辑在 v1.11.2 的 dist app.html 中**完全相同**，不是 v1.12.0 新改）。本次跑在 10:59–11:09 → 亮色主题；`:root[data-theme="light"] .modelBtn .int{background:#f7f7f4}`（app.html:1325，四段类选择器 0,4,0）压过 `.modelBtn .int.has-brand{background:none}`（0,3,0）→ 品牌图标容器是**亮色底 #f7f7f4（设计值、非黑底）**，而断言只接受 transparent/rgba(0,0,0,0)。
- 证据：t6（2026-11-27 23:5x，夜间=暗色）同一探针 33/33 通过；本次日间=亮色 → 确定性失败（整跑 + 隔离各 1 次，均同值）。
- 判定：**探针断言只适用于暗色主题**；产品行为（亮色下品牌图标带浅色底、非黑底）符合设计，非回归。建议 Lead：断言改为「非黑底」或按 data-theme 期望 transparent/#f7f7f4，或在探针里强制暗色后再断言（我未改断言）。

## 五、有效 N/71 与断言口径

- 实测：**69/71 PASS**；断言合计 **1,559**（= summary 1,550 + probe-func 9，与 1,523+36 预期一致）。
- 定性合并：ui-web 判环境红（隔离复跑 39/39 可绿）；ui-debug 判「亮色时段断言过期、产品无回归」→ 按既往「环境红/断言过期不阻断」口径，**有效 71/71**；若要求全绿证据，需修 ui-debug 断言（或夜间重跑）后再整跑一次。

## 六、增强截图（v1.12.0 三件套）

| 文件 | 路径 | 真值（DOM 实测） |
|---|---|---|
| track-6-metrics.png | server\docs\feature-review-tracker-2026-11-29\verify\track-6-metrics.png | 浮条 title「AI 正在读：第 7 行」、est「**已读 7/22 行 · 约剩 45s**」、count「**· 已发现 3 个可疑点**」、追踪框 on、无异常 |
| track-5-heat.png | 同目录 track-5-heat.png | findings 后 heat=**10** 行（#codeModal .cwReadDone）、title「AI 正在整理审查结论…」、count「· 已发现 4 个可疑点」；调用 cwTrackTipShow 后 tip 可见，文本「第 4 行：i <= items.length 导致越界访问 items[items.length]」 |
| track-7-paused.png | 同目录 track-7-paused.png | cwTrack.follow=false + paint 后：title 含「**（已暂停跟随 · 点此恢复）**」、bar.classList 含 **paused**（虚线边）、est「已读 4/22 行 · 约剩 54s」、count「· 已发现 1 个可疑点」 |

- 截图均为 **1408x770**（Edge 1440x900 内视口），生成脚本 verify\shot-tracker-v1120.mjs（临时，未进 server 根目录）、状态 JSON：verify\track-enhanced-states.json。
- 视觉观察：track-7 的「（已暂停跟随 · 点此恢复）」在 DOM textContent 中完整，但 #cwReadTitle 单行 ellipsis + 右侧 est/count 占位，360px 审查栏宽下**视觉上被截断**（截图里只看到「AI 正在读：第 4 行」）；虚线边与 paused 状态正确。建议 Lead 决定是否让标题换行/提高优先级（非阻断）。

## 七、现场与文件

- 收尾：源码 v1.12.0 实例已停，**8099/9333 均空闲**，无 headless Edge 残留；未 git 写、未打包、未改源码/探针/驱动。
- 本目录：summary.txt、full-run.out.txt、logs\（71 条逐条输出）、shots\、server.out.log/server.err.log、iso-probe-ui-debug.out.txt、iso-probe-ui-web.out.txt、iso2-probe-ui-web.out.txt。
- 待 Lead 决策：①probe-ui-debug 亮色断言是否修（1 行）②probe-ui-web 是否按环境红豁免（已隔离复跑 39/39）③v1.12.0 commit/tag/打包。
