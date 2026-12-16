/**
 * update-gate.ts pure-logic tests (design 11) — node:test, no DOM. Covers the
 *「检查更新」button disable gates, mirrored from the main-process runCheck()
 * phase gates (a re-check must never clobber an in-flight check/download or a
 * completed download), plus the「重启并安装」availability gate, mirrored from
 * updater.restartAndInstall() (restart into the downloaded update — completed
 * download on an installable shape only).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  betaUpdatesRowVisible, betaUpdatesSwitchState, isRestartCancellation, restartFailureView,
  restartTimeoutFailureStale, updateCheckDisabled, updateCheckPlatformBlocked,
  updateActionFailureView, updateIndicatorView, updateRestartAvailable, updateTechDetailsVisible,
} from '../../src/client/update-gate.ts';
import type { UpdatePhase, UpdateState } from '../../src/ambient/update-bridge.d.ts';
import { en, zh } from '../../src/locales.ts';
import { classifyBlockedReason, NATIVE_SHELL_BLOCKED_REASON } from '../../src/client/blocked-reason.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

test('updateCheckDisabled: an explicit check is disabled while a check/download owns the flow', () => {
  assert.equal(updateCheckDisabled('checking'), true);
  assert.equal(updateCheckDisabled('downloading'), true);
  // 原生（Sparkle）安装中也拥有流程——重查绝不把 installing 打回 checking。
  assert.equal(updateCheckDisabled('installing'), true);
});

test('updateCheckDisabled: a completed download is final for this version', () => {
  assert.equal(updateCheckDisabled('downloaded'), true);
});

test('updateCheckDisabled: checkable phases stay enabled', () => {
  assert.equal(updateCheckDisabled(undefined), false);
  assert.equal(updateCheckDisabled('idle'), false);
  assert.equal(updateCheckDisabled('up-to-date'), false);
  assert.equal(updateCheckDisabled('available'), false);
  assert.equal(updateCheckDisabled('error'), false);
});

test('updateCheckPlatformBlocked: unsupported-platform reason is blocked, other reasons stay checkable', () => {
  assert.equal(updateCheckPlatformBlocked('auto-update is not supported on this platform'), true);
  assert.equal(updateCheckPlatformBlocked('some other reason'), false);
  assert.equal(updateCheckPlatformBlocked(null), false);
  assert.equal(updateCheckPlatformBlocked(undefined), false);
});

test('updateRestartAvailable: only a completed download on an installable shape offers the restart action', () => {
  assert.equal(updateRestartAvailable('downloaded', null), true);
  assert.equal(updateRestartAvailable('downloaded', null), true);
  assert.equal(updateRestartAvailable('downloaded', null), true);
});

test('updateRestartAvailable: every non-downloaded phase is not restartable', () => {
  assert.equal(updateRestartAvailable(undefined, null), false);
  assert.equal(updateRestartAvailable('idle', null), false);
  assert.equal(updateRestartAvailable('checking', null), false);
  assert.equal(updateRestartAvailable('up-to-date', null), false);
  assert.equal(updateRestartAvailable('available', null), false);
  assert.equal(updateRestartAvailable('downloading', null), false);
  assert.equal(updateRestartAvailable('error', null), false);
  // 原生安装中（phase installing）绝不提供第二次「重启并安装」入口。
  assert.equal(updateRestartAvailable('installing', null), false);
});

test('updateRestartAvailable: a blocked install shape never offers the restart action', () => {
  assert.equal(updateRestartAvailable('downloaded', 'auto-update is not supported on this platform'), false);
  assert.equal(updateRestartAvailable('downloaded', 'some blocked reason'), false);
  assert.equal(updateRestartAvailable('downloaded', undefined), false);
});

// --- 「接收预览版（beta）更新」开关门（design 11 §6 / design 25 §7；v4 = 纯偏好通道） ---

test('betaUpdatesSwitchState: 能力门优先——宿主说不支持时禁用并报 unsupported', () => {
  // 缺字段/宿主事实为假 = 该构建没有可切换的两条通道 feed URL（非原生壳，或构建期未成对注入）。
  assert.deepEqual(
    betaUpdatesSwitchState({ update: null, supported: false }),
    { checked: false, disabled: true, reason: 'unsupported' },
  );
  // 历史推送里已有 beta 通道时 checked 仍只回读相位事实，但纪律仍是禁用。
  assert.deepEqual(
    betaUpdatesSwitchState({ update: { channel: 'beta' }, supported: false }),
    { checked: true, disabled: true, reason: 'unsupported' },
  );
});

test('betaUpdatesSwitchState: 更新面未水合/不可用时禁用并报 unavailable（未知不等于可用）', () => {
  assert.deepEqual(
    betaUpdatesSwitchState({ update: null, supported: true }),
    { checked: false, disabled: true, reason: 'unavailable' },
  );
});

test('betaUpdatesSwitchState: 可用构建上开关 = 壳推送的生效通道（普通开关，默认关）', () => {
  assert.deepEqual(
    betaUpdatesSwitchState({ update: { channel: 'stable' }, supported: true }),
    { checked: false, disabled: false, reason: null },
  );
  assert.deepEqual(
    betaUpdatesSwitchState({ update: { channel: 'beta' }, supported: true }),
    { checked: true, disabled: false, reason: null },
  );
});

test('⟨G-06⟩ betaUpdatesRowVisible: 仅宿主明确支持运行期切换（Swift 有 feed）挂载；Windows Electron/旧主进程不挂载', () => {
  assert.equal(betaUpdatesRowVisible({ betaUpdatesSupported: true }), true);
  // Windows Electron 形状：通道由构建封签/环境变量决定、运行期不可切换 → 整行隐藏。
  assert.equal(betaUpdatesRowVisible({ betaUpdatesSupported: false }), false);
  // 旧主进程缺字段：按「不支持」读（与 debugSupported 同款非对称纪律）。
  assert.equal(betaUpdatesRowVisible({}), false);
  assert.equal(betaUpdatesRowVisible(undefined), false);
});

test('betaUpdatesSwitchState: v4 纯偏好——纯门不看安装版本后缀（beta 构建也是普通开关）', () => {
  // 门只收 update/supported 两个事实：版本后缀
  // 不再产生特殊态。源码锚：纯门里不得重新出现版本形状/后缀判定或 preview-build 态。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const gate = readFileSync(path.resolve(here, '../../src/client/update-gate.ts'), 'utf8');
  assert.doesNotMatch(gate, /-beta\./, 'update-gate.ts 不得重新引入版本后缀通道判定（v4）');
  assert.doesNotMatch(gate, /preview-build/, 'update-gate.ts 不得保留 preview-build 特殊态（v4）');
});

test('beta 订阅开关：UpdateSection 只做文案映射，决策走纯门，词条都被消费', () => {
  // 与「调试模式」行同款结构锚（没有渲染测试框架）：钉住接线与「无死词条 / 无特殊态」，
  // 行为面由上面的真值表覆盖。能力门读的是宿主事实 supported.betaUpdatesSupported。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const updateSection = readFileSync(path.resolve(here, '../../src/client/UpdateSection.tsx'), 'utf8');
  assert.match(updateSection, /status\?\.supported\.betaUpdatesSupported === true/);
  assert.match(updateSection, /betaUpdatesSwitchState\(\{ update, supported \}\)/);
  assert.match(updateSection, /applySettingsPatch\(\{ betaUpdates: next \}\)/);
  assert.match(updateSection, /betaUpdatesRowVisible\(status\?\.supported\) && <BetaUpdatesRow t=\{t\} \/>/);
  assert.doesNotMatch(updateSection, /updateBetaUpdatesPreviewBuild|preview-build/, 'v4 不得保留 beta 构建特殊态');
  for (const key of ['updateBetaUpdatesLabel', 'updateBetaUpdatesDesc']) {
    assert.match(updateSection, new RegExp("t\\('" + key + "'"), key + ' 未被 UpdateSection 消费');
  }
});

test('⟨G-06⟩ UpdateSection: 不支持方不渲染 BetaUpdatesRow/禁用开关，误导性的「需要原生壳」文案已清理', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const updateSection = readFileSync(path.resolve(here, '../../src/client/UpdateSection.tsx'), 'utf8');
  // BetaUpdatesRow 只有唯一挂载点，且被能力门短路：false 时整行不渲染（自然没有禁用开关）。
  assert.equal([...updateSection.matchAll(/<BetaUpdatesRow\b/g)].length, 1, 'BetaUpdatesRow 只应有唯一条件挂载点');
  assert.match(updateSection, /\{betaUpdatesRowVisible\(status\?\.supported\) && <BetaUpdatesRow t=\{t\} \/>\}/);
  // 误导文案与旧分支已删除：组件不再消费、双语字典不再保留死键。
  assert.doesNotMatch(updateSection, /updateBetaUpdatesUnsupported/);
  assert.equal('updateBetaUpdatesUnsupported' in zh, false);
  assert.equal('updateBetaUpdatesUnsupported' in en, false);
  // Swift 支持形状仍走原开关语义：词条与描述保留。
  assert.match(updateSection, /t\('updateBetaUpdatesLabel'\)/);
  assert.match(updateSection, /t\('updateBetaUpdatesDesc'\)/);
});

test('原生壳 blocked reason：分类、跨包锁步与未知原因诚实透传（2026-09 模块评审 E）', () => {
  // 字面量锁步：desktop 侧 update-headless.ts 的 wire 值必须与本插件逐字一致。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const desktopSource = readFileSync(
    path.resolve(here, '../../../desktop/update-headless.ts'),
    'utf8',
  );
  const match = /NATIVE_SHELL_INSTALL_BLOCKED_REASON = '([^']+)'/.exec(desktopSource);
  assert.ok(match, 'desktop 侧应导出 NATIVE_SHELL_INSTALL_BLOCKED_REASON');
  assert.equal(NATIVE_SHELL_BLOCKED_REASON, match[1], '原生壳 reason 字面量必须跨包锁步');
  assert.equal(NATIVE_SHELL_BLOCKED_REASON, '原生壳不支持自动安装');

  // 分类：一类已知（原生壳）+ 未知兜底。
  assert.equal(classifyBlockedReason('原生壳不支持自动安装'), 'native-shell');
  assert.equal(classifyBlockedReason('some future reason'), 'unknown');
  assert.equal(classifyBlockedReason(null), 'unknown');
  assert.equal(classifyBlockedReason(undefined), 'unknown');

  // 原生壳原因不是「平台不支持自动更新」——检查按钮仍可用（design 25 §7）。
  assert.equal(updateCheckPlatformBlocked('原生壳不支持自动安装'), false);
});

// --- P05 / P02 / P20-B 呈现纯门（design 25 §7、design 05 §5、design 15 §1） ---
//
// 本包没有 React 渲染测试设施（不新增 jsdom/react-dom）；「显示什么」全部收在这些纯门
// 真值表里，JSX 侧只留源码文本锚（同 settings-groups.test.ts:222-239 的先例）。

const here = path.dirname(fileURLToPath(import.meta.url));
const readClientSource = (name: string): string => readFileSync(path.resolve(here, '../../src/client', name), 'utf8');
const updateGateSource = readClientSource('update-gate.ts');
const updateSectionSource = readClientSource('UpdateSection.tsx');

/** 完整 UpdateState 事实（门只读 phase，其余字段给足类型面）。 */
const updateState = (phase: UpdatePhase): UpdateState => ({
  phase,
  currentVersion: '1.0.0',
  latestVersion: null,
  channel: 'stable',
  revision: 1,
  downloadPercent: null,
  releaseUrl: null,
  installBlockedReason: null,
  error: null,
});

