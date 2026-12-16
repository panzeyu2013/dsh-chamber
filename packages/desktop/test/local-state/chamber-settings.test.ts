/**
 * chamber-settings.ts pure-logic tests (design 14 D7) — node:test, no electron.
 * Covers normalize / atomic round-trip / corrupt preservation / platform gates /
 * close-window decision / quit-risk (update exemption) / patch validation.
 *
 * settings-set → applySettingsPatch 行为族：installIpcHandlers
 * 装配 fake ctx/edges/registrar，叶 reject 与叶同步 throw 同汇于 catch 回滚
 * （{error} + keepAwake 反悔 + 绝不持久化 + settings-get 回旧值 + 无 push），
 * 叶 {ok:false,error} 原样 loud 返回；成功 = await 叶后 persist/commit/push。
 * fake ctx 未注入字段为 loud stub——误触未装配路径即抛错，绝不静默假通过。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CHAMBER_SETTINGS,
  MAX_SETTINGS_FILE_BYTES,
  MAX_SHORTCUTS_DOCUMENT_CHARS,
  closeToTrayRecoveryAvailable,
  computeSupported,
  decideMainWindowClose,
  launchAtLoginReconcileDecision,
  normalizeSettings,
  readSettingsFile,
  shouldHideToTray,
  shouldUpdaterQuitTakeOver,
  validatePatch,
  verifyLaunchAtLoginReadBack,
  writeSettingsFile,
  type ChamberSettings,
  type ChamberSettingsSupported,
} from '../../chamber-settings.ts';
import { applyDebugRuntime, installIpcHandlers, type ShellAssemblyCtx } from '../../shell-core.ts';
import { IPC_CHANNELS } from '../../ipc-events.ts';

test('historical settings restore explicit values, adopt defaults and rewrite privately', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-historical-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'chamber-settings.json');
  const fixture = readFileSync(new URL('../fixtures/historical/chamber-settings.json', import.meta.url));
  writeFileSync(file, fixture, { mode: 0o644 });

  const loaded = readSettingsFile(file);
  assert.equal(loaded.state, 'ok');
  assert.equal(loaded.notice, null);
  assert.equal(loaded.settings.keepAwake, true);
  assert.equal(loaded.settings.quitConfirmation, false);
  assert.deepEqual(loaded.settings.notifications, { ...DEFAULT_CHAMBER_SETTINGS.notifications, enabled: true });
  assert.equal(loaded.settings.shortcutsDocument, JSON.parse(fixture.toString()).shortcutsDocument);
  assert.deepEqual(readFileSync(file), fixture, 'reading preserves the historical document bytes');
  writeSettingsFile(file, loaded.settings);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readSettingsFile(file), loaded);
});

// ---------------------------------------------------------------------------
// S-E settings-set → applySettingsPatch 行为族（见文件头注记）。installIpcHandlers
// 全量注册但只 invoke settings 通道；未注入字段为 loud methodStub，误触即红。
// ---------------------------------------------------------------------------

type SettingsSetLeaves = Pick<ShellAssemblyCtx, 'setKeepAwake' | 'setLoginItem'>
  // debug 叶对「不关心调试模式」的既有用例可省；省略即 loud（误触调试路径立刻红）。
  & Partial<Pick<ShellAssemblyCtx, 'setDebugMode'>>

/** 注册体装配面（installIpcHandlers 参数类型——不 export 也可用 Parameters）。 */
type SettingsInstallDeps = Parameters<typeof installIpcHandlers>[0]

interface SettingsHarness {
  invoke(channel: string, payload: unknown): Promise<unknown>
  holder(): ChamberSettings
  persistCalls: ChamberSettings[]
  pushes: { channel: string; payload: unknown }[]
  keepAwakeCalls: boolean[]
  loginItemCalls: boolean[]
  debugCalls: boolean[]
}

/** methodStub：调用即抛的 loud stub（sidecar-ctx 同款——fake ctx 缺键的兜底）。 */
function settingsMethodStub(prefix: string): (..._args: never[]) => never {
  return new Proxy(
    function stub(): never {
      throw new Error('fake-ctx-unavailable:' + prefix);
    },
    {
      get(target, key) {
        const own = Reflect.get(target, key);
        if (own !== undefined) return own;
        if (key === 'apply' || key === 'bind' || key === 'call') {
          return Function.prototype[key as 'apply' | 'bind' | 'call'];
        }
        if (typeof key === 'string') return settingsMethodStub(prefix + '.' + key);
        return undefined;
      },
    },
  ) as (..._args: never[]) => never;
}

/**
 * 装配 installIpcHandlers（fake registrar/edges + 可注入叶的 fake ctx）并返回
 * settings 通道驱动面；每次调用独立 registrar/记录数组，测试间零共享。
 * persist 默认真实记录（spy），commit 更新 holder；opts 可覆写 persist/initial。
 */
function installSettingsHarness(
  leaves: SettingsSetLeaves,
  opts: {
    persist?: (next: ChamberSettings) => void | Promise<void>
    initial?: ChamberSettings
    /** 设置页能力门事实：betaUpdates 门 = Swift flavor + beta 通道开关（构建期 beta feed）。 */
    flavor?: 'electron' | 'swift'
    nativeBetaChannelSwitch?: boolean
    /** 宿主徽标 API 实测能力（computeSupported 第 5 参）。 */
    badgeCountApiAvailable?: boolean
    /** 宿主平台事实（默认 process.platform；徽标能力测试固定 win32）。 */
    platform?: NodeJS.Platform
  } = {},
): SettingsHarness {
  const persistCalls: ChamberSettings[] = [];
  const pushes: { channel: string; payload: unknown }[] = [];
  const keepAwakeCalls: boolean[] = [];
  const loginItemCalls: boolean[] = [];
  const debugCalls: boolean[] = [];
  let holder: ChamberSettings = { ...(opts.initial ?? DEFAULT_CHAMBER_SETTINGS) };
  const registry = new Map<string, (payload: unknown) => Promise<unknown> | unknown>();
  const persistImpl = opts.persist ?? ((next: ChamberSettings) => { persistCalls.push(next); });
  const harness: SettingsHarness = {
    invoke(channel, payload) {
      const handler = registry.get(channel);
      if (handler === undefined) throw new Error('fake-registrar: unknown channel ' + channel);
      return Promise.resolve(handler(payload));
    },
    holder: () => holder,
    persistCalls,
    pushes,
    keepAwakeCalls,
    loginItemCalls,
    debugCalls,
  };

  const ctxReal: Record<string, unknown> = {
    hostFacts: {
      flavor: opts.flavor ?? 'electron',
      controlPlaneUrl: 'http://127.0.0.1:1',
      platform: opts.platform ?? process.platform,
      trayPresent: () => true,
    },
    runtimeFacts: { dshVersion: () => null },
    settingsIO: {
      current: () => holder,
      commit: (next: ChamberSettings) => {
        holder = next;
      },
      persist: persistImpl,
    },
    isQuitting: () => false,
    // beta 通道开关事实（ShellAssemblyCtx）：缺省 false = 不可用（安全的一侧）。
    nativeBetaChannelSwitch: opts.nativeBetaChannelSwitch === true,
    setKeepAwake: leaves.setKeepAwake,
    setLoginItem: leaves.setLoginItem,
    // 叶片注入即记录：debug 副作用路径（含「空块补丁不得驱动腿」）必须可观测。
    setDebugMode: async (enabled: boolean) => {
      debugCalls.push(enabled);
      const leaf = leaves.setDebugMode;
      if (leaf === undefined) throw new Error('fake-ctx-unavailable:setDebugMode');
      return leaf(enabled);
    },
    // 装配期订阅（先订阅后 start 契约）：空实现即可（sidecar-ctx 同款）。
    updateController: { subscribe: () => {} },
    // 嵌套解构的顶层键必须存在（空对象 = 子键 undefined）；settings 路径不触碰。
    sshPluginTargets: {},
  };
  const ctx = new Proxy(ctxReal as object, {
    get(target: Record<string, unknown>, key: string | symbol) {
      if (typeof key === 'symbol') return undefined;
      if (key in target) return target[key];
      return settingsMethodStub(String(key));
    },
  }) as unknown as SettingsInstallDeps['ctx'];

  const edges = {
    rendererPush(channel: string, payload: unknown) {
      pushes.push({ channel, payload });
      return true;
    },
    onSystemResume() {},
    onMainWindowShown() {},
    badgeCountApiAvailable: () => opts.badgeCountApiAvailable ?? true,
  } as unknown as SettingsInstallDeps['edges'];

  installIpcHandlers({ ipc: { handle: (channel, handler) => registry.set(channel, handler) }, edges, ctx });
  return harness;
}

/** settings-get 结果里的 settings 部分（旧/新值断言用）。 */
function settingsOf(result: unknown): ChamberSettings {
  return (result as { settings: ChamberSettings }).settings;
}

