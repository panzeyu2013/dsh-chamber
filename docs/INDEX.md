# docs 文档地图

从任务进入维护该事实的文档。仓库范围以 [AGENTS.md](../AGENTS.md) 为准，文档放置、双语与引用规则见 [文档标准](./AGENTS.md)。

## 按任务查找

| 任务 | 入口 |
|---|---|
| 安装和使用桌面应用 | [用户指南](../README.md) |
| 搭开发环境、运行 API、构建 .app | [开发文档](./DEVELOPMENT.md) |
| 贡献、提交和评审 | [贡献指南](../CONTRIBUTING.md) · [Agent 技能](./AGENTS.md#7-与其它入口的关系) |
| 查验收、发布或上游升级步骤 | [清单阶段矩阵](./checklists/README.md) · [工程质量四阶段复核](./checklists/engineering-quality.md) |
| 定位原生交互卡顿、待机或弱网问题 | [性能排查技能](../.agents/skills/chamber-perf-debug/SKILL.md) |
| 部署服务器 | [Gateway 部署](./deploy/deploy-gateway.md) · [远程 dsh 实例](./deploy/remote-dsh-instance.md) |

## 设计和包职责

- 了解产品范围与跨包边界。 [设计总览](./design/01-overview.md) · [包职责](../AGENTS.md#runtime-boundaries)
- 按领域查现行契约、限制与归档设计。 [设计索引](./design/INDEX.md)
- 查跨域决策、取舍及替代关系。 [ADR 索引](./design/decisions/README.md)

## 计划与历史

- 查未排期计划及记录规则。 [TODO](./progress/TODO.md) · [进度索引](./progress/README.md)
- 查 Electron 范围登记（Windows 激活；macOS 与 Linux Electron 已移除）、共享契约和复活流程。 [范围登记](./progress/electron-frozen.md)
- 查冻结前的双 flavor 差异。 [历史偏差](./progress/deviations.md)

## 双语镜像

[README](./README.en-US.md) · [CONTRIBUTING](./CONTRIBUTING.en-US.md) · [DEVELOPMENT](./DEVELOPMENT.en-US.md) · [CHANGELOG](./CHANGELOG.en-US.md) · [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES.en-US.md) · [远程 dsh 实例](./deploy/remote-dsh-instance.en-US.md)