test('⟨P05⟩ updateTechDetailsVisible: 只有非空 error 才渲染折叠入口（空/纯空白/未携带不渲染）', () => {
  assert.equal(updateTechDetailsVisible('The update feed returned 404'), true);
  assert.equal(updateTechDetailsVisible('   '), false);
  assert.equal(updateTechDetailsVisible(''), false);
  assert.equal(updateTechDetailsVisible(null), false);
  assert.equal(updateTechDetailsVisible(undefined), false);
});

test('⟨P05⟩ 折叠块只展开 update.error：details/summary/pre 接线，不重复 restartFailureText、无弹窗', () => {
  // 空 error 不渲染入口的判定在纯门；组件只在门通过时渲染 details（无渲染测试框架的
  // 结构锚同 settings-groups.test.ts 先例）。
  assert.match(updateSectionSource, /if \(!updateTechDetailsVisible\(update\.error\)\) return null/);
  assert.match(updateSectionSource, /<details className=\{css\.updateTechDetails\}>/);
  assert.match(updateSectionSource, /<summary>\{t\('updateTechDetails'\)\}<\/summary>/);
  assert.match(updateSectionSource, /<pre>\{update\.error\}<\/pre>/);
  assert.match(updateSectionSource, /<TechDetails update=\{update\} t=\{t\} \/>/);
  // restart 失败已有独立的 restartFailureText 行；技术详情不重复它。
  assert.doesNotMatch(updateSectionSource, /<pre>\{update\.restartFailureText\}<\/pre>/);
  // 行内展开，绝不弹窗（design 11「更新无弹窗」）。
  assert.doesNotMatch(updateSectionSource, /window\.alert|window\.confirm|<dialog/);
});

