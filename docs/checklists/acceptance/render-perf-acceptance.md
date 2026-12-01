# 渲染/功耗性能验收（切会话、打字、空闲、遮挡）

本清单是 2026-11 渲染性能候选批的验收判据与取数方法的**可归档单源**；实现状态与逐项「已改/已证」记录在 PR 描述里，基线数值与判据阈值见下表。改动只有在重建后的真机 A/B 通过后才可标「已证」。

## 1. 判据（修前基线 → 通过线）

取数口径：`proc_pid_rusage`（CPU 按 mach ticks 换算、能量按 nJ），≥1 s 均值；采样窗必须同相位（同一 LPM 开关、同一刷新率、同一 AC/电池、无回合流式）。

| 指标 | 修前基线 | PASS | WARN |
|---|---|---|---|
| 切 3 个 session 的尖峰数（bursts） | 同窗口 8（4–6 次点击） | ≤4 | 5–6 |
| 切换段页面峰值 | 中位 2243 mW、最大 3611 mW | ≤1800 mW | ≤2600 mW |
| 切换段页面能量（37 s 窗口） | 6.76 mWh | ≤2.5 mWh | ≤4.0 mWh |
| 遮挡空闲页面功率 | 13.4 mW p50 | ≤15 mW | ≤30 mW |
| 遮挡空闲页面 CPU | 旧探针口径 0.18%（真实 ≈7.5%） | 记录项，不作判据 | — |
| 空闲（遮挡）页面能量占比 | 90 min 画像：84% 时间、≈13% 能量 | 记录项 | — |
| 真实使用负载 | 45 min：流式 64% 时间、≈87% 能量；页面平均 ≈1.9 W | 记录项 | — |

vendor 候选补丁（渲染器内的分级上屏、摘要门控、parse 缓存、modal 缓存收窄）的 A/B 协议单源 = [design 09 §3.6](../../design/client/09-client-plugin-runtime-loading.md)；默认口径（同机打/不打各 ≥3 次、以未打补丁版极差为噪声界、数值与条件随 PR 归档、无记录即未过）只约束后续新登记条目——2026-11-16/2026-11-29/2026-11-30 已准入的编辑组不补测、A/B 非发布前置，已录证据在条目 `reason`。

## 2. 四阶段交互窗口（脚本化）

前置：重建并启动本地构建的 app，窗口置前台，确认无回合在流式；记录相位事实（`pmset -g` 的 powermode/电池/最后一行）——相位不符时读数不可作判据。

页内渲染计数由仓库内的**控制台探针**取（不是 CLI 脚本）：把 [`scripts/perf/render-interaction-probe.js`](../../../scripts/perf/render-interaction-probe.js) 整段粘进 Web Inspector 控制台得到 `__perfProbe`；每段开始前 `__perfProbe.arm('<phase>', <段时长ms>)`，段结束自动打印 report（qSA / 每键存储写 / 帧分布 / 渲染计数；ghost 到期仅在 `{ ghosts: true }` 时采），把 `[perfProbe]` 的 console 输出（对象/JSON 导出）贴进证据。

CPU / 能量按 §1 的 `proc_pid_rusage` 口径在同一时间窗内采（≥1 s 均值）；采样器与其 JSON 随 PR 归档、不提交进仓库。

四段：① 前台静止 10 s（`arm('idle', 10000)`）→ ② 主输入框打 20 字再删、不发送 12 s（`arm('typing', 12000)`）→ ③ 点侧栏切 3 个 session 12 s（`arm('switch', 12000)`）→ ④ 切到别的 app（遮挡）10 s（`arm('occluded', 10000)`）。判据见 §1；四段 probe report 与 CPU/能量窗按相位对齐后汇总。

## 3. 渲染计数（Web Inspector，脚本测不到）

`scripts/perf/render-interaction-probe.js` 粘贴到控制台后：

```js
__perfProbe.arm('switch', 8000, { refreshHz: 120, sessionClicks: true })
__perfProbe.arm('typing', 15000)  // 15 s 内打 20 字再删；report 自动打印
```

填写本轮实际刷新率。首选直接点击另一来源的会话行，另采两方向暖会话、首次跟随、冷挂载和恢复后首次点击。记录 `clicks` 中输入等待、目标壳和正文首次帧，另外比较 `frameMax`、`missedRefreshSlots` 和 `frameP95`。只在查占位时打开 `ghosts`。用 `__perfProbe.dispose()` 结束探针。

## 4. 稀疏/后台相位（长窗）

- 遮挡：切到别的 app 10 s，页面功率应低于 §1 的修前线；
- 隐藏：⌘H 后 5 min，记录 `session/list`、`session/follow` 及进程唤醒。隐藏期的每源对账不开基线，可见性复检走低频兜底。空闲会话的进度探针仍可发送 `maxMessages: 1` 的 follow，恢复边沿补跑一次前台对账。
- 页面采样可在 Inspector 对照 `__dshChamberPageTickMode = 'raf' | 'timer' | 'off'`。移除覆盖值即恢复出货页的 250 ms 单帧采样。记录每进程唤醒、CPU 与 WebContent 能量。

## 5. 证据归档

- CPU/能量采样 JSON 与 probe 输出（console 对象/JSON 导出）随 PR 归档；**它们不提交进仓库**（体积与机器相关）。
- 设备/系统/刷新率/LPM/是否 AC 必须写进 PR 的 Validation；跨环境绝对值不可比。
- 未跑 A/B 时 Validation 必须写「未实测」，不得用静态推理代替。
