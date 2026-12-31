import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // dom-seam: 容纳层与上游插件管理页之间的 DOM 缝（design 05 §5）——
  // vendor 源锁（缺树响亮失败）+ 本层消费面锁（不读 vendor，永不跳过）。
  'dom-seam': [
    'test/dom-seam/vendor-page-dom-seam.test.ts',
    'test/dom-seam/containment-selectors.test.ts',
    // design 05 §6: the reused upstream page face is exactly the registered twelve
    // deep source imports (bidirectional set lock + vendor-tree existence).
    'test/dom-seam/vendor-source-imports.test.ts',
  ],
  // trigger: 本页插件管理器的动作结算边沿 + 收敛接线锁（纯函数/源文本，不加载 vendor），
  // 以及 vendor 三参 inject 的源锁（读 pin 住的源码，缺树响亮失败）。
  trigger: [
    'test/trigger/plugin-action-tracker.test.ts',
    // pluginNavigation provider（rc.3 openList）：视图目标与 UI 打开两半的晚到队列。
    'test/trigger/plugin-navigation.test.ts',
    'test/trigger/plugin-page-store.test.ts',
    // 跨包接线锁：服务键/座席键/壳消费路径的源文本（字符串键改错会静默 no-op）。
    'test/trigger/plugin-navigation-wiring.test.ts',
    'test/trigger/plugin-refresh-wiring.test.ts',
    'test/trigger/manager-inject-signature.test.ts',
    // N-1: bundle-detail detailImage URL lands on this entry's API base (pure helper + face wiring).
    'test/trigger/detail-image-url.test.ts',
  ],
}

if (import.meta.main) {
  await runTestManifest({
    label: 'dsh-chamber-client-ui-settings-plugin-manager',
    packageRoot: dirname(import.meta.dirname),
    groups: GROUPS,
  })
}
