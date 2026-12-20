# v1.13.4 全量回归（2026-12-20）

> 源码实例 `D:\LocalModels\server`（`MODEL_DIR=D:\LocalModels`，预加载 4B `qwen3-5-4B-Q4_K_M.gguf`，ctx 16384），`LOCALAI_REVIEW_MEMORY` 指向临时文件，Edge headless 9333；通过 `server/docs/run-full.ps1` 跑 76 条。

## 结论

- **76 条用例：75 PASS + 1 环境红（`probe-ui-web`）→ 有效 76/76**。
- 断言合计 **1,703**：通过 **1,701**，失败 **2**（均在 `probe-ui-web`，百度返回安全验证页/反爬，隔离复跑仍复现同一 2 条）。
- 新增 `probe-model-dir`：**37/37**（API 27 + UI 10）。

## 唯一环境红：probe-ui-web

- 全量：37 通过 / 2 失败；失败两条均为：
  - `卡片显示条数与引擎 — 失败：搜索失败：baidu（百度返回安全验证页（反爬））`
  - `卡片列出结果标题与地址 — 搜索失败：baidu（百度返回安全验证页（反爬））`
- 隔离复跑（`rerun\probe-ui-web-r2.out.txt`）：37 通过 / 2 失败，仍只有上述百度反爬 2 条。
- 另一次隔离复跑（r1）受上一轮页面状态残留影响额外 4 条 UI flake（35/39），非本版回归；r2 为干净复跑结果。

## 关键修复后回归（本轮）

- `probe-firstrun` 22/22（修复 Node 24 退出断言后 exit 0）
- `probe-tui-tools` 52/52（修复 `--plain` 子进程退出断言后 exit 0）
- `probe-review-memory` 29/29、`probe-review-incremental` 30/30（服务端 `LOCALAI_REVIEW_MEMORY` 已配置；增量探针基线等待已加固）
- 6 个曾因 Windows Node 24 `UV_HANDLE_CLOSING` 断言非零退出的探针（start-flow / workspace-ui / hero-modes / input-extras / timestamps / download-ui）均已 exit 0、断言全过。

## 复现

```powershell
$env:FULL_PROBE_OUT='D:\LocalModels\server\docs\probe-full-2026-12-20-v1134'
$env:LOCALAI_REVIEW_MEMORY='C:\Temp\qytp-release-v1134\review-memory-probe-full.json'
server\docs\run-full.ps1
```

说明：服务端需带 `LOCALAI_REVIEW_MEMORY` 启动；不要给服务端设置 `LOCALAI_REVIEW_WATCH_MS=2000`（在本机会使保存即审的模型 worker 触发已知 Vulkan 原生层卡死；默认 4000ms 正常）。

原始输出：`logs\*.out.txt`（76 个；`logs/`、`shots/`、`rerun/`、`summary.txt` 按 `.gitignore` 不入库）；`summary.txt` 为驱动留档（混合编码）。
