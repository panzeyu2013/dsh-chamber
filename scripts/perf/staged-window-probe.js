/**
 * 分级上屏 A/B 取数探针（页面控制台粘贴版，零依赖、零构建）。
 *
 * 协议单源：docs/design/client/09-client-plugin-runtime-loading.md §3.6「第二个构件」。
 * 用法：Safari → 开发 → 本机 → dsh-chamber，Console 粘贴本文件；
 *   1) __dshStagedProbe.start()      # 然后打开那个长会话，稳定后敲 10 个字
 *   2) __dshStagedProbe.stop()       # 停止采样
 *   3) copy(JSON.stringify(__dshStagedProbe.dump()))  # 存档到 PR
 * 打/不打两版各 10 次：不打 = globalThis.__dshChamberStagedWindow = false 后重开同一会话。
 * 判据：首行上屏 p95 与「首行后 1 s 内主线程最长洞」两项，打补丁版都要低于
 * 未打补丁版的同机重复测量噪声界。
 *
 * WebKit 约束：无 scheduler.postTask / requestIdleCallback / longtask 观测，
 * 洞采样用 50 ms setInterval 漂移，首行与按键用 rAF 对齐。
 */
(() => {
  const ROW_SELECTOR = '[data-chat-flow] [data-row-key]'
  const HOLE_INTERVAL_MS = 50
  const HOLE_THRESHOLD_MS = 8
  const state = { running: false, holes: [], keys: [], firstRowAt: null, startedAt: null }
  let holeTimer = null
  let lastTick = 0
  let firstRowObserver = null
  const onKeyDown = (event) => {
    if (!state.running) return
    const t0 = performance.now()
    const key = event.key
    requestAnimationFrame(() => {
      const frameAt = performance.now()
      setTimeout(() => {
        state.keys.push({ key, toFrameMs: +(frameAt - t0).toFixed(1), toTaskMs: +(performance.now() - t0).toFixed(1) })
      }, 0)
    })
  }
  const start = () => {
    state.running = true
    state.holes.length = 0
    state.keys.length = 0
    state.firstRowAt = null
    state.startedAt = performance.now()
    lastTick = performance.now()
    holeTimer = setInterval(() => {
      const now = performance.now()
      const drift = now - lastTick - HOLE_INTERVAL_MS
      if (drift > HOLE_THRESHOLD_MS) state.holes.push([+now.toFixed(1), +drift.toFixed(1)])
      lastTick = now
    }, HOLE_INTERVAL_MS)
    document.addEventListener('keydown', onKeyDown, true)
    firstRowObserver = new MutationObserver(() => {
      if (state.firstRowAt !== null) return
      if (document.querySelector(ROW_SELECTOR) === null) return
      state.firstRowAt = +(performance.now() - state.startedAt).toFixed(1)
    })
    firstRowObserver.observe(document.body, { childList: true, subtree: true })
    return 'probe started: open the long session now'
  }
  const stop = () => {
    state.running = false
    if (holeTimer !== null) clearInterval(holeTimer)
    holeTimer = null
    document.removeEventListener('keydown', onKeyDown, true)
    firstRowObserver?.disconnect()
    firstRowObserver = null
    return 'probe stopped: call dump()'
  }
  const quantile = (values, q) => {
    if (values.length === 0) return null
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
  }
  const dump = () => {
    const afterFirstRow = state.firstRowAt === null
      ? []
      : state.holes
        .filter(([at]) => at - state.startedAt >= state.firstRowAt && at - state.startedAt <= state.firstRowAt + 1000)
        .map(([, drift]) => drift)
    return {
      startedAt: state.startedAt,
      firstRowMs: state.firstRowAt,
      holes: state.holes.length,
      worstHoleMs: state.holes.reduce((worst, [, drift]) => Math.max(worst, drift), 0),
      worstHoleAfterFirstRowMs: afterFirstRow.reduce((worst, drift) => Math.max(worst, drift), 0),
      keyToFrameP95Ms: quantile(state.keys.map((entry) => entry.toFrameMs), 0.95),
      keyToTaskP95Ms: quantile(state.keys.map((entry) => entry.toTaskMs), 0.95),
      keys: state.keys,
      holeSamples: state.holes,
    }
  }
  globalThis.__dshStagedProbe = { start, stop, dump }
  return 'staged-window probe ready: __dshStagedProbe.start()'
})()
