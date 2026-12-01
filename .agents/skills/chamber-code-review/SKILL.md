---
name: chamber-code-review
description: Review dsh-chamber changes against their design and runtime behavior. Use for pull requests or requested working-tree reviews.
---

# 审查 dsh-chamber 变更

从改动路径找到所属设计和包契约，再读实现与调用方。PR 评审还要对照模板中的改动意图、影响面和验证证据。 [仓库约束](../../../AGENTS.md) · [设计索引](../../../docs/design/INDEX.md) · [PR 模板](../../../.github/PULL_REQUEST_TEMPLATE.md)

## 工作方法

1. **追实际行为。** 沿正常入口检查所有权、错误、异步取消、清理和回滚。跨包时确认执行权与事实来源的归属，新增公共方法要有消费者。涉及凭据时追到输入、日志、renderer 及存储，按根规则核对允许的凭据镜像。 [运行时边界](../../../AGENTS.md#runtime-boundaries) · [凭据规则](../../../AGENTS.md#hard-facts)
2. **检验测试能否发现回归。** 找出哪条断言会在缺陷存在时失败。修改预期值时核对旧行为为何变化，确认 fixture 确实走到被改的生产分支。核对结果对应的平台和最终变更。 [提交前验证](../chamber-pre-push/SKILL.md)
3. **核对文档和登记。** 契约改动在所属设计中检查「被否方案」。现行限制归所属设计，未排期计划归 TODO，解决的条目同步收口。上游触点按 PR 模板核对登记、生成视图和实际证据。人工核对译义、文档中的命令和默认值。 [评审义务](../../../docs/AGENTS.md#6-review-only-义务绿灯-满足) · [进度归属](../../../docs/progress/README.md)

## 验证与交付

优先报告有证据的缺陷。每条写清位置、触发条件、影响和可执行修法。按严重程度排列问题，把改进建议单独标明。末尾列实际复跑的命令、结果和未覆盖的工况。
