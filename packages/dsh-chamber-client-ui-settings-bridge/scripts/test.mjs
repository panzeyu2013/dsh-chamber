/**
 * @dsh-chamber/dsh-chamber-client-ui-settings-bridge test manifest - authoritative
 * file list for this package test script.
 * Grouped by subject area (mirrors test/<domain>/). Every listed file runs as its
 * own node child with piped stdio (buffered by the shared runner); the first failure ends the run. A listed
 * file that does not
 * exist is a failure, never a silent skip.
 * Entries: a path, or { file, nodeArgs } when a loader (--import ...) is needed.
 */
// Runner semantics (missing listed file, zero-test guard, first-failure stop,
// platform legs) are the shared engine's: scripts/lib/test-manifest.mjs.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const GROUPS = {
  // runtime: 设计 18 runtime 投影/策略 + armed-confirmation 机与 live-fact 守卫
  runtime: [
    'test/runtime/gateway-runtime-api.test.ts',
    'test/runtime/runtime-management.test.ts',
    // N1（design 18 §3.4 兼容下限）：belowBaseline 选择的提示真值表 + 选择器提示行/标签源锁。
    'test/runtime/below-baseline.test.ts',
    'test/runtime/confirm-machine-guards.test.ts',
    // The bridge's dictionary/wording half of the shared refusal projection.
    'test/runtime/restart-refusal.test.ts',
  ],
  // settings: 设置存储，以及 notifications/sessionTodo 嵌套控制组访问
  settings: [
    'test/settings/settings-store.test.ts',
    'test/settings/settings-groups.test.ts',
    // 调试模式行的呈现决策真值表（debug-mode-gate.ts）
    'test/settings/debug-mode-gate.test.ts',
    // 「性能与内存」只读组（D3）：状态/格式化/禁用门/两击确认/内存可见性的纯投影 + 挂载锁
    'test/settings/resident-panel-model.test.ts',
    // 测试通知失败原因映射（design 19 §3.3/§4）
    'test/settings/notify-test-result.test.ts',
  ],
  // update: 设计 11 更新按钮门与模块级 restart 单飞 store；P05/P02/P20-B 的呈现
  // 纯门（技术详情折叠 / 触发行指示器 / 全屏准备超时映射）是真值表 + 源码文本锚。
  update: [
    'test/update/update-gate.test.ts',
    'test/update/update-store.test.ts',
  ],
  // shell: SettingsShell 面板面——视觉锁、交互辅助、跨包 prop 镜像
  shell: [
    'test/shell/escape-owner.test.ts',
    'test/shell/disclosure-attrs.test.ts',
    // 设置导航 ack 的渲染期派生锁：effect 只执行 ackPlan，依赖数组恰为
    // [ackPlan, pendingAck, navigation]（源锁，不经过 React 壳）。
    'test/shell/settings-ack-wiring.test.ts',
    // section seam lock: the embedded plugin page is a settings.section; its own
    // h1 + div.pageIntro stay visible, and the containment hides/re-tracks nothing.
    'test/shell/embedded-plugin-page-seam.test.ts',
    // 侧栏「更多」菜单、账号入口与宽栏更新指示器；
    // 行为面在 update 组的纯门真值表里。
    'test/shell/settings-trigger-row.test.ts',
    'test/shell/remote-login.test.ts',
  ],
  // bridge: 完整桥接面——outlet cell dispatch / source face / 桥接契约锁 / onboarding
  bridge: [
    'test/bridge/cell-dispatch.test.ts',
    'test/bridge/onboarding.test.ts',
    'test/bridge/settings-source-face.test.ts',
    // 锚点契约锁（本代 pin）：桥出口必须镜像 vendor outlet 的 data-slot /
    // data-slot-item / data-slot-error / data-plugin 与 inline span/div 选择。
    'test/bridge/anchor-contract.test.ts',
    // render-kit 座席锁：renderFactorySlot 恒在、settings 页 Factory 走桥出口、
    // chain/session 子座 fail-loud —— 插件管理页设置页渲染与座席完整性的唯一缝合面。
    'test/bridge/render-kit.test.ts',
    // 标准座完整性锁：壳把来源 ctx 的完整 root standard compartment 原样发布（含
    // useDocumentPortal 等）；手挑子集会让官方消费者首渲染抛错。
    'test/bridge/standard-seats.test.ts',
  ],
  // navigation: 固定导航 id 与服务器下拉选择/清理
  navigation: [
    { file: 'test/navigation/nav-active.test.ts', nodeArgs: ['--import', './test/support/vendor-register.mjs'] },
    'test/navigation/server-selector.test.ts',
    // header 事实条的纯投影（design 15 §3）：插件集事实 → 文案/动作分类。
    'test/navigation/plugin-notice.test.ts',
    // 设置导航座席（design 05 §5）：请求序列/确认与壳侧命令的纯函数真值表。
    'test/navigation/settings-open-seat.test.ts',
  ],
}

runTestManifest({
  label: 'dsh-chamber-client-ui-settings-bridge',
  packageRoot: PACKAGE_ROOT,
  groups: GROUPS,
})
