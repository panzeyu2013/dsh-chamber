/**
 * @dsh-chamber/desktop test manifest — authoritative file list for this
 * package test script.
 * Grouped by subject area (mirrors test/<domain>/). Every listed file runs as
 * its own node child; stdout/stderr are piped through so the transcript stays
 * intact, and the first failure ends the run — the same semantics as an inline
 * && chain. Two failures are never silent skips:
 *   - a listed file that does not exist;
 *   - a listed file that exits 0 without running any test (no node:test summary
 *     or "tests 0"), or that cannot be spawned. Such a file must be recorded in
 *     ZERO_TEST_ALLOWLIST with a justification.
 * Entries: a path, { file, nodeArgs } when a loader (--import ...) is needed, or
 * { file, guard: 'registered' } for an environment-gated file that must still
 * enter node:test and report a summary on every leg.
 *
 * Platform split (same precedent as packages/control-plane/scripts/test.mjs):
 * `test` runs GROUPS below (Windows Electron tests included since the Windows
 * leg is active); `test:macos` runs the macOS release packaging suites via
 * --macos. WIN32_FILES / --win32
 * runs the Windows platform leg (win32 CI). win-acl.test.ts exercises the icacls
 * argument builders / output verifiers on every leg (the win32 exec helper is
 * platform-gated inside the module). The macOS-only files need macOS tools
 * (plutil/codesign/ditto), so --macos is their only entry point and
 * they never ride the ubuntu leg.
 * Release packaging skip discipline: the macOS suites
 * carry five environment-conditional `t.skip` sites (codesign/hdiutil, the
 * SwiftPM .build/release product, the resolved Sparkle artifact). A skipped case
 * there is exactly the silent-coverage-loss this runner exists to stop, so the
 * macOS leg additionally requires `skipped === 0` in every child summary —
 * a missing prerequisite is a loud failure, not a green run.
 */

// Runner semantics (missing listed file, zero-test verdict, platform legs,
// macOS no-skip discipline, per-file timeout) are the shared engine settings
// below: scripts/lib/test-manifest.mjs. This file owns only the data tables.

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

