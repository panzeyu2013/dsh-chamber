# macOS sidecar 架构重构计划

建议先在现有 `packages/desktop` 内理清运行时恢复、页面事件投递、连接提交与来源身份这三组职责。随后收窄 IPC 注册层，让调用方只能请求操作，不能直接改另一个模块的队列或就绪状态。单个 Node sidecar、Swift 的标准输入输出桥和 control-plane 的代理、静态托管职责已有明确归属，继续沿用。 [原生壳设计](../design/desktop/25-macos-swift-native-shell.md) · [仓库运行边界](../../AGENTS.md#runtime-boundaries) · [工程待办 D§9](./TODO.md#9-sidecar-功能重构)

## 修改范围与执行顺序

| 顺序 | 生产代码修改 | 结构验收 |
|---|---|---|
| 第一批，可并行 | [1 运行时宿主](#1-运行时宿主)。把工作区解析、操作准入和定时检查从壳装配中归回运行时，把页面推送移到装配处。 | 恢复事务能在没有窗口、推送函数和 IPC 注册器的情况下运行。公共启动和确认后的写操作都读取实际事务状态。 |
| 第一批，可并行 | [2 页面投递](#2-页面投递)。把通知点击、深链的投递队列、握手状态和唤醒补发收进一个桌面核心模块，贯通 Swift 桥的写入结果。 | 队列和就绪位只有一个写入者，窗口生命周期、IPC 和来源退役都通过它操作。 |
| 第二批，接第 2 项 | [3 连接提交](#3-连接提交)。分开连接持久化、来源身份更新、页面投影，由现有提交入口同步编排。 | 来源证明存储和提交入口均可脱离 `shell-core.ts`。一次已提交变更的撤销、写盘尝试和推送仍有明确顺序。 |
| 第三批，接前三项 | [4 IPC 装配](#4-ipc-装配)。把通知与深链通道移出设置注册器，按注册器实际使用的操作传入依赖。 | 每条受影响通道只注册一次。生产调用方依赖所属模块，原壳入口继续服务既有调用方。 |

重启耗尽后手动启动一直被拦、桥拒收后事件被当作已发送，这两个故障分别由第 1、2 项处理。两项都可以先交付最小修复，再在独立改动中移动职责，避免文件迁移掩盖行为变化。以下拟增文件名用于说明落点。

## 1 运行时宿主

**为什么拆。** `runtime-startup-host.ts` 为选取运行时和读取版本而导入 `shell-core.ts`，也通过它触发定时检查。反过来，手动和定时检查共用的写锁与准入逻辑定义在 `installIpcHandlers` 内。恢复事务所在模块还接收 `windowAlive` 和 `rendererPush`，自行订阅控制器并选择页面通道。这让本应独立运行的宿主服务依赖壳的初始化顺序。 [运行时宿主](../../packages/desktop/runtime-startup-host.ts) · [壳装配](../../packages/desktop/shell-core.ts) · [控制器](../../packages/desktop/dsh-runtime-controller.ts)

**生产改动。**

1. 将 `resolveActiveRuntime`、`readDshVersion` 及其工作区选择逻辑移到同包的 `runtime-workspace.ts`，由宿主和本地启动入口直接使用。保留环境覆盖、用户选择、内建回退的优先级，以及选择元数据损坏时的阻断语义。
2. 将 `runtimeActionAllowed` 的桌面专属判断移到 `runtime-action-policy.ts`，继续使用共享的 `allowedActions`。运行时宿主管理启动门并复用现有共享写锁。装配失败和应用退出改为调用宿主操作，公共启动入口读取宿主的准入结果。一次回退只解除自己加上的阻断。定时器与手动检查调用同一宿主操作，IPC 在原生确认返回后重新读状态，手动重启 dsh 保留独立准入规则。 [运行时 IPC](../../packages/desktop/shell-ipc-runtime.ts) · [宿主退出](../../packages/desktop/host-exit.ts) · [现有准入对照](../../packages/desktop/test/runtime/runtime-lockstep.test.ts)
3. 由 `host-assembly.ts` 在启动动作前订阅现有 `DshRuntimeController.onChanged`，把快照送到现有通道并在退出时解除订阅。恢复宿主只负责启动、阻断和回退，退出中止原因由宿主侧提供。这一步移除恢复模块对 `shell-core.ts` 的值导入、对窗口的查询和对 IPC 通道的引用。 [宿主装配](../../packages/desktop/host-assembly.ts) · [运行时恢复契约](../design/runtime/18-dsh-runtime-version.md)

**行为验收。** 通过公共 `startLocal()` 验证三种结果。内建版本耗尽重启、旧写者已退出且没有其他阻断时，手动启动成功且只产生一个实例。用户版本需要回退时，在共享写锁内重读激活记录，先持久化 `rollback-needed`，重复事件续办同一事务，保留合法的 `nextIntent`。激活记录损坏或写者退出无法证明时，继续阻断并显示真实原因。另在确认框打开期间改变状态或占用写锁，旧确认不能触发写入。覆盖环境覆盖、管理能力关闭、应用期间重置、`retry-restore` 及 `incomplete`、`half` 的差异。 [公共启动入口](../../packages/control-plane/src/index.ts) · [现有回退判定器](../../packages/dsh-runtime/src/restart-exhausted-rollback.ts)

## 2 页面投递

**为什么拆。** `shell-core.ts` 持有通知和深链队列，在窗口重载时复位就绪位。`shell-ipc-settings.ts` 通过 `ShellIpcCtx` 直接写这两个就绪位，并取出队列执行 ACK。另一路上，`writeProtocolLine` 能报告一帧被拒收，`sendNotify` 丢掉结果，`node-edges.ts` 只按窗口是否存活返回成功。从这些入口处理同一个事件，会得到不同的投递结论。 [投递状态](../../packages/desktop/shell-core.ts) · [设置 IPC](../../packages/desktop/shell-ipc-settings.ts) · [Node 边沿](../../packages/desktop/node-edges.ts) · [协议写入](../../packages/desktop/sidecar-entry.ts)

**生产改动。**

1. 将两个 `BoundedAckDeliveryQueue` 实例、各自的就绪状态、重入保护和最近一次未发出的唤醒移入同包的 `renderer-delivery.ts`。每个 sidecar 只装配一份。先让原位置的 IPC 处理器改调「页面就绪」和「确认」操作，从上下文移除队列及其可写就绪位。窗口事件和来源退役分别改调页面换代与旧项清理。原生启动 VS Code 的队列仍独立工作，页面未就绪时也能完成已经获准的外部启动。 [现有队列实现](../../packages/desktop/deep-link.ts)
2. 由 Swift 壳所用的 Node 写入端向投递模块返回「已入队、可重试拒收、永久拒收」三种内部结果。既有 `HostEdges.rendererPush` 布尔调用方只取是否入队。窗口不可用时等下次就绪，缓冲满时等恢复可写并合并重试。Node 的 `stdout.write()` 返回 `false` 表示本帧已入队，后续写入需等待缓冲腾空。单帧超限或序列化失败则结算该项并继续处理后续合法帧。 [宿主边沿契约](../../packages/desktop/host-edges.ts)
3. 按消息已有的语义恢复。唤醒合并为最新的一次。通知点击和深链在页面回执到达前保留，重试沿用 `deliveryId` 并递增 `attempt`。运行时和设置快照由页面重新查询，保留先订阅再读取及旧快照过滤。名册中的来源退役交由第 3 项按来源身份处理。 [页面运行时状态](../../packages/dsh-chamber-client-core/src/runtime-management.ts)

**行为验收。** 让存活窗口的第一帧被临时拒收，写入恢复后，同一页面即可收到事件。对已经入队的帧施加背压，确认只写一份。窗口关闭或页面重载后仍可重发有效项，旧页面迟到的 ACK 无法消费新尝试。持续拒收时队列和重试有界，永久无效帧不会卡住队首。 [标准输入输出测试](../../packages/desktop/sidecar-stdio.test.ts) · [深链投递用例](../../packages/desktop/test/desktop-shell/deep-link-open-intent.test.ts)

## 3 连接提交

**为什么拆。** `host-registry-transition.ts` 接收持久化后的名册，同时处理注册撤销、种子任务、来源证明、原生通知退役和页面推送。`notification-source-proof-store.ts` 为取得证明对象反向导入 `shell-core.ts`。而名为 `projectNotificationSourceInstances` 的投影函数实际调用 `replaceRemoteInstances`，会更新证明名册。把页面发送提取成函数仍会留下这几处对共享状态的隐式写入。 [提交入口](../../packages/desktop/host-registry-transition.ts) · [证明存储](../../packages/desktop/notification-source-proof-store.ts) · [名册投影](../../packages/desktop/registry-projection.ts)

**生产改动。**

1. 将证明和代际实例归到同包的 `notification-sources.ts`，复用 `NotificationSourceProofs` 与 `NotificationSourceIncarnations`。启动接入持久化、来源身份同步、身份查询和返回退役来源都走同一实例。证明文件模块只提供读写，`registry-projection.ts` 使用已解析的来源和凭据存在性生成页面行。原有读路径需要补齐指纹时显式调用来源模块。启动时先接入证明存储再首次同步，名册降级或不完整时保留缺失行的证明。 [来源模型](../../packages/desktop/notifications.ts) · [通知身份契约](../design/client/19-notifications.md)
2. `connection-save.ts` 继续持有连接元数据、凭据写入和失败补偿。保存、删除的 IPC 根据实际落盘结果进入 `publishRegistryTransition`。操作返回失败但 `metadataCommitted` 为真时，同样发布实际名册。前后名册相同时可补齐行的来源证明并返回投影，无须触发一次退役。 [持久化事务](../../packages/desktop/connection-save.ts) · [保存与删除入口](../../packages/desktop/shell-ipc-connections.ts)
3. 保留一个同步的提交后入口。由现有 `computeRosterChangeSet` 计算差异，按差异撤销连接注册和旧种子任务，更新来源代际并清理对应待发项，尝试写盘证明，请求原生通知退役，再为符合条件的就绪来源安排种子任务。最后在同一调用栈内发布 `removedIds`、`retiredIds`。将窗口复查、通道选择和发送失败处理交给装配处注入的同步发布函数。传输状态订阅也只交出已提交的状态，继续由 `ActiveRegistrationRegistry.commit` 裁决注册、健康更新和撤销。 [差异计算](../../packages/desktop/roster-change.ts) · [传输订阅](../../packages/desktop/host-transport-subscriptions.ts) · [活动注册](../../packages/desktop/active-registration.ts)

**行为验收。** 从真实保存和删除入口观察先后顺序，漏掉证明写入或提前推送均能检出。覆盖完全回滚、补偿不完整且元数据已提交、证明写失败后在下次健康提交重试、推送前窗口消失。已提交的连接可从新查询读回，凭据明文始终留在宿主。同一 ID 删除后重建时，再注入一次桥拒收与旧通知点击，验证旧代被清理、新代仍能接收自己的事件。页面可能连续两次都读到重建后的名册，补送退役信息须校验来源身份，不能把迟到的退役作用到新代。 [名册消费者](../../packages/renderer/src/App.tsx) · [现有顺序断言](../../packages/desktop/test/desktop-shell/notifications.test.ts)

## 4 IPC 装配

**为什么拆。** `registerSettingsHandlers` 同时注册 `SETTINGS_GET/SET`、`NOTIFY`、通知握手与回执、深链握手与回执。`ShellIpcCtx` 向注册器交出两条队列、可写就绪位和来源代际对象。通道虽然分了文件，注册器仍可绕过投递模块自行修改状态。 [注册器](../../packages/desktop/shell-ipc-settings.ts) · [共享上下文](../../packages/desktop/shell-ipc-ctx.ts)

**生产改动。** 把 `NOTIFY` 及通知、深链的 ready/ACK 处理迁到同包的 `shell-ipc-delivery.ts`，沿用现有参数校验、通知限速和回执持久化。注册器通过第 2 项的操作完成握手和确认，通过第 3 项查询来源。只传入显示通知所需的设置值与宿主能力。设置注册器继续处理设置读写和其触发的原生表现。装配时先准备宿主和来源状态，再让 `installIpcHandlers` 接入同一组实例，各注册一次。`shell-core.ts` 保留冻结入口使用的导出，Swift 侧和共享实现改从职责所属模块取值。 [壳装配](../../packages/desktop/shell-core.ts) · [Swift 入口](../../packages/desktop/sidecar-entry.ts) · [冻结范围](./electron-frozen.md)

**兼容与验收。** 从真实启动入口验证冷启动先到的深链、窗口重载时的转发撤销和退出清理。移动带通道字面量的注册点或推送点时，在同一改动中同步 `MAIN_SIDE_FILES` 与相应源码锚点，核对生成清单、IPC 镜像、文件预算和零 Electron 导入。兼容导出转发到同一份实现，避免产生第二个队列、检查定时器或订阅。 [生产点登记](../../packages/desktop/scripts/main-side-files.mjs) · [桥清单](../../packages/desktop/bridge-manifest.json) · [IPC 镜像](../../packages/desktop/test/ipc/ipc-surface-mirror.test.ts) · [文件预算](../../scripts/gates/registry/file-budgets.json)

## 交付验收

每项交付都要指出生产调用方移除了哪些依赖，并通过公开入口验证相应行为。优先沿用现有用例，为两条故障和已有断言观察不到的顺序补回归证据。涉及共享边界的实现同步更新所属设计中的模块归属和取舍。桥清单用 `node packages/desktop/scripts/emit-bridge-manifest.mjs --check` 核对，自动化执行 `pnpm run test:runtime`、`pnpm run test:desktop`、`pnpm run test:control-plane`、`pnpm run typecheck` 和 `pnpm run check:static`。页面侧回归用 `pnpm run test:client-core`、`pnpm run test:renderer-shell`，涉及原生共享契约时加跑 `pnpm run test:swift` 和 `pnpm run test:macos-lock`。 [命令入口](../../package.json)

最后在独立数据目录中启动同一份实现组装的 Swift 应用，走查本地手动启动、休眠唤醒、通知点击、深链、窗口重开与重载。相邻功能覆盖 SSH 手动断开后唤醒、Gateway 旧代续期、标签关闭与转发释放、HTTP/WS/SSE 代理及页面通道重订阅、过期更新确认、种子任务撤销和退出时先回收写者再释放租约。记录可复现的触发条件、用户可见结果及仍缺少真机证据的场景。 [构建与打包](../DEVELOPMENT.md#4-构建与打包) · [原生 GUI 验收](../checklists/acceptance/gui-acceptance-checklist.md) · [远程浏览器验收](../checklists/acceptance/remote-browser-acceptance.md)

## 包体积评估

四项工作的收益以依赖方向、状态所有权和故障行为衡量。若另有减容目标，先固定源码、工具链和构建选项，用 esbuild 的 metafile 和产物实测分别归因 `sidecar.js`、`dist/control-plane/index.js`、seed、随包运行时的字节数，再选裁剪对象。交付时记录同口径的分项与整包差值，并验证打包闭包。 [sidecar 构建](../../packages/desktop/scripts/build-sidecar.mjs) · [打包闭包验收](../checklists/release/packaging-closure-checklist.md)
