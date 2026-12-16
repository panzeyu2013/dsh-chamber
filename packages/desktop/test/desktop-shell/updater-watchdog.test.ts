/**
 * updater.ts (design 11) unit tests — part 4: the idle watchdogs added by the
 *  a check or download that goes silent becomes a
 * NAMED failure ('check-network' / 'download-network') instead of an endless
 * checking/downloading phase. electron-updater cannot be aborted, so a late
 * result from an abandoned attempt is handled explicitly.
 *
 * Sibling parts: updater.test.ts, updater-restart-install.test.ts.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeController, waitFor } from '../support/updater-harness.ts'

test('检查看门狗：feed 无响应 → check-network 命名失败，且迟到事件不复活旧检查', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 40 } })
  let settleOld: (value: unknown) => void = () => { throw new Error('old check gate was not installed') }
  fake.checkResult = new Promise((resolve) => { settleOld = resolve }) // feed 静默
  void controller.checkNow() // 不 await：该检查永远不会自己完成
  assert.equal(await waitFor(() => controller.state().phase === 'error'), true, '超时后必须离开 checking')
  const stalled = controller.state()
  assert.equal(stalled.failureKind, 'check-network')
  assert.match(stalled.error ?? '', /timed out after/)
  assert.equal(stalled.latestVersion, null)

  // 被放弃那次的迟到事件不得改写结果。
  fake.emit('update-available', { version: '9.9.9' })
  fake.emit('update-not-available')
  assert.equal(controller.state().phase, 'error', '超时检查的迟到事件必须被忽略')
  assert.equal(controller.state().latestVersion, null)

  // 下一次检查启动：旧 promise 尚未结算，旧事件仍被丢弃；旧 promise 结算后才恢复受理。
  let resolveNext: (value: unknown) => void = () => { throw new Error('next check gate was not installed') }
  fake.checkResult = new Promise((resolve) => { resolveNext = resolve })
  const next = controller.checkNow()
  assert.equal(fake.checkCalls, 2, 'the new check starts after the watchdog released the flight')
  fake.emit('update-available', { version: '9.9.9' })
  assert.equal(controller.state().phase, 'checking', 'old abandoned check events are still dropped')
  settleOld({})
  await new Promise((resolve) => setTimeout(resolve, 0))
  fake.emit('update-available', { version: '9.9.9' })
  resolveNext({})
  await next
  assert.equal(controller.state().phase, 'available')
  assert.equal(controller.state().latestVersion, '9.9.9')
  assert.equal(controller.state().failureKind, undefined, '新检查不得携带旧失败分类')
})

test('G-02: 新 check 启动后旧 checking/available/not-available/error 事件被丢弃', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 40 } })
  let settleOld: (value: unknown) => void = () => { throw new Error('old check gate was not installed') }
  fake.checkResult = new Promise((resolve) => { settleOld = resolve })
  void controller.checkNow()
  assert.equal(await waitFor(() => controller.state().phase === 'error'), true, 'old check times out')

  let settleNew: (value: unknown) => void = () => { throw new Error('new check gate was not installed') }
  fake.checkResult = new Promise((resolve) => { settleNew = resolve })
  const next = controller.checkNow()
  fake.emit('checking-for-update')
  fake.emit('update-available', { version: '8.8.8' })
  fake.emit('update-not-available')
  fake.emit('error', new Error('old check error'))
  const during = controller.state()
  assert.equal(during.phase, 'checking', 'old checking/available/not-available/error events must all be dropped')
  assert.equal(during.latestVersion, null)
  assert.equal(during.error, null)

  // Settling the abandoned promise (not the new one) only releases the suppression; the
  // new check's own events are accepted after that.
  settleOld({})
  await new Promise((resolve) => setTimeout(resolve, 0))
  fake.emit('checking-for-update')
  fake.emit('update-available', { version: '9.9.9' })
  assert.equal(controller.state().phase, 'available')
  assert.equal(controller.state().latestVersion, '9.9.9')
  settleNew({})
  await next
})

test('G-02: 旧 download-progress 不得写新代际', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 40 } })
  fake.emit('update-available', { version: '9.9.9' })
  let rejectOld: (error: Error) => void = () => { throw new Error('old download gate was not installed') }
  fake.downloadResult = new Promise((_resolve, reject) => { rejectOld = reject })
  const first = controller.download()
  assert.equal(await waitFor(() => controller.state().phase === 'error'), true, 'old download stalls')

  let resolveNew: (value: unknown) => void = () => { throw new Error('new download gate was not installed') }
  fake.downloadResult = new Promise((resolve) => { resolveNew = resolve })
  const retry = controller.download()
  fake.emit('download-progress', { percent: 77 })
  assert.equal(controller.state().phase, 'downloading')
  assert.equal(controller.state().downloadPercent, 0, 'old generation progress is dropped')

  rejectOld(new Error('old download failed'))
  assert.equal((await first).ok, false)
  await new Promise((resolve) => setTimeout(resolve, 0))
  fake.emit('download-progress', { percent: 33 })
  assert.equal(controller.state().downloadPercent, 33, 'current generation progress is accepted')
  fake.emit('update-downloaded', { version: '9.9.9' })
  resolveNew({})
  assert.deepEqual(await retry, { ok: true })
  assert.equal(controller.state().phase, 'downloaded')
})

test('下载看门狗：有进展不误杀，静默后按 idle 判 download-network', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 400 } })
  fake.emit('update-available', { version: '9.9.9' })
  fake.downloadResult = new Promise(() => {}) // 下载不返回，只有 progress 事件在动
  void controller.download()
  for (let index = 0; index < 4; index += 1) {
    fake.emit('download-progress', { percent: 10 * index })
    t.mock.timers.tick(100)
  }
  assert.equal(controller.state().phase, 'downloading', '有进展的下载不得被判停滞')
  t.mock.timers.tick(299)
  assert.equal(controller.state().phase, 'downloading', 'idle deadline has not elapsed')
  t.mock.timers.tick(51) // The next 250 ms watchdog sweep.
  assert.equal(controller.state().phase, 'error', '静默达到 idle 后的第一次扫描必须失败')
  assert.equal(controller.state().failureKind, 'download-network')
  assert.match(controller.state().error ?? '', /stalled for/)
})

test('下载看门狗：判停滞之后迟到的完成被接受（不隐藏真实成功）', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 40 } })
  fake.emit('update-available', { version: '9.9.9' })
  fake.downloadResult = new Promise(() => {})
  void controller.download()
  assert.equal(await waitFor(() => controller.state().phase === 'error'), true)
  fake.emit('update-downloaded', { version: '9.9.9' })
  assert.equal(controller.state().phase, 'downloaded', '迟到但真实的下载完成必须被接受')
  assert.equal(controller.state().latestVersion, '9.9.9')
})

test('看门狗不干扰正常路径：立即完成的检查与下载照常落相位', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 30_000 } })
  fake.checkResult = Promise.resolve({})
  await controller.checkNow()
  fake.emit('update-available', { version: '9.9.9' })
  fake.downloadResult = Promise.resolve({})
  const download = controller.download()
  fake.emit('download-progress', { percent: 55 })
  fake.emit('update-downloaded', { version: '9.9.9' })
  assert.deepEqual(await download, { ok: true })
  assert.equal(controller.state().phase, 'downloaded')
  assert.equal(controller.state().downloadPercent, 100)
  assert.equal(controller.state().failureKind, undefined)
})

test('下载看门狗：停滞判定后恢复必须撤回判定，且仍是受看门狗保护的（回归：复活后无人看表）', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 120 } })
  fake.emit('update-available', { version: '9.9.9' })
  fake.downloadResult = new Promise(() => {})
  void controller.download()
  assert.equal(await waitFor(() => controller.state().phase === 'error'), true)
  assert.equal(controller.state().failureKind, 'download-network')
  // 未中止的下载又发来分片：相位必须如实恢复且失败分类被清掉。
  fake.emit('download-progress', { percent: 42 })
  assert.equal(controller.state().phase, 'downloading')
  assert.equal(controller.state().downloadPercent, 42)
  assert.equal(controller.state().failureKind, undefined)
  // 恢复之后再次静默：必须**再次**被判停滞（计时器从未停表）。
  assert.equal(await waitFor(() => controller.state().phase === 'error', 120), true,
    '恢复后的再次静默必须重新落 error——否则页面会永远停在 downloading')
  assert.equal(controller.state().failureKind, 'download-network')
})


// --- 静默链、start 幂等与停滞待决（A2/A3/A6/C2） ---

/** 捕获 setTimeout 调用（不真正排程）：用例按记录的 ms/fn 手动驱动。
 *  注意：捕获期间不得再调用 waitFor（它内部依赖 setTimeout）。 */