export const GROUPS = {
  // transport: instance transport specs, connection save/credential binding and the ssh transport provider
  transport: [
    'test/transport/transport-manager.test.ts',
    // B（v2 §P2-B）：连接意图——行内 dshChamber 元数据兼容/纯函数矩阵/registry 写与补偿恢复/
    // manager canAttempt 门（connect + 定时器 startTransport）。
    'test/transport/connection-intent.test.ts',
    // Eligibility and focus order for startup, roster changes and wake.
    'test/transport/host-attempts.test.ts',
    // B（v2 §P2-B / O2）：显式动作的 IPC 组合面——partial roster 下 connect/disconnect 当次生效、
    // 意图只在本会话内存生效且 0 次写盘（fake ShellIpcCtx 驱动真实 handler）。
    'test/transport/connection-intent-ipc.test.ts',
    // D1：名册变更集纯函数（逻辑来源身份/传输重建/exec 撤销/种子/forward 维度矩阵）。
    'test/transport/roster-change.test.ts',
    // Schedule these independent transport suites early so their timers can overlap.
    { file: 'test/transport/transport-connection-recovery-lifecycle.test.ts', startEarly: true },
    { file: 'test/transport/transport-connection-recovery-identity.test.ts', startEarly: true },
    { file: 'test/transport/transport-connection-recovery-providers.test.ts', startEarly: true },
    { file: 'test/transport/transport-connection-recovery-verification.test.ts', startEarly: true },
    'test/transport/transport-admission.test.ts',
    'test/transport/transport-connection-admission.test.ts',
    'test/transport/transport-recovery-demand.test.ts',
    'test/transport/transport-recovery-ownership.test.ts',
    'test/transport/transport-health.test.ts',
    'test/transport/transport-registration.test.ts',
    'test/transport/auth-recovery-policy.test.ts',
    'test/transport/auth-recovery.test.ts',
    'test/transport/transport-identity.test.ts',
    // F13：注册表加载降级信号（manager 只读健康位 + desktop_ssh_instances_health IPC）。
    'test/transport/transport-registry-health.test.ts',
    'test/transport/transport-spec-binding.test.ts',
    'test/transport/connection-save.test.ts',
    'test/transport/ssh-provider.test.ts',
    // P2-1：POSIX UDS 隧道（路径/0700/长度/清理 + argv 形状 + manager 真实 UDS 就绪与
    // 崩溃账本 + orphan sweep 矩阵）。
    'test/transport/ssh-socket.test.ts',
    'test/transport/ssh-provider-socket.test.ts',
    'test/transport/transport-uds.test.ts',
    'test/transport/ssh-orphan.test.ts',
    // P2-5：SSH 密码镜像的 safeStorage 加密/迁移/不可用拒绝 + askpass FIFO 传递路径。
    'test/transport/ssh-credentials.test.ts',
    'test/transport/ssh-provider-exec.test.ts',
    'test/transport/ssh-provider-endpoint-auth.test.ts',
    // P0-2: ssh stdin lifecycle (EPIPE/early close never crash; exit > timeout > stdin priority).
    'test/transport/ssh-stdin.test.ts',
    // P0-3: app-owned known_hosts + the ssh self-proof probe (pure + injected-spawn paths).
    'test/transport/host-key.test.ts',
    // P0-3: transport-manager pre-spawn gate / hostkey action class / ssh argv pin.
    'test/transport/host-key-manager.test.ts',
    'test/transport/ssh-config.test.ts',
    'test/transport/free-port.test.ts',
    // G-11.3: ready-edge gateway plugin sync bounded retry scheduler.
    'test/transport/transport-ready-retry.test.ts',
  ],
  // forward: remote-browser port forwards (design 28, W0/S1): wire contract,
  // ssh argv golden, browserNamespace/alias allocator, manager state machine,
  // the crash-safe child registry/reaper, the IPC/bridge layer
  // (forward-ipc = registrar + rejection matrix; forward-open = main-side URL
  // composition/path guard; forward-log-redaction = no payload echo/log path),
  // and the production assembly (forward-service = source resolver/stores/
  // launcher/authorize/openExternal + the shell-ipc-open-in singleton).
  // Every file is pure Node (injected adapters; no ssh, no fs, no Electron)
  // except three acceptances that register their test unconditionally and skip
  // when their prerequisite is absent. All three opt into the shared runner's
  // 'registered' guard, so a leg without the prerequisite is a legitimate skip
  // instead of a red run, while each file must still register a test and report
  // a summary (deleting an acceptance stays red):
  //   - forward-real-ssh needs Linux + root + sshd/ssh-keygen/ssh;
  //   - forward-spawn proves the real-child identity through Linux /proc start
  //     ticks (the file documents macOS/win32 real-machine drills as its gap).
  forward: [
    'test/forward/forward-wire.test.ts',
    'test/forward/ssh-forward-args.test.ts',
    'test/forward/forward-namespace.test.ts',
    'test/forward/forward-manager.test.ts',
    'test/forward/forward-lifecycle.test.ts',
    'test/forward/forward-ipc.test.ts',
    'test/forward/forward-open.test.ts',
    'test/forward/forward-log-redaction.test.ts',
    'test/forward/forward-service.test.ts',
    { file: 'test/forward/forward-macos-listener.test.ts', guard: 'registered' },
    'test/forward/forward-windows.test.ts',
    { file: 'test/forward/forward-spawn.test.ts', guard: 'registered' },
    { file: 'test/forward/forward-real-ssh.test.ts', guard: 'registered' },
  ],
  // gateway: gateway provider/session and the manual gateway chamber seed sync path
  gateway: [
    // 凭据两维交叉矩阵（design 17 §2.3）。
    'test/gateway/gateway-credential-matrix.test.ts',
    'test/gateway/gateway-provider.test.ts',
    'test/gateway/gateway-session-spki.test.ts',
    'test/gateway/gateway-session.test.ts',
    'test/gateway/gateway-session-lifecycle.test.ts',
    // C（v2 §P3-C）：ActiveRegistration 唯一提交入口——两阶段 accept→publish/health-only 零重注册/
    // 认证 fail-closed+墓碑/五元组锁步/同步代际读面；装配级：真实订阅对+registry+fake plane/sm
    // （W5 不吞 status push、续签→commit→手动 sync 同一新 Cookie、refresh 拒绝不产生 fatal）。
    'test/gateway/active-registration.test.ts',
    'test/gateway/active-registration-wiring.test.ts',
    // POSIX UDS 隧道上的 plugin sync：重启腿必须与探针/上传同一拨号面（B0 回归锁）。
    'test/gateway/gateway-plugin-sync-uds.test.ts',
    // gateway plugin sync 的目标绑定围栏：GET/PUT 后撤销中止、同目标续签不误杀、自动+手动单飞。
    'test/gateway/gateway-plugin-sync-fence.test.ts',
  ],
  // plugins: the plugin READ face (manifest/rows/redaction) and the main.ts plugin wiring gates
  plugins: [
    'test/plugins/plugin-sync.test.ts',
    // pnpm 入口候选解析（保留的 bundled entry + firstExisting 探针）——其他流的
    // 模块，清单归属本流维护。
    'test/plugins/pnpm-launcher.test.ts',
  ],
  // runtime: managed dsh runtime controller, renderer<->main action lockstep, and the main.ts decision gates
  runtime: [
    'test/runtime/runtime-lockstep.test.ts',
    // E1 启动账：探针前移 + fatal/shutdown abort + [perf] 分段标记（源码锁步）。
    'test/runtime/sidecar-boot-marks.test.ts',
    'test/runtime/dsh-runtime-controller.test.ts',
    'test/runtime/main-decision-gates.test.ts',
    // 同步 spawn 解析器的三态 fail-closed（B3 2.2/2.3：corrupt|unknown 绝不落 builtin）
    'test/runtime/authority-fail-closed.test.ts',
    // M02/M07 T10: the spawn-seam floor refusal and the env warn-pass asymmetry.
    'test/runtime/runtime-startup-host.test.ts',
    // G-01/G-04/G-06/G-07: single startup gate (revision/single-flight/auto retry/pending rollback).
    'test/runtime/runtime-startup-gate.test.ts',
    // G-08: quit-cleanup writer-proof truth table (pure).
    'test/runtime/cleanup-writer-proven.test.ts',
    // G-11.1: reset-builtin read-only restore-state precheck + applying queue bypass.
    'test/runtime/runtime-ipc-reset-builtin.test.ts',
    // A6: clear-failure direct managementSupported gate (read-only never deletes evidence).
    'test/runtime/runtime-ipc-clear-failure.test.ts',
    // A10: parity of the three Windows rename-retry copies.
    'test/runtime/windows-rename-parity.test.ts',
    // G-05: /health + public listener blockedReason through the desktop gate.
    'test/runtime/runtime-health.test.ts',
    // B1 §2.6 restore blocked+cause 路径：真实 throw 必须走错误分支（不静默吞掉）
    'test/runtime/restore-pre-rollback-cause.test.ts',
    // swift-side runtime probe diagnostics pure module (flat path, same reason
    // as the ipc group's flat swift-side files)
    'runtime-probe-detail.test.ts',
    // swift-flavor host-package source-dir helper (same flat-path reason)
    'host-package-dirs.test.ts',
  ],
  // ipc: preload/renderer IPC surface mirror, cross-package protocol lockstep and IPC sender trust
  ipc: [
    // clear-only 凭据 IPC 的准入契约。
    'test/ipc/clear-only-credentials.test.ts',
    'test/ipc/cross-package-contract.test.ts',
    'test/ipc/local-plugin-list-redaction.test.ts',
    'test/ipc/ipc-surface-mirror.test.ts',
    // P0-3：host-key probe/trust IPC 的载荷形状与准入（注入 guard，不跑真实 ssh）。
    'test/ipc/host-key-ipc.test.ts',
    // design 11 §4：更新确认的**执行级** fail-closed/revision 护栏（伪 ctx 驱动真实注册体）。
    'test/ipc/shell-ipc-update.test.ts',
    // swift-side electron-free core seam gate + the Swift-flavor sidecar/B-bridge
    // surface (flat paths on purpose; kept out of the test/<domain>/ regrouping).
    'electron-free-gate.test.ts',
    'node-edges.test.ts',
    'test/runtime/local-task-protection.test.ts',
    'test/runtime/local-profile-recovery.test.ts',
    { file: 'sidecar-stdio.test.ts', startEarly: true },
    'bridge-manifest.test.ts',
    'bridge-shim.test.ts',
    'bridge-shim-surface.test.ts',
    // Swift-only A 桥白名单解析/合并（.mjs 直测生成器纯函数；空表 = 三产物逐字节不变）
    'test/ipc/bridge-swift-only-additions.test.mjs',
    // 上游席位锁：platform 标记 / dshDesktop 载体 / 失败分类 / Windows caption
    'upstream-seats.test.ts',
    // dshDesktop 官方 desktop carrier 面：preload↔shim 键集相等（③）、
    // 共享 shell-ipc-settings.ts 的 deviceInfo 描述格式（⑦，Swift sidecar 现行面）、
    // dshDesktop 通道域 ∥ IPC_CHANNELS 零交集（⑥，A 桥白名单不得落入该域）。
    // 这些用例留在默认组：冻结它们会让三类活契约静默失去校验。
    'test/ipc/desktop-carrier-surface.test.ts',
    { file: 'test/ipc/bridge-shim-document.test.ts', startEarly: true },
    // 宿主路径面（上游 __DSH_HOST_PATHS__）：painted-source 门控 / 批次配对 / 消费一次。
    'test/ipc/bridge-shim-host-paths.test.ts',
    // Electron preload 信任面与键盘桥行为（Windows Electron 激活后回到默认组）。
    'test/ipc/browser-bridge-surface.test.ts',
    'test/ipc/texture-preload-surface.test.ts',
    'test/ipc/texture-main-wiring.test.ts',
    'test/ipc/file-transfers.test.ts',
    'test/ipc/renderer-trust.test.ts',
  ],
  // Windows packaging replays this group after bundle:dsh with no skips.
  shortcuts: [
    'test/ipc/desktop-shortcuts-bridge.test.ts',
    { file: 'test/ipc/desktop-shortcuts-regressions.test.ts', guard: 'registered' },
  ],
  // desktop-shell: OS-facing shell surfaces (deep links, open-in, notifications, badge) and the update lifecycle
  'desktop-shell': [
    'test/desktop-shell/notifications.test.ts',
    'test/desktop-shell/badge.test.ts',
    // W4：非交互腿有界队列的合流语义（在飞期间的新值不得被 shift 吞掉）。
    'test/desktop-shell/node-edges-queue.test.ts',
    // 本地 dsh 端口基址的 env 覆盖（与在跑实例并存；I-15 验收腿的前置）
    'test/desktop-shell/dsh-port-base.test.ts',
    'test/desktop-shell/deep-link.test.ts',
    // P19：dsh-chamber://open 的 core 分支（quit 门 / focusMainWindow 叶快照 / 非法变体
    // loud），fake edges+ctx 驱动真实 installIpcHandlers（零通道改动由 bridge manifest 测试锁）。
    'test/desktop-shell/deep-link-open-intent.test.ts',
    'test/desktop-shell/renderer-delivery.test.ts',
    'test/desktop-shell/sidecar-protocol-writer.test.ts',
    'test/desktop-shell/shared-texture.test.ts',
    'test/desktop-shell/shared-texture-host.test.ts',
    {
      file: 'test/desktop-shell/shared-texture-host-real-context.test.ts',
      nodeArgs: [
        '--experimental-transform-types',
        '--import',
        '../../scripts/dev/test-loaders/test-cordis-src-register.mjs',
      ],
    },
    'test/desktop-shell/open-in.test.ts',
    'test/desktop-shell/updater.test.ts',
    { file: 'test/desktop-shell/updater-restart-install.test.ts', startEarly: true },
    // 检查/下载的 idle 看门狗（P0-1 取件）
    { file: 'test/desktop-shell/updater-watchdog.test.ts', startEarly: true },
    // 就绪注意力语义（每目标一次 + 焦点即清 + 聚焦不打扰；§22.3.5）
    'test/desktop-shell/updater-attention.test.ts',
    // 两个 GitHub 发现面的锁步（共享 update-discovery.ts）
    'test/desktop-shell/update-discovery.test.ts',
    // design 11 §4 采纳点②：确认回答的 revision 护栏（控制器语义 + IPC 源码锁）
    'test/desktop-shell/updater-revision.test.ts',
    // swift-side headless update controller (design 25 §7)
    'update-headless.test.ts',
    // 上游节奏单源 + 可选取证 JSONL
    'update-schedule.test.ts',
    'update-journal.test.ts',
    // Windows Electron 更新链（上游对齐/稳定-beta/NSIS 缓存路径）。
    'test/desktop-shell/updater-windows-electron.test.ts',
    // Electron 壳 / 更新工具链（Windows Electron 激活后回到默认组）。
    'test/desktop-shell/windows-main-startup.test.ts',
    'test/desktop-shell/windows-edges.test.ts',
    'test/desktop-shell/windows-background-notice.test.ts',
    'test/desktop-shell/windows-texture-presenter.test.ts',
    'test/desktop-shell/windows-texture-protocol.test.ts',
    'test/desktop-shell/windows-main-shell.test.ts',
    'test/desktop-shell/windows-lifecycle.test.ts',
    'test/desktop-shell/fatal-report.test.ts',
    'test/desktop-shell/renderer-frame-watchdog.test.ts',
    'shell-locale.test.ts',
    'test/desktop-shell/startup-recovery.test.ts',
    // P-01 A10: shell-log rotation through the bounded Windows rename retry helper.
    'test/desktop-shell/shell-log-rename.test.ts',
    'test/desktop-shell/updater-channel-seal.test.ts',
    'test/desktop-shell/updater-main-wiring.test.ts',
  ],
  // local-state: durable local files — settings, audit log, owner-private ACLs and
  // the installed-runtime closure sample
  'local-state': [
    'test/local-state/audit-log.test.ts',
    'test/local-state/chamber-settings.test.ts',
    // D4 系统内存快照：/proc/meminfo 与 vm_stat 的纯解析 + TTL/单飞（假探针/假时钟），
    // 以及 settings-get 携带快照而 set/push 不携带的接线断言。
    'test/local-state/system-memory.test.ts',
    'test/local-state/win-acl.test.ts',
    // 安装树上游 client-plugin 闭包抽样：纯函数 + 临时目录 fixture
    'test/local-state/runtime-tree-check.test.ts',
    // lockfile-derived family facts memo：mtime+size 失效
    'test/local-state/lockfile-facts-memo.test.ts',
    'test/local-state/windows-platform.test.ts',
    // <userData> host-root 租约（R2 §3.6 L2）：desktop/sidecar 接线 + sidecar
    // 冲突 stderr/exit 契约与生命周期（源文本锁 + 真进程端到端）。
    'test/local-state/host-root-lease.test.ts',
    // Windows Electron upstream/Swift parity shared leaves: file actions, native drag,
    // crash report files.
    'test/local-state/file-actions.test.ts',
    'test/local-state/file-drag.test.ts',
    'test/local-state/crash-report.test.ts',
    // P-01 A10: local-recovery-observer atomic replace through the Windows rename retry helper.
    'test/local-state/local-recovery-observer.test.ts',
  ],
  // scripts: package build/packaging helper tests (stay in scripts/ by design)
  scripts: [
    'scripts/build-textures.test.mjs',
    'scripts/bundle-swap.test.mjs',
    'scripts/bundle-pnpm-launcher.test.mjs',
    'scripts/control-plane-freshness.test.mjs',
    // G3 构建清单（输入摘要/输出指纹）的写入-比对语义 + 负控（design 21 §7）
    'scripts/build-manifest.test.mjs',
    // G5 打包前输入兜底（存在/新鲜度判定、sidecar 腿的 mode 边界）
    'scripts/pack-input-guards.test.mjs',
    // test:macos 前置快检（RAM 卷/套件之前的缺件清单与修复命令）
    'scripts/packaging-prereqs.test.mjs',
    // python 载荷 machinery（C5：锁校验 / 解包器 / dry-run 离线保证 / 摘要纪律 /
    // full 载荷的 pnpm 半边：版本单源、拷贝/prune、manifest/digest、--verify）
    'scripts/prepare-python-payload.test.mjs',
    // Office 技能资产（上游 skill-office 的 1 文件 office/SKILL.md）：源解析/逐文件 temp+rename/
    // README 保留/清残留/verify sha256/CLI dry-run 与真实往返
    'scripts/prepare-office-assets.test.mjs',
    // 上游 pnpm patch 通道（§17-C）：pin 集合 → 运行期 workspace → runtime lock 的锁步
    'scripts/upstream-patches.test.mjs',
    // Electron 打包 / 共享 dist 工具链。
    'scripts/after-pack-adhoc-sign.test.mjs',
    'scripts/before-pack.test.mjs',
    'scripts/electron-shared.test.mjs',
    'scripts/electron-dev.test.mjs',
    // Windows packaged-app verifier: positive/negative win-unpacked fixtures
    // (asar payload, extraResources payloads, update/publisher policy, CLI).
    'scripts/verify-windows-pack.test.mjs',
  ],
}

