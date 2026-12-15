# 打包闭包 Checklist（release）

- 阶段：release（主流程见 [release-checklist.md](./release-checklist.md) §4；本清单是它的打包面展开）；触发：改任何打包/装配面——packaged modules、构建脚本（`build:sidecar` / `build:swift-app` / `bundle:dsh` / host 包构建）、`build.files` / `extraResources`、seed 宿主包、macos 装配或 `Info.plist` 模板、运行时/载荷 pin、primary-runtime / office-skills 资源
- Owner：打包链负责人（构建 + 闭包证据）；签名/公证凭据由发布负责人提供；Timebox：一次发布 1–2 小时（构建 + 闭包复核；不含真机安装验收）
- 退出标准：装配链可复现、载荷完整且 fail-closed、闭包复核命令全绿、签名/本地化/资源落位与 design 25 §3.2 一致；自动化入口：`pnpm run build:sidecar` / `pnpm run build:swift-app` / `pnpm run test:macos` / `node scripts/release/preflight/packaging-manifest-lockstep.test.mjs` / `node scripts/gates/checks/compiled-sidecar-smoke.mjs`
- 证据：本地构建 transcript + 闭包命令输出；发布 PR / Release 记录附产物清单；载荷/签名证据留档

> 判据权威：装配布局与载荷契约在 [design 25](../../design/desktop/25-macos-swift-native-shell.md) §3.2/§8.4（Swift 壳）与 [design 18](../../design/runtime/18-dsh-runtime-version.md)（runtime/prune/pnpm）；包清单与过滤器同源由 [packaging-manifest-lockstep.test.mjs](../../../scripts/release/preflight/packaging-manifest-lockstep.test.mjs) 锁步；本清单只固定流程与复核命令，不复制载荷清单/数字。范围：现行 = **macOS Swift 原生壳**（`build:sidecar` → `build:swift-app`）；Electron 打包 / `extraResources` 的 Electron 产物面 **ARCHIVED**（[electron-frozen.md](../../progress/electron-frozen.md)），只在显式重开范围后执行（§6）。

## 1. 触发面与单源

- [ ] 本清单触发面：packaged modules、构建脚本、`build.files` / `extraResources`、seed 宿主包、macos 装配链、`primary-runtime-lock.json` / pin、payload 资源（primary-runtime / office-skills）。任一改动 = 必须重跑本清单，并在 PR 说明替代了哪条闭包约束；包清单/过滤器单源：`HOST_PACKAGES`、`PNPM_BIN_FILES`、`VENDOR_DSH_FILES`（[build-sidecar.mjs](../../../packages/desktop/scripts/build-sidecar.mjs)）与 control-plane 缺省源常量、root `build:host-packages` 链、`HOST_PACKAGE_BUILD_ROWS`、`AppDelegate.swift` 的宿主行**五处同源**；锁步门 `node scripts/release/preflight/packaging-manifest-lockstep.test.mjs` 必须绿（§4 不重复该命令）；版本/摘要单源：Node/CPython/wheel 坐标与 sha256 以 `packages/desktop/primary-runtime-lock.json` 为准；pnpm 版本声明单源是根 `package.json#packageManager`，镜像由 `node scripts/gates/checks/verify-workflow-action-pins.mjs`（pnpm-pin 腿）锁步。

## 2. 装配链（顺序固定）

- [ ] 运行 `pnpm run build:artifacts`、`pnpm run build:renderer` 和 `pnpm --filter @dsh-chamber/desktop run build:control-plane`。运行 `pnpm run build:sidecar`，确认控制面输入和产物摘要通过。再运行 `pnpm run build:swift-app`，确认默认 Web 产物摘要、架构、`Info.plist` 与签名检查通过。显式指定 Web 或 sidecar 目录时，将它放在输出 `.app` 目录外。发布腿按 clean checkout 设计；复用工作区在装配前先跑 `pnpm run build:artifacts`（部分陈旧产物不会被 `ensure:artifacts` 重建）。
- [ ] 局部装配中，`--skip-python`、`--skip-office-assets`、`--skip-host-packages` 和 `--skip-vendor` 必须使对应内容缺位。`--skip-node` 仅放宽载荷 Node 的要求。Swift 装配支持 `--skip-build`、`--skip-sidecar`、`--skip-web-dist` 以及分步关闭签名、zip 和 DMG。用 `--dry-run` 校验计划与 feed 形状。构建后运行 `node scripts/gates/checks/verify-artifact-freshness.mjs --require-compare`。

## 3. 载荷与更新链闭包

### 3.1 更新链（Sparkle；Electron updater 为 ARCHIVED）

