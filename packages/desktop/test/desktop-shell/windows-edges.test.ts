/**
 * Electron HostEdges semantics (Windows Electron active design 23; Linux Electron removed;
 * macOS Electron support removed) — exercises electron/electron-edges.ts with a
 * fake `electron` module injected through node:module registerHooks (no real
 * Electron runtime needed on POSIX CI).
 * Covers: complete HostEdges Pick (launchApp removed from the contract), focusMainWindow,
 * tray/keep-awake/login-item hooks + fallbacks, Windows AUMID login-item name,
 * win32 notification construction/click routing/timedOut retention/handleActivation,
 * honest win32 badge refusal, non-Windows badge refusal, no Electron macOS sound/darwin
 * branches, exception-safe window facts, dialogs and open edges.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import type { ElectronEdgesHost } from '../../electron/electron-edges.ts';
import { MAX_ACTIVE_NATIVE_NOTIFICATIONS } from '../../notifications.ts';
import type { HostSetBadgeResult } from '../../host-edges.ts';
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts';

type ConsoleMethod = 'error' | 'warn';

const calls: unknown[][] = [];
function record(name: string, ...args: unknown[]): void { calls.push([name, ...args]); }

interface ActivationDetails { type: string; arguments?: string }

const state = {
  notifications: [] as FakeNotification[],
  notificationConstructorError: null as Error | null,
  notificationSupported: true,
  notificationSupportedError: null as Error | null,
  notificationShowError: null as Error | null,
  showBehavior: 'show' as 'show' | 'failed' | 'silent',
  failedError: 'toast failed',
  emitCloseOnClose: false,
  activationCallback: null as ((details: ActivationDetails) => void) | null,
  activationRegistrations: 0,
  badgeApiResult: true,
  setBadgeCountError: null as Error | null,
  loginItemOpen: false,
  loginItemOverride: null as (() => { openAtLogin: boolean; status?: string }) | null,
  loginItemSettingsError: null as Error | null,
  openExternalError: null as Error | null,
  openPathError: '',
  messageBoxResponse: 0,
  keepAwakeStartError: null as Error | null,
  keepAwakeStopError: null as Error | null,
};

class FakeNotification extends EventEmitter {
  readonly options: Record<string, unknown>;
  closed = 0;
  constructor(options: Record<string, unknown>) {
    super();
    if (state.notificationConstructorError !== null) throw state.notificationConstructorError;
    this.options = options;
    state.notifications.push(this);
  }
  static isSupported(): boolean {
    record('Notification.isSupported');
    if (state.notificationSupportedError !== null) throw state.notificationSupportedError;
    return state.notificationSupported;
  }
  static handleActivation(callback: (details: ActivationDetails) => void): void {
    state.activationRegistrations += 1;
    state.activationCallback = callback;
  }
  show(): void {
    record('Notification.show');
    if (state.notificationShowError !== null) throw state.notificationShowError;
    if (state.showBehavior === 'show') this.emit('show');
    else if (state.showBehavior === 'failed') this.emit('failed', {}, state.failedError);
  }
  close(): void {
    this.closed += 1;
    record('Notification.close');
    if (state.emitCloseOnClose) this.emit('close');
  }
}

interface FakeApp {
  isPackaged: boolean;
  setBadgeCount?: (count: number) => boolean;
  setLoginItemSettings: (settings: Record<string, unknown>) => void;
  getLoginItemSettings: () => { openAtLogin: boolean; status?: string };
}

const app: FakeApp = {
  isPackaged: true,
  setBadgeCount: () => { throw new Error('uninitialized setBadgeCount'); },
  setLoginItemSettings: () => {},
  getLoginItemSettings: () => ({ openAtLogin: state.loginItemOpen }),
};

interface FakeDialog {
  showMessageBox: (win: unknown, opts: unknown) => Promise<{ response: number }>;
  showErrorBox: (title: string, detail: string) => void;
}
const dialog: FakeDialog = {
  showMessageBox: async () => ({ response: 0 }),
  showErrorBox: () => {},
};

interface FakeShell {
  openExternal: (url: string) => Promise<void>;
  openPath: (p: string) => Promise<string>;
  showItemInFolder: (p: string) => void;
}
const shell: FakeShell = {
  openExternal: async () => {},
  openPath: async () => '',
  showItemInFolder: () => {},
};

const nativeTheme: { themeSource: 'light' | 'dark' | 'system' } = { themeSource: 'system' };
const powerMonitor = new EventEmitter();
const activeBlockers = new Set<number>();
let nextBlockerId = 1;
const powerSaveBlocker = {
  isStarted: (id: number): boolean => {
    record('powerSaveBlocker.isStarted', id);
    return activeBlockers.has(id);
  },
  start: (type: string): number => {
    record('powerSaveBlocker.start', type);
    if (state.keepAwakeStartError !== null) throw state.keepAwakeStartError;
    const id = nextBlockerId;
    nextBlockerId += 1;
    activeBlockers.add(id);
    return id;
  },
  stop: (id: number): boolean => {
    record('powerSaveBlocker.stop', id);
    if (state.keepAwakeStopError !== null) throw state.keepAwakeStopError;
    return activeBlockers.delete(id);
  },
};

const fakeElectron = {
  Notification: FakeNotification,
  app,
  dialog,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  shell,
};
(globalThis as { __dshChamberWindowsEdgesElectron?: typeof fakeElectron }).__dshChamberWindowsEdgesElectron = fakeElectron;
const ELECTRON_STUB_SOURCE = [
  'const fake = globalThis.__dshChamberWindowsEdgesElectron;',
  'export const Notification = fake.Notification;',
  'export const app = fake.app;',
  'export const dialog = fake.dialog;',
  'export const nativeTheme = fake.nativeTheme;',
  'export const powerMonitor = fake.powerMonitor;',
  'export const powerSaveBlocker = fake.powerSaveBlocker;',
  'export const shell = fake.shell;',
].join('\n');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: 'dsh-test:fake-electron', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'dsh-test:fake-electron') {
      return { format: 'module', shortCircuit: true, source: ELECTRON_STUB_SOURCE };
    }
    return nextLoad(url, context);
  },
});
const { createElectronEdges, WINDOWS_APP_USER_MODEL_ID, WINDOWS_TOAST_ACTIVATOR_CLSID } = await import('../../electron/electron-edges.ts');

const defaultSetBadgeCount = (count: number): boolean => {
  record('setBadgeCount', count);
  if (state.setBadgeCountError !== null) throw state.setBadgeCountError;
  return state.badgeApiResult;
};
const defaultSetLoginItemSettings = (settings: Record<string, unknown>): void => {
  record('setLoginItemSettings', settings);
  if (state.loginItemSettingsError !== null) throw state.loginItemSettingsError;
  state.loginItemOpen = settings.openAtLogin === true;
};
const defaultGetLoginItemSettings = (): { openAtLogin: boolean; status?: string } => {
  record('getLoginItemSettings');
  return state.loginItemOverride !== null ? state.loginItemOverride() : { openAtLogin: state.loginItemOpen };
};
const defaultShowMessageBox = async (winOrOpts: unknown, maybeOpts?: unknown): Promise<{ response: number }> => {
  if (maybeOpts === undefined) record('showMessageBox', winOrOpts);
  else record('showMessageBox', winOrOpts, maybeOpts);
  return { response: state.messageBoxResponse };
};
const defaultShowErrorBox = (title: string, detail: string): void => {
  record('showErrorBox', title, detail);
};
const defaultOpenExternal = async (url: string): Promise<void> => {
  record('openExternal', url);
  if (state.openExternalError !== null) throw state.openExternalError;
};
const defaultOpenPath = async (p: string): Promise<string> => {
  record('openPath', p);
  return state.openPathError;
};
const defaultShowItemInFolder = (p: string): void => {
  record('showItemInFolder', p);
};

function reset(): void {
  calls.length = 0;
  state.notifications.length = 0;
  state.notificationConstructorError = null;
  state.notificationSupported = true;
  state.notificationSupportedError = null;
  state.notificationShowError = null;
  state.showBehavior = 'show';
  state.failedError = 'toast failed';
  state.emitCloseOnClose = false;
  state.activationCallback = null;
  state.activationRegistrations = 0;
  state.badgeApiResult = true;
  state.setBadgeCountError = null;
  state.loginItemOpen = false;
  state.loginItemOverride = null;
  state.loginItemSettingsError = null;
  state.openExternalError = null;
  state.openPathError = '';
  state.messageBoxResponse = 0;
  state.keepAwakeStartError = null;
  state.keepAwakeStopError = null;
  activeBlockers.clear();
  nextBlockerId = 1;
  nativeTheme.themeSource = 'system';
  powerMonitor.removeAllListeners('resume');
  app.isPackaged = true;
  app.setBadgeCount = defaultSetBadgeCount;
  app.setLoginItemSettings = defaultSetLoginItemSettings;
  app.getLoginItemSettings = defaultGetLoginItemSettings;
  dialog.showMessageBox = defaultShowMessageBox;
  dialog.showErrorBox = defaultShowErrorBox;
  shell.openExternal = defaultOpenExternal;
  shell.openPath = defaultOpenPath;
  shell.showItemInFolder = defaultShowItemInFolder;
}
beforeEach(() => { reset(); });

async function withPlatform<T>(platform: NodeJS.Platform, run: () => T | Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  if (descriptor === undefined) throw new Error('process.platform descriptor missing');
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
}

async function captureConsole<T>(method: ConsoleMethod, run: () => T | Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console[method];
  console[method] = (...args: unknown[]) => {
    lines.push(args.map(arg => (typeof arg === 'string' ? arg : String(arg))).join(' '));
  };
  try {
    const result = await run();
    return { result, lines };
  } finally {
    console[method] = original;
  }
}

function makeWindow(flags: Partial<{
  destroyed: boolean;
  visible: boolean;
  minimized: boolean;
  focused: boolean;
  loading: boolean;
  crashed: boolean;
  sendThrows: boolean;
  loadThrows: boolean;
  visibleThrows: boolean;
}> = {}) {
  const f = {
    destroyed: flags.destroyed ?? false,
    visible: flags.visible ?? true,
    minimized: flags.minimized ?? false,
    focused: flags.focused ?? true,
    loading: flags.loading ?? false,
    crashed: flags.crashed ?? false,
    sendThrows: flags.sendThrows ?? false,
    loadThrows: flags.loadThrows ?? false,
    visibleThrows: flags.visibleThrows ?? false,
  };
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const window = {
    flags: f,
    sent,
    isDestroyed: () => f.destroyed,
    isVisible: () => {
      if (f.visibleThrows) throw new Error('isVisible failed');
      return f.visible;
    },
    isMinimized: () => f.minimized,
    isFocused: () => f.focused,
    webContents: {
      isCrashed: () => f.crashed,
      isLoading: () => {
        if (f.loadThrows) throw new Error('isLoading failed');
        return f.loading;
      },
      send: (channel: string, payload: unknown) => {
        if (f.sendThrows) throw new Error('send failed');
        sent.push({ channel, payload });
      },
    },
  };
  return window;
}

interface TestEdgeOptions {
  showMainWindow?: () => boolean;
  trayAvailable?: () => boolean;
  setKeepAwake?: (on: boolean) => void;
  setLoginItem?: (enabled: boolean) => { ok: true } | { ok: false; error: string };
  setTaskbarOverlayBadge?: (count: number) => HostSetBadgeResult;
}

function createTestEdges(windowRef: { current: ReturnType<typeof makeWindow> | null }, options: TestEdgeOptions = {}) {
  const showCalls: number[] = [];
  const shownSubscribers = new Set<() => void>();
  // Cast: fallback/absence tests intentionally omit individual hooks to exercise
  // the runtime defensive branches; production main.ts supplies all four hooks.
  const host = {
    mainWindow: () => windowRef.current as never,
    showMainWindow: () => {
      showCalls.push(showCalls.length + 1);
      return options.showMainWindow === undefined ? true : options.showMainWindow();
    },
    onMainWindowShown: (cb: () => void) => {
      shownSubscribers.add(cb);
      return () => { shownSubscribers.delete(cb); };
    },
    ...(options.trayAvailable === undefined ? {} : { trayAvailable: options.trayAvailable }),
    ...(options.setKeepAwake === undefined ? {} : { setKeepAwake: options.setKeepAwake }),
    ...(options.setLoginItem === undefined ? {} : { setLoginItem: options.setLoginItem }),
    ...(options.setTaskbarOverlayBadge === undefined ? {} : { setTaskbarOverlayBadge: options.setTaskbarOverlayBadge }),
  } as ElectronEdgesHost;
  const edges = createElectronEdges(host);
  return { edges, showCalls, shownSubscribers };
}

function sourceToken(sourceId: string) {
  return { sourceId, fingerprint: sourceId === 'local' ? 'local' : 'a'.repeat(64), generation: 1 };
}

test('factory exposes every required HostEdges member (launchApp removed as dead surface)', () => {
  const { edges } = createTestEdges({ current: null });
  const asRecord = edges as unknown as Record<string, unknown>;
  const methods = [
    'rendererPush', 'showNativeNotification', 'notificationSupported', 'setBadge',
    'nativeThemeSet', 'badgeCountApiAvailable', 'trayAvailable', 'setKeepAwake',
    'isFocused', 'focusMainWindow', 'onSystemResume', 'onMainWindowShown',
    'webViewLoading', 'webViewContentAlive', 'mainWindowAlive',
    'retireNotificationsForSources', 'openExternal', 'openPath', 'showItemInFolder',
    'showError', 'showMessage', 'setLoginItem',
  ];
  for (const method of methods) assert.equal(typeof asRecord[method], 'function', method);
  assert.equal(typeof edges.isPackaged, 'boolean');
  assert.equal('launchApp' in asRecord, false, 'launchApp was removed from HostEdges and is no longer part of the factory');
  assert.equal('rendererPushResult' in asRecord, false, 'Windows Electron uses the boolean rendererPush edge');
  assert.equal('setBadgeAndWait' in asRecord, false, 'Electron setBadge reports the real synchronous result');
  assert.equal(WINDOWS_APP_USER_MODEL_ID, 'com.dshchamber.desktop');
  assert.equal(WINDOWS_TOAST_ACTIVATOR_CLSID, '8f6c2a3e-4b1d-4f5a-9c7e-2d6b8a1f0c3e');
  assert.match(WINDOWS_TOAST_ACTIVATOR_CLSID, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test('electron-edges carries no macOS Electron branches (no darwin gate, no Glass sound option)', () => {
  const source = stripComments(readFileSync(new URL('../../electron/electron-edges.ts', import.meta.url), 'utf8'));
  assert.doesNotMatch(source, /darwin/i, 'Electron macOS support was removed: no darwin branch remains');
  assert.doesNotMatch(source, /Glass/, 'the macOS Glass notification sound is gone');
  assert.doesNotMatch(source, /sound\s*:/, 'Electron notifications never pass a sound option');
  assert.match(
    source,
    /const created = new Notification\(\{\s*title: spec\.title,\s*body: spec\.body,\s*silent: spec\.silent \?\? false,\s*\}\)/,
    'notification construction keeps Windows title/body/silent only',
  );
  assert.match(source, /if \(process\.platform === 'win32' && details\?\.reason === 'timedOut'\) return;?$/m, 'Windows Action Center retention stays');
  assert.match(source, /name: WINDOWS_APP_USER_MODEL_ID/, 'Windows login-item Run value name stays pinned to the AUMID');
  assert.doesNotMatch(source, /app\.setBadgeCount\(/, 'Linux setBadgeCount badge path is removed (Electron is Windows-only)');
  assert.match(source, /host\.setTaskbarOverlayBadge\(count\)/, 'Windows overlay badge delegates to the main-window overlay hook');
});

test('focusMainWindow delegates to showMainWindow and rejects loudly when nothing can be restored', async () => {
  const windowRef: { current: ReturnType<typeof makeWindow> | null } = { current: null };
  let available = true;
  const { edges, showCalls } = createTestEdges(windowRef, { showMainWindow: () => available });
  await edges.focusMainWindow();
  assert.equal(showCalls.length, 1);
  available = false;
  await assert.rejects(() => edges.focusMainWindow(), /no main window available to restore/);
  assert.equal(showCalls.length, 2);
});

test('trayAvailable reports the host fact and fails closed (false) when absent or throwing', () => {
  assert.equal(createTestEdges({ current: null }).edges.trayAvailable(), false);
  assert.equal(createTestEdges({ current: null }, { trayAvailable: () => true }).edges.trayAvailable(), true);
  const throwing = createTestEdges({ current: null }, { trayAvailable: () => { throw new Error('tray probe'); } });
  assert.equal(throwing.edges.trayAvailable(), false);
});

test('setKeepAwake delegates to the host hook or owns one idempotent prevent-app-suspension blocker', async () => {
  const seen: boolean[] = [];
  const hooked = createTestEdges({ current: null }, { setKeepAwake: on => { seen.push(on); } });
  hooked.edges.setKeepAwake(true);
  hooked.edges.setKeepAwake(false);
  assert.deepEqual(seen, [true, false]);
  assert.equal(calls.filter(call => call[0] === 'powerSaveBlocker.start').length, 0);

  const fallback = createTestEdges({ current: null });
  fallback.edges.setKeepAwake(true);
  fallback.edges.setKeepAwake(true);
  fallback.edges.setKeepAwake(false);
  fallback.edges.setKeepAwake(false);
  const starts = calls.filter(call => call[0] === 'powerSaveBlocker.start');
  const stops = calls.filter(call => call[0] === 'powerSaveBlocker.stop');
  assert.deepEqual(starts, [['powerSaveBlocker.start', 'prevent-app-suspension']]);
  assert.deepEqual(stops, [['powerSaveBlocker.stop', 1]]);

  state.keepAwakeStartError = new Error('blocker failed');
  const { result, lines } = await captureConsole('error', () => {
    fallback.edges.setKeepAwake(true);
  });
  assert.equal(result, undefined);
  assert.ok(lines.some(line => line.includes('setKeepAwake 失败') && line.includes('blocker failed')));
});

test('setLoginItem on Windows pins the AUMID Run value name and verifies read-back', async () => {
  await withPlatform('win32', async () => {
    const { edges } = createTestEdges({ current: null });
    edges.setLoginItem(true);
    assert.deepEqual(calls.find(call => call[0] === 'setLoginItemSettings'), [
      'setLoginItemSettings',
      { openAtLogin: true, name: 'com.dshchamber.desktop' },
    ]);
    assert.ok(calls.some(call => call[0] === 'getLoginItemSettings'), 'read-back is mandatory');
    calls.length = 0;
    edges.setLoginItem(false);
    assert.deepEqual(calls.find(call => call[0] === 'setLoginItemSettings'), [
      'setLoginItemSettings',
      { openAtLogin: false, name: 'com.dshchamber.desktop' },
    ]);
  });
});

test('setLoginItem uses the OS read-back discrepancy as a loud failure, not fake success', async () => {
  await withPlatform('win32', async () => {
    const { edges } = createTestEdges({ current: null });
    state.loginItemOverride = () => ({ openAtLogin: false });
    const { lines } = await captureConsole('error', () => { edges.setLoginItem(true); });
    assert.ok(lines.some(line => line.includes('setLoginItem 回读不符')), lines.join('\n'));
  });
});

test('setLoginItem delegates to the host hook and logs hook failures; non-Windows fallback refuses', async () => {
  await withPlatform('win32', async () => {
    const seen: boolean[] = [];
    const hooked = createTestEdges({ current: null }, { setLoginItem: enabled => { seen.push(enabled); return { ok: true }; } });
    hooked.edges.setLoginItem(true);
    assert.deepEqual(seen, [true]);
    const failing = createTestEdges({ current: null }, { setLoginItem: () => ({ ok: false, error: 'denied by policy' }) });
    const captured = await captureConsole('error', () => { failing.edges.setLoginItem(true); });
    assert.ok(captured.lines.some(line => line.includes('denied by policy')));
  });
  await withPlatform('darwin', async () => {
    calls.length = 0;
    const { edges } = createTestEdges({ current: null });
    const { lines } = await captureConsole('error', () => { edges.setLoginItem(true); });
    assert.ok(lines.some(line => line.includes('setLoginItem 失败')), lines.join('\n'));
    assert.equal(calls.filter(call => call[0] === 'setLoginItemSettings').length, 0);
  });
});

test('isPackaged mirrors app.isPackaged', () => {
  app.isPackaged = true;
  assert.equal(createTestEdges({ current: null }).edges.isPackaged, true);
  app.isPackaged = false;
  assert.equal(createTestEdges({ current: null }).edges.isPackaged, false);
});

test('win32 badge without the overlay hook is honestly unavailable and never calls setBadgeCount', async () => {
  await withPlatform('win32', () => {
    const { edges } = createTestEdges({ current: null });
    assert.equal(edges.badgeCountApiAvailable(), false);
    assert.deepEqual(edges.setBadge(4), {
      applied: false,
      reason: 'Windows taskbar overlay badge setter is unavailable',
    });
    assert.equal(calls.filter(call => call[0] === 'setBadgeCount').length, 0);
  });
});

test('win32 taskbar overlay badge delegates to the main overlay hook (including 0=clear) and reports failures honestly', async () => {
  await withPlatform('win32', () => {
    const seen: number[] = [];
    let result: HostSetBadgeResult = { applied: true };
    let throwError: Error | null = null;
    const { edges } = createTestEdges({ current: null }, {
      setTaskbarOverlayBadge: (count) => {
        seen.push(count);
        if (throwError !== null) throw throwError;
        return result;
      },
    });
    assert.equal(edges.badgeCountApiAvailable(), true);
    assert.deepEqual(edges.setBadge(5), { applied: true });
    assert.deepEqual(edges.setBadge(0), { applied: true }, '0 is forwarded to clear the overlay');
    assert.deepEqual(seen, [5, 0]);
    result = { applied: false, reason: 'no-main-window' };
    assert.deepEqual(edges.setBadge(2), { applied: false, reason: 'no-main-window' });
    throwError = new Error('overlay failed');
    const thrown = edges.setBadge(1);
    assert.equal(thrown.applied, false);
    assert.match(thrown.applied ? '' : thrown.reason, /overlay failed/);
    assert.equal(calls.filter(call => call[0] === 'setBadgeCount').length, 0, 'win32 never touches app.setBadgeCount');
  });
});

test('non-Windows badge path is honestly refused (Linux Electron removed)', async () => {
  await withPlatform('darwin', () => {
    const { edges } = createTestEdges({ current: null });
    assert.equal(edges.badgeCountApiAvailable(), false);
    const refused = edges.setBadge(2);
    assert.equal(refused.applied, false);
    assert.match(refused.applied ? '' : refused.reason, /only supported on Windows/);
    assert.equal(calls.filter(call => call[0] === 'setBadgeCount').length, 0, 'non-Windows never touches app.setBadgeCount');
  });
});

test('notifications never pass a sound option and win32 click routes through showMainWindow before onActivated', async () => {
  await withPlatform('win32', () => {
    const order: string[] = [];
    const { edges, showCalls } = createTestEdges({ current: makeWindow() as never }, {
      showMainWindow: () => { order.push('show'); return true; },
    });
    const handle = edges.showNativeNotification({ title: 'Done', body: 'Session finished', sound: 'Ping' }, {
      token: sourceToken('local'),
      onActivated: () => { order.push('route'); },
    });
    const notification = state.notifications[0];
    assert.ok(notification !== undefined);
    assert.equal(notification.options.title, 'Done');
    assert.equal(notification.options.body, 'Session finished');
    assert.equal(notification.options.silent, false, 'omitted silent defaults false (system default sound, Swift non-silent parity)');
    assert.equal('sound' in notification.options, false, 'Electron must not forward the Swift-face sound field');
    notification.emit('click');
    assert.deepEqual(order, ['show', 'route']);
    assert.equal(showCalls.length, 1);
    handle.dispose();
    notification.emit('click');
    assert.deepEqual(order, ['show', 'route', 'show'], 'disposed click restores the window but drops the route');
  });
});

test('Windows Electron notifications omit the Swift-face sound option and honour silent=true', async () => {
  await withPlatform('win32', async () => {
    const { edges } = createTestEdges({ current: makeWindow() as never });
    const outcome = await edges.showNativeNotification({ title: 'A', body: 'B', silent: true, sound: 'Ping' }, null).shown;
    assert.deepEqual(outcome, { shown: true });
    const options = state.notifications[0]?.options ?? {};
    assert.equal('sound' in options, false, 'Electron notifications stay title/body/silent only');
    assert.equal(options.silent, true);
  });
});

test('a notification click that cannot restore a window does not call the core route', async () => {
  await withPlatform('win32', () => {
    let routed = 0;
    const { edges } = createTestEdges({ current: null }, { showMainWindow: () => false });
    const handle = edges.showNativeNotification({ title: 'A', body: 'B' }, {
      token: sourceToken('local'),
      onActivated: () => { routed += 1; },
    });
    state.notifications[0]?.emit('click');
    assert.equal(routed, 0);
    handle.dispose();
  });
});

test('notification construction/show failures resolve shown:false without throwing and clean the registry', async () => {
  await withPlatform('win32', async () => {
    const { edges } = createTestEdges({ current: makeWindow() as never });
    state.notificationConstructorError = new Error('Cannot create Notification before app is ready');
    let handle: ReturnType<typeof edges.showNativeNotification> | undefined;
    assert.doesNotThrow(() => { handle = edges.showNativeNotification({ title: 'A', body: 'B' }, null); });
    assert.ok(handle !== undefined);
    const constructed = await handle.shown;
    assert.equal(constructed.shown, false);
    if (!constructed.shown) assert.match(constructed.error, /Cannot create Notification before app is ready/);
    assert.equal(edges.retireNotificationsForSources(new Set(['local'])), 0);

    state.notificationConstructorError = null;
    state.notificationShowError = new Error('show exploded');
    const failed = edges.showNativeNotification({ title: 'A', body: 'B' }, {
      token: sourceToken('local'),
      onActivated: () => {},
    });
    const outcome = await failed.shown;
    assert.equal(outcome.shown, false);
    if (!outcome.shown) assert.match(outcome.error, /show exploded/);
    assert.equal(edges.retireNotificationsForSources(new Set(['local'])), 0, 'failed show must not stay registered');
  });
});

test('native notification failed event keeps the raw OS error on Windows and non-Windows', async () => {
  await withPlatform('win32', async () => {
    state.showBehavior = 'failed';
    const { edges } = createTestEdges({ current: makeWindow() as never });
    const outcome = await edges.showNativeNotification({ title: 'A', body: 'B' }, null).shown;
    assert.equal(outcome.shown, false);
    if (!outcome.shown) {
      assert.equal(outcome.error, 'toast failed');
      assert.equal(outcome.failureClass, undefined, 'ordinary failures keep the core retryable default');
    }
  });
  reset();
  await withPlatform('darwin', async () => {
    state.showBehavior = 'failed';
    const { edges } = createTestEdges({ current: makeWindow() as never });
    const outcome = await edges.showNativeNotification({ title: 'A', body: 'B' }, null).shown;
    assert.equal(outcome.shown, false);
    if (!outcome.shown) assert.equal(outcome.error, 'toast failed');
  });
});

test('Windows OS-policy toast failures map to failureClass permanent (Swift denied parity)', async () => {
  await withPlatform('win32', async () => {
    state.showBehavior = 'failed';
    state.failedError = 'Notification failed - Settings prevent the notification from being delivered. (HRESULT: -2143420143)';
    const { edges } = createTestEdges({ current: makeWindow() as never });
    const outcome = await edges.showNativeNotification({ title: 'A', body: 'B' }, null).shown;
    assert.equal(outcome.shown, false);
    if (!outcome.shown) {
      assert.match(outcome.error, /Settings prevent the notification/);
      assert.equal(outcome.failureClass, 'permanent');
    }
  });
  reset();
  await withPlatform('win32', async () => {
    state.showBehavior = 'failed';
    state.failedError = 'Notification failed - The notification platform is unavailable. (HRESULT: -2143420155)';
    const { edges } = createTestEdges({ current: makeWindow() as never });
    const outcome = await edges.showNativeNotification({ title: 'A', body: 'B' }, null).shown;
    assert.equal(outcome.shown, false);
    if (!outcome.shown) assert.equal(outcome.failureClass, undefined, 'transient platform failure stays retryable');
  });
  reset();
  await withPlatform('darwin', async () => {
    state.showBehavior = 'failed';
    state.failedError = 'Notification failed - Settings prevent the notification from being delivered. (HRESULT: -2143420143)';
    const { edges } = createTestEdges({ current: makeWindow() as never });
    const outcome = await edges.showNativeNotification({ title: 'A', body: 'B' }, null).shown;
    assert.equal(outcome.shown, false);
    if (!outcome.shown) assert.equal(outcome.failureClass, undefined, 'classification is Windows-specific');
  });
});

test('retireNotificationsForSources closes matching notifications and leaves test banners alone', async () => {
  await withPlatform('win32', () => {
    const { edges } = createTestEdges({ current: makeWindow() as never });
    const local = edges.showNativeNotification({ title: 'A', body: 'B' }, { token: sourceToken('local'), onActivated: () => {} });
    const remote = edges.showNativeNotification({ title: 'C', body: 'D' }, { token: sourceToken('dsh-a'), onActivated: () => {} });
    const testBanner = edges.showNativeNotification({ title: 'T', body: 'T' }, null);
    void local; void remote; void testBanner;
    const retired = edges.retireNotificationsForSources(new Set(['dsh-a']));
    assert.equal(retired, 1);
    assert.equal(state.notifications[0]?.closed, 0);
    assert.equal(state.notifications[1]?.closed, 1);
    assert.equal(state.notifications[2]?.closed, 0);
  });
});

test('bounded active notifications evict and close the oldest banner on overflow', async () => {
  await withPlatform('win32', async () => {
    const { edges } = createTestEdges({ current: makeWindow() as never });
    const { lines } = await captureConsole('warn', () => {
      for (let i = 0; i < MAX_ACTIVE_NATIVE_NOTIFICATIONS + 2; i += 1) {
        void edges.showNativeNotification({ title: 'T' + String(i), body: 'B' }, null);
      }
    });
    assert.equal(state.notifications.length, MAX_ACTIVE_NATIVE_NOTIFICATIONS + 2);
    assert.equal(state.notifications[0]?.closed, 1, 'oldest banner is closed when the cap is exceeded');
    assert.equal(state.notifications[1]?.closed, 1, 'second oldest banner is closed by the next overflow');
    assert.equal(state.notifications[2]?.closed, 0);
    assert.ok(lines.some(line => line.includes('活跃原生通知已达上限')));
  });
});

test('Windows timedOut close keeps the Action Center click route; userCanceled/non-Windows close drops it', async () => {
  await withPlatform('win32', () => {
    const { edges } = createTestEdges({ current: makeWindow() as never });
    void edges.showNativeNotification({ title: 'A', body: 'B' }, { token: sourceToken('local'), onActivated: () => {} });
    state.notifications[0]?.emit('close', { reason: 'timedOut' });
    assert.equal(edges.retireNotificationsForSources(new Set(['local'])), 1);
  });
  reset();
  await withPlatform('win32', () => {
    const { edges } = createTestEdges({ current: makeWindow() as never });
    void edges.showNativeNotification({ title: 'A', body: 'B' }, { token: sourceToken('local'), onActivated: () => {} });
    state.notifications[0]?.emit('close', { reason: 'userCanceled' });
    assert.equal(edges.retireNotificationsForSources(new Set(['local'])), 0);
  });
  reset();
  await withPlatform('darwin', () => {
    const { edges } = createTestEdges({ current: makeWindow() as never });
    void edges.showNativeNotification({ title: 'A', body: 'B' }, { token: sourceToken('local'), onActivated: () => {} });
    state.notifications[0]?.emit('close');
    assert.equal(edges.retireNotificationsForSources(new Set(['local'])), 0);
  });
});

test('Electron 44 handleActivation is registered on win32 only (not non-Windows) and restores the window without double-routing', async () => {
  await withPlatform('win32', () => {
    const { edges, showCalls } = createTestEdges({ current: makeWindow() as never });
    assert.equal(state.activationRegistrations, 1);
    assert.ok(state.activationCallback !== null);
    state.activationCallback?.({ type: 'click', arguments: '' });
    assert.equal(showCalls.length, 1);
    state.activationCallback?.({ type: 'action', arguments: 'type=action&action=0&tag=x' });
    state.activationCallback?.({ type: 'reply', arguments: 'type=reply&tag=x' });
    assert.equal(showCalls.length, 1, 'only click activations restore the window');
    void edges;
  });
  reset();
  await withPlatform('darwin', () => {
    createTestEdges({ current: makeWindow() as never });
    assert.equal(state.activationRegistrations, 0, 'handleActivation is a Windows-only API');
  });
});

test('notificationSupported mirrors Electron and fails closed on throws', () => {
  const { edges } = createTestEdges({ current: null });
  assert.equal(edges.notificationSupported(), true);
  state.notificationSupported = false;
  assert.equal(edges.notificationSupported(), false);
  state.notificationSupportedError = new Error('probe failed');
  assert.equal(edges.notificationSupported(), false);
});

test('window facts are exception-safe and never claim delivery or focus on a crashed/destroyed window', () => {
  const windowRef: { current: ReturnType<typeof makeWindow> | null } = { current: makeWindow() };
  const { edges } = createTestEdges(windowRef);
  assert.equal(edges.rendererPush('chan', { ok: 1 }), true);
  assert.deepEqual(windowRef.current?.sent, [{ channel: 'chan', payload: { ok: 1 } }]);
  assert.equal(edges.webViewContentAlive(), true);
  assert.equal(edges.mainWindowAlive(), true);
  assert.equal(edges.webViewLoading(), false);
  assert.equal(edges.isFocused(), true);

  const window = windowRef.current;
  assert.ok(window !== null);
  window.flags.crashed = true;
  assert.equal(edges.webViewContentAlive(), false);
  assert.equal(edges.rendererPush('chan', 2), false, 'crashed renderer must never count as delivered');
  window.flags.crashed = false;
  window.flags.sendThrows = true;
  assert.equal(edges.rendererPush('chan', 3), false, 'a throwing send is a delivery failure');
  window.flags.sendThrows = false;
  window.flags.loading = true;
  assert.equal(edges.webViewLoading(), true);
  window.flags.loading = false;
  window.flags.loadThrows = true;
  assert.equal(edges.webViewLoading(), true, 'loading probe failure is treated as still loading');
  window.flags.loadThrows = false;
  window.flags.visibleThrows = true;
  assert.equal(edges.isFocused(), false, 'focus probe failure must be false');
  window.flags.visibleThrows = false;
  window.flags.visible = false;
  assert.equal(edges.isFocused(), false);
  window.flags.visible = true;
  window.flags.focused = false;
  assert.equal(edges.isFocused(), false);
  window.flags.focused = true;
  window.flags.destroyed = true;
  assert.equal(edges.mainWindowAlive(), false);
  assert.equal(edges.webViewContentAlive(), false);
  assert.equal(edges.webViewLoading(), true, 'destroyed window counts as loading');
  assert.equal(edges.isFocused(), false);
  assert.equal(edges.rendererPush('chan', 4), false);

  windowRef.current = null;
  assert.equal(edges.rendererPush('chan', 5), false);
  assert.equal(edges.webViewContentAlive(), false);
  assert.equal(edges.mainWindowAlive(), false);
  assert.equal(edges.webViewLoading(), true);
  assert.equal(edges.isFocused(), false);
});

test('showMessage parents the dialog only to a visible, non-minimized window; hidden/minimized/no window are parentless', async () => {
  const window = makeWindow();
  const windowRef: { current: ReturnType<typeof makeWindow> | null } = { current: window };
  const { edges } = createTestEdges(windowRef);
  state.messageBoxResponse = 1;
  const opts = { type: 'warning' as const, message: 'Confirm?', buttons: ['Cancel', 'OK'], defaultId: 0, cancelId: 0, noLink: true };
  assert.equal(await edges.showMessage(opts), 1);
  assert.deepEqual(calls.find(call => call[0] === 'showMessageBox'), ['showMessageBox', window, opts]);
  // Hidden-to-tray and minimized windows are not usable modal parents; the security
  // confirmation must still be shown parentless (never swallowed/throwing unavailable).
  for (const flags of [{ visible: false }, { minimized: true }, { destroyed: true }] as const) {
    calls.length = 0;
    windowRef.current = makeWindow(flags);
    assert.equal(await edges.showMessage(opts), 1, JSON.stringify(flags))
    assert.deepEqual(calls.find(call => call[0] === 'showMessageBox'), ['showMessageBox', opts], JSON.stringify(flags))
  }
  calls.length = 0;
  windowRef.current = null;
  assert.equal(await edges.showMessage(opts), 1, 'no window also shows parentless')
  assert.deepEqual(calls.find(call => call[0] === 'showMessageBox'), ['showMessageBox', opts])
  calls.length = 0;
  windowRef.current = makeWindow({ visibleThrows: true });
  assert.equal(await edges.showMessage(opts), 1, 'throwing visibility facts fall back to parentless')
  assert.deepEqual(calls.find(call => call[0] === 'showMessageBox'), ['showMessageBox', opts])
});

test('openExternal/openPath/showItemInFolder/showError forward platform failures loudly', async () => {
  const { edges } = createTestEdges({ current: null });
  await edges.openExternal('https://example.com/a');
  assert.deepEqual(calls.find(call => call[0] === 'openExternal'), ['openExternal', 'https://example.com/a']);
  state.openExternalError = new Error('no handler for scheme');
  await assert.rejects(() => edges.openExternal('vscode://file/tmp/a'), /no handler for scheme/);
  await edges.openPath('C:\\work\\a');
  assert.deepEqual(calls.find(call => call[0] === 'openPath'), ['openPath', 'C:\\work\\a']);
  state.openPathError = 'path does not exist';
  await assert.rejects(() => edges.openPath('C:\\work\\missing'), /path does not exist/);
  edges.showItemInFolder('C:\\work\\a');
  assert.deepEqual(calls.find(call => call[0] === 'showItemInFolder'), ['showItemInFolder', 'C:\\work\\a']);
  edges.showError('Title', 'Detail');
  assert.deepEqual(calls.find(call => call[0] === 'showErrorBox'), ['showErrorBox', 'Title', 'Detail']);
});

test('system resume delivers the timestamp and a throwing subscriber never escapes the event boundary', async () => {
  const { edges } = createTestEdges({ current: null });
  const received: number[] = [];
  edges.onSystemResume(timestamp => { received.push(timestamp); });
  powerMonitor.emit('resume');
  assert.equal(received.length, 1);
  assert.equal(typeof received[0], 'number');
  edges.onSystemResume(() => { throw new Error('subscriber boom'); });
  const { lines } = await captureConsole('warn', () => { powerMonitor.emit('resume'); });
  assert.ok(lines.some(line => line.includes('system-resume 订阅回调失败') && line.includes('subscriber boom')));
});

test('main-window show subscriptions register through the host and nativeThemeSet tracks the app palette', () => {
  const windowRef: { current: ReturnType<typeof makeWindow> | null } = { current: null };
  const { edges, shownSubscribers } = createTestEdges(windowRef);
  const seen: number[] = [];
  edges.onMainWindowShown(() => { seen.push(seen.length + 1); });
  assert.equal(shownSubscribers.size, 1);
  for (const subscriber of shownSubscribers) subscriber();
  assert.deepEqual(seen, [1]);
  edges.nativeThemeSet('dark');
  assert.equal(nativeTheme.themeSource, 'dark');
  edges.nativeThemeSet('system');
  assert.equal(nativeTheme.themeSource, 'system');
});
