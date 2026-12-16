/**
 * update-store.ts module-level restart recovery-rule tests (design 11) —
 * node:test, no DOM.
 *
 * The module restart single-flight (mirroring the main process) is deliberately NOT
 * reset when main ACCEPTED a restart ({ok:true} — quitAndInstall armed). It MUST
 * release when a PUSHED state proves the restart failed, or every later click would
 * be silently refused until an app reload. Failure proof per the recovery rule: the
 * push carries restartFailureText (main keeps phase `downloaded`), or the phase left
 * {downloaded, downloading} toward 'error'/'up-to-date' (belt). The module needs no
 * DOM; tests install a fake window.dshChamber.update BEFORE importing a fresh module
 * instance (query-cache-busted) and drive the rule through the onChanged push.
 *
 * Coverage: the「检查更新」invoke is module single-flight (one bridge edge per
 * click across N-ctx shells), the page runs no discovery, and the snapshot mirrors
 * the shell-pushed phases (checking → available/up-to-date/error).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { UpdateState, UpdateSurface } from '../../src/ambient/update-bridge.d.ts'
import { updateCheckDisabled, updateRestartAvailable } from '../../src/client/update-gate.ts'

/** The rendered snapshot revision every confirmation in this suite echoes. */
const REVISION = 1

/** A completed-download state (the phase a restart arm requires). */
function downloadedState(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    phase: 'downloaded', currentVersion: '0.2.2', latestVersion: '0.3.0', channel: 'stable',
    revision: REVISION,
    downloadPercent: 100, installBlockedReason: null, error: null, ...overrides,
    releaseUrl: 'https://github.com/panzeyu2013/dsh-chamber/releases/tag/v0.3.0',
  }
}

/** Fake UpdateSurface with a recordable push (the store's onChanged sink). */
function fakeUpdateSurface(): {
  surface: UpdateSurface & { restartCalls: number; downloadRevisions: number[]; restartRevisions: number[] }
  push: (state: UpdateState) => void
} {
  let changed: ((state: UpdateState) => void) | null = null
  const surface: UpdateSurface & { restartCalls: number; downloadRevisions: number[]; restartRevisions: number[] } = {
    restartCalls: 0,
    downloadRevisions: [],
    restartRevisions: [],
    onChanged(listener: (state: UpdateState) => void): () => void {
      changed = listener
      return () => { changed = null }
    },
    async state(): Promise<UpdateState> {
      return downloadedState()
    },
    async check(): Promise<{ ok: true } | { ok: false; error: string }> {
      return { ok: true }
    },
    async download(revision: number): Promise<{ ok: true } | { ok: false; error: string }> {
      surface.downloadRevisions.push(revision)
      return { ok: true }
    },
    async restartAndInstall(revision: number): Promise<{ ok: true } | { ok: false; error: string }> {
      surface.restartCalls += 1
      surface.restartRevisions.push(revision)
      return { ok: true }
    },
    async openReleasePage(): Promise<{ ok: true } | { ok: false; error: string }> {
      return { ok: true }
    },
  }
  const push = (state: UpdateState): void => {
    assert.notEqual(changed, null, 'the bridge onChanged subscription must be attached before a push')
    changed?.(state)
  }
  return { surface, push }
}

/** Fresh module instance (the store is a module-level singleton). */
function freshStore(): Promise<typeof import('../../src/client/update-store.ts')> {
  return import(`../../src/client/update-store.ts?case=${Math.random().toString(36).slice(2)}`)
}

/** Install the fake surface as the page bridge; returns the cleanup. */
function installUpdateSurface(surface: UpdateSurface): () => void {
  ;(globalThis as Record<string, unknown>).window = { dshChamber: { update: surface } }
  return () => { delete (globalThis as Record<string, unknown>).window }
}

