# 采集待机进程指标

## 定位进程

从原生窗口找 Swift 壳、目标 WebContent、Node sidecar 及 SSH 的 PID。核实 WebContent 属于当前窗口，避免把另一个 WKWebView 或旧进程的读数加进来。App 启动、窗口恢复或 WebContent 重启后重新确认。保存 PID、进程启动时间、显示刷新率、低电量模式和 AC/电池状态。 [宿主日志与可见性](../../../../docs/design/desktop/25-macos-swift-native-shell.md)

```sh
chamber_trace_dir=$(mktemp -d /tmp/chamber-standby.XXXXXX)
ps -axo pid=,ppid=,lstart=,comm= | rg 'dsh-chamber|WebKit.WebContent|/node$|/ssh$'
pmset -g batt
pmset -g
xcrun clang -std=gnu11 -O2 -Wall -Wextra \
  .agents/skills/chamber-perf-debug/scripts/sample-process.c \
  -o "$chamber_trace_dir/sample-process"
# 填入已确认的 PID。在目标状态稳定后测 20 个 3 s 窗
"$chamber_trace_dir/sample-process" 3 20 \
  "${chamber_shell_pid:?}" "${chamber_web_pid:?}" "${chamber_sidecar_pid:?}" \
  > "$chamber_trace_dir/hidden-active-editor.csv"
```

进程计数器做相邻快照差分。CSV 里的 `start_epoch_ms`、`end_epoch_ms` 可和状态日志对齐，`wall_s` 用 Mach 单调时钟计算，`cpu_s` 将 `ri_user_time` 与 `ri_system_time` 的差值按 `mach_timebase_info` 转为秒。采样器检查进程起始计数，PID 退出或复用时停止该次采集。SDK 或运行环境缺少 V6 能量字段时仍可读 CPU 和唤醒。 [XNU 进程字段填充](https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/bsd_kern.c#L1187-L1209) · [XNU Mach CPU 时间](https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/task.c#L6380-L6393)

| 指标 | 窗口归一化 |
|---|---|
| CPU，占一核百分比 | `100 * sum(cpu_s) / sum(wall_s)`，多线程可以超过 100% |
| 中断唤醒和 package idle 唤醒每秒 | 分别用 `sum(interrupt_wakes)`、`sum(package_wakes)` 除以 `sum(wall_s)`。另看逐窗峰值与重复周期 |
| 进程能量和平均功率 | `sum(energy_nj) / 1e9` 为 J。`sum(energy_nj) / (sum(wall_s) * 1e6)` 为 mW，分子和分母都只纳入有能量计数的窗。整机功率另取设备级计量 |
| 物理内存占用 | `footprint_mib` 是快照的 MiB，比较同工况稳定值与随时间的斜率 |

```sh
awk -F, 'NR > 1 {
  t[$1] += $4; cpu[$1] += $5; irq[$1] += $7; pkg[$1] += $8
  if ($10 != "") { energy[$1] += $10; energyTime[$1] += $4 }
}
END {
  for (pid in t) {
    mw = energyTime[pid] > 0 ? sprintf("%.3f", energy[pid] / (energyTime[pid] * 1e6)) : "NA"
    printf "pid=%s wall_s=%.2f cpu_pct=%.3f irq_per_s=%.2f pkg_per_s=%.2f power_mw=%s\n",
      pid, t[pid], 100 * cpu[pid] / t[pid], irq[pid] / t[pid], pkg[pid] / t[pid], mw
  }
}' "$chamber_trace_dir/hidden-active-editor.csv"
```

## 固定窗口相位

先用壳事件 `dsh-chamber:shell-visibility` 记录 `{visible, occluded, active}` 与时间点。下面的观察器只在状态边沿记一行。用独立一轮确认编辑器与原生焦点，然后关闭 Inspector，在同样状态重录功耗。每窗对应一个相位，切相位的窗标出来。前台无流式可作对照。问题若只在隐藏时出现，保持同 PID、同激活状态，分别测编辑器持有焦点和 Tab 移焦后再隐藏，另留可见遮挡、隐藏且应用失活两组。取数时退出 rAF 探针和录屏。 [窗口事件契约](../../../../packages/renderer/src/shell-visibility.ts)

```js
globalThis.chamberPhaseTrace?.abort()
globalThis.chamberPhaseTrace = new AbortController()
window.addEventListener('dsh-chamber:shell-visibility', event => {
  console.log({
    epochMs: Date.now(),
    ...event.detail,
    editorFocused: Boolean(document.activeElement?.closest('[data-composer-input]')),
  })
}, { signal: chamberPhaseTrace.signal })
// 记录状态后调用 chamberPhaseTrace.abort()
```

若高唤醒集中在一个 PID，重走该相位另拍栈。按以下方式分开做计数和定位，在采样输出中找重复热栈。Swift 的 `CVDisplayLink`、WebKit `OpacityCaretAnimator` 会引导做焦点对照。若热点在 sidecar 定时器或 SSH，按秒统计 `session/list`、被动 `session/follow`、重连和日志，核对它们是否贴着唤醒的周期发生。

先看各个 CSV 窗的计数，再解释整段平均值。持续高值优先追固定时钟或渲染线程，孤立尖峰按 `start_epoch_ms` 和 `end_epoch_ms` 对照壳日志中的页面派发，并核对 WebContent 的 CPU 是否同窗上升。此前一轮修复后，30 秒内 158 次唤醒中的 147 次落在三个 3 秒窗里，最大窗与运行时及更新状态派发重合。用定向推送或调用栈进一步验证归因。 [页面派发路径](../../../../macos/Sources/DSHChamber/MainWindowController.swift)

```sh
/usr/bin/sample "${chamber_shell_pid:?}" 8 1 -file "$chamber_trace_dir/hidden-swift.txt"
rg -n 'CVDisplayLink|OpacityCaretAnimator|RemoteLayerTreeDrawingAreaProxy' "$chamber_trace_dir/hidden-swift.txt"
```

## 验证与交付

此前同一台机器在隐藏且仍激活时，Swift 进程约 144.11 次中断唤醒每秒。保持状态只移除编辑器焦点后是 0.85 次每秒。这个对照定位到光标相关路径。释放原生第一响应者的实验虽然同样降了数字，却会把复显后的首键插到草稿开头。复测焦点修复时，在草稿 `aqb` 中把插入点放在 `q` 和 `b` 之间，立即复显并按 `p`。验证正文归属、选区和结果是否为 `aqpb`，也记录唤醒是否复现。 [Swift 窗口控制器](../../../../macos/Sources/DSHChamber/MainWindowController.swift) · [后台与恢复](../../../../docs/design/runtime/14-sleep-background.md)
