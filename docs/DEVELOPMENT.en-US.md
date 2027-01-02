# dsh-chamber Development

This guide covers setup, running, and building. [User guide](../README.md) · [Contribution guide](../CONTRIBUTING.md) · [Repository rules](../AGENTS.md)

> 中文：[DEVELOPMENT.md](./DEVELOPMENT.md)

macOS desktop development and releases use only the Swift shell and shared packages (macOS Electron has been removed); Windows desktop uses the Electron shell over the same shared packages (Electron supports Windows only); Linux Electron has been removed — only the non-Electron shared core, the Linux server support of gateway / CLI / control-plane and the general Linux CI tests remain. See [design 23](./design/desktop/23-windows-support.md) and the [scope register](./progress/electron-frozen.md).

## 1. Architecture overview

The Swift window loads a same-origin page from the control plane in WKWebView. On Windows, the Electron main process loads the same-origin control-plane page through the in-process shared host assembly. The macOS Node sidecar manages the local dsh host, remote connections, and static frontend assets. The reused dsh frontend mounts an instance context for each source and proxies instance requests through `/api/i/<id>/*`. [Desktop shell design](./design/desktop/25-macos-swift-native-shell.md) · [Connection manager design](./design/control-plane/05-connection-manager.md)

The Gateway is launched separately as a server deployment. It manages its own local dsh host behind a boundary that requires authentication by default. Repository rules and package READMEs define package responsibilities. [Gateway design](./design/gateway/17-server-side-gateway.md) · [Package boundaries](../AGENTS.md#runtime-boundaries)

## 2. Environment setup

### 2.1 Requirements

- Use a Node.js version that satisfies `engines.node`. See `.nvmrc` for the recommended version. Node runs the TypeScript sources with native type stripping. [Version declaration](../package.json)
- Use the pnpm version recorded in `packageManager`, and install Git. [Toolchain declaration](../package.json)
- Building and testing the desktop shell: the macOS Swift leg requires macOS with Swift/Xcode; the Windows Electron leg requires Windows 11 x64, Node.js, and pnpm (the Electron binary is materialized on demand by `dev:desktop` / `build:desktop`, and Xcode is not required). The release workflow checks macOS signing and notarization credentials; Windows installers are currently unsigned (design 23 §6). [Native environment and acceptance](./checklists/acceptance/gui-acceptance-checklist.md) · [Release checklist](./checklists/release/release-checklist.md) · [Windows design](./design/desktop/23-windows-support.md)

### 2.2 Clone and install

```bash
git clone --recurse-submodules https://github.com/panzeyu2013/dsh-chamber.git
cd dsh-chamber
node scripts/dev/bootstrap/ensure-harness-vendor.mjs
pnpm install --frozen-lockfile
```

If an existing checkout lacks the submodule, run `git submodule update --init` first. The bootstrap script checks `vendor/harness-checkout` against `harness.commit` and creates the `vendor/harness-packages` symlink tree used by the workspace. Pass `--check` to verify it without making changes. [Bootstrap script](../scripts/dev/bootstrap/ensure-harness-vendor.mjs)

After changing dependencies, run `pnpm install` explicitly to update the lockfile. Use the upgrade procedure to change the dsh source pin. Release builds use the official source, and local `.npmrc` is for development configuration. [Upgrade checklist](./checklists/upgrade/dsh-upgrade-checklist.md) · [Workspace configuration](../pnpm-workspace.yaml)

Run `pnpm run doctor` after installation. If pnpm cannot start, use `node scripts/dev/bootstrap/doctor.mjs` directly to check the active Node runtime, pnpm executable permissions, Git, the dsh link, and local tool versions. Follow the installation steps above for missing dependencies. If the current pnpm store differs from the installed workspace, check the original `--store-dir` setting. To reuse the existing installation, set `PNPM_CONFIG_STORE_DIR` in the current shell to the original store directory without the trailing `v11` and rerun the diagnostics. On macOS the command also checks Swift and Xcode. [Environment diagnostics](../scripts/dev/bootstrap/doctor.mjs)

Run `pnpm run quality` for a read-only review. These examples narrow the checks to specific directories.

```bash
pnpm run quality packages/renderer/src
pnpm run lint packages/renderer/src
pnpm run fmt:check scripts/dev
pnpm run lint:swift macos/Sources
```

The summary previews a few findings. Individual commands show the full results. The root workspace installs Oxlint and Oxfmt. Swift checks prefer `swift format` on PATH. On Linux they also look for `/opt/swift/usr/bin/swift`. The summary skips Swift when the toolchain lacks that command. An explicit Swift check reports it as an error. Formatting differences and lint warnings are advisory. Tool failures and empty selections exit with a nonzero status. The checks leave files untouched and run independently of commit hooks and release gates.

The scope covers Chamber client and server sources, shared desktop modules, Windows Electron entry points and preload, desktop and renderer build scripts, development and verification scripts, and Swift sources and tests. Paths can only narrow the selection. Upstream copies, patched files, generated output, and archived entry points are excluded. [File selection](../scripts/dev/quality/check.mjs) · [Editor settings](../.editorconfig)

### 2.3 Bundle the dsh runtime

`build:desktop` prepares the build-time artifacts (dsh-runtime, the three seed host packages, renderer, control-plane) and generates `packages/desktop/vendor/dsh`; it does not assemble the sidecar, the .app, or the Windows NSIS installer (see §4). To prepare only the runtime from a clean checkout, run the two commands below. [Runtime lockfile](../packages/desktop/vendor/dsh/pnpm-lock.yaml) · [Runtime design](./design/runtime/18-dsh-runtime-version.md)

```bash
pnpm run build:dsh-runtime
pnpm --filter @dsh-chamber/desktop run bundle:dsh
```

## 3. Running

The standalone control plane listens on `http://127.0.0.1:17500` by default for management API and host lifecycle debugging. A connection request starts the local dsh host on demand. Use `--dsh-path` to select the workspace. Give concurrent debugging instances distinct `--port` and `--state-dir` values. See the Gateway guide for server deployment. [Control-plane entry point](../packages/control-plane/src/standalone.ts) · [Gateway deployment](./deploy/deploy-gateway.md)

```bash
pnpm run dev:control-plane
# Check the standalone control plane in another terminal
curl -fsS http://127.0.0.1:17500/health
```

Run the Swift shell from the repository root to debug the desktop UI. The shell runs the Node sidecar directly from source and reads the workspace's renderer artifacts; before startup it checks the renderer build manifest and typert outputs and refuses to start with a rebuild prompt when they are stale or missing. Rerun `build:renderer` after renderer changes. The development shell uses a separate `dsh-chamber-dev` data directory by default. Set `DSH_CHAMBER_SHELL_USER_DATA` to isolate individual workspaces and `DSH_CHAMBER_SHELL_DSH_PATH` to select the local dsh workspace. Running `pnpm --filter @dsh-chamber/renderer run dev` directly regenerates the typert remote client artifacts first. [Swift entry point](../macos/Sources/DSHChamber/AppDelegate.swift) · [Path resolution](../macos/Sources/DSHChamber/ChamberResources.swift)

```bash
pnpm run build:artifacts
pnpm run build:renderer
swift run --package-path macos DSHChamber
```

On Windows 11 x64, run `pnpm run dev:desktop` from the repository root. The launcher prepares Electron, the shared runtime modules and seed packages as needed, rebuilds missing or stale renderer, preload and C8 build artifacts based on freshness, and uses a separate `.dev-user-data` directory. Use `pnpm run dev:desktop --build` to rebuild both the renderer and preload. If no local dsh workspace is runnable, run `pnpm run build:desktop` first to prepare the bundled workspace. [Windows Electron development and debugging](../packages/desktop/README.md)

```bash
pnpm run dev:desktop
```

## 4. Build & package

For a local macOS Swift build, prepare the Web assets, host packages, and dsh runtime, then prepare the payload and assemble the sidecar and Swift .app; the Windows Electron packaging commands follow below. The payload script selects a locked target based on the host platform and architecture. [Build commands](../package.json) · [Packaging closure](./checklists/release/packaging-closure-checklist.md)

Payload downloads default to the official sources. For faster local testing, set `DSH_PAYLOAD_MIRRORS=1` to use domestic mirrors (PyPI wheels → Tsinghua TUNA, node archives → npmmirror, GitHub archives → gh-proxy); `DSH_PAYLOAD_PYPI_MIRROR` / `DSH_PAYLOAD_NODE_MIRROR` / `DSH_PAYLOAD_GITHUB_MIRROR` override them per source. Mirrors only rewrite the download URL; artifacts are still verified against the lock's sha256, and CI and release legs do not set these variables. [Payload script](../packages/desktop/scripts/prepare-python-payload.mjs)

```bash
pnpm run build:desktop
node packages/desktop/scripts/prepare-python-payload.mjs --with-node --with-pnpm
node packages/desktop/scripts/prepare-office-assets.mjs
pnpm run build:sidecar --no-artifact-rebuild --out macos/release/.sidecar-stage
pnpm run build:swift-app --no-zip --no-dmg --staged-sidecar macos/release/.sidecar-stage
codesign --verify --deep --strict macos/release/dsh-chamber.app
```

These commands produce an ad-hoc signed `macos/release/dsh-chamber.app` for installed-build acceptance. Quit any instance using the same data directory, then open the artifact and check that the window and sidecar become ready. [Native acceptance](./checklists/acceptance/gui-acceptance-checklist.md)

Package Windows Electron on Windows 11 x64; `beforePack` builds the sharedTexture/launcher artifacts and generates `resources/office-skills`, while `afterPack` verifies the asar payload, runtime, pnpm, and `office/SKILL.md`; the output is an NSIS installer plus `latest.yml` / `beta.yml` feeds, with release policy and legs defined by design 23 and the release checklist. [Packaging closure](./checklists/release/packaging-closure-checklist.md) · [design 23](./design/desktop/23-windows-support.md)

```bash
node packages/desktop/scripts/prepare-python-payload.mjs --target win-x64
pnpm run build:desktop
pnpm --filter @dsh-chamber/desktop exec electron-builder --win --x64   # add --publish=never for a dry run
```

The release procedure verifies distributable packages, Sparkle feeds, Windows NSIS installers and update feeds, macOS signing and notarization, and release evidence. [Release checklist](./checklists/release/release-checklist.md)

## 5. CI & releases

Select checks based on the changed surfaces before committing. Ordinary CI runs repository gates, package tests, type checks, and shared builds on Linux; `test-macos` (Release XCTest, directory lock, and bridge contract checks) on macOS; and `test-windows` (win32 contracts and Electron shell tests) plus `test-windows-pack` (NSIS packaging rehearsal) on Windows. The release workflow runs native sidecar assembly, the DMG round trip, the unsigned Windows NSIS build, macOS signing and notarization, and feed publishing. The gate registry defines the everyday verification modes. [Pre-commit verification](../CONTRIBUTING.md#提交前验证) · [CI workflow](../.github/workflows/ci.yml) · [Gate registry](../scripts/gates/registry/gate-surfaces.json)

Static checks, CI and release validation verify test manifest registration. The manifest runner prints a `[test-evidence]` summary with the platform, files reporting out of files planned, passes, failures and skips. Each `[test-skip]` line lists the file and reasons. After assembling the bundled runtime, the Windows packaging job sets `DSH_REQUIRE_SHORTCUTS=1` and runs `node packages/desktop/scripts/test.mjs --group shortcuts`. Every case must pass. When both desktop artifacts are absent, the local smoke check reports a skip and CI fails. Before startup, the check verifies the control-plane input digest and compares the preload with a fresh compilation. [Four-stage engineering quality checklist](./checklists/engineering-quality.md)

CI runs the Linux static and type checks, shared builds, and four package test shards in parallel. Package tests and remote-state acceptance use the same repository-relative path to assign files, so acceptance can reuse the result of a package test for the same file. In CI, `test-linux-build` builds the renderer once. Package test shards skip that step. Unsharded `tests` and `full` retain the build check. Run `node scripts/gates/runners/run-checks.mjs tests --remote-state --shard 1/4` to reproduce one CI shard or `pnpm run check:full` for full local verification. To measure CI duration, record the execution time of each job and find the critical path through their dependencies. [Runner](../scripts/gates/runners/run-checks.mjs)

Test processes use the run's RAM space for `TMPDIR` and the Node compile cache, and the packaging suite (`test:macos`) is inside that RAM volume by default too: `.app` copies, codesign scratch and the hdiutil image go to RAM, while repository build outputs (`packages/*/dist`, `macos/.build/<fixture-config>`) still write to disk. Each macOS run gets 256 MiB by default; for a larger workload use `DSH_TEST_RAM_MIB=1024 pnpm run check:full` or `DSH_TEST_RAM_MIB=1024 pnpm run test:macos`. Use `DSH_PACK_TEST_RAM=0 pnpm run test:macos` to return that scratch to the real `TMPDIR` when observing on-disk bytes or when the host RAM volume cannot carry the suite. A SIGKILLed supervisor can leave its RAM volume behind: find the `/Volumes/CT*` device with `hdiutil info`, then `hdiutil detach <device> -force`. When the image is attached but not mounted (no matching directory under `/Volumes`), look up the adjacent `/dev/diskN` in the same `hdiutil info` block as the `image-path: ram://…` entry and run `hdiutil detach /dev/diskN -force`. Linux defaults to `/dev/shm`. Set `DSH_TEST_RAM_DIR` to another tmpfs that allows fixture execution. Swift fixtures use `testTemporaryDirectory` to read `TMPDIR` explicitly because macOS Foundation can return the system temporary directory. Reusable SwiftPM, dependency, and renderer build outputs live in their build directories. The caller supplies the temporary directory when executing a test file directly. [RAM test entry point](../scripts/lib/test-ram.mjs)

Use the release checklist to prepare the version and bilingual release notes and verify the exact commit and packaging closure. The workflow builds the Swift desktop package, the Windows Electron NSIS installer and update feeds, and the separate Gateway distribution. A release dry run tests real assemblies. Publication requires macOS signing and notarization and verifies both update feeds. [Windows stable and beta installers remain unsigned](./design/desktop/23-windows-support.md). [Release checklist](./checklists/release/release-checklist.md) · [Release workflow](../.github/workflows/release.yml)

## 6. Repository layout

```text
macos/      Swift shell and native assembly
packages/   shared packages, renderer, Windows Electron, Node sidecar, and Gateway
scripts/    build, verification, upstream maintenance, and diagnostic tools
vendor/     pinned dsh source checkout and workspace symlinks
docs/       designs, procedures, plans, and operations guides
```

[Package boundaries](../AGENTS.md#runtime-boundaries) · [Script layout](../scripts/README.md)

## 7. Scripts

The root `package.json` declares commands. See the contribution guide to select checks. For native performance investigations, choose the relevant measurement method from the skill. [Command definitions](../package.json) · [Pre-commit verification](../CONTRIBUTING.md#提交前验证) · [Performance triage](../.agents/skills/chamber-perf-debug/SKILL.md)

## 8. Documentation map

Use the documentation map to find the design, checklist, or operations guide for your task. [Documentation map](./INDEX.md)
