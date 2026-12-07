# ADR-0006：TypeScript 编译器线 = 单一 TS7 原生主线（不跟随上游 TS6/tsrs 三实现）

- 状态：accepted
- 日期：2026-12-07

## 背景

上游在其 pin 内引入三种编译器实现（默认 `typescript` TS6 主线、`typescript7` alias、`tsrs` 原生 Rust 编译器），用 `tsc-compat` 表与 env 选择，并设 cross-check / parity 门。本仓不是「上游 TS6 世界里的一个选择」：仓库的 TypeScript 依赖与已提交 lock 是 TS7 主线，且两个仓库脚本直接消费 TS7 原生 API——`packages/renderer/scripts/verify-vendor-types.mjs` 与 `packages/renderer/scripts/vendor-patches.test.mjs` 从 `typescript/unstable/sync` 导入 `API` / `DiagnosticCategory`；`typecheck:browser` 直接跑安装树里的 tsc 启动器。把默认切回上游 TS6 会立刻破坏 vendor 类型诊断门；引入三实现则要为本仓每条 typecheck 腿重复选择逻辑，并多背一个第三方 Rust 编译器。约束：不新增运行时依赖（[AGENTS.md](../../../AGENTS.md) Hard Facts）；工具链变更必须可机械验证。

## 决定

chamber 的编译器线是单一 `typescript` 主线，版本唯一来源 = 根 [`package.json`](../../../package.json) 与已提交 lock；`typecheck:vendor` 继续消费 `typescript/unstable/sync` 的 TS7 API。不引入 `tsc-compat`、`DSH_TYPESCRIPT_COMPILER`、`typescript7` alias、`tsrs`、`verify-compiler-parity` 或三实现 cross-check job。升级 TypeScript 版本（含下一 TS 主线）必须同批重跑 `verify-vendor-types` 相关测试与 `typecheck:vendor`，并以 `pnpm run check:typecheck`、`pnpm run build:renderer` 兜底。

## 被否方案

- **改回上游默认 TS6**：`verify-vendor-types` / `vendor-patches.test.mjs` 的 `typescript/unstable/sync` 导入立刻不可用（安装树里没有该导出面）。
- **只引入 `typescript7` alias + env 选择**：多一套选择机制，却没有任何第二实现消费点——本仓构建走 Vite/esbuild，不消费 tsc emit。
- **引入 `tsrs`**（第三方 Rust 编译器、按平台发包、与 prerelease TS 成对绑定）：新增一条发布供应链与平台矩阵，收益只是速度；两实现均为 prerelease，风险不划算。
- **完全照抄上游三实现 + parity 门**：成本 3×，且与本仓只消费 TS7 API 的方向相反。
- **不登记、等下次 pin 再说**：上游默认值变化会静默改变本仓工具链语义，违反「misconfiguration fails loud」。

## 后果

- 正面：vendor 类型诊断门保持可用；不新增依赖 / 供应链；工具链版本只有一个事实源（根 `package.json` + lock）。
- 负面：不跑 compiler parity 就没有当前主线与次代 TS 行为差的提前信号；由 `typecheck:vendor`（同编译器基线比较）、`check:typecheck`、`build:renderer` 兜底，上游源码本身由上游 cross-check job 覆盖大部分差异窗口。
- 验收边界：代码与配置（排除 `docs/` 与 `vendor/`）grep `tsc-compat|DSH_TYPESCRIPT_COMPILER|tsrs` = 0；`pnpm run check:typecheck`、`pnpm run typecheck:vendor`、`pnpm run build:renderer` 绿；安装树 `node_modules/typescript` 版本 == 根 `package.json` / lock。
- 同步：本 ADR 是唯一决定记录；[design 09](../client/09-client-plugin-runtime-loading.md) §5 的 `typecheck:vendor` 描述与 [design 18](../runtime/18-dsh-runtime-version.md) §10 只链接本 ADR，不复制。
