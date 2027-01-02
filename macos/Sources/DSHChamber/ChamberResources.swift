//
//  ChamberResources.swift
//  DSHChamber
//
//  打包态资源定位：SwiftPM 为 `.process(...)` 资源生成的
//  `Bundle.module` 访问器只在两处查找资源包——
//    `Bundle.main.bundleURL/<Target>_<Target>.bundle` 与构建目录；
//  而 .app 的 `Bundle.main.bundleURL` 是 **.app 根**，把资源包放那里会被
//  codesign 判为「bundle 根有未密封内容」（实测：
//  `unsealed contents present in the bundle root`），签名失败。因此打包态
//  资源包必须落 `Contents/Resources/`，并由本枚举按候选顺序查找（而非
//  Bundle.module）：
//    1. `Bundle.main.resourceURL` —— .app 的 Contents/Resources（打包态正解）；
//    2. `Bundle.main.bundleURL` —— `swift run` / 扁平可执行（资源包与二进制同目录）；
//    3. 可执行文件所在目录 —— 兜底（符号链接/自定义布局）。
//  每一层按 `candidateURLs(in:name:)` 的顺序查，全部 miss → nil（调用方 loud）：
//    1. `<base>/<Target>_<Target>.bundle/<name>` —— native 后端的扁平资源包（打包态正解）；
//    2. `<base>/<Target>_<Target>.bundle/Contents/Resources/<name>` —— swiftbuild（Swift 6.4+
//       默认）的资源包内部形态（dev 态 `swift run` 与未归一化的装配靠它兜底）；
//    3. `<base>/<name>` —— 资源被平铺的布局。
//

import Foundation

public enum ChamberResources {
    /// SwiftPM 资源包名（target 名重复一次；见 Package.swift target DSHChamber）。
    public static let bundleName = "DSHChamber_DSHChamber.bundle"

    /// 一个候选根目录下的资源查找顺序（纯函数，单测钉住形态）：扁平资源包 → 资源包的
    /// swiftbuild 内部形态（`Contents/Resources`，Swift 6.4+ 默认后端）→ 平铺。
    public static func candidateURLs(
        in base: URL,
        name: String,
        bundleName: String = ChamberResources.bundleName
    ) -> [URL] {
        let bundle = base.appendingPathComponent(bundleName)
        return [
            bundle.appendingPathComponent(name),
            bundle.appendingPathComponent("Contents").appendingPathComponent("Resources")
                .appendingPathComponent(name),
            base.appendingPathComponent(name),
        ]
    }

    /// 按候选顺序定位资源文件（相对路径，如 "bridge-shim.js"）。
    public static func url(forResource name: String) -> URL? {
        for base in searchBases() {
            for candidate in candidateURLs(in: base, name: name)
            where FileManager.default.fileExists(atPath: candidate.path) {
                return candidate
            }
        }
        return nil
    }

    /// 候选根目录（去重、保序）。
    public static func searchBases() -> [URL] {
        var bases: [URL] = []
        func append(_ url: URL?) {
            guard let url else { return }
            if !bases.contains(where: { $0.path == url.path }) {
                bases.append(url)
            }
        }
        append(Bundle.main.resourceURL)
        append(Bundle.main.bundleURL)
        if let executable = Bundle.main.executableURL {
            append(executable.deletingLastPathComponent())
        }
        return bases
    }
}