test('concurrent Swift patches merge after the earlier persistence succeeds', async () => {
  const writes: ChamberSettings[] = [];
  let firstWriteStarted!: () => void;
  let releaseFirstWrite!: () => void;
  const started = new Promise<void>(resolve => { firstWriteStarted = resolve; });
  const finish = new Promise<void>(resolve => { releaseFirstWrite = resolve; });
  const harness = installSettingsHarness({
    setKeepAwake: () => {},
    setLoginItem: () => ({ ok: true }),
  }, {
    flavor: 'swift',
    persist: async next => {
      writes.push(next);
      if (writes.length === 1) {
        firstWriteStarted();
        await finish;
      }
    },
  });
  const first = harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { windowCloseBehavior: 'quit' } });
  const second = harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { quitConfirmation: false } });
  await started;
  try {
    assert.equal(writes.length, 1);
    assert.notEqual(harness.holder().windowCloseBehavior, 'quit');
  } finally {
    releaseFirstWrite();
  }
  await Promise.all([first, second]);
  assert.equal(writes.length, 2);
  assert.equal(writes[1]?.windowCloseBehavior, 'quit');
  assert.equal(harness.holder().quitConfirmation, false);
});
test('S-E settings-set: keep-awake 叶 reject（Swift 异步 leg 失败）→ 回滚 + 绝不持久化 + settings-get 回旧值 + {error}', async () => {
  const harness = installSettingsHarness({
    // Swift flavor 形态：async 叶 reject（与 Electron 同步 throw 同一 catch 路径）。
    setKeepAwake: async (enabled: boolean): Promise<void> => {
      harness.keepAwakeCalls.push(enabled);
      throw new Error('swift-edge-ui-unavailable:setKeepAwake:no-window');
    },
    setLoginItem: async (enabled: boolean) => {
      harness.loginItemCalls.push(enabled);
      return { ok: true as const };
    },
  });
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { keepAwake: true } });
  assert.deepEqual(resp, { ok: false, error: 'settings apply failed' });
  // 反悔叶被调用（新值应用 + 回滚到旧值）；login-item 未被触碰。
  assert.deepEqual(harness.keepAwakeCalls, [true, false]);
  assert.deepEqual(harness.loginItemCalls, []);
  // 绝不持久化 + holder/查询回旧值 + 失败无 push。
  assert.equal(harness.persistCalls.length, 0);
  assert.equal(settingsOf(await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null)).keepAwake, false);
  assert.equal(harness.pushes.length, 0, '失败路径不得推送 settings-changed');
});
test('S-E settings-set: keep-awake 叶同步 throw（Electron 宿主腿形态）→ 同一回滚路径（await 吸收同步失败）', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: (enabled: boolean): void => {
      harness.keepAwakeCalls.push(enabled);
      throw new Error('powerSaveBlocker start failed');
    },
    setLoginItem: async (enabled: boolean) => {
      harness.loginItemCalls.push(enabled);
      return { ok: true as const };
    },
  });
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { keepAwake: true } });
  assert.deepEqual(resp, { ok: false, error: 'settings apply failed' });
  assert.deepEqual(harness.keepAwakeCalls, [true, false]);
  assert.equal(harness.persistCalls.length, 0);
  assert.equal(settingsOf(await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null)).keepAwake, false);
});
test('S-E settings-set: login-item 叶 {ok:false,error} → error 原样 loud 返回 + keepAwake 反悔 + 绝不持久化 + 旧值', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async (enabled: boolean): Promise<void> => {
      harness.keepAwakeCalls.push(enabled);
    },
    setLoginItem: async (enabled: boolean) => {
      harness.loginItemCalls.push(enabled);
      // Swift legs 诚实错误（no-bundle/unavailable/apply-failed）原样进 {error}。
      return { ok: false as const, error: 'swift-edge-ui-unavailable:setLoginItem:no-bundle' };
    },
  });
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, {
    patch: { keepAwake: true, launchAtLogin: true },
  });
  // renderer 看到与 Electron applyLaunchAtLogin 失败同形的 {error}（文案源属宿主）。
  assert.deepEqual(resp, { ok: false, error: 'swift-edge-ui-unavailable:setLoginItem:no-bundle' });
  // keepAwake 先应用后反悔；login-item 失败未应用故无反悔调用。
  assert.deepEqual(harness.keepAwakeCalls, [true, false]);
  assert.deepEqual(harness.loginItemCalls, [true]);
  assert.equal(harness.persistCalls.length, 0, '失败绝不持久化');
  const get = await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal(settingsOf(get).keepAwake, false);
  assert.equal(settingsOf(get).launchAtLogin, false);
  assert.equal(harness.pushes.length, 0);
});
test('S-E settings-set: 成功路径（async 叶）→ persist 深合并一次 + commit + push + settings-get 新值', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async (enabled: boolean): Promise<void> => {
      harness.keepAwakeCalls.push(enabled);
    },
    setLoginItem: (enabled: boolean) => {
      harness.loginItemCalls.push(enabled);
      return { ok: true as const };
    },
  });
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, {
    patch: { keepAwake: true, launchAtLogin: true },
  });
  assert.equal('error' in (resp as object), false, '成功路径无 error');
  assert.equal(settingsOf(resp).keepAwake, true);
  assert.equal(settingsOf(resp).launchAtLogin, true);
  assert.deepEqual(harness.keepAwakeCalls, [true]);
  assert.deepEqual(harness.loginItemCalls, [true]);
  // persist 恰好一次、载荷为深合并后的完整对象（嵌套默认保留）。
  assert.equal(harness.persistCalls.length, 1);
  assert.equal(harness.persistCalls[0]!.keepAwake, true);
  assert.equal(harness.persistCalls[0]!.launchAtLogin, true);
  assert.deepEqual(harness.persistCalls[0]!.notifications, DEFAULT_CHAMBER_SETTINGS.notifications);
  // committed push（settings-changed）+ settings-get 回读新值。
  assert.deepEqual(harness.pushes.map((p) => p.channel), [IPC_CHANNELS.SETTINGS_CHANGED]);
  const get = await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal(settingsOf(get).keepAwake, true);
});
test('S-E settings-set: persist 失败 → 已应用副作用 await 反悔 + {error:settings persist failed} + holder 旧值', async () => {
  const harness = installSettingsHarness(
    {
      setKeepAwake: async (enabled: boolean): Promise<void> => {
        harness.keepAwakeCalls.push(enabled);
      },
      setLoginItem: async (enabled: boolean) => {
        harness.loginItemCalls.push(enabled);
        return { ok: true as const };
      },
    },
    { persist: () => { throw new Error('disk full'); } },
  );
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, {
    patch: { keepAwake: true, launchAtLogin: true },
  });
  assert.deepEqual(resp, { ok: false, error: 'settings persist failed' });
  // 反悔 await 两叶（keepAwake 反悔 + login-item 反悔）；holder 未被 commit。
  assert.deepEqual(harness.keepAwakeCalls, [true, false]);
  assert.deepEqual(harness.loginItemCalls, [true, false]);
  const get = await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal(settingsOf(get).keepAwake, false);
  assert.equal(settingsOf(get).launchAtLogin, false);
  assert.deepEqual(harness.holder(), DEFAULT_CHAMBER_SETTINGS);
});

/** settings-get 结果里的调试回读（缺省 = 本进程未应用过）。 */
function debugRuntimeOf(result: unknown): { inspectable: boolean; apiAvailable: boolean; reason?: string } | undefined {
  return (result as { debugRuntime?: { inspectable: boolean; apiAvailable: boolean; reason?: string } }).debugRuntime;
}

test('S-E settings-set debug: 开启成功 → 腿收 true + 回读如实入投影（含推送）+ 持久化 intent', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async () => {},
    setLoginItem: async () => ({ ok: true as const }),
    setDebugMode: async () => ({ inspectable: true, apiAvailable: true }),
  });
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { debug: { enabled: true } } });
  assert.equal('error' in (resp as object), false, '成功路径无 error');
  assert.deepEqual(harness.debugCalls, [true]);
  assert.equal(harness.persistCalls.length, 1);
  assert.equal(harness.persistCalls[0]!.debug.enabled, true);
  const get = await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal(settingsOf(get).debug.enabled, true);
  assert.deepEqual(debugRuntimeOf(get), { inspectable: true, apiAvailable: true });
  // 推送同样携带回读（settings-changed 是页面事实面的另一条通道）。
  const pushed = harness.pushes.at(-1)!.payload as Record<string, unknown>;
  assert.deepEqual(pushed.debugRuntime, { inspectable: true, apiAvailable: true });
});

test('S-E settings-set debug: 回读不是入参回声——宿主报未达成时投影如实带 reason', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async () => {},
    setLoginItem: async () => ({ ok: true as const }),
    // 腿「成功」但实测未达成（无窗/撤销失败形态）：意图仍持久化，事实必须如实。
    setDebugMode: async () => ({ inspectable: false, apiAvailable: true, reason: 'swift-edge-ui-unavailable:setDebugMode:no-window' }),
  });
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { debug: { enabled: true } } });
  assert.equal('error' in (resp as object), false, '成功路径无 error');
  assert.equal(harness.persistCalls[0]!.debug.enabled, true, '意图照常持久化');
  const get = await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.deepEqual(debugRuntimeOf(get), {
    inspectable: false,
    apiAvailable: true,
    reason: 'swift-edge-ui-unavailable:setDebugMode:no-window',
  });
});

test('S-E settings-set debug: 空块补丁 {debug:{}} 是 no-op——绝不驱动宿主腿（缺键载荷会被腿拒绝，意图丢失且记一次假失败）', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async () => {},
    setLoginItem: async () => ({ ok: true as const }),
    setDebugMode: async () => ({ inspectable: true, apiAvailable: true }),
  });
  // 先把调试模式打开（同一 harness 内：回读已存在）。
  await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { debug: { enabled: true } } });
  const before = harness.debugCalls.length;
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { debug: {} } });
  assert.equal('error' in (resp as object), false, '空块补丁是合法 no-op');
  assert.equal(harness.debugCalls.length, before, '空块不得调用调试叶');
  const get = await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal(settingsOf(get).debug.enabled, true, '持久值不变');
  assert.deepEqual(debugRuntimeOf(get), { inspectable: true, apiAvailable: true }, '回读不得被静默刷成 false');
});

test('S-E settings-set debug: 叶 throw → 反悔回旧值 + 绝不持久化 + {error}', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async () => {},
    setLoginItem: async () => ({ ok: true as const }),
    setDebugMode: async (enabled: boolean) => {
      if (enabled) throw new Error('swift-edge-unimplemented:setDebugMode');
      return { inspectable: false, apiAvailable: true };
    },
  });
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { debug: { enabled: true } } });
  assert.deepEqual(resp, { ok: false, error: 'settings apply failed' });
  assert.deepEqual(harness.debugCalls, [true, false], '应用新值 + 反悔旧值');
  assert.equal(harness.persistCalls.length, 0);
  const get = await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal(settingsOf(get).debug.enabled, false);
  // 反悔腿真的把宿主恢复成 false，所以回读是「关」这一**事实**（不是按 enabled 猜的
  // 回声）；UI 的 off 分类不渲染状态行，不会假装开过。
  assert.deepEqual(debugRuntimeOf(get), { inspectable: false, apiAvailable: true });
});

test('S-E settings-set debug: persist 失败 → 已应用副作用反悔 + holder 旧值', async () => {
  const harness = installSettingsHarness(
    {
      setKeepAwake: async () => {},
      setLoginItem: async () => ({ ok: true as const }),
      setDebugMode: async (enabled: boolean) => ({ inspectable: enabled, apiAvailable: true }),
    },
    { persist: () => { throw new Error('disk full'); } },
  );
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { debug: { enabled: true } } });
  assert.deepEqual(resp, { ok: false, error: 'settings persist failed' });
  assert.deepEqual(harness.debugCalls, [true, false]);
  assert.equal(harness.holder().debug.enabled, false);
});