test('⟨P20-B⟩ restartFailureView: fullscreen-timeout 是唯一专属文案码，其余拒绝一律通用面', () => {
  assert.equal(restartFailureView('fullscreen-timeout'), 'fullscreen-timeout');
  // 未知/其他错误绝不冒充「退出全屏超时」。
  assert.equal(restartFailureView('restart already in progress'), 'refused');
  assert.equal(restartFailureView('native updater refused'), 'refused');
  assert.equal(restartFailureView(''), 'refused');
  assert.equal(restartFailureView(null), 'none');
  assert.equal(restartFailureView(undefined), 'none');
});

test('⟨P20-B⟩ isRestartCancellation: 仅用户取消码静默，其他拒绝/超时/未知一律不是取消', () => {
  assert.equal(isRestartCancellation('update-tasks-cancelled'), true);
  // 任何其他码都不得被误吞成取消（拒绝/超时/未知仍需走既有可见拒绝面）。
  assert.equal(isRestartCancellation('fullscreen-timeout'), false);
  assert.equal(isRestartCancellation('restart already in progress'), false);
  assert.equal(isRestartCancellation('update-tasks-unavailable'), false);
  assert.equal(isRestartCancellation('native updater refused'), false);
  assert.equal(isRestartCancellation(''), false);
  assert.equal(isRestartCancellation(null), false);
  assert.equal(isRestartCancellation(undefined), false);
});