/** Windows CI leg (`test:win32` / `--win32`): win32-real or platform-neutral units only. */
export const WIN32_FILES = [
  'scripts/electron-dev.test.mjs',
  'test/local-state/win-acl.test.ts',
  // Windows Electron shell/bridge/update/first-run coverage (platform-neutral unit tests).
  'test/desktop-shell/windows-edges.test.ts',
  'test/desktop-shell/windows-main-startup.test.ts',
  'test/desktop-shell/windows-main-shell.test.ts',
  'test/desktop-shell/windows-lifecycle.test.ts',
  'test/desktop-shell/windows-background-notice.test.ts',
  'test/desktop-shell/updater-windows-electron.test.ts',
  // startup/recovery crash-report + recovery observer wiring; mode/symlink assertions are
  // platform-guarded and the libuv fstat 0o666 path is covered by simulated-win32 tests.
  'test/desktop-shell/startup-recovery.test.ts',
  'test/local-state/windows-platform.test.ts',
  'test/local-state/file-actions.test.ts',
  'test/local-state/file-drag.test.ts',
  'test/local-state/crash-report.test.ts',
  'test/ipc/browser-bridge-surface.test.ts',
  'test/desktop-shell/windows-texture-presenter.test.ts',
  'test/desktop-shell/windows-texture-protocol.test.ts',
  'test/ipc/texture-preload-surface.test.ts',
  'test/ipc/texture-main-wiring.test.ts',
  'test/ipc/file-transfers.test.ts',
  // design 28 §9.6 ssh argv golden: argv + the shared `-o` discipline are
  // platform-neutral (the ssh binary differs, the argv contract does not), so
  // the Windows leg runs the same lockstep. The win32-only forward pieces
  // (`taskkill /T`, no Job Object) live in forward-lifecycle's injected seam and
  // a dedicated forward-win32 suite is not in the default suite; do not move the other
  // forward files here — they would then stop running on the POSIX legs.
  'test/forward/ssh-forward-args.test.ts',
  // Platform-injected/new platform-neutral suites (G-07/G-08/G-11.x + A10).
  'test/transport/transport-ready-retry.test.ts',
  'test/runtime/runtime-startup-gate.test.ts',
  'test/runtime/cleanup-writer-proven.test.ts',
  'test/runtime/runtime-ipc-reset-builtin.test.ts',
  'test/runtime/runtime-ipc-clear-failure.test.ts',
  'test/runtime/windows-rename-parity.test.ts',
  'test/runtime/runtime-health.test.ts',
  'test/desktop-shell/shell-log-rename.test.ts',
  'test/local-state/local-recovery-observer.test.ts',
  // G-07/A6-A8: startup-host + restore/task-protection wiring (G-02 seams are platform-neutral).
  'test/runtime/runtime-startup-host.test.ts',
  'test/runtime/local-task-protection.test.ts',
]

