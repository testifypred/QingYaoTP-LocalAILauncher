# v1.13.3 — 多文件 / 整工作区审查也能看到「正在读哪」

**发布日期**：2026-11-29 · **类型**：功能版（审查 2.0 第四增量，1.13 线补丁号）

> 由 **卿峣Testifypred** 出品 · Powered By DeepSeek Harness

## 下载

| 文件 | 大小 | SHA256 |
|---|---|---|
| `QingYaoTP-AILauncher-v1.13.3.zip`（主包，必装） | 128,009,064 B（约 122 MB / 3,958 条目） | `712435B906CCB89425B8F3249C09DDB2C85E27C86BB6703F7429A7D6723F7999` |
| `QingYaoTP-AILauncher-v1.6.0-vision-pack.zip`（视觉增强包，选装） | 38,408,198 B（约 37 MB） | `D7924534B30143F3791D26C143B95656306AE1FFA08D52557EE25D56699A11D3` |

主包解压后约 **258.9 MB / 3,456 个文件**；包内 `app/README.md` 与仓库 README 同哈希。

## 本版重点：整工作区审查时，也知道它正在读哪个文件的哪几行

v1.11.3 起单文件审查有追踪框；但「审查选中 / 审查工作区」是多文件串行，之前看不到进度。本版把同一套进度解析接进了多文件流程：

### 1. 每个文件卡显示「已读 x/y 行」

逐文件审查时，卡片上的元信息会实时变成「行 12 · 已读 5/12 行」。

### 2. 编辑器自动跟随当前文件，追踪框动起来

开始审某个文件时，只要编辑器**没有未保存改动**，自动把该文件载入编辑器 → 追踪框与底栏浮条跟着它读到哪一行走。

### 3. 不污染单文件结果

多文件流程**不写**审查轨迹 / 已读热图 / 可疑点计数（那些属于单文件审查结果），审完统一收起追踪 UI。

### 4. 顺手修掉一个「打开文件就变未保存」的真 bug

`cwLoadIntoEditor` 先用 `cwDirty=false` 再 `setValue`，而 CodeMirror 的 `changes` 事件会把 `cwDirty` 又置 true → 程序化打开文件后立刻显示「未保存」。这会让多文件自动跟随失效，也会让用户误以为文件被改过。本版加 `cwLoading` 闸：程序化载入期间不算用户改动。

## 用法（30 秒）

1. 代码面板 → 「审查选中 / 审查工作区」；
2. 看文件卡「已读 x/y 行」；编辑器干净时会自动切到当前文件、追踪框跟着走；
3. 审完自动收起追踪框。

## 探针与验证

- **新增探针** `probe-review-multi-tracker` **19/19**：A 解析模块 8 条（读至/问题行/区间/忽略/越界夹取/分片缓冲/去重/finish 冲尾）、B 前端 9 条（卡片进度、追踪框跟随、脏态守卫、自动打开后 dirty=false、不写轨迹、reset 收起）、C 收尾 2 条。
- **目标回归**：multi-tracker 19 + code-review-multi 86（真模型多文件）+ panel-v2 44 + trail 29 + read-tracker 36 = **214/214 全绿**。
- **全量回归**：**75 条 / 1,666 断言**：74 PASS + 1（`probe-ui-web` 百度反爬，环境红；隔离 ×2 仍只剩反爬 2 条）= **有效 75/75**。
- **发布包冒烟**（终版 zip 解压到工作区外）：**7 项 244/244**（probe-version 14/14 包内 1.13.3、debug 54、review-stream 45 跳 3、readme 21、window-ui 10、panel-v2 44、review-watchdog 56）。
- 证据：`server\docs\feature-review-2-2026-11-29\`（CONTRACT-v1.13.3 + verify）、`server\docs\probe-full-2026-11-29-v1133\`、`server\docs\packaging-2026-11-29-v1133\`。

## 升级方式

1. 托盘右键 →「停止服务并退出」；
2. 新 zip 解压**覆盖**到原安装目录；
3. 保留 `workspace\`、`data\`、`models\`。

> 没有自动更新，请以本页版本号为准；装前可核对 SHA256。

## 已知限制

- 编辑器有未保存改动时**不自动切文件**：此时文件卡进度照常更新，但追踪框不动（避免打断编辑、避免把进度画到错误内容上）。
- 多文件流程不保留轨迹/热图（仍只有单文件审查有）。
- 沿用既有：本地审查长代码建议 4B；Phi-4-mini 不能用作审查模型；云端复审只接受 https。

## 出品

- **出品**：**卿峣Testifypred**（QingYaoTP = QingYaoTestifypred）
- **开发工具链**：**Powered By DeepSeek Harness**

[![](https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