test('⟨P20-B⟩ isRestartCancellation: 取消码与 desktop updater 契约逐字锁步', () => {
  // main-shell 的 authorizeUpdateInstall 与 updater 的 INSTALL_AUTHORIZATION_CANCELLED
  // 必须与本桥的静默码一致；漂移会让用户取消弹出假拒绝行。
  const desktopUpdater = readFileSync(path.resolve(here, '../../../desktop/updater.ts'), 'utf8');
  const match = /INSTALL_AUTHORIZATION_CANCELLED = '([^']+)'/.exec(desktopUpdater);
  assert.ok(match, 'desktop 侧应声明 INSTALL_AUTHORIZATION_CANCELLED');
  assert.equal(match[1], 'update-tasks-cancelled');
  assert.equal(isRestartCancellation(match[1]), true);
});

test('⟨P20-B⟩ UpdateSection: 保存 result.error，超时走专文案并保留重试，其余走 actionRefused', () => {
  assert.match(updateSectionSource, /restartFailureView\(result\.error\) === 'fullscreen-timeout'/);
  assert.match(updateSectionSource, /setRestartError\(result\.error\)/);
  assert.match(updateSectionSource, /restartFailureView\(restartError\) === 'fullscreen-timeout'/);
  assert.match(updateSectionSource, /t\('updateFullscreenTimeout'\)/);
  // 失败分支先 setBusyKind(null)（行内「重启并安装」重新启用 = 可重试），再分流。
  assert.match(updateSectionSource, /if \(result\.ok\) return\s*setBusyKind\(null\)/);
  assert.match(updateSectionSource, /setActionFailure\(result\.error\)/);
  // 拒绝原因必须经纯门分文案，而不是一律「状态已变化」。
  assert.match(updateSectionSource, /updateActionFailureView\(actionFailure\)/);
});

