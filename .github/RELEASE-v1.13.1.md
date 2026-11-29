# v1.13.1 — 审查记忆 / 误报抑制（同类问题不再重复报）

**发布日期**：2026-11-29 · **类型**：功能版（审查 2.0 第二增量）

> 由 **卿峣Testifypred** 出品 · Powered By DeepSeek Harness

## 下载

| 文件 | 大小 | SHA256 |
|---|---|---|
| `QingYaoTP-AILauncher-v1.13.1.zip`（主包，必装） | 128,000,038 B（约 122 MB / 3,956 条目） | `35FAB702916851FB1D7DA71E77499A13E3D28070A735F54A664C5FA4E5884DE9` |
| `QingYaoTP-AILauncher-v1.6.0-vision-pack.zip`（视觉增强包，选装） | 38,408,198 B（约 37 MB） | `D7924534B30143F3791D26C143B95656306AE1FFA08D52557EE25D56699A11D3` |

主包解压后约 **258.9 MB / 3,453 个文件**；包内 `app/README.md` 与仓库 README 同哈希。

## 本版重点：标过一次「误报」，下次不再打扰

本地审查反复报同一处「其实不是问题」的代码，是长文件审查最烦的事。本版加了一条**本地审查记忆**：

### 1. 问题卡片上的「误报」按钮

每个问题卡片多了「误报」：点一下 → 这条问题立刻从列表移除 → 同时把「文件 + 问题标题 + 该行代码」的指纹记进本地记忆。

### 2. 下次审查自动跳过

再审查同一个文件时，命中记忆的问题**不会出现在问题列表里**，而是在摘要下用一行灰字说明：

> 已按审查记忆忽略 3 条（标过误报 / 已修的问题）

状态行也会写「· 另按记忆忽略 3 条」，不会让你以为「问题变少了」。

### 3. 失效条件（不会误杀）

指纹基于「文件 basename + 归一化问题标题 + 归一化代码片段」：

- **代码改了** → 指纹变了 → 会重新提示（该看的还是要看）；
- **换了措辞/标题** → 不命中（模型换个说法仍会报，这是保守选择）；
- 换了文件 → 不命中。

### 4. 记忆存在哪、怎么清

- 文件：`<程序目录>\data\review-memory.json`（纯本地，不上传）；环境变量 `LOCALAI_REVIEW_MEMORY` 可改路径；
- 接口（需本地令牌）：`GET /api/code/review/memory` 看列表；`POST /api/code/review/memory/mark` 标记；`POST /api/code/review/memory/clear` 按指纹或 `{all:true}` 清空；
- 删掉那个 json 也等于清空。

### 5. 多文件审查也生效

「审查选中 / 审查工作区」逐文件应用同一份记忆。

## 用法（30 秒）

1. 代码面板 → 模型审查 → 看到一条你不想再看的问题；
2. 点它旁边的「误报」；
3. 下次审同一文件，这条就不出现了（摘要里会告诉你跳过了几条）。

## 探针与验证

- **新增探针** `probe-review-memory` **29/29**（纯函数 5 + 存储 4 + 过滤语义 5 + API 6 + UI 4 + 前置/收尾）。
- **目标回归 213/213**：memory 29 + panel-v2 44 + review-stream 45 + export 66 + trail 29。
- **全量回归**：**73 条 / 1,617 断言**：72 PASS + 1（`probe-ui-web` 百度反爬，环境红；隔离复跑仍只剩反爬 2 条）= **有效 73/73**；改号后版本一致性复验 probe-version 14/14、probe-tui-tools 52/52。
- **发布包冒烟**（终版 zip 解压到工作区外）：**7 项 244/244**（probe-version 14/14（包内 1.13.1）、probe-debug 54/54、probe-code-review-stream 45/45（跳 3）、probe-readme 21/21、probe-code-window-ui 10/10、probe-code-panel-v2 44/44、probe-review-watchdog 56/56）。
- 证据：`server\docs\feature-review-2-2026-11-29\`、`server\docs\probe-full-2026-11-29-v1140\`、`server\docs\packaging-2026-11-29-v1140\`。

## 升级方式

1. 托盘右键 →「停止服务并退出」；
2. 新 zip 解压**覆盖**到原安装目录；
3. 保留 `workspace\`、`data\`、`models\`（**`data\` 里就有审查记忆**，保留即延续）。

> 没有自动更新，请以本页版本号为准；装前可核对 SHA256。

## 已知限制

- 只按「同文件 + 同标题 + 同代码」抑制；模型换措辞仍会再报（保守）。
- 仅本地审查（单文件 / 多文件）应用；**云端复审 / 他人复审暂不应用**。
- 记忆是本机文件，不跨机同步；误标了可调 clear 清掉。
- 沿用既有：本地审查长代码建议 4B；Phi-4-mini 不能用作审查模型；云端复审只接受 https。

## 出品

- **出品**：**卿峣Testifypred**（QingYaoTP = QingYaoTestifypred）
- **开发工具链**：**Powered By DeepSeek Harness**

[![](https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
