import AppKit

extension AppDelegate {
    @objc func closeCurrentPage(_ sender: Any?) { mainWindowController?.sendMenuCommand(.close) }

    @objc func refreshCurrentPage(_ sender: Any?) { mainWindowController?.sendMenuCommand(.refresh) }

    @objc func openSettings(_ sender: Any?) { mainWindowController?.sendMenuCommand(.settings) }

    /// 主菜单按 tag 装配与本地化，关闭页面交给当前文档的快捷键注册表。
    /// 主菜单分区 tag：子菜单接线（windowsMenu/helpMenu/servicesMenu）
    /// 不按**标题**查找——标题本地化后该查找会静默失效。tag 与顺序无关，测试同源引用。
    static let appSectionTag = 1001
    static let fileSectionTag = 1002
    static let editSectionTag = 1003
    static let viewSectionTag = 1004
    static let windowSectionTag = 1005
    static let helpSectionTag = 1006
    /// App 菜单里的「服务」父项（NSApp.servicesMenu 的接线目标）。
    static let servicesItemTag = 1101

    static func makeMainMenu(appDelegate: AppDelegate? = nil) -> NSMenu {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        appMenuItem.tag = Self.appSectionTag
        mainMenu.addItem(appMenuItem)
        // App 菜单补齐 macOS 标准项（上游 Electron 未自定义 setApplicationMenu，即系统默认
        // 菜单）。
        // 用户可见文案一律走 NativeText（壳内本地化席位）；app 名用
        // displayName 拼，绝不把它写进死文案（HIG：app 菜单标题显示 app 名）。
        let appName = MainWindowController.displayName
        let appMenu = NSMenu()
        appMenu.addItem(
            withTitle: NativeText.format(.menuAboutApp, appName),
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: "")
        appMenu.addItem(
            withTitle: NativeText.string(.menuSettings),
            action: #selector(AppDelegate.openSettings(_:)),
            keyEquivalent: "")
        // Sparkle 未配置 feed 或公钥时禁用检查更新。
        let checkForUpdates = NSMenuItem(
            title: NativeText.string(.menuCheckForUpdates),
            action: #selector(AppUpdater.checkForUpdates(_:)),
            keyEquivalent: "")
        checkForUpdates.target = AppUpdater.shared
        checkForUpdates.isEnabled = AppUpdater.shared.isAvailable
        appMenu.addItem(checkForUpdates)
        appMenu.addItem(TimedKeepAwakeMenu.item(target: appDelegate))
        appMenu.addItem(.separator())
        let servicesItem = NSMenuItem(title: NativeText.string(.menuServices), action: nil, keyEquivalent: "")
        servicesItem.tag = Self.servicesItemTag
        servicesItem.submenu = NSMenu(title: NativeText.string(.menuServices))
        appMenu.addItem(servicesItem)
        appMenu.addItem(.separator())
        appMenu.addItem(
            withTitle: NativeText.format(.menuHideApp, appName),
            action: #selector(NSApplication.hide(_:)),
            keyEquivalent: "h")
        let hideOthers = appMenu.addItem(
            withTitle: NativeText.string(.menuHideOthers),
            action: #selector(NSApplication.hideOtherApplications(_:)),
            keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(
            withTitle: NativeText.string(.menuShowAll),
            action: #selector(NSApplication.unhideAllApplications(_:)),
            keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(
            withTitle: NativeText.format(.menuQuitApp, appName),
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        let fileMenuItem = NSMenuItem()
        fileMenuItem.tag = Self.fileSectionTag
        mainMenu.addItem(fileMenuItem)
        let fileMenu = NSMenu(title: NativeText.string(.menuFile))
        // The page's binding controls the keyboard equivalent, including edits.
        fileMenu.addItem(
            withTitle: NativeText.string(.menuClosePage),
            action: #selector(AppDelegate.closeCurrentPage(_:)),
            keyEquivalent: "")
        fileMenuItem.submenu = fileMenu

        let editMenuItem = NSMenuItem()
        editMenuItem.tag = Self.editSectionTag
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: NativeText.string(.menuEdit))
        editMenu.addItem(withTitle: NativeText.string(.menuUndo), action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: NativeText.string(.menuRedo), action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: NativeText.string(.menuCut), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(
            withTitle: NativeText.string(.menuCopy), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(
            withTitle: NativeText.string(.menuPaste), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        let pasteAndMatchStyleTitle = NativeText.string(.menuPasteAndMatchStyle)
        let pasteAndMatch = editMenu.addItem(
            withTitle: pasteAndMatchStyleTitle, action: Selector(("pasteAndMatchStyle:")), keyEquivalent: "v")
        pasteAndMatch.keyEquivalentModifierMask = [.command, .shift]  // rc.2 主 binding = ⇧⌘V（vendor main.ts:1171-1196）
        let pasteAndMatchAlias = editMenu.addItem(
            withTitle: pasteAndMatchStyleTitle, action: Selector(("pasteAndMatchStyle:")), keyEquivalent: "v")
        pasteAndMatchAlias.keyEquivalentModifierMask = [.command, .option, .shift]
        pasteAndMatchAlias.allowsKeyEquivalentWhenHidden = true
        // 兼容别名 = 上游 Electron 44 的 ⌥⇧⌘V（visible:false + acceleratorWorksWhenHidden 同义）
        pasteAndMatchAlias.isHidden = true
        editMenu.addItem(withTitle: NativeText.string(.menuDelete), action: Selector(("delete:")), keyEquivalent: "")
        editMenu.addItem(
            withTitle: NativeText.string(.menuSelectAll), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenu.addItem(.separator())
        // macOS Substitutions 子菜单（上游 Electron 默认 editMenu role
        // 在上游 Electron 历史 macOS 形态上的标准分组：全选之后、Speech 之前 = Substitutions 子菜单，
        // 含 Show Substitutions + Smart Quotes/Smart Dashes/Text Replacement 四个
        // role；上游 Electron Framework menu-item-roles 实测同一拼写）。动作走 AppKit/
        // WebKit 响应链标准 selector（无响应者时系统自动禁用，绝不伪造可用）。
        let substitutionsItem = NSMenuItem(title: NativeText.string(.menuSubstitutions), action: nil, keyEquivalent: "")
        let substitutionsMenu = NSMenu(title: NativeText.string(.menuSubstitutions))
        substitutionsMenu.addItem(
            withTitle: NativeText.string(.menuShowSubstitutions),
            action: #selector(NSTextView.orderFrontSubstitutionsPanel(_:)),
            keyEquivalent: "")
        substitutionsMenu.addItem(.separator())
        substitutionsMenu.addItem(
            withTitle: NativeText.string(.menuSmartQuotes),
            action: #selector(NSTextView.toggleAutomaticQuoteSubstitution(_:)),
            keyEquivalent: "")
        substitutionsMenu.addItem(
            withTitle: NativeText.string(.menuSmartDashes),
            action: #selector(NSTextView.toggleAutomaticDashSubstitution(_:)),
            keyEquivalent: "")
        substitutionsMenu.addItem(
            withTitle: NativeText.string(.menuTextReplacement),
            action: #selector(NSTextView.toggleAutomaticTextReplacement(_:)),
            keyEquivalent: "")
        substitutionsItem.submenu = substitutionsMenu
        editMenu.addItem(substitutionsItem)
        editMenu.addItem(.separator())
        let speechItem = NSMenuItem(title: NativeText.string(.menuSpeech), action: nil, keyEquivalent: "")
        let speechMenu = NSMenu(title: NativeText.string(.menuSpeech))
        speechMenu.addItem(
            withTitle: NativeText.string(.menuStartSpeaking),
            action: Selector(("startSpeaking:")), keyEquivalent: "")
        speechMenu.addItem(
            withTitle: NativeText.string(.menuStopSpeaking),
            action: Selector(("stopSpeaking:")), keyEquivalent: "")
        speechItem.submenu = speechMenu
        editMenu.addItem(speechItem)
        editMenuItem.submenu = editMenu

        // View 组（上游 Electron 未自定义菜单 → 系统默认 View 菜单含 Reload /
        // 缩放 / 全屏）。动作经响应链到
        // AppDelegate（reload/zoom 绑 webView.pageZoom），全屏走 NSWindow。
        let viewMenuItem = NSMenuItem()
        viewMenuItem.tag = Self.viewSectionTag
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: NativeText.string(.menuView))
        viewMenu.addItem(
            withTitle: NativeText.string(.menuRefreshPage),
            action: #selector(AppDelegate.refreshCurrentPage(_:)),
            keyEquivalent: "")
        viewMenu.addItem(
            withTitle: NativeText.string(.menuReload),
            action: #selector(AppDelegate.reloadWebView(_:)),
            keyEquivalent: "")
        // Force Reload（Shift+Cmd+R；上游 Electron 默认菜单 forceReload
        // role = reloadIgnoringCache 对偶，标定见上游 Electron Framework
        // menu-item-roles 实测「Force Reload / Shift+CmdOrCtrl+R」）。
        let forceReload = viewMenu.addItem(
            withTitle: NativeText.string(.menuForceReload),
            action: #selector(AppDelegate.forceReloadWebView(_:)),
            keyEquivalent: "r")
        forceReload.keyEquivalentModifierMask = [.command, .shift]
        viewMenu.addItem(.separator())
        viewMenu.addItem(
            withTitle: NativeText.string(.menuZoomIn),
            action: #selector(AppDelegate.zoomInWebView(_:)),
            keyEquivalent: "+")
        viewMenu.addItem(
            withTitle: NativeText.string(.menuZoomOut),
            action: #selector(AppDelegate.zoomOutWebView(_:)),
            keyEquivalent: "-")
        viewMenu.addItem(
            withTitle: NativeText.string(.menuActualSize),
            action: #selector(AppDelegate.resetWebViewZoom(_:)),
            keyEquivalent: "0")
        viewMenu.addItem(.separator())
        let fullScreen = viewMenu.addItem(
            withTitle: NativeText.string(.menuToggleFullScreen),
            action: #selector(NSWindow.toggleFullScreen(_:)),
            keyEquivalent: "f")
        fullScreen.keyEquivalentModifierMask = [.command, .control]
        viewMenuItem.submenu = viewMenu

        let windowMenuItem = NSMenuItem()
        windowMenuItem.tag = Self.windowSectionTag
        mainMenu.addItem(windowMenuItem)
        let windowMenu = NSMenu(title: NativeText.string(.menuWindow))
        windowMenu.addItem(
            withTitle: NativeText.string(.menuMinimize),
            action: #selector(NSWindow.performMiniaturize(_:)),
            keyEquivalent: "m")
        windowMenu.addItem(
            withTitle: NativeText.string(.menuCloseWindow),
            action: #selector(NSWindow.performClose(_:)),
            keyEquivalent: "")
        windowMenu.addItem(
            withTitle: NativeText.string(.menuZoom),
            action: #selector(NSWindow.performZoom(_:)),
            keyEquivalent: "")
        windowMenu.addItem(.separator())
        windowMenu.addItem(
            withTitle: NativeText.string(.menuBringAllToFront),
            action: #selector(NSApplication.arrangeInFront(_:)),
            keyEquivalent: "")
        windowMenuItem.submenu = windowMenu
        mainMenu.setSubmenu(windowMenu, for: windowMenuItem)

        // Help recovery entries remain available with a failed sidecar or page.
        let helpMenuItem = NSMenuItem()
        helpMenuItem.tag = Self.helpSectionTag
        mainMenu.addItem(helpMenuItem)
        let helpMenu = NSMenu(title: NativeText.string(.menuHelp))
        let help = helpMenu.addItem(
            withTitle: NativeText.format(.menuAppHelp, MainWindowController.displayName),
            action: #selector(AppDelegate.openHelpPage(_:)),
            keyEquivalent: "?")
        help.keyEquivalentModifierMask = [.command]
        Self.addRecoveryItems(to: helpMenu)
        helpMenuItem.submenu = helpMenu
        mainMenu.setSubmenu(helpMenu, for: helpMenuItem)

        return mainMenu
    }
}