- [ ] appcast 双通道形状：stable `appcast-swift.xml`、beta `appcast-swift-beta.xml`；beta 发布是 GitHub prerelease（`releases/latest` 解析不到），beta appcast 与引用的 zip 覆盖到滚动 beta tag/release，且 beta feed 同时收最新 final 条目；本版本 appcast 门禁：`node scripts/release/feed/verify-native-appcast.mjs` 按发布形态带旗标（`--single-item` / `--expect-final-item` / `--expect-delta-from <上一个版本>` / `--expect-delta-count <n>`；签名逐条 Ed25519 真验：`--signatures-dir <dir> --public-key <base64>`）。滚动 feed 合并：`node scripts/release/feed/merge-native-feed.mjs`（stable final 条目复制进滚动 feed、保留旧 beta 条目并按 `--beta-item-limit` 截断）；更新源注入：构建未注入两条通道 feed URL 时，应用内 beta 订阅开关禁用并显示原因（design 25 §7）；beta 构建默认只收正式版，打开订阅后继续接收 beta。ARCHIVED：Electron `latest-mac.yml` / `beta-mac.yml` 与 electron-updater 链（[electron-frozen.md](../../progress/electron-frozen.md)）。

### 3.2 载荷闭包（单 Node 裁决 + 资源落位）

