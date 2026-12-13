---
name: chamber-pre-push
description: Select verification for a dsh-chamber change. Use before committing, pushing, opening or updating a pull request, or reporting passing checks.
---

# 选择 dsh-chamber 验证门

对照最终改动选最小的证据组合。门、运行平台、CI 和发布归属从注册表读取。 `--list` 只打印计划。 [验证门注册表](../../../scripts/gates/registry/gate-surfaces.json) · [提交前验证](../../../CONTRIBUTING.md#提交前验证)

## 工作方法

改过自有源码时，提交前单独运行 `pnpm run quality`，可追加文件或目录缩小范围。它会汇总 Oxlint、Oxfmt 和可用的 Swift 格式检查。即使退出码为 0 也要看提示数和格式差异数，用 `pnpm run lint`、`pnpm run fmt:check` 或 `pnpm run lint:swift` 展开对应明细。核对改动涉及的文件，记录跳过项。这些只读检查独立于 `static` 和 `full`。 [范围和工具链](../../../docs/DEVELOPMENT.md#22-克隆与安装)

```sh
node scripts/gates/runners/run-checks.mjs static --list
```

| 改动面 | 取证起点 |
|---|---|
| 仅文档 | 按文档流程验证链接、双语和生成块 |
| 静态规则、跨包依赖或测试接线 | 用 `static` 核对包边界、循环依赖、文件预算和测试登记 |
| 包行为、运行时、认证或协议 | 优先用 `pnpm --filter <pkg> run test` 跑相关包，并执行受影响的复现用例。需要完整包测试时选 `tests` |
| 类型或公共导出 | 看 `typecheck`，桶导出和公开 API 另核对 `verify:no-dead-exports` |
| 推送代码 | 在最终改动上完成 `full`。macOS 跑 XCTest、Darwin 目录锁和 renderer 校验 |
| 准备发版 | 按发布清单跑 `test:macos` 和装配验收，使用待发版 .app 内的 Node、sidecar 与 Web 产物 |

上游触点通过升级指引和 PR 模板定位登记与验证，构建期和装载期按各自路径取证。Swift 行为在 macOS 上验证，原生交互走实际 .app。发布与打包按对应清单选择额外步骤。 [文档验证](../../../docs/AGENTS.md#5-文档变更流程) · [上游触点](../../../docs/checklists/upgrade/upstream-touchpoints.md) · [原生验收](../../../docs/checklists/acceptance/gui-acceptance-checklist.md) · [发布与打包](../../../docs/checklists/README.md)

## 验证与交付

记录最终改动对应的命令、平台和结果，明确通过、失败、跳过和未执行。复用仍覆盖最终改动的结果，按输入变化或证据缺口复跑。结论限定在已执行的模式、平台与场景。

排查门禁耗时用 `DSH_TEST_TIMING=1 pnpm run check:full` 记录同一机器的文件启动偏移、耗时与用例汇总。单用例之和很短而文件耗时偏高时，检查未释放的计时器和子进程。比较 renderer 构建成本时加 `--fresh`。发布验证单独计量打包套件及 N-1 至 N-7，比较时按相同产物形态对照。
