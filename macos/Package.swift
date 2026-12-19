// swift-tools-version: 5.9
//
//  Package.swift —— dsh-chamber Swift 壳（design 25 §8.1；
//  design 25 §3.2）
//
//  结构说明：
//  - 单 executableTarget「DSHChamber」（Sources/DSHChamber）承载全部
//    Swift 代码：窗口壳（main/AppDelegate/MainWindowController）与
//    A/B 桥文件（BridgeShimInjector/MessageHandler/AnyCodable/
//    FrameCodec/BridgeClient，其他作者创建）同 target，模块内直接互引共享契约。
//  - resources 显式列出 .process("Resources/bridge-shim.js") + 各语言的 .lproj：A 桥
//    shim 与本地化文案随包编译为 DSHChamber_DSHChamber.bundle——包内形态随后端：
//    native 为扁平，swiftbuild（Swift 6.4+ 默认）为
//    `<bundle>/Contents/Resources/`；装配腿 `resourceBundleResourcesDir()`
//    统一归一为扁平。**本地化**：`defaultLocalization` 必填——缺它时 SwiftPM
//    只把 .lproj 当普通目录拷贝，不做本地化资源处理；各语言的 .lproj 逐条 .process
//    （而不是整目录 `Resources/`），目录名用 Apple 拼写 `zh-Hans`（与
//    ShellLanguagePolicy 的 AppleLanguages 覆盖值、Info.plist 的
//    CFBundleLocalizations 三处同源）。运行时由
//    ChamberResources 定位（resourceURL → bundleURL → 可执行目录；**不用
//    Bundle.module**——装配态 .app 与 dev `swift run` 两种布局都要覆盖，见
//    ChamberResources.swift 头注释）。**不要**把 Resources/ 整目录 process：
//    同目录的 chamber-bridge.stub.js 是 JS 侧锁步生成物（测试断言它在源码树里
//    存在），没有任何运行期代码加载它，打进 bundle 只会多一份可被替换/审计的
//    JS 资产。
//  - testTarget「DSHChamberTests」（Tests/DSHChamberTests，测试文件由
//    主 agent 后续创建）直接依赖 executable target：SwiftPM 允许测试依赖
//    executable（@testable import DSHChamber，构建期加 -enable-testing，
//    main.swift 顶层代码不干扰测试链接）。若日后需更强的模块隔离，可再拆出
//    library target + 薄壳 executable，从简即用本方案。
//  - 第三方依赖只有 Sparkle（应用内更新）；其余为系统框架 AppKit/WebKit/Foundation。
//  - 语言模式：swift-tools-version 5.9 → Swift 5 模式（无 strict concurrency）。
import PackageDescription

let package = Package(
    name: "DSHChamber",
    // 本地化资源的落位前提（见头注释）。值与 Info.plist.template 的
    // CFBundleDevelopmentRegion 一致（en）——两者都是「缺省回退语言」声明。
    defaultLocalization: "en",
    platforms: [
        // 最低系统下限 = macOS 14.4：原生壳用 OS WebKit，出货 bundle 在审批决策、
        // 用户提问/计划评审、PDF 预览构造路径直接调用 Promise.withResolvers，
        // 该 API 自 Safari 17.4 / macOS 14.4 才存在（13.x 与 14.0–14.3 会 TypeError）。
        // SwiftPM 的 .macOS 只能写 major，故这里写 .v14；**精确 14.4 下限由
        // macos/Info.plist.template 的 LSMinimumSystemVersion 承担**，三处一致性由
        // scripts/release/preflight/release-workflow-policy.test.mjs 钉住。
        .macOS(.v14)
    ],
    dependencies: [
        // 应用内更新：Sparkle 2 承担下载 /
        // 安装 / 重启。**这是本包唯一的第三方依赖**。
        .package(url: "https://github.com/sparkle-project/Sparkle", from: "2.10.0")
    ],
    targets: [
        // design 25 §5.1：ProMotion/120Hz 支持。WebKit 的
        // PreferPageRenderingUpdatesNear60FPSEnabled 只有私有 SPI 可改
        // （WKPreferencesPrivate.h），Swift 侧没有直调面，故由独立 C target 承载；
        // 公共 C 面只有 1 个函数（关偏好；读回是 .m 内部 static），零状态、零第三方依赖。**必须保持静态**
        // （不声明 type: .dynamic——否则可执行会多出一个需随包嵌入并签名的 dylib，装配断言不覆盖）。
        .target(
            name: "DSHChamberWebKitSupport",
            path: "Sources/DSHChamberWebKitSupport",
            publicHeadersPath: "include"
        ),
        .target(
            name: "DSHChamberTexture",
            path: "Sources/DSHChamberTexture",
            publicHeadersPath: "include",
            linkerSettings: [
                .linkedFramework("IOSurface"), .linkedFramework("CoreFoundation"), .linkedLibrary("bsm"),
            ]
        ),
        .executableTarget(
            name: "DSHChamber",
            dependencies: [
                .product(name: "Sparkle", package: "Sparkle"),
                "DSHChamberWebKitSupport", "DSHChamberTexture",
            ],
            // JS 锁步生成物（chamber-bridge.stub.js）留在源码树供测试断言，
            // 但不属于 Swift target 的输入——不 exclude 会得到 SwiftPM 的
            // "unhandled file" 警告。
            exclude: [
                "Resources/chamber-bridge.stub.js"
            ],
            resources: [
                .process("Resources/bridge-shim.js"),
                // 本地化席位。各语言的 .lproj 各自 process；**不要**改成
                // .process("Resources")——那会把测试用锁步产物
                // chamber-bridge.stub.js 一并打进资源包。
                .process("Resources/en.lproj"),
                .process("Resources/zh-Hans.lproj"),
                .process("Resources/ja.lproj"),
                .process("Resources/es.lproj"),
                .process("Resources/fr.lproj"),
                .process("Resources/de.lproj"),
                .process("Resources/ru.lproj"),
                .process("Resources/pt.lproj"),
            ]
        ),
        .testTarget(
            name: "DSHChamberTests",
            // 显式依赖 C target：测试直接 import DSHChamberWebKitSupport（而非依赖传递可见性）。
            dependencies: ["DSHChamber", "DSHChamberWebKitSupport"]
        ),
    ],
    cxxLanguageStandard: .cxx17
)