- [ ] 核对 [自动电脑操作实时预览](../../design/desktop/25-macos-swift-native-shell.md#514-自动电脑操作的实时预览) 所需的两个原生模块、协议清单和许可证。用包内 Node 装载模块，核对架构、嵌套签名和采集辅助程序。在实机验证授权与拒绝、关闭预览、切换来源和宿主重启后的清理。

- [ ] sidecar 装配目录含 `sidecar.js`、`local-host-launcher.js`、`dist/control-plane/**`、`primary-runtime/**`、`office-skills/**`、`package.json`；**单 Node 裁决**：装配内唯一 Node = `primary-runtime/dependencies/node/bin/node`（无独立 helper），`sidecar/package.json` 版本必须等于壳版本（build 时断言）；payload 完整且 fail-closed（发布腿在打包产物上验，本地可在源目录先验）：`node packages/desktop/scripts/prepare-python-payload.mjs --verify "macos/release/dsh-chamber.app/Contents/Resources/sidecar/primary-runtime"`、`node packages/desktop/scripts/prepare-office-assets.mjs --verify "macos/release/dsh-chamber.app/Contents/Resources/sidecar/office-skills"`（源目录形态 = `packages/desktop/resources/primary-runtime` / `.../office-skills`；缺件/摘要不符即红，`--require-python` / `--require-office-assets` 把缺件升级为 fail-closed）；Office 资产面与启动行单挂：`office-skills/**` 只含 skill-office 包当前资产清单的 SKILL.md（清单单源 = `prepare-office-assets.mjs` 的 `OFFICE_SKILL_FILES`，改资产面时同批同步 `startup-plugin-rows.ts` 的 `OFFICE_SKILL_NAMES` 门控与测试）；核对运行时仍保有 `dsh-skill-office/assets/office/SKILL.md`，启动 overlay 配置官方 `skill-office` 行使用 bundled Python；启动日志和插件图确认 `dsh-office` provider 只注册一次；runtime 载荷的源码/文档面：打包产物内 `.../sidecar/vendor/dsh/node_modules/@deepseek-ai/dsh/docs` 在场且可读（dsh-doc 资料面），闭包内包级 `src` 保留、`.d.ts`/`.map` 仍被裁剪；prune 规则未变时 `dsh.pruneRevision` 不动（规则/版本改一处必须同批 bump，并改 `prune-runtime.test.ts` 的 revision 断言与 `dist-sync.test.ts` 的 `PRUNE_RULES_REVISION` 常量锁，再跑 `pnpm run build:dsh-runtime`——陈旧 dist 会红）。runtime 树由 `bundle:dsh` 生成（`pnpm run build:desktop` 链内），prune 规则/版本写在 manifest 的 `dsh.pruneRevision`，声明目标（`docs/DETAIL*.md` 等）与技能面 Markdown（`skills/`、`references/` 下）删掉即封装失败，技能面为空同样失败（design 18）。runtime 闭包新增包不需要 per-package 资源（无 native/install script 时）；闭包内出现原生/install 面时同批登记 allowBuilds 与裁剪规则并重生成 lock。
- [ ] 资源落位：`icon.icns`、SwiftPM 资源包 `DSHChamber_DSHChamber.bundle`、`en.lproj` / `zh-Hans.lproj` 必须在 `Contents/Resources` 根（放错被 codesign 判未密封内容/本地化解析不到）；`Info.plist` 由模板渲染（版本占位替换）、`plutil -lint` 通过；`assertLocalizationsPresent` 缺席即装配失败；第三方声明：`pnpm run gen:notices` 的 `THIRD_PARTY_NOTICES.md` 与随包载荷（primary runtime）声明同批更新；`release.yml` 的「Third-party notices current」步以 git diff 判。共享契约面：`node scripts/gates/checks/verify-shim-payload-shape.mjs`（preload ↔ shim ↔ manifest 三方锁步）与 `node scripts/gates/checks/verify-test-wiring.mjs` 的生成物锁步必须绿。

## 4. 闭包复核命令（发布前逐条跑）

- [ ] 运行期装载补丁 manifest 新鲜度：PR CI 的 `check:full` **不覆盖**（payload 缺失用例显式 skip）；发布前按 [dsh-upgrade-checklist](../upgrade/dsh-upgrade-checklist.md) §5 在候选 runtime 根跑 `--check --require`，记录 `rawBytes`/`servedBytes`，清单与 pin 同提交。

- [ ] Swift 安装态官方 bundle 清单。对 `.app` 运行 `node scripts/upstream/verify/verify-opt-in-bundles.mjs --app <App>.app`，核验 dsh 安装锚可解析的 bundle、声明的 patch 文件和可见性字段。Swift 发布和 dry-run 装配后都执行该命令。

- [ ] SwiftPM Release 构建完成、准备好编译后的 control-plane 并执行 `pnpm --filter @dsh-chamber/desktop run bundle:dsh` 后，在本机内存盘临时目录执行 `pnpm run test:macos`（默认；需要观察真实磁盘字节时用 `DSH_PACK_TEST_RAM=0` 退回磁盘；入口先做前置快检，缺件时列出缺项与修复命令）。打包脚本套件要求零跳过，覆盖真实 DMG 往返、拷贝、签名、dry-run 负例和随包启动适配。核对已审核的模块摘要、兼容性重检、MCP 握手与关闭、插件管理命令和 HTML 转换。用 `ls packages/desktop/*.ts | grep -v '\.test\.ts$' | wc -l` 复核 `build.files` 覆盖的非测试根模块，在所属设计登记增减。用 `node scripts/release/preflight/release-artifacts.mjs <版本> --check-dir macos/release` 核验产物清单。
- [ ] 针对候选 .app 执行下列命令。设置 `APP` 为待验证的 .app 绝对路径。验收要求包内 Node 可执行、`COMPILED SIDECAR SMOKE PASS` 与 N-1 至 N-7 全部通过。

  ```sh
  RESOURCES="$APP/Contents/Resources"
  SIDECAR="$RESOURCES/sidecar"
  BUNDLED_NODE="$SIDECAR/primary-runtime/dependencies/node/bin/node"
  test -f "$BUNDLED_NODE"
  test -x "$BUNDLED_NODE"
  test -s "$SIDECAR/textures/frame-forwarding.LICENSE"
  "$BUNDLED_NODE" -e '
    const dir = process.argv[1]
    const { platform } = require(dir + "/frame-forwarding.json")
    if (platform !== process.platform + "-" + process.arch) process.exit(1)
    require(dir + "/shared-texture-hop.node")
    require(dir + "/frame-forwarding.node")
  ' "$SIDECAR/textures"
  DSH_CHAMBER_SIDECAR_DIR="$SIDECAR" pnpm run test:sidecar:compiled
  node scripts/gui-acceptance/drivers/run.mjs --flavor native --require-assembly \
    --sidecar-dir "$SIDECAR" --web-dist "$RESOURCES/dist/web"
  ```

- [ ] 签名与架构复核。`codesign --verify --deep --strict <App>.app`，解包 ZIP 后再复验。装配器检查逃逸符号链接及 .app 可执行文件和包内 Node 的架构。真机检查 .app 起窗、sidecar ready 帧和控制面 `/health`。

## 5. 签名、公证、本地化与权限

- [ ] Developer ID 签名 + 公证 + staple：正式发布凭据缺失时 `release.yml` 在任何 Release 变更前 fail-closed；本地构建默认 ad-hoc。嵌套签名权限最小化：payload Node 用 `entitlements.node.plist`；LibreOffice kit native helper 只用 `allow-jit` 的 `entitlements.jit.plist`（[build-swift-app.mjs](../../../macos/scripts/build-swift-app.mjs)）；本地化三处同源：`LOCALIZATIONS`、`Info.plist.template` 的 `CFBundleLocalizations`、`Package.swift` 两个 `.process("…lproj")`；`ShellIdentityTests` 的锁步测试必须绿（拼写变体/多缺即红）。`spctl --assess` / `xcrun stapler validate`（`.app`、dmg、zip 解包后）按 [release-checklist.md](./release-checklist.md) §5 执行。

## 6. ARCHIVED 边界（本版不执行）

Electron 打包产物面（dmg/zip、`build:preload`、`extraResources`、`latest-mac.yml`/`beta-mac.yml` feed）与 Windows（NSIS）/ Linux（AppImage）桌面腿冻结、不发布（`release.yml` 对应 job 恒 skipped）；复活仅按 [electron-frozen.md](../../progress/electron-frozen.md) §6 清单执行，本清单 ARCHIVED 条目保留原地、不删除。

## 7. 失败处置与记录纪律

- [ ] 装配期失败一律 fail-closed：不产出半成品、不静默降级（缺 Node/pnpm/office 资产/架构不符/本地化缺失/逃逸 symlink 都直接红）；闭包命令变红时，先定位到**单源**（包清单/过滤器/lock/pin），不在 checklist 或构建脚本里加例外；需要放宽先改 owning 文档与测试。证据：发布 PR / Release 记录附构建链命令、闭包命令输出与产物清单；本清单不写版本值、不复制载荷清单、不记门禁计数（单源见 [package.json](../../../package.json)、`primary-runtime-lock.json`、[packaging-manifest-lockstep.test.mjs](../../../scripts/release/preflight/packaging-manifest-lockstep.test.mjs)）。