/// 打包态路径解析。
///
/// 问题：dev 缺省在打包态不成立（历史上 Electron 应用二进制当 node、按
/// CWD 向上找 dev 脚本 `sidecar-entry.ts`、userData 落
/// `dsh-chamber-dev`）——Finder
/// 双击 `.app`（CWD=/）时找不到自带 sidecar 的 payload Node，跨 flavor 目录锁也各锁各的
/// 目录。本枚举把「打包态应使用的路径」收敛为**纯函数**（可单测），由
/// AppDelegate 按 `DSH_CHAMBER_SHELL_*` 环境变量优先级消费。
///
/// 装配态布局（design 25 §3.2，`macos/scripts/build-swift-app.mjs`）：
///   <App>/Contents/Resources/sidecar/{primary-runtime/, office-skills/, sidecar.js, dist/, vendor/dsh, pnpm}
///   <App>/Contents/Resources/dist/web/index.html
/// userData 与 Windows Electron 的 `app.getName()` 拼写同根（design 25 §6.1 的
/// 同根不变量；macOS 仅 Swift 壳（Electron 仅支持 Windows））。
///
/// **实根拼写**：`app.getPath('userData')` = appData + `app.getName()`，而 `app.getName()`
/// 只认 package.json 的**顶层** `productName`，其次 `name`。`packages/desktop/package.json`
/// 的 productName 位于 Windows Electron 的 electron-builder `build.productName`（只影响打包名），顶层没有 →
/// 实际取到包名 `@dsh-chamber/desktop`。
/// 本常量必须与该拼写逐字一致，由 Swift 打包布局测试钉住。
public enum PackagedLayout {
    /// Swift 打包实根（与 Windows Electron 的 `app.getName()` 拼写同根）。改这里
    /// 必须同步 `packages/desktop/package.json` 的 identity 推导结论（Swift 布局测试会红）。
    public static func userDataDir(home: String) -> String {
        home + "/Library/Application Support/@dsh-chamber/desktop"
    }

    public static func sidecarDir(resourcesDir: String) -> String {
        resourcesDir + "/sidecar"
    }

    public static func sidecarScript(resourcesDir: String) -> String {
        sidecarDir(resourcesDir: resourcesDir) + "/sidecar.js"
    }

    /// 装配内唯一 Node 的路径：primary-runtime payload 的
    /// `<sidecar>/primary-runtime/dependencies/node/bin/node`（单 Node 裁决：不再有
    /// 独立 dsh-chamber-helper、也不重命名）。Swift 用它启动 sidecar.js，托管 dsh
    /// 使用同一 process.execPath；进程名就是 node，归因按应用派生的子进程关系
    /// （design 25 §4.3 A5 再反转）。
    public static func nodeBinary(resourcesDir: String) -> String {
        sidecarDir(resourcesDir: resourcesDir) + "/primary-runtime/dependencies/node/bin/node"
    }

    public static func dshWorkspace(resourcesDir: String) -> String {
        sidecarDir(resourcesDir: resourcesDir) + "/vendor/dsh"
    }

    public static func webDistDir(resourcesDir: String) -> String {
        resourcesDir + "/dist/web"
    }

    /// 是否为 .app 装配态（可执行文件位于 `<X>.app/Contents/MacOS/` 之下）。
    public static func isAppBundle(executablePath: String) -> Bool {
        executablePath.contains(".app/Contents/MacOS/")
    }

    /// 路径解析失败：缺 node/sidecar 一律 fatal（调用方 fatalStartup），
    /// 绝不 spawn 裸 node 或把另一个 app 的二进制当 Node 用。
    public enum PathResolutionError: Error, Equatable {
        case explicitNodeMissing(path: String)
        case packagedNodeMissing(path: String)
        case pathNodeMissing

        /// 本地化：resources.explicitNodeMissing / resources.packagedNodeMissing
        /// （%@ = 路径）/ resources.pathNodeMissing——经 AppDelegate.fatalStartup
        /// 进 NSAlert informativeText，是用户可见的装配失败文案。
        public var message: String {
            switch self {
            case .explicitNodeMissing(let path):
                return NativeText.format(.resourcesExplicitNodeMissing, path)
            case .packagedNodeMissing(let path):
                return NativeText.format(.resourcesPackagedNodeMissing, path)
            case .pathNodeMissing:
                return NativeText.string(.resourcesPathNodeMissing)
            }
        }
    }

