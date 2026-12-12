# 采集原生交互性能

## 复现路径和进程

跑当前 Swift .app。比较改动时确保 renderer、sidecar 与 .app 对应各自的源码，重启后核对壳日志与实际加载的资源。固定显示器、窗口尺寸、刷新率和电源模式。真实跨服路径选择 A、B 两个来源各一条已知会话。先双向热回访，再单独跑首次跟随、冷挂载或 ⌘Tab 后第一次切换。同源对照选体量相近的正文。记录来源、会话、正文规模、是否已有缓存及实际 `visible`、`occluded`、`active`。 [原生装配](../../../../docs/checklists/acceptance/gui-acceptance-checklist.md) · [Swift 检查器入口](../../../../docs/design/desktop/25-macos-swift-native-shell.md#511-调试模式发布态可开检查器)

定位卡在原生或 WebContent 时，先从 Activity Monitor 对上应用及 WebKit 进程，再查 PID。WebContent 可由系统进程管理器启动，单看 PPID 容易串到其他 WebKit 应用。用 `sample` 覆盖实际复现时间，看反复出现的调用路径，再回到同一次操作的 Timelines 时间窗对应。脚本、GC、强制布局和绘制可在 Safari Web Inspector 分开读。采栈和无检查器下的体验复核各跑一次。

```sh
chamber_trace_dir=$(mktemp -d /tmp/chamber-interaction.XXXXXX)
ps -axo pid=,ppid=,comm= | rg 'dsh-chamber|WebKit.WebContent|/node$|/ssh$'
# 填入已确认属于目标窗口的 WebContent PID，采样开始后复现一次操作
/usr/bin/sample "${chamber_web_pid:?}" 8 1 -file "$chamber_trace_dir/webcontent.txt"
```

## 一次切换的时间线

将仓库的脚本粘贴进 Web Inspector 控制台，填入该模式下的有效刷新率。启动后把焦点交还给被测窗口，再真实点击一次目标会话行。每次等正文出现或记录超时，自动结束后保存 `[perfProbe]` 输出。连续快切另采一轮，探针的待观察目标会被后一次点击替换。探针按帧查目标 DOM，并包装了页面的查询和存储方法，测长尾时两组用相同探针配置。 [交互探针](../../../../scripts/perf/render-interaction-probe.js)

```js
__perfProbe.arm('warm-A-to-B', 9000, { refreshHz: 60, sessionClicks: true })
// 等自动报告后，读取该页的揭示标记
performance.getEntriesByType('mark')
  .filter(entry => entry.name.startsWith('dsh:app:view-'))
  .map(({ name, startTime }) => ({ name, startTime }))
// 一组完成后恢复 DOM 和 Storage 原型及事件监听
__perfProbe.dispose()
```

| 指标 | 计算与解读 |
|---|---|
| 事件排队 `queueMs` | 捕获监听开始的 `performance.now() - event.timeStamp`。这是 WebKit 事件派发等待估计，输入尚未送达页面时结合录屏或原生事件读数 |
| 页面揭示 | 同一次选择的 `dsh:app:view-reveal:<source>` 减 `dsh:app:view-request:<source>`。这是页面提交的选择到揭示间隔，快速往返要按本次请求和目标来源配对 |
| `targetViewMs`、`transcriptMs` | 点击捕获到 rAF 首次观察到已揭示目标壳、目标会话正文节点。空会话、被替换或超时可能得到 `null`，保留各自原因 |
| 帧间隔 | 相邻 rAF 时间戳之差。保留 `frameP95`、`frameMax` 和帧数，短卡顿在 Timelines 另截点击后 0–2 s。探针的 `missedRefreshSlots` 是以给定刷新周期折算的估计 |
| 真实绘制 | 录屏对准目标会话与输入栏，查首个可读帧、空白帧、闪色和旧内容交接。若需报毫秒，记录录屏帧率及其时间分辨率 |
| 工作量 | 在目标调用处数 DOM 读写、通知订阅者、observer 回调、实际重渲染数。探针的 `qsaCalls` 只计 `Document.querySelectorAll`，`renderCounters` 随当前构建有无计数器而定 |

页面时间点用 `performance.timeOrigin + 相对毫秒` 对齐壳日志和录屏。同一页面内的耗时直接相减，采栈的采样占比用作热点线索。若点击排队上升，向点击**之前**的恢复任务找。若选择及时而揭示慢，分开记录正文到达、composer 尺寸计算、首块挂载与贴底。 [标记定义](../../../../packages/renderer/src/perf-marks.ts)

## 定位侧栏与揭示开销

侧栏越切越卡时，数一次发布唤醒的壳、来源分组和行。检查隐藏壳订阅、是否复用同一滚动容器和每行是否重复读取来源状态。用深处滚动位置复现几何开销，并区分放置导航、重新绑定插件和定位搜索行的耗时。 [侧栏可见订阅](../../../../packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-painted.ts) · [侧栏定位](../../../../packages/dsh-chamber-client-ui-sidebar/src/client/navigation-placement.ts)

切回应用才慢时，比首个操作与同会话稳态操作。沿 `visible`、`occluded`、`active` 找回前台边沿，量恢复回调扫描的会话数和发出的请求数。已读处理从屏上会话追，事实刷新按来源核对。 [页面注意力](../../../../packages/renderer/src/page-attention.ts) · [通知投影](../../../../packages/renderer/src/app-hooks/use-notifications.ts)

闪烁时记录选中的来源、屏上来源和正文会话各自切到新值的时刻。快切 A→B→A 放大迟到回调，单次慢切找引入空白的提交。正文一直在屏时，检查主题属性和列宽是否在相邻帧反复写入。 [揭示逻辑](../../../../packages/renderer/src/app-hooks/use-view-reveal.ts) · [来源与热会话发布](../../../../packages/renderer/src/host/view-store.ts)

## 首键和滚动竞态

下面的控制台片段用于一次 `p` 键实验。在有选区的隔离草稿中用原生键盘只按一次，观察文本及插入位置。键已经派发却没有 `input` 时查看焦点和所属来源。页面连 `keydown` 都没收到时，转用录屏和原生焦点轨迹。重跑前重新安装片段。

```js
globalThis.chamberFirstKey?.stop()
globalThis.chamberFirstKey = (() => {
  const abort = new AbortController()
  const trace = { timeOrigin: performance.timeOrigin }
  const options = { capture: true, signal: abort.signal }
  const owner = event => ({
    source: event.target?.closest?.('[data-instance]')?.dataset.instance,
    session: event.target?.closest?.('[data-conversation-session]')?.dataset.conversationSession,
  })
  document.addEventListener('keydown', event => {
    if (!event.isTrusted || event.key !== 'p' || event.metaKey || event.ctrlKey || trace.key) return
    const at = performance.now()
    trace.key = { at, queueMs: Math.max(0, at - event.timeStamp), ...owner(event) }
  }, options)
  document.addEventListener('input', event => {
    if (!event.isTrusted || !trace.key || trace.input || !event.target?.closest?.('[data-composer-input]')) return
    const at = performance.now()
    trace.input = { at, keyToInputMs: at - trace.key.at, ...owner(event) }
    requestAnimationFrame(() => {
      trace.keyToNextRafMs = performance.now() - trace.key.at
    })
  }, options)
  return { trace, stop: () => abort.abort() }
})()
// 操作后读取 chamberFirstKey.trace，再调用 chamberFirstKey.stop()
```

追右栏回底时，在 `ChatReading` 的写入点及既有 scroll metrics 出口记 `performance.now()`、来源和会话、触发原因、`scrollTop`、`scrollHeight`、`clientHeight` 和跟随状态。把 `wheel`、首次实际位移、尺寸通知、历史回填、最后一次写入放在同一轨迹。WebKit 可能先位移再派发滚轮事件，按实际顺序读。距离底部的像素值为 `floor - clamp(scrollTop, 0, floor)`，其中 `floor = max(0, scrollHeight - clientHeight)`，WebKit 弹性滚动期间据此裁剪。插入老历史前后分别取同一个可见 `data-chat-flow-key` 的行顶减容器顶，计算锚点偏移差。另跑自动跟随、主动跳转和换源，辨认各路径的滚动归属。量帧成本时移除额外几何读数。 [滚动补丁](../../../../packages/renderer/scripts/vendor-interaction-patches.mjs) · [阅读状态机补丁](../../../../packages/renderer/scripts/vendor-patches.mjs)

## 验证与交付

从同一次交互插入单项对照。侧栏深处空隙的锚点定位曾在 1,700 行夹具中从 1,510 次几何读取降到 12 次，因此下一步是在原生窗口验证命中真行、按偏移对齐和滚轮接手。热会话另一次同窗双 SSH 配对各 8 次，同步恢复中位时间 35 ms 降至计时粒度内的 0 ms，16 次均正确贴底。这个结果归于同步落位开销，整次切换另报点击到正文和最长间隔。

按 A/B/B/A 交错热路径，冷路径恢复同一初始状态。每组留原始值、样本数、p50、极差和最大值。样本足够看尾部时再报 p95，注明分位算法。以一次会话切换为一个交互样本，每次的帧分布另记在该次窗口内。偏离窗口相位或未命中目标的样本带原因留存，避免把相位差写成优化收益。

启动本身慢时可拆壳日志 `[perf] boot` 和侧车日志 `[perf] sidecar`，关注 `sidecarSpawned`、`controlPlaneReady`、`firstFrame`、`pageReady`。前两类日志各从自己的进程启动计时，跨进程用日志时间戳对齐。收集器的 `firstFrame` 指文档提交，`pageReady` 指页面握手。收集器会退出并重启目标应用，适用于已授权重启的隔离测试实例。 [启动收集器与命令](../../../../scripts/perf/collect-boot.mjs)