function captureTimeouts(): { calls: { fn: () => void; ms: number }[]; restore: () => void } {
  const calls: { fn: () => void; ms: number }[] = []
  const real = globalThis.setTimeout
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    calls.push({ fn, ms: ms ?? 0 })
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>
  }) as unknown as typeof setTimeout
  return { calls, restore: () => { globalThis.setTimeout = real } }
}

/** 推进若干宏任务让 await 链落定（绝不依赖被捕获的 setTimeout）。 */
async function flushAsync(times = 2): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

test('A2 回归：checkForUpdates 永不 settle 时看门狗超时必须让 runCheck 返回，静默链继续排下一轮', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const { fake, controller } = makeController({
    deps: { updateIdleTimeoutMs: 40 },
    env: {
      DSH_DESKTOP_UPDATE_CHECK_INTERVAL_MS: '1000',
      DSH_DESKTOP_UPDATE_CHECK_MAX_BACKOFF_MS: '1000',
      DSH_DESKTOP_UPDATE_CHECK_JITTER: '0',
    },
  })
  fake.checkResult = new Promise(() => {}) // 永不 settle = electron-updater 对 in-flight check 去重
  controller.start()
  t.mock.timers.tick(15_000) // 15s 首检到点，走同一条 runScheduledCheck 腿
  await flushAsync()
  assert.equal(fake.checkCalls, 1)
  t.mock.timers.tick(40)
  await flushAsync()
  assert.equal(controller.state().phase, 'error', '看门狗必须落 check-network')
  assert.equal(controller.state().failureKind, 'check-network')
  // 修复前：runScheduledCheck 卡在 await runCheck()（checkForUpdates 永不 settle），
  // 下一轮永不 arm → checkCalls 永远停在 1（静默链死）。
  t.mock.timers.tick(1000)
  await flushAsync()
  assert.equal(fake.checkCalls, 2,
    '超时后 runCheck 必须返回，runScheduledCheck 必须继续排下一轮（修复前此处红）')
})

