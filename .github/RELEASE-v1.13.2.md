# v1.13.2 — 保存即审（只审改动的行）+ 审查收件箱

**发布日期**：2026-11-29 · **类型**：功能版（审查 2.0 第三增量，1.13 线补丁号）

> 由 **卿峣Testifypred** 出品 · Powered By DeepSeek Harness

## 下载

| 文件 | 大小 | SHA256 |
|---|---|---|
| `QingYaoTP-AILauncher-v1.13.2.zip`（主包，必装） | 128,007,346 B（约 122 MB / 3,957 条目） | `C9B51C1F580D29224132E1F84543D02226EC162F4ECB0EF18D470F75FA87836E` |
| `QingYaoTP-AILauncher-v1.6.0-vision-pack.zip`（视觉增强包，选装） | 38,408,198 B（约 37 MB） | `D7924534B30143F3791D26C143B95656306AE1FFA08D52557EE25D56699A11D3` |

主包解压后约 **258.9 MB / 3,455 个文件**；包内 `app/README.md` 与仓库 README 同哈希。

## 本版重点：改几行就只审这几行

以前每次「模型审查」都把整个文件重读一遍：小改动也要等几十秒，还容易把老问题重新报一遍。本版加了**保存即审**：

### 1. 打开开关

代码面板顶部多了「**保存即审**」开关（默认关——它会自动调模型，所以由你决定何时开）。

### 2. 保存后只审改动段

打开后，保存 `workspace\code` 里的文件时：只把**相对上次审查变化的那几段**（带上下文、带全文行号）发给模型，未改动的部分不重审。变更段由前缀/后缀裁剪得到，行号一律是全文行号，结果能直接落回编辑器。

### 3. 审查收件箱

每次检测到的改动都进「**收件箱**」（面板里那行按钮），逐条显示：文件 · 变更摘要（如「1 处变更（+3 / −2）」）· 审查状态 · 问题数 · 耗时。

点一条 → 打开对应文件 → 问题卡片和行高亮直接铺出来；上一版加的「审查记忆」同样生效（标过误报的不再重复出现，收件箱里会写「记忆忽略 N」）。

### 4. 可以只看计划，不动模型

`POST /api/code/review/incremental/plan`（`{code, baseline}`）直接返回变更段与将要发的 prompt 字符数——不需要加载模型，方便你确认「它到底审哪几行」。

### 5. 与审查共用一把锁

收件箱里的增量审查走同一把 `codeJobLocked`：主审查/纠正进行中时它会排队等，不会抢权重把服务卡死（这是历史 P0 的防线）。

## 用法（30 秒）

1. 代码面板 → 勾上「保存即审」；
2. 改几行代码 → 保存（Ctrl+S）；
3. 几秒后「收件箱 N」变多 → 点开看这次改动的问题；
4. 不用了就取消勾选。

## 探针与验证

- **新增探针** `probe-review-incremental` **30/30**（纯函数 10 + plan API 4 + watch API 5 + 真实检测 5 + UI 3 + 前置/收尾）：变更段前缀/后缀裁剪、新增/删除/修改、超长切块、prompt 全文行号、plan 鉴权与参数、开关/清空、用临时文件真实走一遍「保存→检测→收件箱」、UI 开关与收件箱渲染/点击。
- **目标回归 177/177**：incremental 30 + panel-v2 44 + memory 29 + trail 29 + review-stream 45。
- **全量回归**：**74 条 / 1,647 断言**：73 PASS + 1（`probe-ui-web` 百度反爬，环境红；隔离复跑 ×2 仍只剩反爬 2 条）= **有效 74/74**。
- **发布包冒烟**（终版 zip 解压到工作区外）：**7 项 244/244**（probe-version 14/14 包内 1.13.2、debug 54、review-stream 45 跳 3、readme 21、window-ui 10、panel-v2 44、review-watchdog 56）。
- 证据：`server\docs\feature-review-2-2026-11-29\`（CONTRACT-v1.13.2 + verify）、`server\docs\probe-full-2026-11-29-v1132\`、`server\docs\packaging-2026-11-29-v1132\`。

## 升级方式

1. 托盘右键 →「停止服务并退出」；
2. 新 zip 解压**覆盖**到原安装目录；
3. 保留 `workspace\`、`data\`、`models\`（`data\` 里有审查记忆）。

> 没有自动更新，请以本页版本号为准；装前可核对 SHA256。

## 已知限制

- 变更段是「前缀/后缀裁剪」级别，不精确到逐行：两处改动之间的未改行可能一起进 prompt（会多说几句，不会漏审）。
- **基线只在内存**：重启后第一轮只重建基线，停机期间的改动不会补审。
- 只看 `workspace\code` 顶层文件、单文件 ≤200KB；删除文件不触发审查。
- 开着会周期性占用模型（默认关）；审查队列与主审查串行，忙时会排队。
- 沿用既有：本地审查长代码建议 4B；Phi-4-mini 不能用作审查模型；云端复审只接受 https。

## 出品

- **出品**：**卿峣Testifypred**（QingYaoTP = QingYaoTestifypred）
- **开发工具链**：**Powered By DeepSeek Harness**

[![](https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
