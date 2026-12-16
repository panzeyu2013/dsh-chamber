/**
 * Dock/taskbar unread badge count (pure logic, no electron): the renderer pushes its
 * 「完成未读」 merged count over `dsh-chamber:badge-count`; main adjudicates — payload
 * whitelist → notifications.badgeEnabled → platform gate → main-window taskbar overlay
 * hook (Windows Electron) / Swift Dock, 0 = clear.
 * SINGLE AUTHORITY: no ledger, no runtime-facts row, no per-source map; the holder is
 * replace-on-push, so the renderer reload fallback (push 0) clears the OS badge.
 * Platform honesty: OS-visible on macOS Swift (Dock) and Windows Electron (taskbar overlay
 * via BrowserWindow.setOverlayIcon; capability = electron-edges badgeCountApiAvailable).
 */

/** 计数硬上限：会话数级别远小于此值，上限约束被攻破的 renderer 不能请求任意大数值；
 * 超上限 = 载荷非法（响亮拒绝，不静默截断——截断会把真实大计数伪装成小计数）。 */
export const MAX_BADGE_COUNT = 9999

/** IPC payload 白名单：`{ count: number }`，必须有限（结构化克隆可携带 NaN/Infinity）、
 * 非负、≤ MAX_BADGE_COUNT；小数按 Math.floor 归一，未知字段忽略。 */
export function validateBadgeRequest(raw: unknown): { ok: true; count: number } | { ok: false; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'badge request must be an object' }
  }
  const record = raw as Record<string, unknown>
  const count = record.count
  if (typeof count !== 'number' || !Number.isFinite(count)) {
    return { ok: false, error: 'badge count must be a finite number' }
  }
  const floored = Math.floor(count)
  if (floored < 0) {
    return { ok: false, error: 'badge count must be non-negative' }
  }
  if (floored > MAX_BADGE_COUNT) {
    return { ok: false, error: `badge count exceeds the ${MAX_BADGE_COUNT} hard cap` }
  }
  return { ok: true, count: floored }
}

/** 设置裁决：badgeEnabled 关闭时强制按 0 处理（清除）——renderer 始终推真实计数，
 * 主进程裁决归零；重新开启时 badgeTarget 经本函数（shell-core 的 reconcileBadgeCount）恢复。 */
export function adjudicateBadgeCount(settings: { badgeEnabled: boolean }, count: number): number {
  return settings.badgeEnabled ? count : 0
}

/** 平台能力门：darwin = Swift Dock（Dock 角标 API 可用性）；win32 = Windows 任务栏
 * overlay 角标能力（main.ts 的 win.setOverlayIcon 钩子，由 electron-edges
 * badgeCountApiAvailable 上报）。Linux Electron 已移除；未知平台诚实拒绝。
 * 失败原因只描述平台能力，不假定 Electron build（darwin 由 Swift 壳使用同一门）。
 * 返回 true 表示已应用到 OS API，不是可见性保证。 */
export function badgePlatformGate(
  platform: string,
  setBadgeCountAvailable: boolean,
): { supported: boolean; reason: string } {
  if (platform === 'darwin') {
    return setBadgeCountAvailable
      ? { supported: true, reason: '' }
      : { supported: false, reason: 'macOS Dock badge is unavailable in this shell' }
  }
  if (platform === 'win32') {
    return setBadgeCountAvailable
      ? { supported: true, reason: '' }
      : { supported: false, reason: 'Windows taskbar overlay badge is unavailable in this shell' }
  }
  return { supported: false, reason: `unsupported platform for badge presentation: ${platform}` }
}
