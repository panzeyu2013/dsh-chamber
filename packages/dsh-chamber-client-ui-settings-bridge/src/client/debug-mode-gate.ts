/**
 * 调试模式的呈现决策（纯函数，零 React）：「调试模式」行的可见性/禁用门/状态行分类，
 * 以及调试专用区块（设置页末尾的「性能与内存」只读组）的挂载门都从这里出，组件只做
 * 「分类 → 文案 + className」的映射。抽出来的理由与 update-gate.ts / blocked-reason.ts
 * 同款——真值表可以真测，源码断言只留结构锚（不 pin 变量名）。
 */

import type { SettingsBridgeKey } from '../locales.ts'

/** 宿主实测回读的形状子集（settings 投影的 `debugRuntime`）。 */
export interface DebugRuntimeLike {
  inspectable: boolean
  reason?: string
}

/** 状态行分类：
 *  - `unknown`：本进程尚未应用过（`runtime` 缺省）——**不按 enabled 推断**；
 *  - `on`：宿主实测处于可检查态；
 *  - `error`：用户想开、但实测没开（带宿主原因原文）；
 *  - `off`：用户本就关着且回读也是关——正常状态，不渲染事实卡。 */
export type DebugStatusKind = 'unknown' | 'on' | 'off' | 'error'

export function debugStatusKind(runtime: DebugRuntimeLike | undefined, enabled: boolean): DebugStatusKind {
  if (runtime === undefined) return 'unknown'
  if (runtime.inspectable === true) return 'on'
  return enabled ? 'error' : 'off'
}

/** 事实卡是否**值得呈现**（组件再叠加 supported 门）：想开着（意图）｜宿主实测
 *  **还**开着（撤销未被确认，绝不能因为设置说关就藏起来）｜这次保存报错。 */
export function debugFactsCardVisible(input: {
  supported: boolean
  enabled: boolean
  inspectable: boolean
  saveError: boolean
}): boolean {
  return input.supported && (input.enabled || input.inspectable || input.saveError)
}

/** 事实卡内谁出现（纯映射，组件只做 t(statusKey) 与描边）：状态行键 + 两段「开启」
 *  说明是否需要。三处「不要」都有真实场景：
 *  - `off`（用户本就关着且回读也是关）：无可说，渲染状态行 = 报假错；
 *  - `saving`：宿主回读是跨进程 await，在飞期间展示的是**上一次**结果，暂缓；
 *  - `off` 时也不渲染检查器提示/信任边界两段：那次保存在失败回滚后开关是关的，讲「开启」
 *    的注意事项会误导。 */
export interface DebugFactsCard {
  /** 状态行文案键；null = 不渲染状态行。 */
  statusKey: 'debugModeStatusOn' | 'debugModeStatusError' | 'debugModeStatusUnknown' | null
  /** 是否渲染平台检查器提示（Safari 如何附着 / DevTools 独立窗口）与「信任边界」两段。 */
  showEnableHints: boolean
  /** 失败原因原文（宿主/系统文案不翻译）。 */
  reason?: string
}

export function debugFactsCard(input: { kind: DebugStatusKind; saving: boolean; reason?: string }): DebugFactsCard {
  if (input.kind === 'off') return { statusKey: null, showEnableHints: false }
  if (input.saving) return { statusKey: null, showEnableHints: true }
  const statusKey =
    input.kind === 'on'
      ? 'debugModeStatusOn'
      : input.kind === 'error'
        ? 'debugModeStatusError'
        : 'debugModeStatusUnknown'
  return {
    statusKey,
    showEnableHints: true,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  }
}

/** 开关禁用门：未水合、当前壳不支持、或一次保存在飞。
 *  在飞门是必需的——宿主回读是**跨进程 await**，两次快速点击的落盘/推送顺序不保证
 *  与点击顺序一致（末次点击可能不生效），所以一次只允许一个意图在途。 */
export function debugToggleDisabled(input: { hydrated: boolean; supported: boolean; saving: boolean }): boolean {
  return !input.hydrated || !input.supported || input.saving
}

/** 能力门：缺字段 = 早于该门的主进程 → 按「不支持」读（禁用 + 原因），绝不呈现一个
 *  可能无效的开关。与 `badgeSupported` 的「缺失 = 支持」是非对称的，且这是有意的。 */
export function debugSupported(supported: { debugInspectable?: boolean } | undefined): boolean {
  return supported?.debugInspectable === true
}

/** 「调试专用」区块（设置 → 通用「性能与内存」只读组）的挂载门：**只有设置已水合且
 *  调试模式开关打开**才渲染。返回的是「挂不挂组件」而不是「怎么隐藏」——面板的
 *  residentBridge 订阅、DOM 节点数采集与 1s 显示时钟都随挂载存在，关闭调试模式即卸载，
 *  这组测量成本才真正归零。
 *
 *  未水合（开关状态未知）不先渲染一帧再撤；宿主回读 `inspectable` 也**不作开启依据**：
 *  「设置说关但宿主还开着」这类撤销未确认的事实归调试模式事实卡呈现，不把诊断面板
 *  留在页面上。壳不支持调试模式时开关恒不可用（enabled 恒 false），面板自然缺席。 */
export function debugOnlySectionsVisible(input: { hydrated: boolean; enabled: boolean }): boolean {
  return input.hydrated && input.enabled
}

/** 调试检查器的载体：macOS Swift 的 WKWebView Web Inspector（Safari）与 Electron 的 DevTools。 */
export type DebugInspectionSurface = 'web-inspector' | 'devtools'

/**
 * 平台 → 检查器载体（纯函数）。`window.dshChamber.platform` 是宿主 `process.platform`
 * 的投影：Electron 仅 Windows，`win32`（及短名 `windows`）走 DevTools 语义；macOS Swift
 * 的 `darwin` 与无法判定（桥未就绪 / 字段缺省 / 未来未知值）一律回落到既有 Safari Web
 * Inspector 文案——绝不凭未知平台改说 DevTools。
 */
export function debugInspectionSurface(platform: string | null | undefined): DebugInspectionSurface {
  if (platform === 'win32' || platform === 'windows') return 'devtools'
  return 'web-inspector'
}

/** 载体对应的三条平台文案键：描述、状态行 on、开启后的提示（信任边界两载体共用）。 */
export interface DebugCopyKeys {
  readonly descKey: SettingsBridgeKey
  readonly statusOnKey: SettingsBridgeKey
  readonly hintKey: SettingsBridgeKey
}

const DEBUG_COPY_KEYS: Record<DebugInspectionSurface, DebugCopyKeys> = {
  'web-inspector': {
    descKey: 'debugModeDesc',
    statusOnKey: 'debugModeStatusOn',
    hintKey: 'debugModeSafariHint',
  },
  devtools: {
    descKey: 'debugModeDescDevtools',
    statusOnKey: 'debugModeStatusOnDevtools',
    hintKey: 'debugModeDevtoolsHint',
  },
}

/** 载体 → 文案键（纯映射）：组件只做 t(key)，不在 JSX 里按平台分支文案。 */
export function debugCopyKeys(surface: DebugInspectionSurface): DebugCopyKeys {
  return DEBUG_COPY_KEYS[surface]
}