test('⟨P20-B⟩ UpdateSection: 用户取消任务保护（update-tasks-cancelled）在 busy 释放后静默返回', () => {
  const callback = /void requestUpdateRestart\(revision\)\.then\(result => \{([\s\S]*?)\n    \}\)/.exec(
    updateSectionSource,
  );
  assert.ok(callback, 'onRestart 的 requestUpdateRestart 回调应保持可识别结构');
  const body = callback[1];
  const busyRelease = body.indexOf('setBusyKind(null)');
  const cancelReturn = body.indexOf('if (isRestartCancellation(result.error)) return');
  assert.ok(busyRelease >= 0, '拒绝/取消分支必须先释放 busy');
  assert.ok(cancelReturn > busyRelease, '取消分支必须在 busy 释放之后');
  // 取消分支之前不得写拒绝行、不得落 console 拒绝、不得写全屏超时错误。
  const beforeCancel = body.slice(0, cancelReturn);
  assert.equal(beforeCancel.includes('console.warn'), false, '取消不得写 console 拒绝');
  assert.equal(beforeCancel.includes('setActionFailure'), false, '取消不得写拒绝行');
  assert.equal(beforeCancel.includes('setRestartError'), false, '取消不得写超时/拒绝原文');
  // 既有分流保持：fullscreen-timeout 走专属文案，其余拒绝仍 console.warn + actionFailure。
  const fullscreen = body.indexOf("restartFailureView(result.error) === 'fullscreen-timeout'");
  const warn = body.indexOf("console.warn('[update] restart refused:', result.error)");
  const actionFailure = body.indexOf('setActionFailure(result.error)');
  assert.ok(fullscreen > cancelReturn, 'fullscreen-timeout 分支必须保留在取消分支之后');
  assert.ok(warn > fullscreen, '非取消拒绝仍写 console 拒绝');
  assert.ok(actionFailure > warn, '非取消拒绝仍写 actionFailure');
});

test('⟨P2-1⟩ restartTimeoutFailureStale: installing / 取消回 downloaded / 失败推送使 timeout 拒绝行过期', () => {
  assert.equal(restartTimeoutFailureStale(null), false);
  // 进入 installing：安装流程实际在推进（Windows 授权/prepare 或 Sparkle 安装），旧 timeout 过期。
  assert.equal(restartTimeoutFailureStale({ phase: 'installing' }), true);
  // 授权取消回 downloaded（无新 restartFailureText）或失败回 downloaded+restartFailureText。
  assert.equal(restartTimeoutFailureStale({ phase: 'downloaded' }), true);
  assert.equal(restartTimeoutFailureStale({ phase: 'downloaded', restartFailureText: 'task prepare failed' }), true);
  // 失败/结束相位。
  assert.equal(restartTimeoutFailureStale({ phase: 'error' }), true);
  assert.equal(restartTimeoutFailureStale({ phase: 'up-to-date' }), true);
  // 普通检查/下载相位不是安装流程推进/结束的证据：不擅自清 timeout 文案。
  for (const phase of ['idle', 'checking', 'available', 'downloading'] as const) {
    assert.equal(restartTimeoutFailureStale({ phase }), false, phase);
  }
});