    /// node 解析：`DSH_CHAMBER_SHELL_NODE_BIN`（显式，须可执行）→ 装配态自带
    /// `<Resources>/sidecar/primary-runtime/dependencies/node/bin/node`（payload 内唯一
    /// Node，须可执行）→ dev 从 PATH 找 node（逐目录检查可执行）→ 皆无 → 抛错。
    /// 绝不能用「其他 Electron 应用（或其他 app）的二进制当 Node」顶替：macOS 只出货 Swift 壳，
    /// 缺自带 node 时必须 fatal，不得回落到别的应用二进制。
    /// `isExecutable` 注入以便单测。
    public static func resolveNode(
        env: [String: String],
        resourcesDir: String?,
        isPackaged: Bool,
        isExecutable: (String) -> Bool
    ) throws -> String {
        if let explicit = env["DSH_CHAMBER_SHELL_NODE_BIN"], !explicit.isEmpty {
            guard isExecutable(explicit) else {
                throw PathResolutionError.explicitNodeMissing(path: explicit)
            }
            return explicit
        }
        if isPackaged {
            guard let resourcesDir else {
                throw PathResolutionError.packagedNodeMissing(
                    path:
                        "<Resources>/sidecar/primary-runtime/dependencies/node/bin/node (Bundle.main.resourceURL missing)"
                )
            }
            let bundled = nodeBinary(resourcesDir: resourcesDir)
            guard isExecutable(bundled) else {
                throw PathResolutionError.packagedNodeMissing(path: bundled)
            }
            return bundled
        }
        guard let pathNode = resolvePathNode(env: env, isExecutable: isExecutable) else {
            throw PathResolutionError.pathNodeMissing
        }
        return pathNode
    }

    /// dev 态 PATH node 解析（纯函数：按 PATH 目录序找 `<dir>/node` 可执行）。
    public static func resolvePathNode(
        env: [String: String],
        isExecutable: (String) -> Bool
    ) -> String? {
        let configured = env["PATH"] ?? ""
        let path =
            configured.isEmpty
            ? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
            : configured
        for entry in path.split(separator: ":") where !entry.isEmpty {
            let candidate = String(entry) + "/node"
            if isExecutable(candidate) { return candidate }
        }
        return nil
    }

    /// sidecar 脚本解析：`DSH_CHAMBER_SHELL_SIDECAR` → 打包态自带 `<Resources>/sidecar/sidecar.js`
    /// → nil（dev 由调用方向上查找 `sidecar-entry.ts`；不做 poc 桩回退）。
    public static func resolveSidecar(
        env: [String: String],
        resourcesDir: String?,
        isPackaged: Bool,
        exists: (String) -> Bool
    ) -> String? {
        if let explicit = env["DSH_CHAMBER_SHELL_SIDECAR"], !explicit.isEmpty { return explicit }
        if isPackaged, let resourcesDir {
            let bundled = sidecarScript(resourcesDir: resourcesDir)
            if exists(bundled) { return bundled }
        }
        return nil
    }

    /// userData 解析：`DSH_CHAMBER_SHELL_USER_DATA` → 打包态同根 → dev 目录。
    public static func resolveUserData(
        env: [String: String],
        home: String,
        isPackaged: Bool
    ) -> String {
        if let explicit = env["DSH_CHAMBER_SHELL_USER_DATA"], !explicit.isEmpty { return explicit }
        return isPackaged ? userDataDir(home: home) : home + "/Library/Application Support/dsh-chamber-dev"
    }

    /// 内置 dsh 工作区解析：`DSH_CHAMBER_SHELL_DSH_PATH` → 打包态 `<Resources>/sidecar/vendor/dsh`
    /// → nil（dev 由调用方按仓库候选查找）。
    public static func resolveDshWorkspace(
        env: [String: String],
        resourcesDir: String?,
        isPackaged: Bool,
        exists: (String) -> Bool
    ) -> String? {
        if let explicit = env["DSH_CHAMBER_SHELL_DSH_PATH"], !explicit.isEmpty { return explicit }
        if isPackaged, let resourcesDir {
            let bundled = dshWorkspace(resourcesDir: resourcesDir)
            if exists(bundled + "/package.json") { return bundled }
        }
        return nil
    }
}