async function waitHydrated(store: typeof import('../../src/client/update-store.ts')): Promise<void> {
  const deadline = Date.now() + 2_000
  while (store.getUpdateState() === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.notEqual(store.getUpdateState(), null, 'the store hydrates from the fake surface')
}

test('restart recovery rule: a pushed state carrying restartFailureText releases the module gate', async () => {
  const { surface, push } = fakeUpdateSurface()
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    // The main process ACCEPTS the restart ({ok:true} = quitAndInstall armed):
    // the module gate is deliberately NOT reset (armed-forever-quit) — a
    // second click in the quit window is refused.
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true })
    assert.equal(surface.restartCalls, 1)
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: false, error: 'restart already in progress' })
    // A pushed state proving the restart FAILED — main keeps phase
    // `downloaded` and rides the one-shot restartFailureText carry — must
    // release the gate so the in-place retry goes through.
    push(downloadedState({ restartFailureText: 'Cannot read [path]' }))
    assert.equal(store.getUpdateState()?.restartFailureText, 'Cannot read [path]', 'the push updates the snapshot')
    const retry = await store.requestUpdateRestart(REVISION)
    assert.equal(retry.ok, true, 'a failure-carrying push must release the module gate for an in-place retry')
    assert.equal(surface.restartCalls, 2)
  } finally { cleanup() }
})

test('restart recovery rule: a plain downloaded push WITHOUT a failure keeps the gate armed', async () => {
  const { surface, push } = fakeUpdateSurface()
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true })
    assert.equal(surface.restartCalls, 1)
    // A plain downloaded re-push (no restartFailureText, phase stays
    // `downloaded`): not a failure proof — the armed-forever-quit semantics
    // keep the single-flight held until the actual quit.
    push(downloadedState())
    const again = await store.requestUpdateRestart(REVISION)
    assert.deepEqual(again, { ok: false, error: 'restart already in progress' },
      'a plain downloaded push must NOT release the gate (the quit is still expected)')
    assert.equal(surface.restartCalls, 1)
  } finally { cleanup() }
})

test('restart recovery rule: a pushed phase error releases the module gate (belt leg)', async () => {
  const { surface, push } = fakeUpdateSurface()
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true })
    assert.equal(surface.restartCalls, 1)
    // The phase left `downloaded` toward 'error' — a restart failure by the
    // belt rule (normally unreachable while armed, harmless when not armed).
    push(downloadedState({ phase: 'error', downloadPercent: null, error: 'Cannot read [path]' }))
    const retry = await store.requestUpdateRestart(REVISION)
    assert.equal(retry.ok, true, 'an error-phase push must release the module gate')
    assert.equal(surface.restartCalls, 2)
  } finally { cleanup() }
})

test('restart recovery rule: a pushed up-to-date phase releases the module gate (belt leg)', async () => {
  const { surface, push } = fakeUpdateSurface()
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true })
    assert.equal(surface.restartCalls, 1)
    // up-to-date is equally a failure proof under the recovery rule (a
    // downloaded state is final for this version; leaving it means the
    // restart flow died and a fresh check owns the section now).
    push(downloadedState({ phase: 'up-to-date', latestVersion: null, downloadPercent: null, releaseUrl: null }))
    const retry = await store.requestUpdateRestart(REVISION)
    assert.equal(retry.ok, true, 'an up-to-date push must release the module gate')
    assert.equal(surface.restartCalls, 2)
  } finally { cleanup() }
})

test('native (Sparkle) phase pushes hydrate the same snapshot the Electron path consumes', async () => {
  const { surface, push } = fakeUpdateSurface()
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    // Shell reports the native downloading phase: no percentage (null) — the
    // snapshot must carry it as-is so UpdateSection renders the indeterminate row.
    push(downloadedState({ phase: 'downloading', downloadPercent: null, installBlockedReason: null }))
    assert.equal(store.getUpdateState()?.phase, 'downloading')
    assert.equal(store.getUpdateState()?.downloadPercent, null)
    // downloaded → the restart action is offered and maps to the surface call
    // (the same requestUpdateRestart the Electron path uses).
    push(downloadedState({ phase: 'downloaded', downloadPercent: 100, installBlockedReason: null }))
    assert.equal(store.getUpdateState()?.phase, 'downloaded')
    assert.equal(updateRestartAvailable(store.getUpdateState()?.phase, store.getUpdateState()?.installBlockedReason ?? null), true)
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true })
    assert.equal(surface.restartCalls, 1)
    // installing is a distinct native phase: no second restart affordance, and
    // the single-flight stays armed (the app is being replaced, not failed).
    push(downloadedState({ phase: 'installing', installBlockedReason: null }))
    assert.equal(store.getUpdateState()?.phase, 'installing')
    assert.equal(updateRestartAvailable(store.getUpdateState()?.phase, null), false)
    // failed → error + sanitized text, releasing the restart gate for retry.
    push(downloadedState({ phase: 'error', downloadPercent: null, error: 'sparkle boom' }))
    assert.equal(store.getUpdateState()?.phase, 'error')
    assert.equal(store.getUpdateState()?.error, 'sparkle boom')
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true })
    assert.equal(surface.restartCalls, 2)
  } finally { cleanup() }
})

