# 决策记录（ADR）

> 记录跨域 / 架构决策：背景、决定、被否方案、后果。ADR 不可变；只追加新记录或把旧记录标为 `superseded` / `deprecated`。契约正文仍在 owning design；ADR 只链接，不复制。

## 状态

| 状态 | 含义 |
|---|---|
| proposed | 提议中，未作为现行约束 |
| accepted | 已采纳，现行有效 |
| superseded | 被新 ADR 取代（链接新 ADR） |
| deprecated | 仍记录但不再推荐 |
| rejected | 已否决，保留理由 |

## 索引

| ADR | 标题 | 状态 |
|---|---|---|
| [ADR-0001](./0001-docs-layered-by-type-and-stage.md) | 文档按类型与生命周期分层 | accepted |
| [ADR-0002](./0002-swift-only-flavor.md) | 唯一出货 flavor = macOS Swift 原生壳 | superseded（Windows 恢复 Electron，见 [ADR-0007](./0007-windows-electron-reactivation.md)） |
| [ADR-0003](./0003-remote-browser-v2-iframe.md) | 右栏浏览器 v2：上游 iframe path fork + SSH alias | superseded（[ADR-0004](./0004-swift-guest-per-tab.md)） |
| [ADR-0004](./0004-swift-guest-per-tab.md) | 右栏浏览器 v3：Swift 原生 guest 载体（每 tab 子 WKWebView）+ SSH 反代 | accepted |
| [ADR-0005](./0005-linked-worktree-git-grant.md) | 默认本地 linked-checkout Git 授权（startup row 挂上游 sandbox-policy-git） | deprecated |
| [ADR-0006](./0006-typescript-compiler-line.md) | TypeScript 编译器线 = 单一 TS7 原生主线（不跟随上游 TS6/tsrs 三实现） | accepted |
| [ADR-0007](./0007-windows-electron-reactivation.md) | Windows 恢复 Electron 腿（macOS 保持 Swift） | superseded（macOS Electron 移出见 [ADR-0008](./0008-remove-macos-electron-keep-linux.md)；Linux Electron 保留部分由 [ADR-0009](./0009-remove-linux-electron-windows-only.md) 取代；无账号约束部分由 [ADR-0010](./0010-minimal-web-account-login.md) 取代） |
| [ADR-0008](./0008-remove-macos-electron-keep-linux.md) | 彻底移除 macOS Electron，保留 Linux Electron | superseded（Linux Electron 保留部分由 [ADR-0009](./0009-remove-linux-electron-windows-only.md) 取代；macOS Electron 移除仍成立） |
| [ADR-0009](./0009-remove-linux-electron-windows-only.md) | 彻底移除 Linux Electron（Electron 仅 Windows） | accepted |
| [ADR-0010](./0010-minimal-web-account-login.md) | 最小官方 web 账号登录闭环（仅 local 来源） | superseded（来源限制见 [ADR-0011](./0011-trusted-remote-account-login.md)） |
| [ADR-0011](./0011-trusted-remote-account-login.md) | 受信任的远程实例独立登录，凭据保存在对应主机 | accepted |

> 注：ADR-0007 中「无账号」产品约束已由 [ADR-0010](./0010-minimal-web-account-login.md) 取代（仅该产品面；Windows 恢复 Electron 与其余约束继续有效）；ADR-0007 正文保持 2026-12-15 历史不变。

> 注：ADR-0004 的「`browser` 桥 Swift-only A 桥白名单登记」条款已随 Windows Electron 恢复（[ADR-0007](./0007-windows-electron-reactivation.md)、design 23）被取代：`browser` 现由 macOS Swift 与 Windows Electron 两侧注册，不在白名单；ADR-0004 正文保持 2026-11-10 历史不变，现行载体与通道见 [design 28](../client/28-remote-browser.md) §3/§7 与 [design 23](../desktop/23-windows-support.md) §3。

## 何时写 / 不写

- 写：跨包或跨域边界、协议/形态取舍、发布/平台范围、治理流程；影响超过一个 design 或一个包。
- 不写：单包内部实现细节（放 design / 代码注释）、进度与验收（owning design / TODO / checklists）、可机械核对的清单（单源脚本）。
- 模板：[`_template.md`](./_template.md)。
