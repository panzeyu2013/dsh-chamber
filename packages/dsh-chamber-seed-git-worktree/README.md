# @dsh-chamber/dsh-chamber-seed-git-worktree

实例内 Git worktree 宿主域（[design 08](../../docs/design/plugins/08-git-worktree-plugin.md)）：`gitWorktree/*` 的保守本地操作——快照、分支候选、创建/删除与安全校验。

## 契约与边界

- 只在源仓库内 `.agents/worktrees` 池操作；不推送/拉取、不改远端。
- 动作 fail-closed：路径/参数校验失败即拒绝。
- 不成为控制面/桌面的执行面：只分发与挂行。

## 主要模块

- `src/core.ts` / `core-ops-create.ts` / `core-git-runner.ts` — 操作编排与 git 调用。
- `src/core-snapshot.ts` 合并并发轮询，管理发现缓存、扫描时限及工作树行的生成。
- `src/core-source.ts` 校验宿主快照，沿委派关系判断归档会话及后代。
- `src/core-occupancy.ts` 判断工作区和运行会话的目录占用，区分快照展示与删除前的复核。
- `src/core-validation.ts` / `core-parse.ts` / `core-errors.ts` 负责校验、解析与错误分类。
- `src/host-api/workspace-registry.ts` 读取默认环境。主目录决定 Git 行归属，删除时同时检查其他工作区的附加目录。
- `src/enter-record.ts` / `src/host-api/session-records.ts` 负责上游 `plugin:worktree/entered` 载荷与私有插件记录写入（见 design 08 §4.2）。

开放项/已知限制见 owning design 的「已知限制」段与 [TODO](../../docs/progress/TODO.md)。
