# 进度文档

查当前契约和已知限制时进入所属设计，查未排期计划时进入 TODO。验收证据随对应 PR 或发布保留。 [设计索引](../design/INDEX.md) · [文档标准](../AGENTS.md)

## 文件与所有权

| 文件 | 用途 |
|---|---|
| [TODO.md](./TODO.md) | 按上游、平台、功能和工程领域记录未排期工作，每项给触发、范围和退出条件 |
| [macOS sidecar 架构重构计划](./sidecar-refactor-plan.md) | 工程待办 D§9 的模块职责、迁移顺序和验收标准 |
| [electron-frozen.md](./electron-frozen.md) | Electron 范围登记（Windows 激活；macOS 与 Linux Electron 已移除）、共享契约、禁用面和复活流程 |
| [deviations.md](./deviations.md) | 冻结前的双 flavor 差异，例外按文件内的维护规则处理 |
| [STATUS.md](./STATUS.md) | 停用声明 |

## 更新流程

1. 新计划按阻塞来源放入 TODO。开始实施后将确认的契约和取舍写入所属设计，TODO 留仍开放的触发条件。
2. 已解决或已裁决停止的计划从 TODO 收口，设计保留仍成立的限制。发布差异归 CHANGELOG，执行证据随变更保留。
3. 引用计划用 `TODO.md A§N` 等稳定编号，历史偏差用其编号。条目新增或移除时核对设计、清单与源码注释中的引用，并执行文档链接检查。 [文档验证](../AGENTS.md#5-文档变更流程)