/// 源码壳 dev 态 renderer 产物新鲜度（P1-2）。
///
/// 源码壳（非 .app、非装配 sidecar）直接服务仓库 `packages/desktop/dist/web`。
/// 旧行为是「存在即用」——旧 dist/web（乃至烤进去的旧 typert 生成物）被静默复用，
/// 正是 alpha2 用户可见问题的本地通道。这里把「检查什么 + 怎么判」收敛为纯函数，
/// 由 AppDelegate 在启动 dev sidecar 前调用仓库检查脚本（构建清单 + typert 树）。
/// 脚本非零退出即 fatalStartup：绝不静默复用旧产物。
public enum DevWebDistFreshness {
    /// 仓库检查脚本路径（相对仓库根）。
    public static let scriptRelativePath = "packages/desktop/scripts/check-dev-web-dist.mjs"

    public static func checkScriptPath(repoRoot: String) -> String {
        repoRoot + "/" + scriptRelativePath
    }

    /// 检查脚本的参数（显式传 root 与 webDist，避免依赖子进程 CWD）。
    public static func checkArguments(repoRoot: String, webDist: String) -> [String] {
        [checkScriptPath(repoRoot: repoRoot), "--root", repoRoot, "--web-dist", webDist]
    }

    /// 启动前运行检查脚本并读回合并输出；返回致命文案，nil = 新鲜。
    public static func devCheckFailure(repoRoot: String, webDist: String, nodePath: String) -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = checkArguments(repoRoot: repoRoot, webDist: webDist)
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        do {
            try process.run()
        } catch {
            return "无法运行新鲜度检查脚本：\(error.localizedDescription)"
        }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return failureMessage(exitCode: process.terminationStatus, output: String(data: data, encoding: .utf8) ?? "")
    }

    /// 退出码 0 = 新鲜；非 0 = 必须重建（绝不当作可用）。
    public static func isFresh(exitCode: Int32) -> Bool {
        exitCode == 0
    }

    /// 非零退出时的用户可见错误（含脚本输出；空输出也要有明确文案，并给出重建命令）。
    public static func failureMessage(exitCode: Int32, output: String) -> String? {
        if isFresh(exitCode: exitCode) { return nil }
        let detail = output.trimmingCharacters(in: .whitespacesAndNewlines)
        if detail.isEmpty {
            return "源码壳 dev 态 renderer 产物未通过新鲜度检查（exit \(exitCode)）："
                + "不静默复用旧 dist/web，先在仓库根运行 pnpm run build:renderer"
        }
        return "源码壳 dev 态 renderer 产物未通过新鲜度检查（不静默复用旧 dist/web）：\n\(detail)"
            + "\n——先在仓库根运行 pnpm run build:renderer 后重试"
    }
}

/// dev 态 sidecar 脚本定位（源码壳与测试同源）。
public enum DevSidecarLocator {
    /// dev 态 sidecar 脚本相对仓库根的位置（自当前工作目录向上查找）。
    /// dev 缺省指向真实 sidecar-entry.ts，不做 sidecar-stub 桩回退
    /// （桩不开 A 桥 gate、字段形状与 shim 矛盾，是「另一条矛盾路径」）。
    public static let relativePath = "packages/desktop/sidecar-entry.ts"

    /// 自当前工作目录向上（≤6 层）查找 dev 态 sidecar 脚本。
    public static func findUpwards(maxLevels: Int = 6) -> String? {
        var dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        for _ in 0...maxLevels {
            let candidate = dir.appendingPathComponent(relativePath)
            if FileManager.default.fileExists(atPath: candidate.path) {
                return candidate.path
            }
            dir = dir.deletingLastPathComponent()
        }
        return nil
    }
}