test('S-E debug 回读汇：只把**事实字段**写进投影并推一次；空串原因按无原因归一', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async () => {},
    setLoginItem: async () => ({ ok: true as const }),
  });
  // true = 汇已装配（installIpcHandlers 恰一次的不变式）。
  assert.equal(applyDebugRuntime({ enabled: false, inspectable: true, apiAvailable: true, reason: '' }), true);
  const get = await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.deepEqual(debugRuntimeOf(get), { inspectable: true, apiAvailable: true },
    'enabled 是意图：绝不进投影；空串原因归一为「无原因」');
  const pushed = harness.pushes.at(-1)!.payload as Record<string, unknown>;
  assert.deepEqual(pushed.debugRuntime, { inspectable: true, apiAvailable: true }, '推送携带同一事实面');
  assert.equal('enabled' in (pushed.debugRuntime as object), false, '投影里出现 enabled 就是把意图混成事实');
});

test('S-E debug 回读汇：宿主意图与持久设置不一致 → 恰一次 loud 告警（一致则零告警）', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async () => {},
    setLoginItem: async () => ({ ok: true as const }),
  });
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    // 持久值默认 debug.enabled=false → 意图 false 一致，零告警。
    assert.equal(applyDebugRuntime({ enabled: false, inspectable: false, apiAvailable: true }), true);
    assert.deepEqual(warnings, [], '一致时不得告警（否则每次正常冷启都刷一行噪音）');
    // 宿主说「按 true 应用」而文件是 false = 真分叉 → 恰一次 loud。
    assert.equal(applyDebugRuntime({ enabled: true, inspectable: false, apiAvailable: true }), true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /调试回读的意图与持久设置不一致/);
  } finally {
    console.warn = original;
  }
  assert.ok(harness.pushes.length >= 2, '每次回读都推一次设置变更');
});

test('S-E settings-set：组合补丁里更早的叶失败 → 绝不触碰调试腿，也不物化 debugRuntime', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async () => {
      throw new Error('keep-awake leg failed');
    },
    setLoginItem: async () => ({ ok: true as const }),
    setDebugMode: async (enabled: boolean) => ({ inspectable: enabled, apiAvailable: true }),
  });
  const resp = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, {
    patch: { keepAwake: true, debug: { enabled: true } },
  });
  assert.deepEqual(resp, { ok: false, error: 'settings apply failed' });
  assert.deepEqual(harness.debugCalls, [], '调试副作用从未应用 → 回滚也不得调用宿主腿');
  assert.equal(debugRuntimeOf(await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null)), undefined,
    '「未知」不得被一次无关失败的回滚物化');
});

// ---------------------------------------------------------------------------
// D4：settings-get 的系统内存快照面（采样事实只挂 GET；set/push 不带）。
// ---------------------------------------------------------------------------

interface SystemMemoryView {
  totalBytes: number
  availableBytes: number
  source: string
  capturedAt: number
}

/** GET 应答里的快照（缺省 = 该平台无探测腿/本次探测失败）。 */
function systemOf(result: unknown): SystemMemoryView | undefined {
  return (result as { system?: SystemMemoryView }).system;
}

test('D4 settings-get: 快照只随 GET 应答携带（本平台有探测腿 → 形状自洽；未知平台 → 缺省）', async () => {
  const harness = installSettingsHarness({
    setKeepAwake: async () => {},
    setLoginItem: async () => ({ ok: true as const }),
  });
  const get = await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  const system = systemOf(get);
  // 平台分腿（system-memory.ts 头注的三条只读臂）：linux 读 /proc、win32 走 os、
  // darwin 起 vm_stat 子进程（失败按设计读作 null）；其余平台必须缺省（绝不伪造 0）。
  const expectedSource: string | null = process.platform === 'linux'
    ? 'proc-meminfo'
    : process.platform === 'darwin'
      ? 'vm-stat'
      : process.platform === 'win32' ? 'os-freemem' : null;
  if (system !== undefined) {
    assert.notEqual(expectedSource, null, '没有探测腿的平台不得返回伪造快照');
    assert.equal(system.source, expectedSource);
    assert.ok(Number.isSafeInteger(system.totalBytes) && system.totalBytes > 0, 'totalBytes 必须为正整数');
    assert.ok(Number.isSafeInteger(system.availableBytes) && system.availableBytes >= 0, 'availableBytes 必须为非负整数');
    assert.ok(system.availableBytes <= system.totalBytes, 'available 不得超过 total（探针已 clamp）');
    assert.ok(Number.isSafeInteger(system.capturedAt) && system.capturedAt > 0, 'capturedAt 是采样时刻');
    assert.deepEqual(systemOf(await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null)), system, '模块级缓存：同一快照（不重复采样）');
  } else {
    // linux/win32 的探测是进程内确定性事实（一次同步/异步只读），缺省即接线断了；
    // darwin 的 vm_stat 子进程失败按设计读作「未知」，允许缺省。
    assert.ok(process.platform === 'darwin' || expectedSource === null,
      'linux/win32 上 GET 必须携带本机内存快照（resident 阀门的输入）');
  }
  // SET 应答与 settings-changed push 都不携带采样事实（可选字段，避免每帧采样/推送）。
  const set = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { keepAwake: true } });
  assert.equal('system' in (set as Record<string, unknown>), false, 'SET 应答不得携带系统内存快照');
  const pushed = harness.pushes.filter(push => push.channel === IPC_CHANNELS.SETTINGS_CHANGED);
  assert.equal(pushed.length, 1, '成功保存推一次 settings-changed');
  assert.equal('system' in (pushed[0]!.payload as Record<string, unknown>), false, 'push 载荷不得携带系统内存快照');
});

test('normalizeSettings: defaults for null / non-object', () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_CHAMBER_SETTINGS);
  assert.deepEqual(normalizeSettings('nope'), DEFAULT_CHAMBER_SETTINGS);
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_CHAMBER_SETTINGS);
});
test('normalizeSettings: accepts valid fields, rejects bad values, ignores unknown keys', () => {
  const ok = normalizeSettings({ windowCloseBehavior: 'quit', launchAtLogin: true, keepAwake: true, quitConfirmation: false, vscodeOpenInNewWindow: false, registryOrigin: 'https://registry.npmmirror.com', futureKey: 42 });
  assert.deepEqual(ok, {
    windowCloseBehavior: 'quit', launchAtLogin: true, keepAwake: true, quitConfirmation: false,
    vscodeOpenInNewWindow: false,
    registryOrigin: 'https://registry.npmmirror.com', notifications: DEFAULT_CHAMBER_SETTINGS.notifications,
    sessionTodo: DEFAULT_CHAMBER_SETTINGS.sessionTodo,
    debug: DEFAULT_CHAMBER_SETTINGS.debug,
  });
  // Bad enum / non-boolean values fall back to defaults silently (normalize is
  // the persistence read path; loud validation lives in validatePatch).
  const bad = normalizeSettings({ windowCloseBehavior: 'minimize', launchAtLogin: 'yes', keepAwake: 1, quitConfirmation: 'yes', vscodeOpenInNewWindow: 'yes' });
  assert.deepEqual(bad, DEFAULT_CHAMBER_SETTINGS);
  assert.equal(normalizeSettings({ registryOrigin: 'https://registry.example/private' }).registryOrigin, DEFAULT_CHAMBER_SETTINGS.registryOrigin);
  assert.equal(normalizeSettings({ registryOrigin: 'https://registry.example/?token=x' }).registryOrigin, DEFAULT_CHAMBER_SETTINGS.registryOrigin);
  // vscodeOpenInNewWindow (design 16 §3.3): 合法布尔保留；缺字段/非法回落默认 true。
  assert.equal(normalizeSettings({ vscodeOpenInNewWindow: false }).vscodeOpenInNewWindow, false);
  assert.equal(normalizeSettings({}).vscodeOpenInNewWindow, true);
  assert.equal(DEFAULT_CHAMBER_SETTINGS.vscodeOpenInNewWindow, true, 'new-window policy defaults ON');
});
test('normalizeSettings: nested notifications — missing/invalid fields fall back to defaults', () => {
  // 缺字段 → 整组默认。
  assert.deepEqual(normalizeSettings({ notifications: {} }).notifications, DEFAULT_CHAMBER_SETTINGS.notifications);
  // 非对象（null/数组/标量）→ 整组默认。
  assert.deepEqual(normalizeSettings({ notifications: null }).notifications, DEFAULT_CHAMBER_SETTINGS.notifications);
  assert.deepEqual(normalizeSettings({ notifications: 'yes' }).notifications, DEFAULT_CHAMBER_SETTINGS.notifications);
  assert.deepEqual(normalizeSettings({ notifications: ['x'] }).notifications, DEFAULT_CHAMBER_SETTINGS.notifications);
  // 部分字段 → 缺失用默认；合法字段保留；非法值回落默认。
  const partial = normalizeSettings({ notifications: { enabled: true, mode: 'always', onAsk: false, onComplete: 'yes' } });
  assert.deepEqual(partial.notifications, { enabled: true, mode: 'always', onComplete: true, onAsk: false, onRequest: true, badgeEnabled: true });
  const invalid = normalizeSettings({ notifications: { enabled: 'yes', mode: 'sometimes', onRequest: 1 } });
  assert.deepEqual(invalid.notifications, DEFAULT_CHAMBER_SETTINGS.notifications);
  // 未知嵌套键忽略（前向兼容，persistence 读路径语义同顶层）。
  const unknown = normalizeSettings({ notifications: { enabled: true, futureNested: 42 } });
  assert.deepEqual(unknown.notifications, { enabled: true, mode: 'hidden-only', onComplete: true, onAsk: true, onRequest: true, badgeEnabled: true });
  // badgeEnabled（design 19 §3.7）：合法布尔保留，非法回落默认 true。
  assert.equal(normalizeSettings({ notifications: { badgeEnabled: false } }).notifications.badgeEnabled, false);
  assert.equal(normalizeSettings({ notifications: { badgeEnabled: 'yes' } }).notifications.badgeEnabled, true);
});
test('normalizeSettings: nested debug (debug mode) — missing/invalid falls back to off, never a fake on', () => {
  // 缺字段 / 非对象 → 整组默认（默认关：调试面绝不被一个读不懂的块打开）。
  assert.deepEqual(normalizeSettings({ debug: {} }).debug, { enabled: false });
  assert.deepEqual(normalizeSettings({ debug: null }).debug, { enabled: false });
  assert.deepEqual(normalizeSettings({ debug: 'yes' }).debug, { enabled: false });
  assert.deepEqual(normalizeSettings({ debug: ['x'] }).debug, { enabled: false });
  assert.deepEqual(DEFAULT_CHAMBER_SETTINGS.debug, { enabled: false }, '调试模式默认关闭');
  assert.equal(normalizeSettings({ debug: { enabled: true } }).debug.enabled, true);
  assert.equal(normalizeSettings({ debug: { enabled: 'yes' } }).debug.enabled, false);
  // 未知嵌套键忽略（前向兼容，persistence 读路径语义同 notifications/sessionTodo）。
  assert.deepEqual(normalizeSettings({ debug: { enabled: true, futureNested: 42 } }).debug, { enabled: true });
});