test('A2 回归：永不 settle 的检查不得让 checkNow 永久挂起，被放弃 promise 的迟到 reject 不得反噬', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 40 } })
  let rejectLate = null as ((error: Error) => void) | null
  fake.checkResult = new Promise((_resolve, reject) => { rejectLate = reject })
  // 空闲守卫必须显式释放：竞态赢家落定后，残留的 3s 定时器仍会占住事件循环，
  // 把整个文件拖到它到点（实测该文件因此多付约 3s），runner 的每文件预算白花。
  let idleGuard: ReturnType<typeof setTimeout> | undefined
  const outcome = await Promise.race([
    controller.checkNow().then((value) => ({ kind: 'resolved' as const, value })),
    new Promise<{ kind: 'hung' }>((resolve) => {
      idleGuard = setTimeout(() => resolve({ kind: 'hung' }), 3000)
    }),
  ]).finally(() => {
    if (idleGuard !== undefined) clearTimeout(idleGuard)
  })
  assert.deepEqual(outcome, { kind: 'resolved', value: { ok: true } },
    '看门狗超时后 runCheck 必须返回（修复前 checkNow 永久挂起）')
  assert.equal(controller.state().phase, 'error')
  assert.equal(controller.state().failureKind, 'check-network')
  // 被放弃 promise 的迟到 reject：必须被 no-op catch 消费（默认
  // --unhandled-rejections=throw 下，未处理拒绝会直接打崩测试进程）。
  rejectLate?.(new Error('late boom'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(controller.state().phase, 'error', '迟到 reject 不得改写状态')
})