test('S-21: one「检查更新」invoke emits exactly one bridge check — N-ctx shells share the module gate', async () => {
  let checkCalls = 0
  const releases: Array<() => void> = []
  const { surface } = fakeUpdateSurface()
  surface.check = () => new Promise((resolve) => {
    checkCalls += 1
    releases.push(() => resolve({ ok: true }))
  })
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    const first = store.requestUpdateCheck()
    // 第二个 shell/第二次点击在 invoke 结算前：本地拒绝，绝不再发一条边。
    assert.deepEqual(await store.requestUpdateCheck(), { ok: false, error: 'check already in progress' })
    assert.equal(checkCalls, 1, 'S-21：一次点击恰一条 check edge（native 边绝不重复）')
    releases.shift()!()
    assert.deepEqual(await first, { ok: true })
    // invoke 结算即释放单飞（不是 restart 的 armed-forever）：下一次点击照常发出。
    const second = store.requestUpdateCheck()
    assert.equal(checkCalls, 2)
    releases.shift()!()
    assert.deepEqual(await second, { ok: true })
    // 桥抛错也必须释放单飞，否则一次故障会永久禁用按钮。
    surface.check = async () => { throw new Error('bridge boom') }
    assert.deepEqual(await store.requestUpdateCheck(), { ok: false, error: 'Error: bridge boom' })
    let recovered = 0
    surface.check = async () => { recovered += 1; return { ok: true } }
    assert.deepEqual(await store.requestUpdateCheck(), { ok: true })
    assert.equal(recovered, 1, '抛错后单飞复位：按钮可重试')
  } finally { cleanup() }
})

test('S-21: the page renders the shell-pushed phases (checking → available) and runs no discovery of its own', async () => {
  let checkCalls = 0
  const releases: Array<() => void> = []
  const extraCalls: string[] = []
  const { surface, push } = fakeUpdateSurface()
  surface.check = () => new Promise((resolve) => {
    checkCalls += 1
    releases.push(() => resolve({ ok: true }))
  })
  const realDownload = surface.download.bind(surface)
  surface.download = async (revision: number) => { extraCalls.push('download'); return realDownload(revision) }
  const realOpen = surface.openReleasePage.bind(surface)
  surface.openReleasePage = async (url: string) => { extraCalls.push('openReleasePage'); return realOpen(url) }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    const seen: string[] = []
    store.subscribeUpdateState(() => {
      const snapshot = store.getUpdateState()
      if (snapshot !== null) seen.push(snapshot.phase)
    })
    const pending = store.requestUpdateCheck()
    assert.equal(checkCalls, 1)
    // 壳的第一帧：checking —— 页面如实渲染，按钮门随之关闭（无法重入）。
    push(downloadedState({ phase: 'checking', latestVersion: null, downloadPercent: null, releaseUrl: null, installBlockedReason: null }))
    assert.equal(store.getUpdateState()?.phase, 'checking')
    assert.equal(updateCheckDisabled(store.getUpdateState()?.phase), true)
    releases.shift()!()
    assert.deepEqual(await pending, { ok: true })
    // 壳的结果帧：available —— 原生腿 installBlockedReason=null，页面直接给「更新」。
    push(downloadedState({ phase: 'available', installBlockedReason: null }))
    assert.equal(store.getUpdateState()?.phase, 'available')
    assert.equal(store.getUpdateState()?.latestVersion, '0.3.0')
    assert.equal(updateCheckDisabled(store.getUpdateState()?.phase), false)
    assert.deepEqual(seen, ['checking', 'available'], '页面相位序列 = 壳推送序列（无自有发现）')
    assert.deepEqual(extraCalls, [], '检查路径绝不触碰 download/openReleasePage 等其它面')
  } finally { cleanup() }
})

