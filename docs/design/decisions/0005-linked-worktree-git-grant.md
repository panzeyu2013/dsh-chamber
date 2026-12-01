# ADR-0005：默认本地 linked-checkout Git 授权

- 状态：deprecated（现行规则见 [design 08 §1](../plugins/08-git-worktree-plugin.md#1-边界与部署形态)）
- 日期：2026-11-30

## 背景

chamber 托管 host 以 `workspace-write` 运行；linked worktree 的 Git common dir 在会话 workspaceRoot 之外，上游 `@deepseek-ai/dsh-sandbox-policy-git` 只在会话目录是 linked worktree 顶层时把该 Git 目录注册为额外可写根。上游 worktree 服务会自行挂载该插件，但默认 web profile 不启用 worktree 服务；侧栏自建 checkout 因此默认无法 `git add/commit`。默认 profile 的真实缺口与 owner 边界见 [design 08 §1.9](../plugins/08-git-worktree-plugin.md) 与 [design 09 §3.5](../client/09-client-plugin-runtime-loading.md)。

## 决定

本地 Swift profile 的 startup overlay 增加第三条上游 row `chamber-sandbox-policy-git` → `@deepseek-ai/dsh-sandbox-policy-git`（无 config），由 sidecar 显式 `linkedWorktreeGitGrant` 打开；仅当 active runtime 的 dsh app manifest 声明 worktree 家族（或物理装包）时发出。bundle 已挂 worktree 服务、或 profile patch 已拥有该行/服务时跳过；远程/gateway/CLI/Electron/safe mode 不挂。chamber 不实现授权面，也不委派 seed 的 enter/remove。

## 被否方案

- chamber 自实现 grant 或包装上游插件：引入跨会话授权面与第二版本写点；默认挂载上游 composition 不是代做。
- 静态 `additionalWritableRoots` / 默认 `danger-full-access`：前者只覆盖已知仓库，后者无沙箱。
- 默认启用 forge/tool-worktree 整个 worktree 服务：面过大（archive cleanup、projection、agent 工具、默认 Git 写入权限），与 experimental/opt-in 原则冲突。
- 远程/gateway 同批挂载：远程 patch 插入与包 provisioning 是独立设计面，不能随本地 overlay 泄漏。
- 只文档提示用户启用 forge：默认用户仍无 Grant。

## 后果

- 正面：默认本地 profile 的 checkout 会话可 `git add/commit`；无需启用 experimental bundle。
- 安全面：Grant 覆盖该 checkout 共享的整个 Git 目录（含 hooks/config）；agent shell 可用普通 git 命令执行 worktree admin 操作，绕过 chamber 的 running/dirty/nested 守卫；上游 archive cleanup 仍可删除含嵌套树的父树。以上在 design 08 §6.4 登记，发布说明必须如实陈述。
- 覆盖缺口：远程 SSH（含 pve 多实例）、gateway、CLI、Electron、safe mode、旧运行时回退均无默认 Grant；远程是否为后续项需独立裁决。
- opt-out：用户 profile patch insert 一条同 id/name 的 `disabled: true` 行，planner 在生成本地 overlay 前跳过自身行（不是运行时覆盖；overlay 只补 profile 不拥有的 loader 身份）；没有实例内 UI 开关。upgrade 时按 [dsh-upgrade-checklist](../../checklists/upgrade/dsh-upgrade-checklist.md) 复验包仍在运行时闭包且仍是无 config 插件。
