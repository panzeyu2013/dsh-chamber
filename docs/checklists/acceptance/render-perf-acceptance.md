# 渲染与功耗性能验收

主阶段为 acceptance。渲染、窗口恢复或链路行为变化时，由验证者在重建后的隔离 Swift .app 上逐项复现，证据随 PR 的 Validation 留存。准备两个真实 dsh 来源和固定的短、长测试会话。跨服使用实际 SSH 或 HTTP 链路。 [原生装配](./gui-acceptance-checklist.md) · [隔离 SSH 夹具](../../../scripts/gui-acceptance/fixtures/ssh-fixture.mjs)

## 1. 复现原生交互

| 场景 | 操作与验收结果 |
|---|---|
| 跨服切会话 | 点击另一来源的会话行，分别跑双向热回访、首次跟随和冷挂载。用同服等体量会话作对照。记录点击到选中、目标壳揭示、正文出现和输入可用。录屏核对首两秒的空白、主题闪烁和旧内容残留 |
| 连续切换与滚动 | 延迟 B 的历史 2 秒，点 B 后再点 C，确认侧栏可以接续选中，旧编辑器禁用，最终只有 C 接管主栏。再跑 A→B→A 和长侧栏深处的快切。正文出现后上滚、翻旧历史或跳转回合，核对侧栏锚点和正文阅读位置 |
| 切回与复显 | 用 ⌘Tab 切回，立即选择会话。在测试草稿中预置插入点和反向选区，分别在 ⌘H 复显后直接输入一个键。核对首键的会话归属、插入位置和最终草稿 |

用交互探针记录 `queueMs`、`sidebarSelectedMs`、`targetViewMs`、`transcriptMs`、`composerReadyMs`、`frameP95` 和 `frameMax`。后一次点击替代的样本保留 `superseded` 标记。每段用实际刷新率对齐页面、进程和录屏，正常前台的侧栏选中以两帧内为目标。探针结束后关闭 Inspector，重走交互确认绘制和键入。 [探针、时间点与回底归因](../../../.agents/skills/chamber-perf-debug/references/interaction.md)

## 2. 同工况对照

固定设备、系统、显示器刷新率、低电量模式、供电、窗口相位、会话体量、冷热状态与链路。热路径按 A/B/B/A 交错，冷路径恢复相同的起始状态。各记录单项热点、完整交互与基线波动。跨来源异步回归要覆盖快切、旧回调迟到、空会话和失败回落。 [跨来源揭示](../../design/control-plane/05-connection-manager.md) · [vendor 补丁的准入与对照](../../design/client/09-client-plugin-runtime-loading.md#36-vendor-源码补丁集构建期改写)

## 3. 待机与弱网

- 待机先测前台静止，再测至少 10 秒完全遮挡、至少 5 分钟隐藏。分别记录 `visible`、`occluded`、`active`、编辑器焦点与 PID。隐藏且仍激活时，在同一进程比较有、无编辑器焦点，另记失活对照。报告分进程 CPU、每秒唤醒、可用的能量值和逐窗尖峰。核对 `session/list`、`session/follow` 与复显首键。 [待机采样与计算](../../../.agents/skills/chamber-perf-debug/references/standby.md) · [后台相位契约](../../design/runtime/14-sleep-background.md)
- 弱网用正常来源作对照，在另一条实际链路上分别施加延迟、限速和短暂断连。对大历史冷开记录请求排队、开帧、正文首帧、草稿可用和恢复时间。核对链路恢复后的草稿、历史游标与阅读位置。 [弱网取证](../../../.agents/skills/chamber-perf-debug/references/weak-link.md) · [HTTP 请求预算](../../design/client/26-page-channel.md)

## 4. 功耗复测判据

按历史基线的操作、尖峰识别与窗口长度配对，以下阈值适用于该取数口径。页面能量和功率使用 WebContent 提供的进程能量计数。每窗至少 1 秒，静止段无流式回合。

| 指标 | 修前基线 | PASS | WARN |
|---|---|---|---|
| 切 3 个会话的尖峰数 | 同窗口 8（4–6 次点击） | ≤4 | 5–6 |
| 切换段页面峰值 | 中位 2243 mW，最大 3611 mW | ≤1800 mW | ≤2600 mW |
| 切换段页面能量（37 s 窗口） | 6.76 mWh | ≤2.5 mWh | ≤4.0 mWh |
| 遮挡空闲页面功率 | 13.4 mW p50 | ≤15 mW | ≤30 mW |
| 遮挡空闲页面 CPU、能量份额与长时流式负载 | 记录项 | — | — |

## 5. 归档可复核证据

随 PR 保存配对样本的动作、环境、数量、中位数、极差、时间窗、原始 CSV、探针输出和支撑归因的栈。记录错相、点击未命中和未覆盖工况。日志与录屏先脱敏。 [提交前验证](../../../CONTRIBUTING.md#提交前验证)