test('confirmation actions forward the rendered snapshot revision to the bridge', async () => {
  const { surface } = fakeUpdateSurface()
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    // design 11 §4：确认回答携带用户所见的 revision，主进程据此拒收过期回答——
    // store 必须原样转发该数字（不得重读快照或补默认值）。
    assert.deepEqual(await store.requestUpdateDownload(7), { ok: true })
    assert.deepEqual(surface.downloadRevisions, [7])
    assert.deepEqual(await store.requestUpdateRestart(9), { ok: true })
    assert.deepEqual(surface.restartRevisions, [9])
  } finally { cleanup() }
})

test('restart gate releases on a REFUSED bridge answer so the in-place retry can reach it', async () => {
  // The module gate must not stay armed after a refusal: main re-pushes the CURRENT snapshot on a
  // refused restart, but that snapshot carries no failure evidence (no restartFailureText, phase
  // still downloaded), so the store's push-recovery rule cannot release this gate — it must reset
  // on the refusal itself, or every later click stays a silent no-op until an app reload.
  const { surface } = fakeUpdateSurface()
  let calls = 0
  surface.restartAndInstall = async () => {
    calls += 1
    return calls === 1 ? { ok: false, error: 'no downloaded update to install' } : { ok: true }
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    assert.deepEqual(await store.requestUpdateRestart(1), { ok: false, error: 'no downloaded update to install' })
    assert.deepEqual(await store.requestUpdateRestart(1), { ok: true }, 'the refusal released the module gate')
    assert.equal(calls, 2)
  } finally { cleanup() }
})

test('a stalled download push releases the module gate so the retry reaches the bridge', async () => {
  const { surface, push } = fakeUpdateSurface()
  let releaseFirst: (() => void) | undefined
  const held = new Promise<void>((resolve) => { releaseFirst = resolve })
  let calls = 0
  surface.download = async (revision: number) => {
    surface.downloadRevisions.push(revision)
    calls += 1
    if (calls === 1) {
      await held
      return { ok: false, error: 'download stalled' }
    }
    return { ok: true }
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await waitHydrated(store)
    const pending = store.requestUpdateDownload(REVISION)
    // Main's watchdog declared the download stalled: it released its own single-flight, accepted a
    // retry at the CURRENT revision and pushed the failure kind. The module gate must follow.
    push(downloadedState({ phase: 'error', revision: 2, failureKind: 'download-network' }))
    releaseFirst?.()
    assert.deepEqual(await pending, { ok: false, error: 'download stalled' })
    assert.deepEqual(await store.requestUpdateDownload(2), { ok: true },
      'the stall push released the module gate so the retry can reach the bridge')
    assert.deepEqual(surface.downloadRevisions, [REVISION, 2])
  } finally { cleanup() }
})

test('restart arm expiry: an armed restart that never quits releases the gate and notifies the section', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface } = fakeUpdateSurface()
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    assert.notEqual(store.getUpdateState(), null, 'the store hydrates on microtasks')
    let expired = 0
    const unsubscribe = store.subscribeUpdateArmExpiry(() => { expired += 1 })
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true })
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: false, error: 'restart already in progress' })
    t.mock.timers.tick(store.RESTART_ARM_TIMEOUT_MS)
    assert.equal(expired, 1, 'the arm expiry notifies the section so busy can clear')
    const retry = await store.requestUpdateRestart(REVISION)
    assert.equal(retry.ok, true, 'an armed-but-never-quit restart must release the gate for retry')
    unsubscribe()
  } finally { cleanup() }
})

test('a confirmation the shell never answers is bounded (no permanent busy or gate)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface } = fakeUpdateSurface()
  const hanging = surface as unknown as { download: (revision: number) => Promise<never> }
  hanging.download = (revision: number) => {
    surface.downloadRevisions.push(revision)
    return new Promise<never>(() => { /* the shell never answers */ })
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    assert.notEqual(store.getUpdateState(), null, 'the store hydrates on microtasks')
    const pending = store.requestUpdateDownload(REVISION)
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    const result = await pending
    assert.equal(result.ok, false)
    assert.match(String((result as { error: string }).error), /timed out/)
    const second = store.requestUpdateDownload(REVISION)
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    await second
    assert.equal(surface.downloadRevisions.length, 2, 'the gate must be released after a hung invoke')
  } finally { cleanup() }
})