test('A3 回归：到点的静默检查撞上在飞下载时必须重排一轮，不得吃掉静默链', async () => {
  const timers = captureTimeouts()
  try {
    const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 30_000 } })
    fake.checkResult = Promise.resolve({})
    controller.start()
    assert.equal(timers.calls.length, 1, 'start() 恰排一枚 15s 首检')
    assert.equal(timers.calls[0]!.ms, 15_000)
    // 首检到点并完成 → 排下一次；runCheck 内部的 watchdog 也是 setTimeout，会占位。
    timers.calls[0]!.fn()
    await flushAsync()
    assert.equal(fake.checkCalls, 1)
    const periodic = timers.calls[timers.calls.length - 1]!
    assert.ok(periodic.ms >= 480_000 && periodic.ms <= 720_000,
      '首检成功后必须排 600s 基准 ±20% 抖动（实际 ' + periodic.ms + '）')

    // 用户在周期内点「更新」：下载在飞，相位 downloading。
    fake.emit('update-available', { version: '9.9.9' })
    let settleDownload = null as ((value: unknown) => void) | null
    fake.downloadResult = new Promise((resolve) => { settleDownload = resolve })
    void controller.download()
    fake.emit('download-progress', { percent: 5 })
    assert.equal(controller.state().phase, 'downloading')

    // 周期到点：runCheck 因 downloadInFlight / 相位 downloading 早退——本次没跑成。
    const before = timers.calls.length
    periodic.fn()
    await flushAsync()
    assert.equal(fake.checkCalls, 1, '下载在飞时不得并发重查')
    // 修复前：runScheduledCheck 看到相位 downloading 直接 return，不 arm → 链死。
    assert.equal(timers.calls.length, before + 1,
      '本轮没跑成（下载在飞）必须仍排一轮 interval——修复前此处不 arm，静默链死')
    assert.ok(timers.calls[before]!.ms >= 480_000 && timers.calls[before]!.ms <= 720_000,
      '重排必须是一轮 interval（实际 ' + timers.calls[before]!.ms + '）')

    // 下载随后失败（底层 promise 也结算）→ 曾重排的一轮必须真的还能跑：链活着。
    fake.emit('error', new Error('download boom'))
    settleDownload?.({})
    await flushAsync()
    assert.equal(controller.state().phase, 'error')
    timers.calls[before]!.fn()
    await flushAsync()
    assert.equal(fake.checkCalls, 2, '碰撞轮之后静默链必须还活着（修复前停在 1）')
  } finally {
    timers.restore()
  }
})

test('A6 回归：start() 幂等——重复调用不重复挂焦点监听、不重置 15s 首检', () => {
  const timers = captureTimeouts()
  try {
    const focusEvents: string[] = []
    const app = {
      isPackaged: false,
      on(event: string) { focusEvents.push(event) },
      removeListener() {},
    }
    const { controller } = makeController({ deps: { app } })
    controller.start()
    controller.start()
    controller.start()
    assert.equal(focusEvents.filter((event) => event === 'browser-window-focus').length, 1,
      '重复 start() 不得重复 attach focus 监听（修复前 3 次）')
    assert.equal(timers.calls.length, 1, '重复 start() 不得重置/叠加 15s 首检')
    assert.equal(timers.calls[0]!.ms, 15_000)
  } finally {
    timers.restore()
  }
})

test('C2 回归：停滞判定不得放开检查排除——迟到的 update-not-available 不得覆盖 downloaded', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 120 } })
  fake.emit('update-available', { version: '9.9.9' })
  fake.downloadResult = new Promise(() => {}) // 底层 downloadUpdate() 仍在飞（无法中止）
  void controller.download()
  assert.equal(await waitFor(() => controller.state().phase === 'error'), true, '停滞必须落 error')
  assert.equal(controller.state().failureKind, 'download-network')
  // 修复前：停滞判定把 downloadInFlight 释放成 false，runCheck 门全开 → 这里会真起一次检查。
  const checksBefore = fake.checkCalls
  await controller.checkNow()
  assert.equal(fake.checkCalls, checksBefore,
    '停滞待决期间检查必须继续被排除（修复前此处 checkCalls 增长）')
  // 迟到的真实完成：相位必须落 downloaded 并保住 latestVersion。
  fake.emit('update-downloaded', { version: '9.9.9' })
  assert.equal(controller.state().phase, 'downloaded')
  assert.equal(controller.state().latestVersion, '9.9.9')
  // 那次并发检查的迟到 not-available 不得把它打回 up-to-date / 清空版本。
  fake.emit('update-not-available')
  assert.equal(controller.state().phase, 'downloaded', '迟到的 not-available 不得覆盖 downloaded')
  assert.equal(controller.state().latestVersion, '9.9.9',
    '已下载版本不得被清空（会丢「重启并安装」行与 before-quit 豁免）')
})

test('C2 回归：停滞后的用户显式 download() 重试仍放行，重试期间继续排除检查', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 120 } })
  fake.emit('update-available', { version: '9.9.9' })
  fake.downloadResult = new Promise(() => {})
  void controller.download()
  assert.equal(await waitFor(() => controller.state().phase === 'error'), true)
  assert.equal(controller.state().failureKind, 'download-network')
  // 显式重试必须放行（停滞待决不能堵住用户的重试），并重新武装看门狗。
  let rejectRetry = null as ((error: Error) => void) | null
  fake.downloadResult = new Promise((_resolve, reject) => { rejectRetry = reject })
  const retry = controller.download()
  assert.equal(fake.downloadCalls, 2, '停滞后的显式重试必须真的再次调用 downloadUpdate')
  const checksBefore = fake.checkCalls
  await controller.checkNow()
  assert.equal(fake.checkCalls, checksBefore, '重试在飞期间检查仍被单飞排除')
  rejectRetry?.(new Error('retry failed'))
  assert.deepEqual(await retry, { ok: false, error: 'retry failed' })
  // 重试失败结算 → 待决解除：相位 error + latestVersion，允许新一轮检查。
  await controller.checkNow()
  assert.equal(fake.checkCalls, checksBefore + 1, '重试结算后检查排除必须解除')
})

