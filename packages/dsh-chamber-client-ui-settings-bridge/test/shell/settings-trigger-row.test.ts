/** Sidebar menu, update indicator and launcher ownership (design 05 §5 and design 15). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts';
import { en, zh } from '../../src/locales.ts';
import { launcherGateAvailable, remoteLoginPromptVisible } from '../../src/client/launcher-gate.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const readClient = (name: string): string => readFileSync(path.resolve(here, '../../src/client', name), 'utf8');
const shell = stripComments(readClient('SettingsShell.tsx'));
const indicator = stripComments(readClient('UpdateIndicator.tsx'));
const css = readClient('SettingsShell.module.css').replace(/\/\*[\s\S]*?\*\//gu, '');

test('both widths share one launcher, with an independent update indicator only in the expanded row', () => {
  const row = /<div ref=\{triggerRow\}[^>]*>([\s\S]*?)<\/div>/u.exec(shell);
  assert.ok(row);
  assert.match(row[0], /clsx\(css\.triggerRow, !wide && css\.railRow\)/u);
  assert.match(row[1], /^\s*\{accountLauncher \?\? moreMenu\}\s*\{wide && <UpdateIndicator wide=\{wide\} view=\{updateView\} t=\{t\} onOpen=\{openUpdateSection\} \/>\}\s*$/u);
  assert.doesNotMatch(shell, /aria-label=\{t\('trigger'\)\}|css\.triggerLabel|ref=\{triggerButton\}/u);
  assert.match(shell, /wasOpen\.current && !open && document\.activeElement === document\.body\)\s*triggerRow\.current\?\.querySelector<HTMLButtonElement>\('button\[aria-haspopup="menu"\]'\)\?\.focus\(\)/u);
});

test('the fallback More menu exposes only Settings, including an accessible icon-only rail', () => {
  const menu = shell.slice(shell.indexOf('function MoreMenu('), shell.indexOf('export function SettingsShell('));
  assert.deepEqual([zh.more, zh.trigger, en.more, en.trigger], ['更多', '设置', 'More', 'Settings']);
  assert.match(menu, /<Menu\s+open=\{open\}\s+side="top"\s+portal\s+autoFocus/u);
  assert.match(menu, /aria-label=\{t\('more'\)\}\s+aria-haspopup="menu"\s+aria-expanded=\{open\}/u);
  assert.match(menu, /<IconEllipsisOutlineMedium size=\{14\} \/>\s*\{wide && <span [^>]+>\{t\('more'\)\}<\/span>\}/u);
  assert.match(menu, /items=\{\[\{ id: 'settings', label: t\('trigger'\), icon: <IconSettingsOutlineRegular size=\{14\} \/> \}\]\}/u);
  assert.match(menu, /onSelect=\{\(\) => \{\s*setOpen\(false\)\s*openSettings\(\)/u);
});

test('the More menu survives a missing, unregistered, abdicated or crashed account launcher', () => {
  const bridge = stripComments(readClient('bridge-outlet.tsx'));
  assert.match(shell, /<BridgeEntryBoundary containAll slotKey="settings\.launcher" fallback=\{moreMenu\}>/u);
  assert.match(shell, /slotKey="settings\.launcher"\s+singleFallback=\{moreMenu\}/u);
  assert.match(bridge, /\{content \?\? singleFallback\}/u);
  assert.match(bridge, /opts\?\.fallback \?\? singleFallback/u);
  assert.match(bridge, /data-slot-error=\{slotKey\}>\s*\{singleFallback\}/u);
  assert.match(bridge, /<BridgeEntryBoundary [^>]*fallback=\{singleFallback\}/u);
  assert.match(bridge, /data-slot-error=\{this\.props\.slotKey\}>\s*\{this\.props\.fallback\}/u);
});

test('⟨P02⟩ 指示器点击 = 打开设置并落在客户端页的更新组（不消费 updates.open，不滚动）', () => {
  assert.match(shell, /const openUpdateSection = useCallback\(\(\) => \{\s*openSection\(GENERAL_SECTION_ID\)\s*\}, \[openSection\]\)/);
  // 零新通道/零新弹窗：入口即既有 openSection（setActiveId + setOpen）；不调用
  // updates.open 通道、不引入滚动机制（注释里的差异说明不算消费）。
  assert.doesNotMatch(shell, /updates\.open\s*\(/);
  // 更新入口归 SettingsShell 所有。SettingsPanel 的导航按钮可随键盘焦点滚动。
  const entry = shell.slice(shell.indexOf('export function SettingsShell('));
  assert.match(entry, /const openUpdateSection = useCallback/u);
  assert.doesNotMatch(entry, /scrollIntoView/);
});

test('⟨P02⟩ 同一 update-store 单例投影（不新开订阅、不新开发现腿）', () => {
  // 只读取指示器快照，进度百分比仍由打开的更新行消费。
  assert.match(shell, /const updateView = useSyncExternalStore\(subscribeUpdateState, \(\) => updateIndicatorView\(getUpdateState\(\), wide\)\)/);
  assert.doesNotMatch(shell, /useSyncExternalStore\(subscribeUpdateState, getUpdateState\)/);
  // 官方组件不 import（跨插件禁令；自持实现）。
  assert.doesNotMatch(indicator, /dsh-client-ui-settings-general/);
  // 指示器自身不订阅：纯门投影由 shell 传入（只检查 import/调用面，注释可提 update-store）。
  assert.doesNotMatch(indicator, /useSyncExternalStore/);
  assert.doesNotMatch(indicator, /from '\.\/update-store\.ts'/);
});

test('⟨P02⟩ UpdateIndicator：icon + Tooltip + aria-label，无可见 label；busy/download 两态，无失败红点', () => {
  assert.match(indicator, /<Tooltip label=\{label\} side="top">/);
  assert.match(indicator, /aria-label=\{label\}/);
  assert.match(indicator, /if \(!wide \|\| view\.kind === 'none' \|\| view\.labelKey === null\) return null/);
  assert.match(indicator, /t\(view\.labelKey\)/);
  // 两态图标：转圈 / 下载；失败相位不渲染指示器（无红点）。
  assert.match(indicator, /IconLoadingOutlineRegular className=\{css\.updateIndicatorSpinner\} size=\{14\}/);
  assert.match(indicator, /IconDownloadOutlineRegular size=\{14\}/);
  // 无可见文本：label 只进 tooltip 与 aria-label，绝不渲染成文本节点。
  assert.doesNotMatch(indicator, /\{label\}\s*<\/span>/);
  assert.doesNotMatch(indicator, /triggerLabel/);
});

test('the launcher follows the upstream row, signed-out More and collapsed rail geometry', () => {
  assert.match(css, /\.triggerRow \{[^}]*?display: flex;[^}]*?gap: 8px;[^}]*?width: 100%;\s*margin: 4px 0;/u);
  assert.match(css, /\.triggerRow\.railRow \{\s*width: 36px;\s*margin: 8px 0 10px;/u);
  assert.match(css, /\.moreTrigger \{[^}]*height: 32px;[^}]*var\(--dsh-sidebar-row-padding\)[^}]*var\(--dsh-sidebar-paint-inset\)/u);
  assert.match(css, /\.moreTrigger\.rail \{\s*width: 36px;\s*height: 36px;\s*justify-content: center;/u);
  // 指示器自身的三个状态类存在（组件 className 必须有样式）。
  for (const cls of ['updateIndicator', 'updateIndicatorIcon', 'updateIndicatorSpinner']) {
    assert.match(css, new RegExp('\\.' + cls + ' \\{'), cls + ' 缺 CSS 规则');
  }
});

test('⟨P05⟩ CSS：技术详情 details/pre 行内样式存在（P05 组件接线在 update-gate.test.ts）', () => {
  assert.match(css, /\.updateTechDetails \{[\s\S]*?flex-basis: 100%;[\s\S]*?\}/);
  assert.match(css, /\.updateTechDetails pre \{[\s\S]*?white-space: pre-wrap;[\s\S]*?overflow-wrap: anywhere;[\s\S]*?\}/);
});

test('the launcher uses its own source and gates remote login on a matching controller and active view', () => {
  assert.match(shell, /const launcherReady = launcherGateAvailable\(\{/u)
  assert.match(shell, /const ownServer = servers\.find\(server => server\.id === chamberInstanceId\)/u)
  assert.match(shell, /remoteLogin !== undefined && remoteLoginAvailable\(ownServer, ownFace\?\.sourceFingerprint\)/u)
  assert.match(shell, /remoteLoginPromptVisible\(remoteReady, onboardingInActiveView\) &&[\s\S]*?<RemoteLoginPrompt/u)
  assert.match(shell, /const openSettings = useCallback\(\s*\(sectionId\?: string\) => \{\s*setSelectedId\(defaultSelection\(getServers\(\), chamberInstanceId\)\)/u)
  assert.match(shell, /const openSection = useCallback\(\s*\(id: string\) => \{\s*setSelectedId\(defaultSelection\(getServers\(\), chamberInstanceId\)\)\s*setActiveId\(id\)\s*setOpen\(true\)\s*\},\s*\[chamberInstanceId\],?\s*\)/u)
  // openOnboarding closes the panel and requests the named step, which mounts
  // even when the blank-session automatic stage is closed; completion clears it.
  assert.match(shell, /const openOnboarding = useCallback\(\(id: string\) => \{[\s\S]*?setOpen\(false\)[\s\S]*?setRequestedOnboarding\(id\)[\s\S]*?\}, \[\]\)/);
  assert.match(shell, /const onboardingStep =\s*requestedOnboarding !== undefined\s*\? requestedOnboardingStep\(onboardingSteps, requestedOnboarding\)\s*: onboardingStageState\.step/);
  assert.match(shell, /explicit: requestedOnboarding !== undefined,/);
  assert.match(shell, /setRequestedOnboarding\(undefined\)\s*setCompletedOnboarding/);
  // The launcher receives the official owner share (settingsOpen/openSettings/openOnboarding).
  assert.match(shell, /ownerProps=\{\{[\s\S]*?wide,[\s\S]*?settingsOpen: open,[\s\S]*?openSettings,[\s\S]*?openOnboarding,[\s\S]*?\}\}/);
  assert.equal((shell.match(/slotKey="settings\.launcher"/gu) ?? []).length, 2, 'boundary + outlet at the same single render site');
});

test('account notices use the active expanded launcher source and settings use the live shortcut', () => {
  const row = shell.slice(shell.indexOf('{wide && onboardingInActiveView && launcherReady'), shell.indexOf('<div ref={triggerRow}'));
  assert.match(row, /slots=\{ownSlots\}\s+locale=\{ownFace\.locale\}\s+standard=\{ownSeats\}\s+slotKey="settings\.notice"\s+ownerProps=\{\{ openSettings \}\}/u);
  assert.match(shell, /useSyncExternalStore\(shortcutCatalog\.subscribe, shortcutCatalog\.getSnapshot\)\s*\.find\(\s*row => row\.id === 'settings\.open',?\s*\)/u);
  assert.match(shell, /settingsShortcut \? \{ settingsShortcut \} : \{\}/u);
  assert.match(shell, /useModalLayer\(panelRef, true,/u);
  assert.match(shell, /data-shortcut-modal="settings"/u);
});

test('the launcher and remote-login gates match their full input truth tables', () => {
  for (const slots of [false, true])
    for (const face of [false, true])
      for (const local of [false, true])
        for (const remoteReady of [false, true])
          assert.equal(
            launcherGateAvailable({ slots, face, local, remoteReady }),
            slots && face && (local || remoteReady),
            JSON.stringify({ slots, face, local, remoteReady }),
          );
  for (const remoteReady of [false, true])
    for (const onboardingInActiveView of [false, true])
      assert.equal(
        remoteLoginPromptVisible(remoteReady, onboardingInActiveView),
        remoteReady && onboardingInActiveView,
        JSON.stringify({ remoteReady, onboardingInActiveView }),
      );
});

test('segment interaction styles only target the radio and its own label', () => {
  const control = readClient('SegmentedControl.tsx');
  const styles = readClient('SegmentedControl.module.css');
  assert.match(control, /<input\s+className=\{css\.radio\}\s+type="radio"/u);
  assert.match(control, /<span className=\{css\.optionLabel\}>\{option\.label\}<\/span>/u);
  assert.doesNotMatch(styles, /:hover\s+(?:>\s*)?span\b/u);
  for (const state of ['hover', 'focus-visible', 'checked', 'disabled']) {
    assert.ok(styles.includes(':' + state + ' + .optionLabel'), state);
  }
});
