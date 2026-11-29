# v1.13.0 — 审查轨迹 + 回放 + 证据链（把黑箱结论变成可审计的过程）

**发布日期**：2026-11-29 · **类型**：功能版（审查可审计化第一增量）

> 由 **卿峣Testifypred** 出品 · Powered By DeepSeek Harness

## 下载

| 文件 | 大小 | SHA256 |
|---|---|---|
| `QingYaoTP-AILauncher-v1.13.0.zip`（主包，必装） | 127,995,475 B（约 122 MB / 3,955 条目） | `76E2942CEEE58CD7778C90FD4071E6A36B0E799870D562996B1B24CFEEB5029C` |
| `QingYaoTP-AILauncher-v1.6.0-vision-pack.zip`（视觉增强包，选装） | 38,408,198 B（约 37 MB） | `D7924534B30143F3791D26C143B95656306AE1FFA08D52557EE25D56699A11D3` |

主包解压后约 **258.9 MB / 3,453 个文件**，不含看图 sidecar。包内 `app/README.md` 与仓库 README 同哈希。

## 本版重点：审查过程可回看、可追溯

v1.12.0 让审查时能看到「AI 正在读哪」（追踪框 + 底栏浮条）。本版把它变成**事后可审计**：

### 1. 审查轨迹

审查结束后，审查栏里出现「审查轨迹（N 段 · xx.xs）」列表：每一段一行 —— 段号 · 第几行（或行区间）· 该处判断 · 当时用时。默认展开，长列表内部滚动，不挤占问题卡片。

### 2. 一键回放

轨迹表头有「▶ 回放」：按当时的顺序（350ms/段）重播追踪框与底栏浮条——不用重跑模型就能复现「它当时是怎么读的」。回放中按钮变「■ 停止」，随时可停。

### 3. 证据链（每条问题都能点回依据）

每个问题卡片多一个「依据」按钮：点它 → 跳到覆盖该行的轨迹段 → 选中该行代码 → 把「审查思路」原文滚到当时的位置。若模型只在附近行给过判断，会显示「最近依据：第 N 行…（这条问题没有精确对应的轨迹）」，不假装精确。

### 4. 导出的结论带上轨迹

「导出复审结论」生成的 `.review.md` 里新增 **## 六、审查轨迹** 表（# / 行 / 判断 / 用时）。不传轨迹时导出结果与 v1.12.0 完全一致（向后兼容，旧客户端零变化）。

## 用法（30 秒）

1. 代码面板 → 选文件 → 「模型审查」；
2. 审完（或审到一半停下）看审查栏的「审查轨迹」，点任意一行可跳回那一段；
3. 点问题卡片上的「依据」，看它当时读到哪、判了什么；
4. 「导出复审结论」拿到带轨迹表的 `.review.md`。

## 探针与验证

- **新增探针** `probe-review-trail` **29/29**（确定性、不需要模型）：空态 / 轨迹记录与去重 / 点击跳行 / 回放状态机 / 证据链精确与最近匹配 / 重置清理 / 全程无异常。
- **目标回归 159/159**：probe-review-trail 29 + probe-code-panel-v2 44（问题卡片新增按钮未影响既有断言）+ probe-code-review-export 66（导出旧行为不变）+ probe-code-window-ui 10 + probe-review-scroll 10。
- **全量回归**：**72 条 / 1,588 断言**：71 PASS + 1（`probe-title-ui` 状态 flake，隔离 13/13 ×2）= **有效 72/72**，本轮无环境红
- **发布包冒烟**（终版 zip 解压到工作区外）：**7 项 244/244** —— probe-version 14/14（包内 1.13.0）、probe-debug 54/54、probe-code-review-stream 45/45（跳 3）、probe-readme 21/21、probe-code-window-ui 10/10、probe-code-panel-v2 44/44、probe-review-watchdog 56/56。
- 证据：`server\docs\feature-review-2-2026-11-29\`（ROADMAP / CONTRACT / verify）、`server\docs\probe-full-2026-11-29-v1130\`、`server\docs\packaging-2026-11-29-v1130\`。

## 升级方式

1. 托盘右键 →「停止服务并退出」；
2. 把新 zip 解压**覆盖**到原安装目录；
3. 保留 `workspace\`、`data\`、`models\` 三个目录即可无损。

> 没有自动更新，请以本页版本号为准；装前可核对 SHA256。

## 已知限制

- 轨迹是模型报出的「读到/判断在哪一行」序列（离散坐标），不是逐行精确进度；回放按记录重播，不会重新推理。
- 轨迹只属于本次审查结果：**改了代码就失效**（随代码指纹一起作废），也可以点「重新审查」重来。
- 「依据」定位到思路原文是**按当时的字符偏移比例**近似滚动，不是精确锚点。
- 多文件 / 整工作区一起审查暂不显示轨迹与证据链（v1.16.0 补齐）。
- 沿用既有：本地审查长代码建议 4B；Phi-4-mini 不能用作审查模型；云端复审只接受 https。

## 出品

- **出品**：**卿峣Testifypred**（QingYaoTP = QingYaoTestifypred）
- **开发工具链**：**Powered By DeepSeek Harness**

[![](https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