test('validatePatch: debug accepts only a boolean enabled; unknown nested keys are rejected loudly', () => {
  assert.deepEqual(validatePatch({ debug: { enabled: true } }), { ok: true, patch: { debug: { enabled: true } } });
  assert.deepEqual(validatePatch({ debug: { enabled: false } }), { ok: true, patch: { debug: { enabled: false } } });
  assert.deepEqual(validatePatch({ debug: {} }), { ok: true, patch: { debug: {} } }, '缺字段 = 不修改（deep-merge 兜底）');
  assert.deepEqual(validatePatch({ debug: { nope: true } }), { ok: false, error: 'unknown debug key: nope' });
  assert.deepEqual(validatePatch({ debug: { enabled: 'yes' } }), { ok: false, error: 'debug.enabled must be a boolean' });
  assert.deepEqual(validatePatch({ debug: 7 }), { ok: false, error: 'debug must be an object' });
});

test('computeSupported: debugInspectable on Swift native shell and Windows Electron (macOS/Linux Electron removed)', () => {
  // Swift 原生壳 = WKWebView.isInspectable；Windows Electron = 运行时 DevTools 开关
  // （setDebugMode 实测回读）；macOS/Linux Electron 已移除 → 非 win32 Electron 门关闭。
  assert.equal(computeSupported('darwin', true, 'swift').debugInspectable, true);
  assert.equal(computeSupported('darwin', true, 'electron').debugInspectable, false);
  assert.equal(computeSupported('darwin', true).debugInspectable, false, '缺省 flavor = electron；macOS Electron 已移除');
  assert.equal(computeSupported('win32', true, 'electron').debugInspectable, true);
  assert.equal(computeSupported('win32', true).debugInspectable, true, '缺省 flavor = electron');
  assert.equal(computeSupported('freebsd', false, 'electron').debugInspectable, false, 'Linux Electron 已移除：非 Windows Electron 无调试门');
});

test('readSettingsFile: malformed nested debug block is preserved as corrupt (never a silent default)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-'));
  const file = path.join(dir, 'chamber-settings.json');
  for (const malformed of [{ debug: { enabled: 1 } }, { debug: null }, { debug: 'yes' }, { debug: ['x'] }]) {
    writeFileSync(file, JSON.stringify(malformed), 'utf8');
    const read = readSettingsFile(file);
    assert.equal(read.state, 'corrupt', JSON.stringify(malformed) + ' 必须判损坏');
    // 损坏 = 整文件不采信（normalize 的默认回落是内存兜底；文件里的 null 绝不是「默认关」）。
    assert.deepEqual(read.settings.debug, { enabled: false });
    assert.ok(existsSync(`${file}.corrupt`), '损坏文件保留为 *.corrupt（可逆取证）');
    rmSync(`${file}.corrupt`, { force: true });
  }
});

test('writeSettingsFile + readSettingsFile round-trip (atomic, 0600)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-'));
  const file = path.join(dir, 'chamber-settings.json');
  const settings = {
    windowCloseBehavior: 'quit' as const,
    launchAtLogin: true,
    keepAwake: true,
    quitConfirmation: false,
    vscodeOpenInNewWindow: false,
    registryOrigin: 'https://registry.npmjs.org',
    notifications: { enabled: true, mode: 'always' as const, onComplete: false, onAsk: true, onRequest: false, badgeEnabled: false },
    sessionTodo: { enabled: false, onComplete: false, onAsk: true, onRequest: false },
    debug: { enabled: true },
  };
  writeSettingsFile(file, settings);
  const read = readSettingsFile(file);
  assert.equal(read.notice, null);
  assert.deepEqual(read.settings, settings);
  const stat = readFileSync(file, 'utf8');
  assert.ok(stat.includes('"quit"'));
  assert.ok(stat.includes('"always"'));
  assert.ok(!existsSync(`${file}.tmp`), 'tmp file cleaned up by rename');
});