test('⟨P2-1⟩ UpdateSection: 只清 timeout 类拒绝（installing/cancel/失败推送），其他拒绝保持', () => {
  assert.match(updateSectionSource, /if \(!restartTimeoutFailureStale\(update\)\) return/);
  assert.match(updateSectionSource, /setActionFailure\(prev => \(prev !== null && updateActionFailureView\(prev\) === 'timeout' \? null : prev\)\)/);
  // 离开已观测的 installing（取消/失败回 downloaded）也解除 busy，允许重试。
  assert.match(updateSectionSource, /sawInstalling\.current && update\.phase !== 'installing'/);
  assert.match(updateSectionSource, /sawInstalling\.current = false\s*setBusyKind\(null\)/);
});

test('⟨P2-1⟩ update-store: restart invoke race is attempt-scoped, cancelled on installing push, cleared on leaving installing', () => {
  const storeSource = readClientSource('update-store.ts');
  assert.match(storeSource, /withRestartInvokeTimeout\(owner, api\.restartAndInstall\(revision\)\)/);
  assert.match(storeSource, /if \(state\.phase === 'installing'\) restartInFlight\.cancelInvokeTimeout\?\.\(\)/);
  assert.match(storeSource, /wasInstalling && state\.phase !== 'installing'/);
  // 下载路径保持原有的 15s 竞速（P2-1 只改 restart）。
  assert.match(storeSource, /withInvokeTimeout\(api\.download\(revision\)\)/);
});

test('⟨P02⟩ updateIndicatorView: 未水合 / 窄栏 / idle / up-to-date / error 一律不渲染', () => {
  assert.deepEqual(updateIndicatorView(null, true), { kind: 'none', labelKey: null });
  assert.deepEqual(updateIndicatorView(updateState('idle'), true), { kind: 'none', labelKey: null });
  assert.deepEqual(updateIndicatorView(updateState('up-to-date'), true), { kind: 'none', labelKey: null });
  // 失败不显示侧栏红点：失败信息只在设置「更新」组呈现（design 05 §5 被否方案④）。
  assert.deepEqual(updateIndicatorView(updateState('error'), true), { kind: 'none', labelKey: null });
  // 窄栏 rail 只渲染触发按钮（官方 DesktopUpdateIndicator 同样 !wide → null）。
  assert.deepEqual(updateIndicatorView(updateState('available'), false), { kind: 'none', labelKey: null });
});

test('⟨P02⟩ updateIndicatorView: wide 的五个相位 → busy/download + 专属文案键', () => {
  assert.deepEqual(updateIndicatorView(updateState('checking'), true), { kind: 'busy', labelKey: 'updateIndicatorChecking' });
  assert.deepEqual(updateIndicatorView(updateState('downloading'), true), { kind: 'busy', labelKey: 'updateIndicatorDownloading' });
  assert.deepEqual(updateIndicatorView(updateState('installing'), true), { kind: 'busy', labelKey: 'updateIndicatorInstalling' });
  assert.deepEqual(updateIndicatorView(updateState('available'), true), { kind: 'download', labelKey: 'updateIndicatorAvailable' });
  assert.deepEqual(updateIndicatorView(updateState('downloaded'), true), { kind: 'download', labelKey: 'updateIndicatorDownloaded' });
});

