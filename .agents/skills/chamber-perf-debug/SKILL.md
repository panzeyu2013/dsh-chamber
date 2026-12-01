---
name: chamber-perf-debug
description: Diagnose dsh-chamber performance and timing bugs on macOS Swift and WKWebView. Use for session or sidebar lag, first-key delay, transcript flicker or scroll jumps, idle wakeups, and degraded SSH or HTTP links.
---

# 定位 dsh-chamber 性能问题

用实际用户动作建立时间线。跨服卡顿点另一台服务器的会话行，用同服和热回访作对照。切回才慢就从 ⌘Tab 后第一个操作开始取数。正文闪烁和回底集中看初始帧与回填期。

## 工作方法

1. **分解等待。** 对齐事件派发、选择与揭示、正文出现、输入就绪。冷开加上请求排队、历史开帧和解码。先确定哪一段拉长，再采对应进程的栈或链路时间。
2. **选择采样方法。** 按下表读相应参考，执行其中的命令并记下起止点与样本条件。
3. **做单变量对照。** 固定显示与窗口状态、会话、缓存和链路。订阅开销先缩小发布范围，布局沿原所有者合并读写，异步回调按来源、会话或代际取消。若纯计算主导关键路径，再估算 worker 的传输和调度成本。

| 症状 | 取证起点 |
|---|---|
| 侧栏越切越卡、切回后首键慢、正文闪烁或突然贴底 | 采点击前后的帧、订阅与几何开销。回底沿最后一次坐标写入追所属会话。 [原生交互采样](references/interaction.md) |
| 隐藏后仍有 CPU 或频繁唤醒 | 先区分 Swift、WebContent 和 sidecar，固定同 PID 与窗口相位比较编辑器焦点。 [待机采样](references/standby.md) |
| 弱网迟迟出正文或牵连正常来源 | 分开量入队、开帧、传输、渲染和恢复，留一个未整形来源判断抢占。 [弱网取证](references/weak-link.md) |

## 验证与交付

保留原始读数、触发动作、调用栈和源码位置。单项收益用配对数据归因，端到端行为用真实原生入口复查可见帧、首键、草稿和阅读锚点。记录错相样本与仍待验证的解释。