test('readSettingsFile: corrupt file preserved as *.corrupt, defaults + loud notice', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-'));
  const file = path.join(dir, 'chamber-settings.json');
  writeFileSync(file, '{ not json !!!', 'utf8');
  const read = readSettingsFile(file);
  assert.ok(read.notice !== null, 'corrupt read must produce a notice');
  assert.deepEqual(read.settings, DEFAULT_CHAMBER_SETTINGS);
  assert.ok(existsSync(`${file}.corrupt`), 'corrupt file preserved');
  assert.ok(!existsSync(file), 'corrupt file moved away');
});
test('readSettingsFile: non-object JSON is corrupt', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-'));
  const file = path.join(dir, 'chamber-settings.json');
  writeFileSync(file, '["not","an","object"]', 'utf8');
  const read = readSettingsFile(file);
  assert.ok(read.notice !== null);
  assert.deepEqual(read.settings, DEFAULT_CHAMBER_SETTINGS);
});
test('readSettingsFile: invalid persisted registry trust anchor is preserved as corrupt', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-invalid-registry-'));
  const file = path.join(dir, 'chamber-settings.json');
  try {
    writeFileSync(file, JSON.stringify({ registryOrigin: 'http://private.example/path' }));
    const read = readSettingsFile(file);
    assert.equal(read.settings.registryOrigin, DEFAULT_CHAMBER_SETTINGS.registryOrigin);
    assert.match(read.notice ?? '', /corrupt/);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(`${file}.corrupt`), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readSettingsFile: malformed nested notifications block is preserved as corrupt (review 2026-08)', () => {
  // The notifications sub-block is part of the file's SHAPE: a scalar, an
  // array, or a wrongly-typed field must never be silently re-normalized to
  // defaults (corrupt-preserve discipline, same as registryOrigin).
  const malformed: unknown[] = [
    { notifications: 'enabled' },
    { notifications: ['enabled', true] },
    { notifications: { enabled: true, mode: 'sometimes' } },
    { notifications: { enabled: 'yes', mode: 'always' } },
    { notifications: { enabled: true, mode: 'always', onComplete: 1 } },
    { notifications: { badgeEnabled: 'yes' } },
  ];
  for (const [index, payload] of malformed.entries()) {
    const dir = mkdtempSync(path.join(tmpdir(), `chamber-settings-bad-notifications-${index}-`));
    const file = path.join(dir, 'chamber-settings.json');
    try {
      writeFileSync(file, JSON.stringify(payload));
      const read = readSettingsFile(file);
      assert.match(read.notice ?? '', /corrupt/, `notifications payload #${index} must be corrupt`);
      assert.deepEqual(read.settings, DEFAULT_CHAMBER_SETTINGS, `notifications payload #${index} falls back to defaults`);
      assert.equal(existsSync(file), false, `notifications payload #${index} file moved away`);
      assert.equal(existsSync(`${file}.corrupt`), true, `notifications payload #${index} preserved`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // A well-formed block stays valid (unknown nested keys are forward-compat).
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-good-notifications-'));
  const file = path.join(dir, 'chamber-settings.json');
  try {
    writeFileSync(file, JSON.stringify({
      notifications: { enabled: true, mode: 'always', onComplete: false, onAsk: true, onRequest: false, futureKey: 'x' },
    }));
    const read = readSettingsFile(file);
    assert.equal(read.notice, null, 'well-formed notifications block reads clean');
    assert.deepEqual(read.settings.notifications, { enabled: true, mode: 'always', onComplete: false, onAsk: true, onRequest: false, badgeEnabled: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('readSettingsFile: wrongly-typed vscodeOpenInNewWindow is preserved as corrupt', () => {
  // Top-level booleans are part of the file's SHAPE: a wrong type is corruption.
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-bad-vscode-open-'));
  const file = path.join(dir, 'chamber-settings.json');
  try {
    writeFileSync(file, JSON.stringify({ vscodeOpenInNewWindow: 'yes' }));
    const read = readSettingsFile(file);
    assert.match(read.notice ?? '', /corrupt/);
    assert.deepEqual(read.settings, DEFAULT_CHAMBER_SETTINGS);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(`${file}.corrupt`), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeSettings: nested sessionTodo (sidebar todo area) — missing/invalid fields fall back to defaults', () => {
  // 缺字段 → 整组默认（默认全开：被动呈现，非打扰型通知）。
  assert.deepEqual(normalizeSettings({ sessionTodo: {} }).sessionTodo, DEFAULT_CHAMBER_SETTINGS.sessionTodo);
  // 非对象（null/数组/标量）→ 整组默认。
  assert.deepEqual(normalizeSettings({ sessionTodo: null }).sessionTodo, DEFAULT_CHAMBER_SETTINGS.sessionTodo);
  assert.deepEqual(normalizeSettings({ sessionTodo: 'yes' }).sessionTodo, DEFAULT_CHAMBER_SETTINGS.sessionTodo);
  assert.deepEqual(normalizeSettings({ sessionTodo: ['x'] }).sessionTodo, DEFAULT_CHAMBER_SETTINGS.sessionTodo);
  // 部分字段 → 缺失用默认；合法字段保留；非法值回落默认。
  const partial = normalizeSettings({ sessionTodo: { enabled: false, onAsk: false, onComplete: 'yes' } });
  assert.deepEqual(partial.sessionTodo, { enabled: false, onComplete: true, onAsk: false, onRequest: true });
  const invalid = normalizeSettings({ sessionTodo: { enabled: 'yes', onRequest: 1 } });
  assert.deepEqual(invalid.sessionTodo, DEFAULT_CHAMBER_SETTINGS.sessionTodo);
  // 未知嵌套键忽略（前向兼容，persistence 读路径语义同顶层）。
  const unknown = normalizeSettings({ sessionTodo: { enabled: false, futureNested: 42 } });
  assert.deepEqual(unknown.sessionTodo, { enabled: false, onComplete: true, onAsk: true, onRequest: true });
});

test('readSettingsFile: malformed nested sessionTodo block is preserved as corrupt', () => {
  // Same shape discipline as notifications: a scalar/array/wrongly-typed
  // sub-block is corruption, never silently re-normalized to defaults.
  const malformed: unknown[] = [
    { sessionTodo: 'enabled' },
    { sessionTodo: ['enabled', true] },
    { sessionTodo: { enabled: true, onComplete: 1 } },
    { sessionTodo: { enabled: 'yes' } },
  ];
  for (const [index, payload] of malformed.entries()) {
    const dir = mkdtempSync(path.join(tmpdir(), `chamber-settings-bad-session-todo-${index}-`));
    const file = path.join(dir, 'chamber-settings.json');
    try {
      writeFileSync(file, JSON.stringify(payload));
      const read = readSettingsFile(file);
      assert.match(read.notice ?? '', /corrupt/, `sessionTodo payload #${index} must be corrupt`);
      assert.deepEqual(read.settings, DEFAULT_CHAMBER_SETTINGS, `sessionTodo payload #${index} falls back to defaults`);
      assert.equal(existsSync(file), false, `sessionTodo payload #${index} file moved away`);
      assert.equal(existsSync(`${file}.corrupt`), true, `sessionTodo payload #${index} preserved`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // A well-formed sessionTodo block stays valid (unknown nested keys remain a
  // forward-compat tolerance, like the top level).
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-good-session-todo-'));
  const file = path.join(dir, 'chamber-settings.json');
  try {
    writeFileSync(file, JSON.stringify({
      sessionTodo: { enabled: false, onComplete: false, onAsk: true, onRequest: false, futureKey: 'x' },
    }));
    const read = readSettingsFile(file);
    assert.equal(read.notice, null, 'well-formed sessionTodo block reads clean');
    assert.deepEqual(read.settings.sessionTodo, { enabled: false, onComplete: false, onAsk: true, onRequest: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('validatePatch: nested sessionTodo — valid partial patches accepted', () => {
  const full = validatePatch({ sessionTodo: { enabled: false, onComplete: false, onAsk: true, onRequest: false } });
  assert.ok(full.ok);
  if (full.ok) assert.deepEqual(full.patch.sessionTodo, { enabled: false, onComplete: false, onAsk: true, onRequest: false });
  // 部分嵌套字段合法（未提供的字段不落 patch，由 applySettingsPatch deep-merge 兜底）。
  const partial = validatePatch({ sessionTodo: { enabled: false } });
  assert.ok(partial.ok);
  if (partial.ok) assert.deepEqual(partial.patch.sessionTodo, { enabled: false });
  // 顶层合法键 + 嵌套 partial 组合通过（整体采纳）。
  const mixed = validatePatch({ keepAwake: true, sessionTodo: { enabled: false, onAsk: false } });
  assert.ok(mixed.ok);
  if (mixed.ok) assert.deepEqual(mixed.patch, { keepAwake: true, sessionTodo: { enabled: false, onAsk: false } });
  // 空对象也是合法 partial（无操作）。
  const empty = validatePatch({ sessionTodo: {} });
  assert.ok(empty.ok);
});
test('validatePatch: nested sessionTodo — invalid values rejected loudly', () => {
  const notObject = validatePatch({ sessionTodo: 'yes' });
  assert.equal(notObject.ok, false);
  const nullNested = validatePatch({ sessionTodo: null });
  assert.equal(nullNested.ok, false);
  const arrayNested = validatePatch({ sessionTodo: ['enabled'] });
  assert.equal(arrayNested.ok, false);
  const badBool = validatePatch({ sessionTodo: { onComplete: 'yes' } });
  assert.equal(badBool.ok, false);
  const unknownNested = validatePatch({ sessionTodo: { enabled: true, futureNested: 42 } });
  assert.equal(unknownNested.ok, false);
  // 嵌套非法时顶层合法键也不应被采纳（整体失败）。
  const mixedBad = validatePatch({ keepAwake: true, sessionTodo: { enabled: 'yes' } });
  assert.equal(mixedBad.ok, false);
});


// --- shared strictness (Swift StartupSettings parity) ---
test('P-12: duplicate JSON keys at any nesting level are corruption (both flavors judge the same)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-dup-keys-'))
  const file = path.join(dir, 'chamber-settings.json')
  try {
    const duplicates = [
      '{"keepAwake":true,"keepAwake":false}',
      '{"notifications":{"enabled":true,"enabled":false}}',
      '{"sessionTodo":{"onAsk":true,"onAsk":false}}',
      // Escaped key spelling is the same key (JSON.parse keeps the last).
      '{"keepAwake":true,"\\u006beepAwake":false}',
    ]
    for (const [index, raw] of duplicates.entries()) {
      writeFileSync(file, raw)
      const read = readSettingsFile(file)
      assert.match(read.notice ?? '', /corrupt/, `duplicate-key payload #${index} must be corrupt`)
      assert.deepEqual(read.settings, DEFAULT_CHAMBER_SETTINGS)
      assert.equal(existsSync(file), false, `duplicate-key payload #${index} moved away`)
      assert.equal(existsSync(`${file}.corrupt`), true, `duplicate-key payload #${index} preserved`)
    }
    // Distinct keys (including unknown forward-compat keys) still read clean.
    writeFileSync(file, '{"keepAwake":true,"futureKey":1,"notifications":{"enabled":true,"futureNested":1}}')
    const clean = readSettingsFile(file)
    assert.equal(clean.notice, null)
    assert.equal(clean.settings.keepAwake, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P-12: BOM / NUL encodings and an over-limit size are corruption, never coerced', () => {
  assert.equal(MAX_SETTINGS_FILE_BYTES, 1 << 20, 'the shared bound mirrors the Swift 1 MiB read limit')
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-encoding-'))
  const file = path.join(dir, 'chamber-settings.json')
  try {
    const payloads = [
      '\uFEFF{"keepAwake":true}', // UTF-8 BOM
      '{"keepAwake":true}\u0000', // raw NUL
      // > 1 MiB (the Swift read bound; readPrivateFileNoFollow rejects, no truncation).
      '{"keepAwake":true,"pad":"' + 'x'.repeat(MAX_SETTINGS_FILE_BYTES) + '"}',
    ]
    for (const [index, raw] of payloads.entries()) {
      writeFileSync(file, raw)
      const read = readSettingsFile(file)
      assert.match(read.notice ?? '', /unreadable|corrupt/, `payload #${index} must be refused`)
      assert.deepEqual(read.settings, DEFAULT_CHAMBER_SETTINGS)
      assert.equal(existsSync(file), false, `payload #${index} moved away`)
      assert.equal(existsSync(`${file}.corrupt`), true, `payload #${index} preserved`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('P-12: registry-origin shape set is the strict shared one (Swift mirror)', () => {
  const rejected = [
    'http://registry.example',
    'https://[::1]',
    'https://[::1]:8443',
    'https://user:pass@registry.example',
    'https://registry.example:',
    'https://registry.example:+80',
    'https://registry.example:0',
    'https://registry.example:65536',
    'https://\u0645\u062b\u0627\u0644.example', // RTL host (UTS46 CheckBidi)
    'https://\uE000.example', // private-use host scalar
    'https://\uFF11\uFF12.example', // non-ASCII digits
    'https://exa\\mple.com', // backslash authority
    ' https://registry.example', // stray whitespace WHATWG would trim
    'https://registry.example/private',
    'https://registry.example?token=x',
  ]
  for (const raw of rejected) {
    const patch = validatePatch({ registryOrigin: raw })
    assert.equal(patch.ok, false, `${raw} must be rejected`)
    if (!patch.ok) assert.equal(patch.code, 'invalid-registry-origin')
  }
  const accepted: Array<[string, string]> = [
    ['https://registry.npmjs.org', 'https://registry.npmjs.org'],
    ['https://registry.example:8443', 'https://registry.example:8443'],
    ['https://registry.example:65535', 'https://registry.example:65535'],
    ['HTTPS://REGISTRY.EXAMPLE', 'https://registry.example'],
    // LTR IDN letters stay legal; WHATWG canonicalizes the accepted value.
    ['https://m\u00fcnchen.example', 'https://xn--mnchen-3ya.example'],
  ]
  for (const [raw, canonical] of accepted) {
    const patch = validatePatch({ registryOrigin: raw })
    assert.equal(patch.ok, true, `${raw} must be accepted`)
    if (patch.ok) assert.equal(patch.patch.registryOrigin, canonical)
  }
})
test('P-12: a persisted strict-rejected origin is preserved as corrupt (read path uses the same predicate)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-ipv6-origin-'))
  const file = path.join(dir, 'chamber-settings.json')
  try {
    writeFileSync(file, JSON.stringify({ registryOrigin: 'https://[::1]:8443' }))
    const read = readSettingsFile(file)
    assert.match(read.notice ?? '', /corrupt/)
    assert.equal(read.settings.registryOrigin, DEFAULT_CHAMBER_SETTINGS.registryOrigin)
    assert.equal(existsSync(file), false)
    assert.equal(existsSync(`${file}.corrupt`), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('computeSupported: launchAtLogin on Windows Electron/Swift; closeToTray follows tray on Windows, always on darwin', () => {
  // design 21: win32 launchAtLogin is supported (HKCU Run key); Swift macOS uses its own
  // login item (flavor='swift'). Windows taskbar overlay badge and Windows Electron
  // DevTools toggle are wired; macOS/Linux Electron are removed (Electron darwin row is
  // only the shared Swift platform projection: badgeSupported true, debugInspectable false).
  assert.deepEqual(computeSupported('win32', true), { launchAtLogin: true, closeToTray: true, badgeSupported: true, debugInspectable: true, betaUpdatesSupported: false });
  assert.deepEqual(computeSupported('win32', false), { launchAtLogin: true, closeToTray: false, badgeSupported: true, debugInspectable: true, betaUpdatesSupported: false });
  assert.deepEqual(computeSupported('darwin', false), { launchAtLogin: false, closeToTray: true, badgeSupported: true, debugInspectable: false, betaUpdatesSupported: false });
  assert.deepEqual(computeSupported('darwin', true, 'swift'), { launchAtLogin: true, closeToTray: true, badgeSupported: true, debugInspectable: true, betaUpdatesSupported: false });
  assert.deepEqual(computeSupported('freebsd', true), { launchAtLogin: false, closeToTray: false, badgeSupported: false, debugInspectable: false, betaUpdatesSupported: false }, '非 Windows Electron（Linux Electron 已移除）诚实全部关闭');
  // Swift 原生壳（WKWebView isInspectable）同样把调试门打开。
  assert.equal(computeSupported('darwin', true, 'swift').debugInspectable, true);
});

test('computeSupported: an actual badge capability fact can disable badgeSupported without changing other gates', () => {
  assert.deepEqual(computeSupported('win32', true, 'electron', false, false), {
    launchAtLogin: true, closeToTray: true, badgeSupported: false, debugInspectable: true, betaUpdatesSupported: false,
  });
  assert.equal(computeSupported('darwin', true, 'swift', false, false).badgeSupported, false);
  assert.equal(computeSupported('darwin', true, 'swift', false, true).badgeSupported, true);
  assert.equal(computeSupported('win32', true, 'electron', false, true).badgeSupported, true);
  assert.equal(computeSupported('freebsd', true, 'electron', false, true).badgeSupported, false, 'platform gate stays authoritative');
});

test('closeToTrayRecoveryAvailable: macOS Dock always recovers; Windows needs the tray; other platforms have no Electron recovery surface', () => {
  assert.equal(closeToTrayRecoveryAvailable('darwin', false), true, 'macOS Dock icon recovery is always available');
  assert.equal(closeToTrayRecoveryAvailable('darwin', true), true);
  assert.equal(closeToTrayRecoveryAvailable('win32', true), true);
  assert.equal(closeToTrayRecoveryAvailable('win32', false), false);
  assert.equal(closeToTrayRecoveryAvailable('freebsd', true), false, 'Linux Electron 已移除：非 Windows/darwin 无恢复面');
});

test('shouldHideToTray: needs behavior + recovery surface + no quit in flight', () => {
  assert.equal(shouldHideToTray('hide-to-tray', true, false), true);
  assert.equal(shouldHideToTray('hide-to-tray', false, false), false, 'no recovery surface → never hide');
  assert.equal(shouldHideToTray('hide-to-tray', true, true), false, 'quit in flight → never hide');
  assert.equal(shouldHideToTray('quit', true, false), false);
});

test('shouldHideToTray: an armed update restart never hides (macOS quitAndInstall closes windows first)', () => {
  // macOS: quitAndInstall closes every window BEFORE before-quit runs, so a hide
  // here aborts the install/relaunch and leaves a windowless living process.
  assert.equal(shouldHideToTray('hide-to-tray', true, false, true), false, 'armed restart → the close must reach the window manager');
  assert.equal(shouldHideToTray('hide-to-tray', true, true, true), false);
  assert.equal(shouldHideToTray('hide-to-tray', true, false, false), true, 'not armed → normal hide-to-tray behavior');
  assert.equal(shouldHideToTray('quit', true, false, true), false);
});

test('shouldUpdaterQuitTakeOver: only a released-free, armed leg with the window already gone', () => {
  // The `armNativeUpdaterQuit` fallback (B3): the native macOS leg closes the
  // window and stops without quitting, so the host takes over — ONLY under all
  // three conditions: no quit in flight, arming still held, window already gone.
  assert.equal(shouldUpdaterQuitTakeOver(false, true, false), true, 'armed + window gone + no quit → take over');
  assert.equal(shouldUpdaterQuitTakeOver(true, true, false), false, 'a real quit is in flight → never race the teardown');
  assert.equal(shouldUpdaterQuitTakeOver(false, false, false), false, 'the arming was released → never self-quit');
  assert.equal(shouldUpdaterQuitTakeOver(false, true, true), false, 'the window is still there → the user owns the exit');
  assert.equal(shouldUpdaterQuitTakeOver(true, false, true), false);
});
test('validatePatch: rejects unknown keys and bad types loudly', () => {
  const unknown = validatePatch({ nope: true });
  assert.equal(unknown.ok, false);
  const badEnum = validatePatch({ windowCloseBehavior: 'minimize' });
  assert.equal(badEnum.ok, false);
  const badBool = validatePatch({ keepAwake: 'yes' });
  assert.equal(badBool.ok, false);
  const badVscodeBool = validatePatch({ vscodeOpenInNewWindow: 'yes' });
  assert.equal(badVscodeBool.ok, false);
  const notObject = validatePatch('x');
  assert.equal(notObject.ok, false);
});
test('validatePatch: accepts known partial patches', () => {
  const ok = validatePatch({ windowCloseBehavior: 'quit', keepAwake: true, quitConfirmation: false });
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual(ok.patch, { windowCloseBehavior: 'quit', keepAwake: true, quitConfirmation: false });
  // vscodeOpenInNewWindow 是通用布尔分支的普通键：单键 partial 可独立上 wire。
  const vscodeOff = validatePatch({ vscodeOpenInNewWindow: false });
  assert.ok(vscodeOff.ok);
  if (vscodeOff.ok) assert.deepEqual(vscodeOff.patch, { vscodeOpenInNewWindow: false });
});
test('validatePatch: nested notifications — valid partial patches accepted', () => {
  const full = validatePatch({ notifications: { enabled: true, mode: 'always', onComplete: false, onAsk: true, onRequest: true } });
  assert.ok(full.ok);
  if (full.ok) assert.deepEqual(full.patch.notifications, { enabled: true, mode: 'always', onComplete: false, onAsk: true, onRequest: true });
  // 部分嵌套字段合法（未提供的字段不落 patch，由 applySettingsPatch deep-merge 兜底）。
  const partial = validatePatch({ notifications: { enabled: true, mode: 'hidden-only' } });
  assert.ok(partial.ok);
  if (partial.ok) assert.deepEqual(partial.patch.notifications, { enabled: true, mode: 'hidden-only' });
  // 空对象也是合法 partial（无操作）。
  const empty = validatePatch({ notifications: {} });
  assert.ok(empty.ok);
});
test('validatePatch: nested notifications — badgeEnabled rides as its own partial key', () => {
  const off = validatePatch({ notifications: { badgeEnabled: false } });
  assert.ok(off.ok);
  if (off.ok) assert.deepEqual(off.patch.notifications, { badgeEnabled: false });
  // 兄弟键不随 patch 上 wire（deep-merge 在主进程）。
  if (off.ok) assert.equal('enabled' in (off.patch.notifications as object), false);
  const bad = validatePatch({ notifications: { badgeEnabled: 'yes' } });
  assert.equal(bad.ok, false);
});
test('validatePatch: nested notifications — invalid values rejected loudly', () => {
  const notObject = validatePatch({ notifications: 'yes' });
  assert.equal(notObject.ok, false);
  const nullNested = validatePatch({ notifications: null });
  assert.equal(nullNested.ok, false);
  const arrayNested = validatePatch({ notifications: ['enabled'] });
  assert.equal(arrayNested.ok, false);
  const badMode = validatePatch({ notifications: { mode: 'sometimes' } });
  assert.equal(badMode.ok, false);
  const badBool = validatePatch({ notifications: { onComplete: 'yes' } });
  assert.equal(badBool.ok, false);
  const unknownNested = validatePatch({ notifications: { enabled: true, futureNested: 42 } });
  assert.equal(unknownNested.ok, false);
  // 嵌套非法时顶层合法键也不应被采纳（整体失败）。
  const mixed = validatePatch({ keepAwake: true, notifications: { mode: 'always' as unknown } });
  assert.ok(mixed.ok, 'mode 合法时整体通过');
  const mixedBad = validatePatch({ keepAwake: true, notifications: { mode: 'sometimes' } });
  assert.equal(mixedBad.ok, false);
});

// ---------------------------------------------------------------------------
// 纯判定（接线断言见 test/runtime/main-decision-gates.test.ts）。
// ---------------------------------------------------------------------------
test('S-41 readSettingsFile: missing / ok / corrupt are distinguishable for side-effect callers', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-chamber-settings-state-'));
  try {
    const missingPath = path.join(dir, 'absent.json');
    const missing = readSettingsFile(missingPath);
    assert.equal(missing.state, 'missing');
    assert.equal(missing.notice, null);
    assert.deepEqual(missing.settings, DEFAULT_CHAMBER_SETTINGS);

    const okPath = path.join(dir, 'ok.json');
    writeFileSync(okPath, JSON.stringify({ launchAtLogin: true, keepAwake: true }));
    const ok = readSettingsFile(okPath);
    assert.equal(ok.state, 'ok');
    assert.equal(ok.notice, null);
    assert.equal(ok.settings.launchAtLogin, true);

    const corruptPath = path.join(dir, 'corrupt.json');
    writeFileSync(corruptPath, 'not-json{');
    const corrupt = readSettingsFile(corruptPath);
    assert.equal(corrupt.state, 'corrupt');
    assert.match(corrupt.notice ?? '', /corrupt/);
    // 默认值只供内存/UI 使用；损坏文件本身仍被保留（loud 处理不变）。
    assert.equal(corrupt.settings.launchAtLogin, false);
    assert.equal(existsSync(corruptPath), false);
    assert.equal(existsSync(`${corruptPath}.corrupt`), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S-41 launchAtLoginReconcileDecision: only a readable file may move the OS login item', () => {
  // ok/missing replay the persisted value (missing = defaults → false, still
  // unregistering a leftover, as Swift StartupSettings does); corrupt never moves it.
  assert.deepEqual(launchAtLoginReconcileDecision('ok', true), { action: 'apply', enabled: true });
  assert.deepEqual(launchAtLoginReconcileDecision('ok', false), { action: 'apply', enabled: false });
  assert.deepEqual(launchAtLoginReconcileDecision('missing', false), { action: 'apply', enabled: false });
  assert.deepEqual(launchAtLoginReconcileDecision('corrupt', false), { action: 'skip', reason: 'corrupt-settings' });
  // Even a hypothetical true never leaks out of a corrupt file: the verdict is
  // a property of the read state, not of the defaulted settings value.
  assert.deepEqual(launchAtLoginReconcileDecision('corrupt', true), { action: 'skip', reason: 'corrupt-settings' });
  assert.deepEqual(launchAtLoginReconcileDecision('missing', true), { action: 'apply', enabled: true });
});

test('S-41 follow-up: the *.corrupt sibling keeps the next launch indeterminate (never a default replay)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-chamber-settings-corrupt-sibling-'));
  try {
    const file = path.join(dir, 'chamber-settings.json');
    // Launch 1 — corrupt is preserved as *.corrupt and reported, so reconcile skips.
    writeFileSync(file, 'not-json{');
    const first = readSettingsFile(file);
    assert.equal(first.state, 'corrupt');
    assert.match(first.notice ?? '', /corrupt/);
    assert.deepEqual(launchAtLoginReconcileDecision(first.state, first.settings.launchAtLogin),
      { action: 'skip', reason: 'corrupt-settings' });
    assert.equal(existsSync(file), false, 'corrupt file moved aside');
    assert.equal(existsSync(`${file}.corrupt`), true, 'corrupt evidence preserved');

    // Launch 2 — the live file is missing but the *.corrupt sibling is durable
    // evidence: decaying to 'missing' would replay the default and UNREGISTER it.
    const second = readSettingsFile(file);
    assert.equal(second.state, 'corrupt', 'sibling evidence must keep the state indeterminate');
    assert.notEqual(second.notice, null, 'the second launch stays loud');
    assert.match(second.notice ?? '', /corrupt/);
    assert.deepEqual(second.settings, DEFAULT_CHAMBER_SETTINGS);
    assert.deepEqual(launchAtLoginReconcileDecision(second.state, second.settings.launchAtLogin),
      { action: 'skip', reason: 'corrupt-settings' });

    // A genuinely missing file WITHOUT corrupt evidence keeps today's
    // semantics: the persisted default (false) is replayed.
    const clean = readSettingsFile(path.join(dir, 'never-written.json'));
    assert.equal(clean.state, 'missing');
    assert.equal(clean.notice, null);
    assert.deepEqual(launchAtLoginReconcileDecision(clean.state, clean.settings.launchAtLogin),
      { action: 'apply', enabled: false });

    // A readable file wins over the stale sibling: the next launch applies it.
    writeSettingsFile(file, { ...DEFAULT_CHAMBER_SETTINGS, launchAtLogin: true });
    const recovered = readSettingsFile(file);
    assert.equal(recovered.state, 'ok');
    assert.equal(recovered.settings.launchAtLogin, true);
    assert.deepEqual(launchAtLoginReconcileDecision(recovered.state, recovered.settings.launchAtLogin),
      { action: 'apply', enabled: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('P-20 verifyLaunchAtLoginReadBack: the OS state decides, never the write call', () => {
  assert.deepEqual(verifyLaunchAtLoginReadBack(true, { openAtLogin: true }, 'darwin'), { ok: true });
  assert.deepEqual(verifyLaunchAtLoginReadBack(false, { openAtLogin: false }, 'win32'), { ok: true });
  // Read-back mismatch (OS silently refused): honest failure naming both values.
  const mismatch = verifyLaunchAtLoginReadBack(true, { openAtLogin: false }, 'darwin');
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) {
    assert.match(mismatch.error, /requested openAtLogin=true/);
    assert.match(mismatch.error, /observed false/);
  }
  const reverse = verifyLaunchAtLoginReadBack(false, { openAtLogin: true }, 'win32');
  assert.equal(reverse.ok, false);
  // No usable read-back is a failure, never a pass (undefined/null/non-boolean).
  for (const missing of [undefined, null, 'true', 1]) {
    const verdict = verifyLaunchAtLoginReadBack(true, { openAtLogin: missing }, 'darwin');
    assert.equal(verdict.ok, false, `openAtLogin=${String(missing)} must fail the read-back`);
    if (!verdict.ok) assert.match(verdict.error, /read-back unavailable/);
  }
  // macOS 13+ 'requires-approval': registered but not launchable → honest failure.
  const pending = verifyLaunchAtLoginReadBack(true, { openAtLogin: true, status: 'requires-approval' }, 'darwin');
  assert.equal(pending.ok, false);
  if (!pending.ok) assert.match(pending.error, /requires user approval/);
  assert.deepEqual(verifyLaunchAtLoginReadBack(true, { openAtLogin: true, status: 'enabled' }, 'darwin'), { ok: true });
  // The status caveat is darwin-only; a win32 read-back ignores it.
  assert.deepEqual(verifyLaunchAtLoginReadBack(true, { openAtLogin: true, status: 'requires-approval' }, 'win32'), { ok: true });
  // Disabling with 'not-registered' is a clean success, not a pending-approval.
  assert.deepEqual(verifyLaunchAtLoginReadBack(false, { openAtLogin: false, status: 'not-registered' }, 'darwin'), { ok: true });
});

test('S-08 decideMainWindowClose: a close that would quit is deferred until the decision', () => {
  // hide-to-tray with a recovery surface: the only branch that may hide.
  assert.equal(decideMainWindowClose({
    behavior: 'hide-to-tray', recoveryAvailable: true, quitRequested: false, quitConfirmed: false, updateRestartArmed: false }), 'hide');
  // No recovery surface: this close would end in a quit, so the window stays
  // alive for the confirmation dialog (no X-close rebuild/reload).
  assert.equal(decideMainWindowClose({
    behavior: 'hide-to-tray', recoveryAvailable: false, quitRequested: false, quitConfirmed: false, updateRestartArmed: false }), 'defer-quit');
  // close-behavior='quit': defer until confirmed; only a confirmed quit destroys.
  assert.equal(decideMainWindowClose({
    behavior: 'quit', recoveryAvailable: true, quitRequested: false, quitConfirmed: false, updateRestartArmed: false }), 'defer-quit');
  assert.equal(decideMainWindowClose({
    behavior: 'quit', recoveryAvailable: true, quitRequested: false, quitConfirmed: true, updateRestartArmed: false }), 'close');
  // A real quit already in flight (before-quit confirmed it) may close.
  assert.equal(decideMainWindowClose({
    behavior: 'hide-to-tray', recoveryAvailable: true, quitRequested: true, quitConfirmed: true, updateRestartArmed: false }), 'close');
  // Quit requested but unconfirmed (dialog open): keep the window alive.
  assert.equal(decideMainWindowClose({
    behavior: 'quit', recoveryAvailable: true, quitRequested: true, quitConfirmed: false, updateRestartArmed: false }), 'defer-quit');
  // An armed update restart owns teardown (macOS closes windows before before-quit).
  assert.equal(decideMainWindowClose({
    behavior: 'quit', recoveryAvailable: true, quitRequested: false, quitConfirmed: false, updateRestartArmed: true }), 'close');
  assert.equal(decideMainWindowClose({
    behavior: 'hide-to-tray', recoveryAvailable: true, quitRequested: false, quitConfirmed: false, updateRestartArmed: true }), 'close');
  // Confirmed quit + armed update: still a real close.
  assert.equal(decideMainWindowClose({
    behavior: 'quit', recoveryAvailable: false, quitRequested: true, quitConfirmed: true, updateRestartArmed: true }), 'close');
});

// ---------------------------------------------------------------------------
// betaUpdates（design 11 §6 / design 25 §7）：可选偏好 / 持久化 / 能力门
// ---------------------------------------------------------------------------

test('betaUpdates: 可选布尔偏好——validatePatch 严格、normalize 只认布尔、缺省保持「未设置」', () => {
  assert.deepEqual(validatePatch({ betaUpdates: true }), { ok: true, patch: { betaUpdates: true } });
  assert.deepEqual(validatePatch({ betaUpdates: false }), { ok: true, patch: { betaUpdates: false } });
  assert.deepEqual(validatePatch({ betaUpdates: 'true' }), { ok: false, error: 'betaUpdates must be a boolean' });
  // 缺省 = 「未设置」，不是 false：一次读盘绝不把「未表态」落成「明确关闭」。
  assert.equal('betaUpdates' in normalizeSettings({}), false);
  assert.equal(normalizeSettings({ betaUpdates: true }).betaUpdates, true);
  assert.equal(normalizeSettings({ betaUpdates: false }).betaUpdates, false);
  assert.equal('betaUpdates' in normalizeSettings({ betaUpdates: 'yes' }), false, '非布尔回落「未设置」');
});

test('readSettingsFile/writeSettingsFile: betaUpdates 往返保留；出现非布尔即整文件损坏（*.corrupt 保留）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-beta-'));
  const file = path.join(dir, 'chamber-settings.json');
  try {
    writeSettingsFile(file, { ...DEFAULT_CHAMBER_SETTINGS, betaUpdates: true });
    const roundTrip = readSettingsFile(file);
    assert.equal(roundTrip.state, 'ok');
    assert.equal(roundTrip.settings.betaUpdates, true);
    // 关闭态也能往返（false 与「未设置」是两种事实，绝不混同）。
    writeSettingsFile(file, { ...DEFAULT_CHAMBER_SETTINGS, betaUpdates: false });
    const closed = readSettingsFile(file);
    assert.equal(closed.state, 'ok');
    assert.equal(closed.settings.betaUpdates, false);

    // 出现时必须布尔，否则整文件判 corrupt（与既有布尔键同规；Swift StartupSettings 同一判据）。
    for (const malformed of [{ betaUpdates: 1 }, { betaUpdates: null }, { betaUpdates: 'true' }]) {
      writeFileSync(file, JSON.stringify(malformed), 'utf8');
      const read = readSettingsFile(file);
      assert.equal(read.state, 'corrupt', JSON.stringify(malformed) + ' 必须判损坏');
      assert.equal('betaUpdates' in read.settings, false, '损坏时整文件不采信（无偏好）');
      assert.ok(existsSync(`${file}.corrupt`), '损坏文件保留为 *.corrupt（可逆取证）');
      rmSync(`${file}.corrupt`, { force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeSupported: betaUpdatesSupported 是调用方事实（Swift 壳 + 注入 beta feed），缺省 false', () => {
  assert.equal(computeSupported('darwin', true, 'swift', true).betaUpdatesSupported, true);
  assert.equal(computeSupported('darwin', true, 'swift').betaUpdatesSupported, false, '缺省 = 不支持（安全的一侧）');
  // 与既有门同一形状：字段恒在（可选只是一种跨版本读法）。
  assert.equal(computeSupported('freebsd', false).betaUpdatesSupported, false);
  assert.equal(computeSupported('win32', true, 'electron').betaUpdatesSupported, false);
});

test('settings-get badgeSupported follows edges.badgeCountApiAvailable() (computeSupported 5th arg)', async () => {
  const leaves = { setKeepAwake: async () => {}, setLoginItem: async () => ({ ok: true as const }) };
  const denied = installSettingsHarness(leaves, { badgeCountApiAvailable: false, platform: 'win32' });
  const deniedStatus = await denied.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal((deniedStatus as { supported: ChamberSettingsSupported }).supported.badgeSupported, false);
  const allowed = installSettingsHarness(leaves, { badgeCountApiAvailable: true, platform: 'win32' });
  const allowedStatus = await allowed.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal((allowedStatus as { supported: ChamberSettingsSupported }).supported.badgeSupported, true);
  // Undefined keeps the legacy platform-only default.
  assert.equal(computeSupported('win32', true, 'electron', false, undefined).badgeSupported, true);
  assert.equal(computeSupported('win32', true, 'electron', false, false).badgeSupported, false);
});

test('S-E settings-set: betaUpdates=true 在无 beta feed 的构建上被响亮拒绝；false 永远允许', async () => {
  const leaves = { setKeepAwake: async () => {}, setLoginItem: async () => ({ ok: true as const }) };
  const unsupported = installSettingsHarness(leaves);
  const rejected = await unsupported.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { betaUpdates: true } });
  assert.deepEqual(rejected, { error: 'beta update channel is unavailable in this build' });
  assert.equal(unsupported.holder().betaUpdates, undefined, '被拒绝的偏好绝不落入 holder');
  assert.equal(unsupported.persistCalls.length, 0, '被拒绝的偏好绝不持久化');

  // 关闭永远允许（即便能力门为 false——绝不把用户锁在 beta 里）。
  const off = await unsupported.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { betaUpdates: false } });
  assert.equal(settingsOf(off).betaUpdates, false);
  assert.equal(unsupported.holder().betaUpdates, false);

  // 能力门为真的构建（Swift 壳 + --native-updater-beta）：true 被接受、持久化并推送。
  const supported = installSettingsHarness(leaves, { flavor: 'swift', nativeBetaChannelSwitch: true });
  const status = await supported.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal((status as { supported: ChamberSettingsSupported }).supported.betaUpdatesSupported, true);
  const accepted = await supported.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { betaUpdates: true } });
  assert.equal(settingsOf(accepted).betaUpdates, true);
  assert.equal(supported.holder().betaUpdates, true);
  assert.equal(supported.persistCalls.at(-1)?.betaUpdates, true);
  assert.ok(supported.pushes.length > 0, '成功应用必须推送 settings-changed');

  // Electron flavor 恒 false：即便有人误传 beta 通道开关，组合门也必须挡住。
  const electron = installSettingsHarness(leaves, { flavor: 'electron', nativeBetaChannelSwitch: true });
  const electronStatus = await electron.invoke(IPC_CHANNELS.SETTINGS_GET, null);
  assert.equal((electronStatus as { supported: ChamberSettingsSupported }).supported.betaUpdatesSupported, false);
});

// ---------------------------------------------------------------------------
// shortcutsDocument（design 25 §8.4，P08）：原始 JSON 文本持久化 —— 读路径不解析
// （坏/未来文档留在文件里，由 shim 判 unreadable 并拒绝覆盖），写入口只做形状校验。
// ---------------------------------------------------------------------------

const VALID_SHORTCUTS_TEXT = JSON.stringify({
  schemaVersion: 2,
  profiles: { 'desktop:macos': { 'test.open': null } },
});

test('shortcutsDocument: validatePatch 接受合法 JSON 文本并原样保留（不重新序列化）', () => {
  assert.deepEqual(validatePatch({ shortcutsDocument: VALID_SHORTCUTS_TEXT }),
    { ok: true, patch: { shortcutsDocument: VALID_SHORTCUTS_TEXT } });
  // 未知顶层键与未知 profile 内容整体透传（前向兼容：未来 profile/命令 id 不拒绝）。
  const unknownKeys = '{"schemaVersion":1,"profiles":{"desktop:macos":{"future.command":{"code":"KeyK","modifiers":[]}}},"extra":1}';
  assert.deepEqual(validatePatch({ shortcutsDocument: unknownKeys }),
    { ok: true, patch: { shortcutsDocument: unknownKeys } });
});

test('shortcutsDocument: validatePatch 拒绝非字符串/超限/坏 JSON/坏形状（未来版本号单独拒绝）', () => {
  const rejections: Array<[unknown, RegExp]> = [
    [42, /must be a string/],
    [null, /must be a string/],
    ['x'.repeat(MAX_SHORTCUTS_DOCUMENT_CHARS + 1), /exceeds 65536 characters/],
    ['not json', /valid JSON/],
    ['null', /JSON object/],
    ['[]', /JSON object/],
    ['{}', /schemaVersion must be 1 or 2/],
    ['{"schemaVersion":3,"profiles":{}}', /newer than supported/],
    ['{"schemaVersion":"2","profiles":{}}', /schemaVersion must be 1 or 2/],
    ['{"schemaVersion":1}', /profiles must be an object/],
    ['{"schemaVersion":1,"profiles":[]}', /profiles must be an object/],
  ];
  for (const [value, pattern] of rejections) {
    const result = validatePatch({ shortcutsDocument: value });
    assert.equal(result.ok, false, JSON.stringify(value).slice(0, 60));
    if (!result.ok) assert.match(result.error, pattern);
  }
});

test('shortcutsDocument: normalize 读路径只认 string + 上限，绝不解析也绝不把坏文档拖成整文件损坏', () => {
  // 合法 JSON：原样保留（读路径不重新序列化）。
  assert.equal(normalizeSettings({ shortcutsDocument: VALID_SHORTCUTS_TEXT }).shortcutsDocument,
    VALID_SHORTCUTS_TEXT);
  // 坏 JSON 文本同样保留：判定在 shim（unreadable + 拒写），store 只是管道。
  assert.equal(normalizeSettings({ shortcutsDocument: 'not json' }).shortcutsDocument, 'not json');
  // 上限边界：恰好 MAX 保留，MAX+1 丢弃；非 string 丢弃。
  assert.equal(normalizeSettings({ shortcutsDocument: 'x'.repeat(MAX_SHORTCUTS_DOCUMENT_CHARS) })
    .shortcutsDocument?.length, MAX_SHORTCUTS_DOCUMENT_CHARS);
  assert.equal('shortcutsDocument' in normalizeSettings({ shortcutsDocument: 'x'.repeat(MAX_SHORTCUTS_DOCUMENT_CHARS + 1) }), false);
  assert.equal('shortcutsDocument' in normalizeSettings({ shortcutsDocument: 42 }), false);
  assert.equal('shortcutsDocument' in normalizeSettings({}), false, '缺省 = 从未持久化（不伪造空文档）');
  assert.equal('shortcutsDocument' in DEFAULT_CHAMBER_SETTINGS, false, 'DEFAULT 不含该字段');
});

test('readSettingsFile/writeSettingsFile: shortcutsDocument 原样往返；坏文本不触发整文件 corrupt', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chamber-settings-shortcuts-'));
  const file = path.join(dir, 'chamber-settings.json');
  try {
    writeSettingsFile(file, { ...DEFAULT_CHAMBER_SETTINGS, shortcutsDocument: VALID_SHORTCUTS_TEXT });
    const roundTrip = readSettingsFile(file);
    assert.equal(roundTrip.state, 'ok');
    assert.equal(roundTrip.settings.shortcutsDocument, VALID_SHORTCUTS_TEXT, '原始文本逐字往返');

    // 手工放入坏 JSON 文本：整文件仍 ok（不是 corrupt），原文保留给 shim 判 unreadable。
    writeFileSync(file, JSON.stringify({ shortcutsDocument: 'not json' }), 'utf8');
    const unreadable = readSettingsFile(file);
    assert.equal(unreadable.state, 'ok', '坏文档不得把整份 chamber 设置拖成 corrupt');
    assert.equal(unreadable.settings.shortcutsDocument, 'not json');

    // 非 string / 超限：前向兼容容忍（丢弃该字段），文件本身仍 ok。
    for (const malformed of [{ shortcutsDocument: 42 }, { shortcutsDocument: 'x'.repeat(MAX_SHORTCUTS_DOCUMENT_CHARS + 1) }]) {
      writeFileSync(file, JSON.stringify(malformed), 'utf8');
      const read = readSettingsFile(file);
      assert.equal(read.state, 'ok');
      assert.equal('shortcutsDocument' in read.settings, false, '非法读值丢弃，其余设置照常采信');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S-E settings-set: shortcutsDocument 合法补丁 → 持久化 + holder + settings-get；非法补丁响亮拒绝且不落盘', async () => {
  const leaves = { setKeepAwake: async () => {}, setLoginItem: async () => ({ ok: true as const }) };
  const harness = installSettingsHarness(leaves);
  const accepted = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { shortcutsDocument: VALID_SHORTCUTS_TEXT } });
  assert.equal(settingsOf(accepted).shortcutsDocument, VALID_SHORTCUTS_TEXT);
  assert.equal(harness.holder().shortcutsDocument, VALID_SHORTCUTS_TEXT);
  assert.equal(harness.persistCalls.at(-1)?.shortcutsDocument, VALID_SHORTCUTS_TEXT);
  assert.ok(harness.pushes.length > 0, '成功应用必须推送 settings-changed');

  const rejected = await harness.invoke(IPC_CHANNELS.SETTINGS_SET, { patch: { shortcutsDocument: '{broken' } });
  assert.deepEqual(rejected, { error: 'shortcutsDocument must be valid JSON' });
  assert.equal(harness.persistCalls.length, 1, '被拒绝的补丁绝不持久化');
  assert.equal(settingsOf(await harness.invoke(IPC_CHANNELS.SETTINGS_GET, null)).shortcutsDocument,
    VALID_SHORTCUTS_TEXT, 'settings-get 回旧值（内存未被污染）');
});