test('restart arm expiry: an installing phase keeps the gate armed (no false timeout)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface, push } = fakeUpdateSurface()
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    assert.notEqual(store.getUpdateState(), null, 'the store hydrates on microtasks')
    let expired = 0
    const unsubscribe = store.subscribeUpdateArmExpiry(() => { expired += 1 })
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true })
    push(downloadedState({ phase: 'installing' }))
    t.mock.timers.tick(store.RESTART_ARM_TIMEOUT_MS)
    assert.equal(expired, 0, 'installing means the quit is in flight: do not declare a timeout')
    t.mock.timers.tick(store.RESTART_ARM_TIMEOUT_MS)
    assert.equal(expired, 0, 'the arm keeps waiting while the install runs')
    assert.deepEqual(await store.requestUpdateRestart(REVISION),
      { ok: false, error: 'restart already in progress' },
      'the gate must stay armed during a real install')
    unsubscribe()
  } finally { cleanup() }
})


test('a late download answer after the invoke timeout cannot re-lock the gate', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface } = fakeUpdateSurface()
  // holder object: an assignment inside the Promise executor is invisible to flow narrowing
  const settler: { resolve: (() => void) | null } = { resolve: null }
  const slow = surface as unknown as { download: (revision: number) => Promise<{ ok: true }> }
  slow.download = (revision: number) => {
    surface.downloadRevisions.push(revision)
    return new Promise(resolve => { settler.resolve = () => resolve({ ok: true }) })
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    const first = store.requestUpdateDownload(REVISION)
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    const timedOut = await first
    assert.equal(timedOut.ok, false)
    assert.match(String((timedOut as { error: string }).error), /timed out/)
    settler.resolve?.()
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    const second = store.requestUpdateDownload(REVISION)
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    await second
    assert.equal(surface.downloadRevisions.length, 2,
      'the gate stays released: a host answer arriving after the timeout must not re-lock it')
  } finally { cleanup() }
})

test('a late restart ok after the invoke timeout neither arms the expiry nor re-locks the gate', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface } = fakeUpdateSurface()
  const settler: { resolve: (() => void) | null } = { resolve: null }
  const slow = surface as unknown as { restartAndInstall: (revision: number) => Promise<{ ok: true }> }
  slow.restartAndInstall = (revision: number) => {
    surface.restartCalls += 1
    surface.restartRevisions.push(revision)
    return new Promise(resolve => { settler.resolve = () => resolve({ ok: true }) })
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    let expired = 0
    const unsubscribe = store.subscribeUpdateArmExpiry(() => { expired += 1 })
    const first = store.requestUpdateRestart(REVISION)
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    const timedOut = await first
    assert.match(String((timedOut as { error: string }).error), /timed out/)
    settler.resolve?.()
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    t.mock.timers.tick(store.RESTART_ARM_TIMEOUT_MS)
    assert.equal(expired, 0, 'a timed-out invoke never armed the expiry')
    const retry = store.requestUpdateRestart(REVISION)
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    await retry
    assert.equal(surface.restartCalls, 2, 'the gate is released so the user can retry')
    unsubscribe()
  } finally { cleanup() }
})

test('P2-1: installing push cancels the 15s invoke race and keeps the attempt armed for the real host answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface, push } = fakeUpdateSurface()
  const settler: { resolve: (() => void) | null } = { resolve: null }
  surface.restartAndInstall = (revision: number) => {
    surface.restartCalls += 1
    surface.restartRevisions.push(revision)
    return new Promise(resolve => { settler.resolve = () => resolve({ ok: true }) })
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    assert.notEqual(store.getUpdateState(), null, 'the store hydrates on microtasks')
    let settled = false
    const pending = store.requestUpdateRestart(REVISION).then((result) => {
      settled = true
      return result
    })
    // G-04: main enters `installing` before awaiting the task-protection dialog.
    push(downloadedState({ phase: 'installing' }))
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    assert.equal(settled, false, 'installing cancels the 15s race: the dialog may wait arbitrarily long')
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    assert.equal(settled, false, 'still pending past a second window: no false timeout while installing')
    assert.deepEqual(await store.requestUpdateRestart(REVISION),
      { ok: false, error: 'restart already in progress' },
      'the module gate stays armed while task authorization waits')
    // User finally confirms after >15s: the real host answer settles the attempt.
    settler.resolve?.()
    assert.deepEqual(await pending, { ok: true })
    assert.deepEqual(await store.requestUpdateRestart(REVISION),
      { ok: false, error: 'restart already in progress' }, 'an accepted restart keeps the gate armed (as before)')
  } finally { cleanup() }
})

