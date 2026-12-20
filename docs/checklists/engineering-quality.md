# 工程质量四阶段复核

主阶段为 maintenance。维护者在桌面平台、共享契约、验证工具或发布流程调整后按影响面复核，目标为半小时内完成人工核对，平台构建和实机验收另计。自动化入口见[门禁登记](../../scripts/gates/registry/gate-surfaces.json)。在变更说明中记录对应提交、平台、实际执行数、跳过原因和未覆盖工况。所选阶段的反例能触发预期失败，正常路径通过，方可结束复核。缺少必需证据时修正前置条件并复跑。

## 一、发布与滚动更新源

- [ ] 运行 `pnpm run test:release-workflow`。检查验证、打包或发布失败、跳过、取消及演练时，滚动更新源没有新写入。正式发布另走[发布清单](./release/release-checklist.md)。
- [ ] 核对[模拟发布](../../scripts/release/feed/publish-native-feed.test.mjs)的写入序列。签名或发布身份不匹配时停止。先回读 zip 和增量包，再切换 appcast。中断重跑复用相同字节，保留较新通道条目。失败恢复按 [Swift 更新设计](../design/desktop/25-macos-swift-native-shell.md)处理。

## 二、桌面测试实跑与产物时效

- [ ] 在完成 `pnpm run build:desktop` 的 Windows 打包作业中，以 `DSH_REQUIRE_SHORTCUTS=1` 运行 `node packages/desktop/scripts/test.mjs --group shortcuts`。核对测试明细，缺依赖、跳过或待办均阻断。按[定向错误测试](../../packages/desktop/test/ipc/desktop-shortcuts-regressions.test.ts)核实单键匹配、重音保护和双键清理各自失效时会触发对应断言。
- [ ] 运行 `node scripts/gates/checks/verify-electron-artifacts.mjs`。确认控制面输入摘要、preload 重编译比对与启动均成功。缺失、过期或无法比对时按提示重建。干净检出的本地跳过不提供启动证据。

## 三、工程规范与连续交互

- [ ] 用 `pnpm run quality` 核对自有 Windows 模块、preload 与构建脚本。用[跨包导入反例](../../scripts/gates/checks/verify-package-boundaries.test.mjs)确认桌面根目录和 Electron 子目录都受约束。
- [ ] 按[贡献指南](../../CONTRIBUTING.md#提交前验证)运行静态、类型和包测试。核对新增用例的[执行清单](../../scripts/gates/checks/verify-test-wiring.mjs)与所属 TypeScript 程序。按平台区分通用测试、Windows、Swift 和装配证据。
- [ ] 在默认分片复验[设置换源](../../packages/renderer/test/view-runtime/settings-dropdown.test.mjs)、[关闭浏览器标签](../../packages/dsh-chamber-client-ui-browser/test/forward/resolver.test.ts)和[断线恢复](../../packages/renderer/test/lifecycle/page-channel.test.ts)。旧身份不能渲染，关闭后迟到的转发结果失效且仅释放旧消费者，重连后旧连接的迟到帧不重复投递，取消后不重开。
- [ ] 用[共享键盘输入](../../packages/desktop/test/fixtures/guest-keyboard.json)复核两端触发次数和焦点。按[原生 GUI](./acceptance/gui-acceptance-checklist.md)与[远程浏览器](./acceptance/remote-browser-acceptance.md)补充系统焦点、输入法和真实 SSH 环境的打包实机证据。

## 四、长期维护与回归基线

- [ ] 按[上游升级流程](./upgrade/dsh-upgrade-checklist.md)为聊天和会话补丁建立固定重放样例。按[工程债触发条件](../progress/TODO.md#d-工程债d-类)选择大文件拆分范围，拆分前后用相同输入复验可见结果和重复事件。
- [ ] 用 `pnpm run check:full --profile` 和同平台 CI 结果跟踪关键路径中位数与 P95、首次失败重跑通过率、非预期跳过趋势、关键行为实跑比例和缺陷回归样例比例。调整分片、缓存、并发或定期任务前后使用相同工作负载和执行范围。
