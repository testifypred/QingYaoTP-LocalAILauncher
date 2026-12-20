# v1.13.4 — 首装引导：把模型目录选出来

**发布日期**：2026-12-20 · **类型**：功能版（1.13 线补丁号）

> 由 **卿峣Testifypred** 出品 · Powered By DeepSeek Harness

## 下载

| 文件 | 大小 | SHA256 |
|---|---|---|
| `QingYaoTP-AILauncher-v1.13.4.zip`（主包，必装） | 128,013,999 B（约 122 MB / 3,958 条目） | `0AA76D8198D84E0716DC2DD1546E830E8A17B683775AD480AB560C7B39405DE9` |
| `QingYaoTP-AILauncher-v1.6.0-vision-pack.zip`（视觉增强包，选装） | 38,408,198 B（约 37 MB） | `D7924534B30143F3791D26C143B95656306AE1FFA08D52557EE25D56699A11D3` |

主包解压后约 **258.9 MB / 3,456 个文件**；包内 `app/README.md` 与仓库 README 同哈希。

## 本版重点：第一次用，不再为「模型在哪」发愁

新解压的便携包 `config.ini` 里 `modelDir=` 为空（默认使用 `<安装目录>\models`）。以前模型放在别的文件夹时，只能手改 `config.ini`。本版把这件事搬进了首启引导：

### 1. 首启「准备模型」多一张「模型目录」卡片

- 当 `modelDir` 为空（或改了配置待重启）时，卡片显示当前生效目录；
- 点「选择模型目录…」弹出选择窗口：
  - 自动列出常见位置 / 各盘根目录下一层里检测到含 `.gguf` 的目录（只读顶层，不递归；显示模型数量与大小），点「使用此目录」即可选用；
  - 也可以手动填写绝对路径；
  - 保存前会校验：绝对路径 / 不存在 / 不是目录 / 非法字符会被明确拒绝；
  - 写回 `config.ini` 并提示「重启后生效」；支持「恢复默认目录」（把 `modelDir=` 留空）；
  - 不会移动、不会删除你的模型文件。

### 2. 设置 → 工具 → 模型目录

随时查看当前生效目录、已保存待生效目录，并再次打开同一个选择弹窗（不用重新跑首启）。

### 3. 首次设置后的状态跟随

选择新目录后，首启完成状态（`onboarding.json`）与嗅探目录状态（`discovery.json`）会带到新目录的 `workspace`（目标已有则不覆盖），重启后不会又被首次引导拦住。

### 4. 顺手修复

- 修复 Windows + Node 24 下终端 TUI（管道/重定向模式）与探针退出时的 `UV_HANDLE_CLOSING` 断言：改用 `process.exitCode` 自然退出；
- 修复 `server\docs\run-full.ps1` 缺少 UTF-8 BOM 导致 PowerShell 5.1 解析失败的问题；
- 全量探针统一改用自然退出码，减少 Windows 下偶发的退出断言假红。

## 用法（30 秒）

1. 解压后双击 `QingYaoTP AILauncher.exe`；
2. 首启弹窗看「模型目录」卡片 → 点「选择模型目录…」→ 选已有 `.gguf` 的目录（例如 `D:\LocalModels`）→ 保存；
3. 重启程序：模型会直接出现在模型菜单里；以后想改：设置 → 工具 → 模型目录。

## 探针与验证

- **新增探针** `probe-model-dir` **37/37**（API 27 + UI 10）：接口形状、非法路径拒绝、dryRun 不写盘、真实 `config.ini` 写盘/恢复默认/回读、onboarding & discovery 镜像、首启卡片与弹窗、相对路径报错、无 JS 异常。
- **目标回归**：`probe-version` 14/14（1.13.4）、`probe-ui-debug` 33/33、`probe-settings-tools` 9/9、`probe-tui-tools` 52/52、`probe-firstrun` 22/22。
- **全量回归**：**76 条 / 1,703 断言**：75 PASS + 1 环境红（`probe-ui-web` 百度返回安全验证页/反爬，37/39；隔离复跑仍只有同样 2 条）= **有效 76/76**（通过 1,701 / 失败 2）。
- **发布包冒烟**（终版 zip 解压到工作区外）：**7 项 244/244**（probe-version 14/14 包内 1.13.4、debug 54、review-stream 45 跳 3、readme 21、window-ui 10、panel-v2 44、review-watchdog 56）；zip 自检 32/32；主包 **128,013,999 B / 3,958 条目 / SHA256 `0AA76D8198D84E0716DC2DD1546E830E8A17B683775AD480AB560C7B39405DE9`**。
- 证据：`server\docs\probe-full-2026-12-20-v1134\`、`server\docs\packaging-2026-12-20-v1134\`。

## 升级方式

1. 托盘右键 →「停止服务并退出」；
2. 新 zip 解压**覆盖**到原安装目录；
3. 保留 `workspace\`、`data\`、`models\`。

> 没有自动更新，请以本页版本号为准；装前可核对 SHA256。

## 已知限制

- 修改 `modelDir` 后需要重启 `QingYaoTP AILauncher.exe` 才生效；当前运行的实例不会热切换目录。
- 切换模型目录不会自动搬移旧目录里的模型 / 会话 / 数据；旧目录内容仍在原处。
- 沿用既有：本地审查长代码建议 4B；Phi-4-mini 不能用作审查模型；云端复审只接受 https。

## 出品

- **出品**：**卿峣Testifypred**（QingYaoTP = QingYaoTestifypred）
- **开发工具链**：**Powered By DeepSeek Harness**

[![](https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