test('P2-1: authorization cancel (installing → plain downloaded push) releases the gate and returns the cancel result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface, push } = fakeUpdateSurface()
  let calls = 0
  const settler: { resolve: (() => void) | null } = { resolve: null }
  surface.restartAndInstall = (revision: number) => {
    calls += 1
    surface.restartCalls += 1
    surface.restartRevisions.push(revision)
    if (calls > 1) return Promise.resolve({ ok: true })
    return new Promise(resolve => { settler.resolve = () => resolve({ ok: false, error: 'update-tasks-cancelled' }) })
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    const pending = store.requestUpdateRestart(REVISION)
    push(downloadedState({ phase: 'installing' }))
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    // User cancels the task-protection dialog: updater restores phase downloaded with no new carry.
    push(downloadedState())
    settler.resolve?.()
    assert.deepEqual(await pending, { ok: false, error: 'update-tasks-cancelled' },
      'the real cancel answer is returned unchanged, never a timeout')
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true }, 'cancel released the gate for retry')
    assert.equal(calls, 2)
  } finally { cleanup() }
})

test('P2-1: authorization failure push (downloaded + restartFailureText) releases the installing attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface, push } = fakeUpdateSurface()
  let calls = 0
  const settler: { resolve: (() => void) | null } = { resolve: null }
  surface.restartAndInstall = (revision: number) => {
    calls += 1
    surface.restartCalls += 1
    surface.restartRevisions.push(revision)
    if (calls > 1) return Promise.resolve({ ok: true })
    return new Promise(resolve => { settler.resolve = () => resolve({ ok: false, error: 'task prepare failed' }) })
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    const pending = store.requestUpdateRestart(REVISION)
    push(downloadedState({ phase: 'installing' }))
    push(downloadedState({ restartFailureText: 'task prepare failed' }))
    settler.resolve?.()
    assert.deepEqual(await pending, { ok: false, error: 'task prepare failed' },
      'the real refusal is returned unchanged, never a timeout')
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true }, 'failure push released the gate for retry')
    assert.equal(calls, 2)
  } finally { cleanup() }
})

test('P2-1: a restart invoke that never reaches installing still times out at 15s and releases the gate', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface } = fakeUpdateSurface()
  surface.restartAndInstall = () => new Promise(() => { /* hung IPC, no installing push */ })
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    const pending = store.requestUpdateRestart(REVISION)
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    const timedOut = await pending
    assert.equal(timedOut.ok, false)
    assert.match(String((timedOut as { error: string }).error), /timed out/)
    surface.restartAndInstall = async () => ({ ok: true })
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true },
      'a real timeout without installing still releases the gate')
  } finally { cleanup() }
})

test('P2-1: a late restart refusal after the 15s timeout neither re-locks the gate nor arms expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { surface } = fakeUpdateSurface()
  let calls = 0
  const settler: { resolve: (() => void) | null } = { resolve: null }
  surface.restartAndInstall = () => {
    calls += 1
    surface.restartCalls += 1
    if (calls > 1) return Promise.resolve({ ok: true })
    return new Promise(resolve => { settler.resolve = () => resolve({ ok: false, error: 'late refusal' }) })
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    let expired = 0
    const unsubscribe = store.subscribeUpdateArmExpiry(() => { expired += 1 })
    const first = store.requestUpdateRestart(REVISION)
    t.mock.timers.tick(store.UPDATE_INVOKE_TIMEOUT_MS)
    const timedOut = await first
    assert.equal(timedOut.ok, false)
    assert.match(String((timedOut as { error: string }).error), /timed out/)
    settler.resolve?.()
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    t.mock.timers.tick(store.RESTART_ARM_TIMEOUT_MS)
    assert.equal(expired, 0, 'a late refusal after timeout never arms the expiry')
    assert.deepEqual(await store.requestUpdateRestart(REVISION), { ok: true }, 'the gate stays released for retry')
    assert.equal(calls, 2)
    unsubscribe()
  } finally { cleanup() }
})

function installRestartableSurface(surface: UpdateSurface) {
  const target = Object.assign(new EventTarget(), { dshChamber: { update: surface } })
  ;(globalThis as Record<string, unknown>).window = target
  return {
    ready: () => target.dispatchEvent(new Event('dsh-chamber:sidecar-ready')),
    cleanup: () => { delete (globalThis as Record<string, unknown>).window },
  }
}