test('P3: an abandoned download generation rejection cannot overwrite a newer retry/downloaded state', async () => {
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 40 } })
  fake.emit('update-available', { version: '9.9.9' })
  let rejectFirst: (error: Error) => void = () => { throw new Error('first generation was not deferred yet') }
  fake.downloadResult = new Promise((_resolve, reject) => { rejectFirst = reject })
  const first = controller.download()
  assert.equal(await waitFor(() => controller.state().phase === 'error'), true, 'first generation stalls')
  assert.equal(controller.state().failureKind, 'download-network')
  // Explicit retry starts the next generation and succeeds.
  fake.downloadResult = Promise.resolve({})
  const retry = controller.download()
  fake.emit('update-downloaded', { version: '9.9.9' })
  assert.deepEqual(await retry, { ok: true })
  assert.equal(controller.state().phase, 'downloaded')
  // The abandoned generation rejects late: it must not flip downloaded back to error.
  rejectFirst(new Error('old generation failed late'))
  assert.deepEqual(await first, { ok: false, error: 'old generation failed late' })
  assert.equal(controller.state().phase, 'downloaded', 'stale catch must not overwrite the newer generation')
  assert.equal(controller.state().latestVersion, '9.9.9')
  assert.equal(controller.state().error, null)
})

test('A4/退避回归：focus/resume nudge 不得绕过当前 arm 的退避 delay（含抖动）', async () => {
  const timers = captureTimeouts()
  const { fake, controller } = makeController({
    deps: { updateIdleTimeoutMs: 30_000, random: () => 0.5 },
    env: {
      DSH_DESKTOP_UPDATE_CHECK_INTERVAL_MS: '1000',
      DSH_DESKTOP_UPDATE_CHECK_MAX_BACKOFF_MS: '60000',
      DSH_DESKTOP_UPDATE_CHECK_JITTER: '0.2',
    },
  })
  const realNow = Date.now
  let patched = false
  try {
    controller.start()
    assert.equal(timers.calls.length, 1, 'startup arms the 15s first check')
    assert.equal(timers.calls[0]!.ms, 15_000)
    fake.checkResult = Promise.reject(new Error('feed down'))
    timers.calls[0]!.fn() // 首检 15s 到点后完成（失败）
    await flushAsync(4)
    assert.equal(fake.checkCalls, 1)
    assert.equal(controller.state().phase, 'error')
    // 失败一次 → arm 的 delay = 2 × 1000ms（random=0.5 对称中点）。
    const base = Date.now()
    let now = base + 1_000
    Date.now = () => now
    patched = true
    controller.noteActivity('resume')
    await flushAsync(4)
    assert.equal(fake.checkCalls, 1, '退避期内 resume nudge 不得提前检查')
    controller.noteActivity('focus')
    await flushAsync(4)
    assert.equal(fake.checkCalls, 1, '退避期内 focus nudge 不得提前检查')
    now = base + 3_000
    controller.noteActivity('focus')
    await flushAsync(4)
    assert.equal(fake.checkCalls, 2, '当前 arm 的退避 delay 到点后 nudge 才允许再次检查')
  } finally {
    if (patched) Date.now = realNow
    timers.restore()
  }
})

test('P2-4 首检延迟门：start 的 15s 首检不得被 focus/resume 绕过', async () => {
  const timers = captureTimeouts()
  const { fake, controller } = makeController({ deps: { updateIdleTimeoutMs: 30_000 } })
  try {
    fake.checkResult = Promise.resolve({})
    controller.start()
    assert.equal(timers.calls.length, 1)
    assert.equal(timers.calls[0]!.ms, 15_000)
    controller.noteActivity('focus')
    controller.noteActivity('resume')
    await flushAsync(4)
    assert.equal(fake.checkCalls, 0, 'focus/resume before the first check must not bypass the 15s delay')
    assert.equal(controller.state().phase, 'idle')
    timers.calls[0]!.fn()
    await flushAsync(4)
    assert.equal(fake.checkCalls, 1, 'only the 15s timer starts the first check')
  } finally {
    timers.restore()
  }
})