/** macOS release packaging suites (`test:macos` / `--macos`). */
export const MACOS_FILES = [
  'scripts/build-swift-app-dmg.test.mjs',
  'scripts/build-swift-app-assembly.test.mjs',
  'scripts/build-swift-app-signing.test.mjs',
  'scripts/build-swift-app.test.mjs',
  'scripts/build-sidecar.test.mjs',
  'scripts/packaged-startup.test.mjs',
]

/**
 * Listed files that legitimately run zero node:test tests, each with its reason.
 * A file that exits 0 without reporting a runner summary
 * is a silent skip — the failure mode this guard exists to stop — so it is a
 * failure unless recorded here. The current corpus runs at least one test in
 * every listed file, so the list is empty; do not add an entry to paper over a
 * file that stopped exercising its tests.
 * @type {readonly { file: string, reason: string }[]}
 */
export const ZERO_TEST_ALLOWLIST = []

async function main() {
  // Packaging suites spawn tsc/esbuild, assemble the real Swift shell and run the
  // shortcut-protocol generator; a missing input must fail before the RAM volume
  // and the child processes exist, with the command that fixes it. The check
  // runs before the RAM volume and the child processes exist.
  if (process.argv.includes('--macos')) {
    const { missingPackagingPrerequisites } = await import('./packaging-prereqs.mjs')
    const missing = missingPackagingPrerequisites()
    if (missing.length > 0) {
      console.error('[test:macos] 缺少打包测试前置（' + missing.length + ' 项）：')
      for (const item of missing) {
        console.error('  - ' + item.label)
        console.error('    修复：' + item.fix)
      }
      // Keep the diagnostic complete under a piped stderr: process.exit() may
      // truncate asynchronous writes. Setting the code lets the loop drain.
      process.exitCode = 1
      return
    }
    // The parent bootstraps the five build-time artifact groups; the RAM
    // supervisor re-enters this entry point, so skip the idempotent bootstrap
    // there and keep the run's RAM scratch for the suites.
    const { inheritsTestRam } = await import('../../../scripts/lib/test-ram.mjs')
    if (!inheritsTestRam()) {
      const { ensureArtifacts } = await import('../../../scripts/dev/bootstrap/ensure-artifacts.mjs')
      if (!ensureArtifacts({ build: true }).ok) {
        process.exitCode = 1
        return
      }
    }
  }
  return runTestManifest({
    label: 'desktop',
    packageRoot: PACKAGE_ROOT,
    groups: GROUPS,
    platformFiles: { win32: WIN32_FILES, macos: MACOS_FILES },
    zeroTestAllowlist: ZERO_TEST_ALLOWLIST,
    requireNoSkips: process.env.DSH_REQUIRE_SHORTCUTS === '1',
    requireNoSkipsLegs: ['macos'],
    // The --macos leg signs and assembles real fixtures: bound each child so a
    // hung file fails loudly instead of holding the release job open. The budget
    // is per file (scripts/lib/test-manifest.mjs), not for the whole run.
    // File-level concurrency stays the shared default: the 256 MiB RAM volume
    // holds the CONCURRENT scratch (tens of MB), not the whole run's write
    // volume — an ENOSPC is loud and raises DSH_TEST_RAM_MIB, never a silent skip.
    ...(process.argv.includes('--macos') ? { timeoutMs: 600_000 } : {}),
    // Release packaging has its own file list so the default suite never assembles fixtures.
    allowPlatformFilesOutsideGroups: true,
  })
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch(error => {
    console.error('[test] ' + error.message)
    process.exitCode = 1
  })
}