test('a replacement sidecar invalidates an old query, respects a racing push and reuses the listener', async () => {
  const { surface, push } = fakeUpdateSurface()
  let attachments = 0
  const attach = surface.onChanged
  surface.onChanged = cb => { attachments++; return attach(cb) }
  const replies: Array<(state: UpdateState) => void> = []
  surface.state = () => new Promise(resolve => replies.push(resolve))
  const { ready, cleanup } = installRestartableSurface(surface)
  const store = await freshStore()
  try {
    const first = store.subscribeUpdateState(() => {})
    const second = store.subscribeUpdateState(() => {})
    assert.equal(replies.length, 1)
    ready()
    assert.equal(replies.length, 2)
    replies[0]!(downloadedState({ phase: 'error', revision: 98 }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(store.getUpdateState(), null, 'late reply from retired sidecar')
    push(downloadedState({ phase: 'available', revision: 2 }))
    replies[1]!(downloadedState({ phase: 'checking' }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(store.getUpdateState()?.phase, 'available')
    first()
    second()
    ready()
    assert.equal(store.getUpdateState(), null, 'old revision cannot be confirmed after restart')
    assert.equal(replies.length, 2, 'no outstanding read with no consumers')
    const unsubscribe = store.subscribeUpdateState(() => {})
    assert.equal(replies.length, 3)
    replies[2]!(downloadedState())
    await waitHydrated(store)
    assert.equal(store.getUpdateState()?.phase, 'downloaded')
    assert.equal(attachments, 1)
    unsubscribe()
  } finally { cleanup() }
})

test('a rejected update query retries on the next subscription without reattaching', async () => {
  const { surface } = fakeUpdateSurface()
  let calls = 0
  let attachments = 0
  const attach = surface.onChanged
  surface.onChanged = cb => { attachments++; return attach(cb) }
  surface.state = async () => {
    if (++calls === 1) throw new Error('ipc_not_ready')
    return downloadedState()
  }
  const cleanup = installUpdateSurface(surface)
  const store = await freshStore()
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, 1)
    const unsubscribe = store.subscribeUpdateState(() => {})
    assert.equal(calls, 2)
    await waitHydrated(store)
    assert.equal(attachments, 1)
    unsubscribe()
  } finally { cleanup() }
})

test('only explicit recovery from the replacement can disarm an accepted restart', async () => {
  const { surface } = fakeUpdateSurface()
  const { ready, cleanup } = installRestartableSurface(surface)
  const store = await freshStore()
  try {
    const unsubscribe = store.subscribeUpdateState(() => {})
    await waitHydrated(store)
    assert.equal((await store.requestUpdateRestart(1)).ok, true)
    surface.state = async () => downloadedState({ phase: 'installing' })
    ready()
    await waitHydrated(store)
    assert.equal(store.getUpdateState()?.phase, 'installing')
    assert.equal((await store.requestUpdateRestart(1)).ok, false)
    surface.state = async () => downloadedState({ restartFailureText: 'install failed' })
    ready()
    await waitHydrated(store)
    assert.equal((await store.requestUpdateRestart(1)).ok, true)
    assert.equal(surface.restartCalls, 2)
    unsubscribe()
  } finally { cleanup() }
})

test('a retired action finishing late cannot unlock the next download or restart', async () => {
  for (const action of ['download', 'restartAndInstall'] as const) {
    const { surface, push } = fakeUpdateSurface()
    let calls = 0
    const replies: Array<() => void> = []
    surface[action] = async () => {
      if (++calls > 2) return { ok: true }
      await new Promise<void>(resolve => replies.push(resolve))
      return { ok: false, error: 'superseded' }
    }
    const cleanup = installUpdateSurface(surface)
    const store = await freshStore()
    try {
      await waitHydrated(store)
      const run = action === 'download' ? store.requestUpdateDownload : store.requestUpdateRestart
      const prior = run(1)
      push(downloadedState({ phase: 'error', revision: 2, failureKind: 'download-network' }))
      const current = run(2)
      replies[0]!()
      await prior
      const duplicate = await run(2)
      replies[1]!()
      await current
      assert.equal(duplicate.ok, false, action)
      assert.equal(calls, 2)
    } finally { cleanup() }
  }
})
