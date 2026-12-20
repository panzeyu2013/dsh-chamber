# 检查清单阶段矩阵

每份清单归一个主阶段。跨阶段用链接找判据或步骤。 [文档地图](../INDEX.md)

## 阶段矩阵

| 阶段 | 触发 | 入口 | 退出证据 |
|---|---|---|---|
| commit | 本地改动待提交 | [贡献指南](../../CONTRIBUTING.md#提交前验证) · [验证选型](../../.agents/skills/chamber-pre-push/SKILL.md) | 按改动面验证，记录实际结果 |
| push / PR | 推送代码或更新 PR | [提交前验证](../../CONTRIBUTING.md#提交前验证) · [CI 配置](../../.github/workflows/ci.yml) · [PR 模板](../../.github/PULL_REQUEST_TEMPLATE.md) | 本机最终改动的全量结果与远端 CI 证据可复核 |
| release | 准备发行 | [发布清单](./release/release-checklist.md) · [打包闭包](./release/packaging-closure-checklist.md) | 版本、验证、产物和发布记录符合清单 |
| upstream upgrade | 升级 dsh pin 或维护上游触点 | [升级流程](./upgrade/dsh-upgrade-checklist.md) · [触点登记](./upgrade/upstream-touchpoints.md) · [双线 pin 对齐](./upgrade/pin-alignment-checklist.md) | 触点、锚点、pin 和回归验证通过，仍开放的问题归所属设计或 TODO |
| acceptance | UI、桥或远程行为变化 | [原生 GUI](./acceptance/gui-acceptance-checklist.md) · [远程浏览器](./acceptance/remote-browser-acceptance.md) · [会话事实](./acceptance/session-authority-calibration.md) · [渲染与功耗](./acceptance/render-perf-acceptance.md) | 自动与人工证据可复核，记录未覆盖的工况 |
| ops | 部署、回滚或故障处置 | [Gateway](../deploy/deploy-gateway.md) · [远程 dsh](../deploy/remote-dsh-instance.md) | 健康检查通过或按指引回滚 |
| maintenance | 发版或季度复核 | [文档地图](../INDEX.md) · [设计索引](../design/INDEX.md) · [工程质量四阶段复核](./engineering-quality.md) | 现行契约、清单入口和归档状态对齐 |

## 文件头部契约

清单标题后列主阶段、触发条件、负责人、目标时长、退出标准、自动化入口和证据位置。版本值从对应源文件读取。正文按依赖顺序排列步骤，链接判据来源，说明失败处置。 [文档标准](../AGENTS.md)

## 步骤写法

每步对应一条命令或一个可观察结果。脚本承担机械检查，清单承担执行顺序和人工证据。判据变更先改所属设计或单源，Electron 范围（Windows 激活；macOS 与 Linux Electron 已移除）以 [范围登记](../progress/electron-frozen.md) 为准。 [验证门登记](../../scripts/gates/registry/gate-surfaces.json) · [上游触点单源](../../scripts/upstream/registry/registry.json) · [范围登记](../progress/electron-frozen.md)

## 维护

新增、移除或调整清单时同步阶段矩阵和引用。发版或升级前试跑相关流程。生成块随其登记重建，清单链接用文档验证流程核对。 [文档验证](../AGENTS.md#5-文档变更流程)