test('⟨P02/P05/P20⟩ 新词条 zh/en 同批有值，且每条都被消费（无死键）', () => {
  // en/zh key-set mirror 由 settings/settings-groups.test.ts 的全局断言守着；这里钉
  // 「有文案 + 有消费者」，避免新词条悄悄变成死键。
  const keys = [
    'updateTechDetails', 'updateFullscreenTimeout',
    'updateIndicatorChecking', 'updateIndicatorAvailable', 'updateIndicatorDownloading',
    'updateIndicatorDownloaded', 'updateIndicatorInstalling',
  ] as const;
  for (const key of keys) {
    assert.equal(typeof zh[key], 'string', key + ' 缺 zh 词条');
    assert.equal(typeof en[key], 'string', key + ' 缺 en 词条');
    assert.notEqual(zh[key].trim(), '', key + ' zh 文案为空');
    assert.notEqual(en[key].trim(), '', key + ' en 文案为空');
  }
  // 指示器词条只在纯门里映射（组件不硬编码相位文案）。
  for (const key of keys.filter(key => key.startsWith('updateIndicator'))) {
    assert.match(updateGateSource, new RegExp("'" + key + "'"), key + ' 未被 update-gate 消费');
  }
  assert.match(updateSectionSource, /t\('updateTechDetails'\)/);
  assert.match(updateSectionSource, /t\('updateFullscreenTimeout'\)/);
});

test('S-21：页面更新面零发现——store/section/gate 绝不自跑 GitHub 查询或 fetch', () => {
  // 发现单源在壳侧（native → updateNativeAction kind=check → Sparkle appcast；
  // Electron → electron-updater feed）。页面只消费 dsh-chamber:update-state-changed
  // 推送的相位——这里把「页面不得出现第二条发现腿」钉成回归锁。
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const file of ['update-store.ts', 'update-gate.ts', 'UpdateSection.tsx']) {
    const source = readFileSync(path.resolve(here, '../../src/client', file), 'utf8');
    assert.doesNotMatch(source, /api\.github\.com/, file + ' 不得内嵌 GitHub API 发现（S-21）');
    assert.doesNotMatch(source, /\bfetch\s*\(/, file + ' 不得自己出网发现更新（S-21）');
  }
});
test('updateActionFailureView: busy and no-update refusals are not reported as "state changed"', () => {
  assert.equal(updateActionFailureView('stale confirmation: the update state changed (reload the update section and retry)'), 'stale')
  assert.equal(updateActionFailureView('download already in progress'), 'busy')
  assert.equal(updateActionFailureView('restart already in progress'), 'busy')
  assert.equal(updateActionFailureView('no update available'), 'no-update')
  assert.equal(updateActionFailureView('fullscreen-timeout'), 'refused')
  assert.equal(updateActionFailureView('restart request timed out: the shell did not answer'), 'timeout')
  assert.equal(updateActionFailureView('restart arm expired: the install did not start'), 'timeout')
  assert.equal(updateActionFailureView('原生壳不支持自动安装（请手动下载新版本）'), 'manual')
  assert.equal(updateActionFailureView('原生壳不支持自动更新安装（请手动下载新版本）'), 'manual')
  assert.equal(typeof zh.updateActionDismiss, 'string')
  assert.equal(typeof en.updateActionDismiss, 'string')
  assert.equal(updateActionFailureView(''), 'refused')
  assert.equal(updateActionFailureView(null), 'refused')
  // 词条必须成对存在（zh 是单源，en 由 Record<keyof typeof zh, string> 锁步）。
  assert.equal(typeof zh.updateActionBusy, 'string')
  assert.equal(typeof en.updateActionBusy, 'string')
  assert.equal(typeof zh.updateActionNoUpdate, 'string')
  assert.equal(typeof en.updateActionNoUpdate, 'string')
})


test('indicator snapshots stay stable through progress, hidden phases and rail changes', () => {
  const start = updateState('downloading')
  const progress = { ...start, downloadPercent: 42, revision: start.revision + 1 }
  assert.equal(updateIndicatorView(start, true), updateIndicatorView(progress, true))
  assert.equal(updateIndicatorView(start, false), updateIndicatorView(updateState('error'), false))
  assert.equal(updateIndicatorView(null, true), updateIndicatorView(updateState('up-to-date'), true))
  assert.notEqual(updateIndicatorView(start, true), updateIndicatorView(updateState('checking'), true),
    'changing the tooltip even when the spinner stays visible must re-render')
})
