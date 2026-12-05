# Changelog（变更日志）

本文件记录 dsh-chamber 的全部重要变更。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
本项目遵循[语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。

发布产物与各版本的发布说明同时发布在 GitHub Releases 页面
（`https://github.com/panzeyu2013/dsh-chamber/releases`）。

> English: [docs/CHANGELOG.en-US.md](./docs/CHANGELOG.en-US.md)

## [0.4.6-beta.12] - 2026-12-05

### 修复

- **插件设置始终写入所属来源。** 公开的每实例路径恢复为 `/api/i/<id>`，第三方与内置插件都按当前来源读写设置；Swift 托管来源的连接、流与插件请求改用来源绑定的内部路径，更换同一来源的宿主后，替换前捕获的写请求返回 409 `instance_replaced`，不再落到新宿主。
- **无法适配宿主路由的可选插件行按省略处理。** 需要宿主路由的旧式插件在共享页面里无法建立实例路径时，实例照常启动，只省略该客户端行并在所属来源留下 `bundle-load-failed` 诊断，不再按页面根装载。

## [0.4.6-beta.11] - 2026-12-04

### 变更

- **侧栏只更新受影响的行。** 列表结构与会话状态分开订阅，会话完成、切换选中或来源替换时只刷新相关的行；Dock 角标与完成通知按来源分别结算。
- **新建会话不再插入空白占位行。** 新建行、错误提示与自动窗口调整沿用上游的行位移动效，跨来源新建工作区的按钮和行仍有可见确认。

### 修复

- **长回复的 Markdown 解析不再占用输入线程。** 助手文本块达到 8,192 个字符时由页面的同源 Worker 准备渲染树，输入、滚动和切换来源不被解析阻塞；Worker 不可用或解析超时后按需重建并回落原文，单块失败仍可阅读和复制。
- **打开会话时正文按保存的位置落位。** 首次显示读取实际布局后落到底部或已保存的阅读位置，后台回填历史不再把正在阅读的正文拉走；跨来源切换保留正文与侧栏的滚动锚点。
- **输入框控制行按实际宽度折叠。** 模型与努力等级的标签在空间不足时收进紧凑按钮，按该座席的宽度上限裁剪，换行和第三方控制组沿用原有布局。
- **打开设置更快。** 通用设置卡改用标记画分组分隔线，不再依赖后继兄弟选择器，WebKit 打开设置时不再对整卡重算样式。
- **打包应用里的 HTML 文档预览正常载入。** 预览页的 `frame-src` 按主页面请求的来源派生，从 `localhost` 打开的窗口不再在超时后退回静态预览。

## [0.4.6-beta.10] - 2026-12-04

### 变更

- **恢复连接时先保证当前来源。** 页面按来源向 sidecar 对账，只让真正失效的传输重建；同一时间只启动有限条连接，当前选中的来源先恢复，其次是在屏幕上呈现的来源。

### 修复

- **侧栏点选立即得到反馈。** 选中行先完成绘制再打开会话；连续切换只处理最新一次导航，等待连接期间保留正在查看的视图。
- **回到窗口时保留健康连接。** 窗口重新可见只提前执行已经排队等待的重试，完整重连留给系统唤醒和网络恢复。
- **来源拒绝认证时可以重试。** 当前来源拒绝会话连接的认证时，页面顶部显示来源名和「重试认证」，重试只重开该来源的会话连接。
- **恢复 HTML 文档预览。** 从来源打开的 HTML 文档经固定回环预览文档与独立 CSP 展示，相对资源正常加载；加载失败或握手过期后自动恢复。
- **产物导出提示不再被裁切。** 导出改为紧凑描边按钮，提示移到卡片裁剪区之外，来源离开可见区域时收起。

## [0.4.6-beta.9] - 2026-12-03

### 新增

- **导出会话产物。** 在 macOS 上可以另存会话里的原始文件，也可以从产物卡把文件拖到 Finder 或其他应用。
- **用 VS Code 打开 SSH 来源的文件。** 从文件菜单或文档预览发起，在本机 VS Code 或 VS Code Insiders 中通过 Remote-SSH 打开。
- **在菜单栏查看会话待办。** 打开菜单栏图标会列出各来源最近的待办并标注来源，等待交互排在完成未读之前；点击即恢复主窗并打开该会话。窗口可见时正在查看的会话不计入列表。
- **快速查看 Office 文档。** 文件菜单、文档工具栏和文件右键菜单提供「快速查看」，可预览本机、SSH 与网关来源的 `.docx`、`.xlsx` 与 `.pptx`。读取走该会话所属实例的授权，同一窗口只保留一个预览。
- **在侧栏审阅 GitHub PR。** 在实例的插件管理里开启官方 Forge 组合并重启后，来源头显示评审入口与计数，会话行尾显示关联 PR 与工作树状态；列表、差异、评论与评审提交仍由该实例的 `gh` 执行。
- **面板入口「更多」与固定。** 来源注册了面板入口时，侧栏头部与图标栏提供「更多」：可以进入该来源的插件管理、准备创建草稿，也可以取消固定把入口收进「更多」，再从其中重新固定。
- **语音输入使用麦克风。** 需要录音的页面可以请求麦克风权限；来源离开屏幕时结束正在进行的录音，不再持续占用输入。
- **在右侧浏览器里选择本机文件。** 网页的上传控件在确认用户手势后打开文件面板，把所选文件复制成该页签文档的私有副本再交给页面；复制失败时提示检查文件可读性与磁盘空间，并按取消结算这次选择。

### 变更

- **启动更快。** 首屏不再加载语法高亮依赖，页面在桥接能力可用时立即订阅更新，托管宿主一报告地址就唤醒探测，目录列表改为打开选择器时读取。
- **侧栏行与上游一致。** 去掉工作区会话数徽标与会话行常驻时间，改用上游的行菜单、重命名对话框与悬停状态；菜单按所属来源刷新，重命名绑定该来源的当前实例。
- **工作区新会话更快可用。** 点击工作区的「+」后，输入框一就绪就显示，跨服务器或跨工作区新建时也可以更早输入草稿。
- **远程长会话优先显示近期消息。** SSH 和 HTTP 会话未保存阅读位置时，重新打开会先加载近期内容，历史消息在后台补齐。
- **侧栏搜索和拖动更易操作。** 搜索结果会展开折叠路径并定位到会话行。拖动到列表边缘时可自动滚动。
- **减少展开和收起右侧面板时的正文重排。** 正文列宽一次调整到位，面板继续滑动展开或收起。
- **弱网下为交互保留请求容量。** 按来源限制后台请求并发，SSH 隧道恢复后，等待中的页面请求可以立即重试。
- **更新捆绑的 dsh 至 `0.2.3-alpha.3`。** 打包运行时保留内置技能文档，默认本地会话支持在链接工作树中执行 `git add` 和 `git commit`。

### 修复

- **减少跨服务器切换时的闪烁。** 等待目标会话时保留当前正文和侧栏。等待较长时会显示提示，仍可选择其他会话。
- **保留正文和侧栏的滚动位置。** 重开长会话后，保存的阅读位置会在对应历史消息加载时恢复。开始滚动后，后台补齐历史不会把正文拉回底部。连续切换时侧栏复用未变的会话行，并保留各来源的滚动位置。
- **改善 macOS 附件选择和拖放。** 读取慢盘或网络卷中的文件信息时，窗口仍可操作。跨来源切换和连续添加文件时，附件路径按各次操作独立处理。
- **修复右侧浏览器的尺寸和键盘焦点。** 窗口缩小后再放大时恢复浏览器的显示范围。关闭持有焦点的浏览器页签时，键盘焦点回到主界面。
- **减少隐藏窗口的待机唤醒和意外重载。** 隐藏后暂停编辑光标刷新，复显时保留焦点与选区。离开前台时取消因界面无响应而排队的重载。
- **修复后台完成时的未读提示。** 会话在后台完成时可更新侧栏未读标记和 Dock 角标。同一任务等待子代理和最终完成时，减少重复的完成通知。
- **修复多服务器下的图标和预览图片。** 插件图标与文档预览图片从对应服务器加载。
- **保护工作树内的草稿与嵌套目录。** 工作树行的「+」可找回尚未发送的会话草稿。删除前检查活跃的嵌套工作树和已注册工作区。
- **保存会话产物时不再受窗口切换影响。** 读取文件期间窗口失去焦点时，保存面板仍附着在发起操作的那个窗口上。
- **重连后的历史加载有界。** 重新打开 SSH 或 HTTP 会话时沿用紧凑的历史预算；会把历史丢掉的场合先用完整预算补齐再发布，翻页和补缺口保持同一预算。
- **插件管理恢复引用与更新进度。** 每个来源的设置页重新提供上层引用，更新步骤转交该来源自己的控制器，宿主变化时刷新组合详情。
- **推理摘要显示最新一条。** 每个完成的摘要随所属来源的渲染发布，最后一段追加不再停留在较早的结果。
- **额外插件按上游方式隔离。** 加载附加包之前完成隔离登记，按包归属的分块留在自己的载体来源。
- **弱网下的会话恢复更完整。** 跟随实时日志时补回缺失历史，载体中断后从下一世代续上，并用固定的打开期限判定停顿；后台探测不再推进助手状态。
- **同一端口的多个来源可同时打开浏览器。** 每个转发来源各自占用回环监听，只在该 SSH 子进程真正服务私有套接字后宣告就绪；子进程被强制结束时关闭监听并回收进程组。
- **连接结束后不再占用上游请求。** 注册被撤回或下游提前关闭时取消读取与上游请求，迟到的清理只作用于自己的注册。
- **网关登录与续订不再互相覆盖。** 刷新后的 cookie 只在已提交的注册接受后才发布，同目标续订保留在途流，被取代的探测结果丢弃，已取消的登录不再改共享凭据。
- **单个来源的插件同步可恢复。** 每个来源的插件图、失败与重试在嵌入的插件管理里可见；打开超时会先报告再重试，宿主插件变化与手动重试走同一条图管线。
- **输入与状态刷新时保持滚动跟随。** WebKit 在输入回显或回合状态替换期间钳住偏移时仍继续自动跟随，普通追加按读者是否滚动取样，焦点移入较早内容时保留阅读位置。
- **关闭页面与快捷键录制。** 默认 ⌘W 交给当前页面的命令注册表，先关弹窗或右栏页签，没有可关页面时才关窗口；右栏网页的按键按页签定位占位元素，录制期间按键直接交给页面，sidecar 重启后在桥恢复时结算在途录制。
## [0.4.6-beta.8] - 2026-12-02

### 新增

- **导出会话产物。** 在 macOS 上可以另存会话里的原始文件，也可以从产物卡把文件拖到 Finder 或其他应用。
- **用 VS Code 打开 SSH 来源的文件。** 从文件菜单或文档预览发起，在本机 VS Code 或 VS Code Insiders 中通过 Remote-SSH 打开。

### 变更

- **工作区新会话更快可用。** 点击工作区的「+」后，输入框一就绪就显示，跨服务器或跨工作区新建时也可以更早输入草稿。
- **远程长会话优先显示近期消息。** SSH 和 HTTP 会话未保存阅读位置时，重新打开会先加载近期内容，历史消息在后台补齐。
- **侧栏搜索和拖动更易操作。** 搜索结果会展开折叠路径并定位到会话行。拖动到列表边缘时可自动滚动。
- **减少展开和收起右侧面板时的正文重排。** 正文列宽一次调整到位，面板继续滑动展开或收起。
- **弱网下为交互保留请求容量。** 按来源限制后台请求并发，SSH 隧道恢复后，等待中的页面请求可以立即重试。
- **更新捆绑的 dsh 至 `0.2.3-alpha.3`。** 打包运行时保留内置技能文档，默认本地会话支持在链接工作树中执行 `git add` 和 `git commit`。

### 修复

- **减少跨服务器切换时的闪烁。** 等待目标会话时保留当前正文和侧栏。等待较长时会显示提示，仍可选择其他会话。
- **保留正文和侧栏的滚动位置。** 重开长会话后，保存的阅读位置会在对应历史消息加载时恢复。开始滚动后，后台补齐历史不会把正文拉回底部。连续切换时侧栏复用未变的会话行，并保留各来源的滚动位置。
- **改善 macOS 附件选择和拖放。** 读取慢盘或网络卷中的文件信息时，窗口仍可操作。跨来源切换和连续添加文件时，附件路径按各次操作独立处理。
- **修复右侧浏览器的尺寸和键盘焦点。** 窗口缩小后再放大时恢复浏览器的显示范围。关闭持有焦点的浏览器页签时，键盘焦点回到主界面。
- **减少隐藏窗口的待机唤醒和意外重载。** 隐藏后暂停编辑光标刷新，复显时保留焦点与选区。离开前台时取消因界面无响应而排队的重载。
- **修复后台完成时的未读提示。** 会话在后台完成时可更新侧栏未读标记和 Dock 角标。同一任务等待子代理和最终完成时，减少重复的完成通知。
- **修复多服务器下的图标和预览图片。** 插件图标与文档预览图片从对应服务器加载。
- **保护工作树内的草稿与嵌套目录。** 工作树行的「+」可找回尚未发送的会话草稿。删除前检查活跃的嵌套工作树和已注册工作区。

## [0.4.6-beta.7] - 2026-12-02

### 新增
- **导出会话产物。** 在 macOS 上可以另存会话里的原始文件，也可以从产物卡把文件拖到 Finder 或其他应用。
- **用 VS Code 打开 SSH 来源的文件。** 从文件菜单或文档预览发起，在本机 VS Code 或 VS Code Insiders 中通过 Remote-SSH 打开。

### 变更
- **工作区新会话更快可用。** 点击工作区的「+」后，目标会话的输入框一就绪就显示，跨服务器或跨工作区新建时也可以更早输入草稿。
- **跨服务器切换更顺畅。** 目标会话就绪前保留当前正文。长会话优先显示近期消息，输入框可在历史补齐前接收草稿。
- **侧栏搜索和拖动更易操作。** 搜索结果会展开折叠路径并定位到会话行。拖动到列表边缘时可自动滚动。
- **展开或收起右侧面板时减少正文重排。** 正文列宽一次调整到位，面板继续滑动展开或收起。
- **弱网下为交互保留请求容量。** 按来源限制后台请求并发，SSH 隧道恢复后，等待中的页面请求可以立即重试。
- **更新捆绑的 dsh 至 `0.2.3-alpha.3`。** 打包运行时保留内置技能文档。默认本地会话可在链接工作树中执行 `git add` 和 `git commit`。

### 修复
- **减少切换后闪烁和滚动回底。** 正文分批补齐历史，用户开始滚动后保留阅读位置。侧栏复用未变的会话行，并保留各来源的滚动位置。
- **减少 macOS 窗口隐藏时的待机唤醒。** 隐藏后暂停编辑光标刷新，恢复窗口后保留输入焦点与选区。
- **修复后台完成时的未读提示。** 应用在后台时，会话完成可更新侧栏未读标记和 Dock 角标。同一任务等待子代理和最终完成时，减少重复的完成通知。
- **修复多服务器下的图标和预览图片。** 插件图标与文档预览图片从对应服务器加载。
- **保护工作树内的草稿与嵌套目录。** 工作树行的「+」可找回尚未发送的会话草稿。删除前检查活跃的嵌套工作树和已注册工作区。

## [0.4.6-beta.6] - 2026-12-01

### 变更
- **跨服务器切换更顺畅。** 切换期间保留当前正文，目标会话就绪后再显示。长会话优先加载近期消息，输入框可在历史补齐前接收草稿。
- **侧栏搜索和拖动更易操作。** 搜索结果会展开折叠路径并定位到会话行。拖动到列表边缘时可自动滚动。
- **弱网下为交互保留请求容量。** 后台请求按来源限制并发。SSH 隧道恢复后，等待中的页面请求可立即重试。
- **默认本地会话支持链接工作树中的 Git 操作。** 在链接工作树内可执行 `git add` 和 `git commit`。

### 修复
- **减少切换后闪烁和滚动回底。** 正文分批补齐历史，用户开始滚动后优先保持阅读位置。侧栏高频切换时复用未变的会话行，并保留各来源的滚动锚点。
- **降低 macOS 隐藏时的待机唤醒。** 隐藏后暂停编辑光标刷新，普通运行时和更新状态在复显时补发。恢复窗口后保留输入焦点与选区。
- **保护工作树内的草稿与嵌套目录。** 工作树行的「+」可找回尚未发送的会话草稿。删除前检查活跃的嵌套工作树和已注册工作区。

## [0.4.6-beta.5] - 2026-11-30

### 变更
- **屏上视图成为页面级状态权威** — 页面级桥的活动来源、页面语言与侧栏快照改为发布**屏上（painted）**来源而非已提交的选中来源：切换等待期间保留离开视图的调色板、语言与首屏门，取消或失败不再先落目标值再回退；暖壳揭示只在目标会话正文行渲染后放行（design 05 §4、06 §2）。
- **侧栏热路径减负** — 来源投影缓存拆出跨运行时/chrome 更新复用的工作区投影（活动来源的空白会话、ghost 宽限、宿主成员顺序、归档筛选与 Git 分组仍按各自输入失效）；FLIP 端口驱动 hover 门控，只更新选中态或会话事实的提交不再遍历行键；入站侧栏滚动只停靠一次、精调一次并让位真实用户输入；blank-ghost 台账移入独立模块（design 05/06）。
- **跨来源滚动锚点由用户接管** — 切来源时从屏上侧栏捕获顶部可见行与偏移，命中测试视口上沿、落在空隙时按 DOM 顺序定位、ghost 占位跳过；入站侧栏挂载时复制原始滚动值，并在首轮可见布局补一次隐藏期被钳制的位置；滚轮、滚动条、键盘、指针、触控或下一次跨来源选择立即取消在途精确对齐（design 06 §2.2）。

### 修复
- **额外行包资产按认领来源重根** — 上游把 `import ... from './assets/x.svg'` 编译成文档相对的 `plugins/<pkg>/assets/...`，而 N-ctx 页面的 document 是控制面 origin，资产请求会打到根并 404（连接器页签的品牌图标是首个可见案例）。渲染壳在页面模块系统的 `resolveAsset` 缝上按 `clientPluginRowClaim(pkg)` 的 bundle url 注入 `/api/i/<id>` 前缀，无认领、非资产引用或认领 url 无 combo 段时回落恒等；同 id first-load-wins 让前缀来源与渲染工厂恒为同一实例。同批把该缝补进 boot seam 类型与仓库级 ambient 镜像（design 09 §4）。

### 文档
- design 05/06/09 同批更新屏上权威、正文就绪揭示、锚点接管与被否方案，file budgets 棘轮下调。

## [0.4.6-beta.4] - 2026-11-30

### 变更
- **会话打开与切换按需唤醒** — 打开意图改为所有权令牌，Swift 暖壳点击在目标壳已启动且正呈现该会话时，以同一视图快照发布选中与揭示（先给行一帧绘制机会）；冷壳与其他来源继续走打开意图与揭示门，被取代的请求静默结算。后台会话打开按页面节拍错峰（80ms、≤480ms），屏上/选中/本地来源立即派发；serving 门改为 ready 相位事件唤醒，并保留终态宽限与截止（design 05/09/14）。
- **HTTP 预算让交互优先、后台有界** — 新增交互优先与后台两槽子帽，排队的后台请求等待满 1s 后恢复 FIFO；facts 探针、mux 基线、gateway 周期查询与图复检转入后台车道；mux 同连接世代至多一条基线，行摘要按发布对象缓存（design 26）。
- **通知投递批写、索引与限流** — journal 落盘同任务合并、完成项按会话索引、首次派发前与页面隐藏时同步冲刷；原生派发同时在飞 ≤2，并发投递共用一次授权状态查询，通知风暴下不再串行压主线程（design 19）。
- **恢复、压力与布局短留** — 前台恢复先给一次绘制机会，再依次推进 watchdog、facts、连接/注册表、探针与预热；压力回收记录来源所有权，两次正常内存采样后把候选交回预热队列；Swift 下最近隐藏的空闲壳布局短留 3 秒，隐藏/遮挡/开始运行/内存压力即结束（design 05/14）。
- **浏览器 guest 几何单飞与 Swift 去抖** — 每个 lease 至多一条 frame invoke 在飞，回执后提交最新完整几何，释放即停止补发；Swift 跳过无变化的 frame/hidden 写入并合并窗口 resize 裁剪（design 28）。
- **Swift sidecar 的审计与设置写入搬离事件循环** — 新增异步原子写与目录 fsync 变体、Swift 专用有序审计队列（256 上限、退出 flush）与串行的设置写尾；Electron 冻结路径保持原有同步行为，非 Swift 形态不受影响（design 17/25 相关面）。
- **侧栏搜索正文入口** — 宿主缺少 `sessionQuery` 或返回 `openAt: never` 时胶囊提示当前来源仅支持名称匹配，并在 30 秒内复用该观察；收起重开、断连与来源换代清除观察，换代撤销迟到查询。

### 修复
- **被取代的打开请求不再响亮报错** — 冷启动期快速点 X 再点 Y、或首次分发被更新的请求覆盖时，旧请求按被取代静默结算，行内错误只归最新请求；同一会话连点共享在途分发，A→B→A 只分发最新一次（design 05）。
- **通知完成索引在重载/淘汰后保持一致** — 完成索引随入队、关联、结清、剪枝与上限淘汰同步维护；派发失败丢回执时释放槽位并重排泵，不把后续通知卡死在队列里（design 19）。
- **长会话 vendor 编辑组有行为锁与准入记录** — 为 trajectory 订阅寿命、首屏跟随 240 上限、scroll-bottom 度量复用、searchable 折叠写守卫与长流延迟解析补 5 条执行体测试（含未打补丁负控与合成变异）；2026-11-30 维护者裁决把这六组记为准入、不设实机测试前置，既有裁决欠账同批清理（design 09 §3.6）。

### 文档
- design 05/06/09/14/19/25/26/28、发布/验收清单、探针 README、file budgets 与 TODO 同批同步；补上 Swift 暖壳切换、布局短留、恢复错峰、就绪唤醒与后台调度的被否方案节。
## [0.4.6-beta.3] - 2026-11-29

### 变更
- **捆绑 dsh 基线升至 0.2.3-alpha.3（841f76d3）** —— 上游这一代把 React 升到 19（`apps/web` 的 react/react-dom ^19.3.1）、默认组合多出 `apply_patch` 工具（`minimal` / `sdk-minimal` 例外）、Office 原生工具改名 `office_*` → `document_*`、语音输入默认改为 DeepSeek 云识别、macOS 全屏侧栏改用不透明填充；用户可见的新功能（云端语音识别、朗读、Office 原生预览、IM 群聊、连接器、侧栏对话）全部以 opt-in bundle 交付，Web 默认组合只多出运行时管线行（shared-texture、script-realm ×2、ui-responsive、ui-slots、ui-primitives、ui-dockkit）。chamber 同批适配：客户端 specifier 迁到 `/client`、platform 11 与 seed 8 拆分、`ui-slots` / `ui-responsive` 进 covered factory（`uiResponsive` 挂载）、isolation wire 透传 `?flags`、37 个官方 opt-in bundle 的登记台账与 `verify:opt-in-bundles` 门、C15/C16 触点数据、浏览器逐字节锁重钉、Linux LibreOffice 的 glibc 引擎映射、pin 对齐的引擎名→版本比对（现行值单源 = `harness.commit` 与 `packages/desktop/vendor/dsh/pnpm-lock.yaml`；design 02/08/09/18/25）。
- **隐藏壳不再为屏上壳的发布重渲染（painted-shell gate）** —— 新增页面级 painted 事实：侧栏投影、git 状态、viewPrefs、搜索、面板轴、待办偏好与阅读座位统一走同一个读穿快照，隐藏壳保留最后一次屏上值、reveal 在同一渲染里读实时值；450ms 的 ghost 到期只重渲染行表；后台期纯 CSS 动画由 HTML phase 属性暂停；mux 的 30s 对账并入统一相位门（隐藏期 5 分钟兜底）。同源热开在目标壳已 settle 时跳过 open-intent 往返（design 06 §2.5、design 09 §3.6）。
- **长会话冷开先出尾片、历史倒序分片补入** —— 打开长会话不再把整段连续窗口一次折叠在主线程（本机 12 个最大会话约 345k 字符，整窗 parse p50 92ms / p90 301ms）：先折叠最后两步，再按 40k 字符的步边界倒序 prepend（实测尾片 ~13ms、每片 ~15ms）；窗口语义（baseSeq、hasMore、projection、提交回执）仍对整窗算一次，窗口替换、teardown、follow 丢弃或更早页到达都会取消在途分片；kill switch `globalThis.__dshChamberStagedWindow = false`（design 09 §3.6）。
- **4 条渲染候选随本批出货** —— 快捷键 modal 缓存收窄、transcript 座位 memo、settled parse LRU、流式 reasoning 摘要门控各带离线证据与执行锁（design 09 §3.6）。
- **gateway 的 seed 供料与 apply 拆开** —— 桌面同步腿不再「上传即 `POST /chamber/runtime/restart`」（一次桌面更新曾可 SIGKILL 所有 gateway 的托管 dsh）：同步只填 seed 缓存，`GET /chamber/plugins` 返回 hostState 与每包快照（缓存版本 + restartPending 磁盘事实），apply 保持显式（连接卡或设置桥确认），spawn seeder 跳过不完整的桌面残留（design 17 §10.2、design 21 §2.4/§6.2/§6.5/§6.6）。
- **侧栏 checkout 行的健康胶囊退役** —— chamber 独有的 dirty/locked/unknown 行内胶囊移除：上游 worktree 面没有该胶囊，它只是把 Git 探测失败当成行状态呈现；脏/锁定事实改由移除动作的 tooltip 与确认文案、禁用删除按钮的 title 承担（design 06 §4.3、design 08 §3.2）。

### 修复
- **「运行中优先于完成提醒」成为唯一呈现规则** —— 行状态优先级改为 pending > subagents > running > completed（原 completed > running）；官方未读位是宿主读记录比较（completedTurn > readTurn），重跑既不清掉也不推进它，而是以 running 遮罩（completedVisible=false、suppressedBy='running'），原始位继续喂行菜单与 a11y；N-ctx 完成臂在重跑时不再解除、运行结束才回位；待办条把运行行排除在 completed 组外；Dock 徽标不再自建优先级梯子，直接用行面 `presented` 与聚合 projection 的 running 集（design 06 §4.1/§4.3/§5、design 19 §3.7、INV7）。

### 文档
- design 02/05/06/08/09/13/17/18/19/21/25、checklists（含新增的渲染性能验收清单）、TODO 与 i18n 记录同批更新。

## [0.4.6-beta.2] - 2026-11-27

### 变更
- **捆绑 dsh 基线升至 0.2.3-alpha.2（4b399c39）** —— 上游 rc.3 → alpha.2 的差异集中在包版本 bump 与少量注释级源文件（`src/` 下仅 4 个真实源文件变化：3 个仅注释 TS 与 1 个 python 包初始化文件），alpha.2 的运行期闭包修复了 alpha.1 的 `EntryValidationError` 导出断链。chamber 同批适配：covered/extra 行的宿主同步客户端配置、`ui-session-status` 首屏行与自挂 HMR remote、HMR live sync 改为每实例 `pluginEvents` Remote 流、`ui-theme` 补丁退役、Office 资产收敛与 pypdf 载荷、remote-connection/forge-gitlab 行禁用、官方 worktree entered 记录、sidebar/layout/seed fork 重放（design 02/09/19；现行值单源 = `harness.commit` 与 `packages/desktop/vendor/dsh/pnpm-lock.yaml`）。
- **Node 引擎范围端到端收紧为 `^24.22.3 || >=26.13.1`** —— gateway `engines`、安装脚本的版本下限（按 major.minor.patch 解析而非固定 24.9）、`verify-pin-alignment` 的交叉校验（根 engines、gateway、安装脚本常量、upstream vendor engines 与 `.nvmrc`/payload/工作流 `node-version` 镜像）同批对齐，旧的 Node 22/24.9 口子移除（design 18；README、DEVELOPMENT 与远端实例文档同步）。
- **连接生命周期、意图归属与来源名册整代加固** —— 本地 start/stop/restart/exhaustion/cancel 走单一进程组退出证明与 generation 健康探针，writer 未证明时 fail-closed（`stop()` 返回 409，不发布 restart-exhausted）；手动断连由 sidecar 按 app session 持有（row-local 元数据原子写、补偿安全、degraded roster 拒绝），只有显式 IPC 才改意图；ready/re-verify/refresh/revoke 走同一 commit 入口（accept-then-publish、健康探针不重注册、认证失败 fail-closed、incarnation 与 transport-generation tombstone）；移除独立的 gateway-sync 镜像；roster 的 commit 变更集统一驱动 transport/exec/forward/seed revoke 与来源退役，逻辑来源身份 = kind+host+remotePort（entry-level identityScheme 迁移保留既有证明）；手动断连改为 session 级、机制切换保留历史并重挂壳、远端 dsh HTTP 401 映射到 instance-auth 提示（design 05/18/21/26）。
- **通知、关注与完成投递按应用激活与后台完成重构** —— 通知焦点由 app 激活派生、页面不可见时后台会话完成仍投递、durable 通知在部分 roster 上不再丢失；renderer 侧按 v3 attention 模型补齐 notification/attention 门禁（design 06、design 19）。
- **文档与门禁面收敛** —— 文档集瘦身并补齐包 README 契约、移除代码与测试注释里的状态记录、CI 在 typecheck 模式运行 seed 与 gateway 的类型检查、浏览器上游文件按 vendor 树校验（文档规则与 gate-surfaces 单源）。

- **右栏开合不再逐帧重排会话** —— docked 右栏的展开/收起把中心列轨道在**一帧内落位**（面板自身保留 300ms transform 滑动；全屏进入/退出语义不变），避免 300ms 缓动期间整棵会话树逐帧重排。运行页 A/B（向打包版页面注入「track 瞬时」代理的口径）：开 p95 62–105ms → 11–17ms、关 111–119ms → 10–15ms，≥50ms 帧与阻塞时间同步下降；残余的一次落位重排与左栏轨道不在本项范围（design 06 §13、TODO §3.9）。
- **右栏浏览器 guest 的滚动与遮挡检测开销收敛** —— 无关 scroller（聊天等）的滚动不再触发占位几何测量；遮挡命中判定按 ≤10Hz 节流并以 trailing 检查补齐（占位几何仍每帧测量），overlay 候选列表按 100ms 重判周期刷新且首帧强制刷新。guest 的位置/遮挡/隐藏行为不变（design 28 §4.1）。
- **通知账本的内存与写盘有界** —— durable 三表（`notifiedRuns`/`pending`/`outcomes`）在进程内与落盘同为每来源最近 500 会话（outcomes 为 500 goal）的窗口，长活来源不再随会话 churn 无界增长；页内水位不再被当作落盘变更证据、剪枝只在 durable 三表被删时排盘，减少无谓的全量序列化与写盘（design 19 §3.2.4、§3.2.7⑩）。
- **一次任务至多一条完成横幅（目标恰好一条）** —— 父会话回合结束但子代理仍在运行时完成候选延迟，子代理全部结束后**静默结清**（横幅归唤醒回合）；延迟期间若吸收到更晚的宿主 `turn/end` 身份则以该身份兑现一次。修复「派出那一轮 + 唤醒回合」各弹一条的重复（design 19 §3.2.3 G4/#13、§3.5）。
- **gateway 来源也带子代理运行证据** —— session-state 镜像新增三个加法可选字段（运行中后代数、谱系认证位、fail-closed 保留位）：旧网关缺字段时退回「在场数 ⇒ presence/unknown、绝不 busy」，旧桌面按「认证位 && 在场数」的读法恰在运行数>0 时正确；升级两端后收敛（design 17 §10.7、design 19 §3.5 I-12）。
- **facts 证据在壳行无活动证据时回退谱系分类** —— facts-only 来源（无壳）此前从不延迟完成；现在判定面与呈现面共用同一三值分类器，运行中后代数进入 facts 行签名（busy→idle 的变化会被发布，不再被内容去重吞掉）（design 19 §3.5 I-12）。
- **侧栏 checkout 行的健康徽标退役** —— chamber 独有的「worktree invalid / 状态未知」行内徽标移除：上游 worktree 服务没有该健康面，它只是把 Git 探测失败误呈现为行状态；删除/定位仍由动作门与错误文案承担（design 06 §3.2、design 08 §3.2）。
### 修复
- **chamber host seed 迁到 profile fallback 层** —— seed 不再落在 pnpm 管理的 `profiles/web/node_modules`：`dsh plugin add/remove` 重链不再把 client-graph/git-worktree/archive-cleanup/open-in 挪进 `.ignored`；每次解析先删除旧位置遗留副本再按 fallback 重种，desktop 本地插件探测与验收 fixture 同批改读 fallback（design 09 §3.5、design 02 §2.6）。
- **页面 boot 的 store 双注册** —— seed 在模块系统创建时已注册 `@deepseek-ai/dsh-client-store`，复合 bundle 又从 `COVERED_FACTORIES` 注册同一 id，触发 `duplicate factory registration` 并中断其余覆盖 factory 的注册；store 仅保留在去重集，新增 `SEED_PLATFORM_IDS` 计入不可满足依赖谓词，设计文档与双向测试锁同批更新（design 09 §3.2/§3.5）。
- **从源码构建缺 `process.platform`** —— 内置 loader 的 `EntryTree.import` 读取 `process.platform`，而 Vite 只折叠 `process.env.*`，导致每个 loader entry 抛 `ReferenceError` 并 fiberless；按上游 `apps/web` 同款补 define，并加“注释掉的 define 不算满足”的回归锁。
- **boot 冲突与加载失败合并为一条报告**、持久通知在部分 roster 上保留、来源证明跨宿主重启持久化、stream-state 来源 epoch 在退役中保持单调、验收条目与 frozen artifact 新鲜度修复。
- **侧栏 fork 命名跳过已用标题**、文档预览图片按每 entry 的 base 路径解析。
- **macOS 壳** —— phase-plan 测试传入 active fact，design 25 的崩溃反汇编说明与 XCTest 锁同步。

- **空白「新建会话」行的幽灵占位到点真正消失** —— 本地过期时钟此前只更新自身状态、不穿透 memo 的 section 渲染，隐藏占位（26px 布局位）会残留到下一次投影；现在到期经 section context 的版本发布，行立即停止渲染，槽位键按来源作用域（克隆实例携带相同 session UUID 不再串源）（design 06 §2.2）。
- **右栏浏览器 guest 在页面启动首 100ms 内挂载时补上首帧遮挡候选刷新** —— 候选缓存时钟不再把「从未查询」当「刚查过」，重挂载同样重置（design 28 §4.1）。
- **通知账本的纯页内推进不再触发全量落盘** —— 页内水位与易失轨变化不再计入持久化变更证据，`prune` 只在 durable 三表被删时排盘（design 19 §3.2.4）。
- **gateway 旧文档里被隐藏的子代理行翻可见时同拍重算父行证据** —— activity / pending / cancel / 已停 status 四类在场帧都会重算，避免重启后首基线前的 fail-closed 窗口把该来源读成 idle 而提前一条横幅（design 17 §10.7、design 19 §3.5⑧）。
- **持久化完成身份在加载期校验** —— pending 的 `completionSeq`/`absorbedSeq` 逐字段清洗（非法只丢字段、不丢条目），reload 后延迟完成的 supersede 仍能兑现（design 19 §3.2.4）。
- **网关谱系不可判时改为每进程一次告警** —— 成功基线后仍不可判的谱系不再静默抑制子代理 busy 证据（design 19 §3.5）。
- **打包运行时保留技能 Markdown** —— 载荷裁剪不再误删运行时技能目录的 Markdown，打包态技能文档可读。
### 文档
- 设计文档与进度记录同批更新：design 02/05/06/09/14/17/18/19/21/25/26/28、checklists、TODO（边界登记与工程债清单）与 i18n 记录。
## [0.4.5] - 2026-11-16

### 新增
- **Swift 本地实例内置 Office 技能与完整 primary-runtime 载荷** —— 本地 Swift spawn 经既有 `--patch` overlay 挂载 `dsh-skill-office` 与 `dsh-tool-workspace-dependencies`，随包携带全量 `primary-runtime`（node + pnpm + python）与 `office-skills` 资产；渲染/转换/重算由上游原生工具 `office_render` / `office_convert` / `office_recalculate` 承担，应用内因此是 `office` / `office-docx` / `office-pptx` / `office-xlsx` 4 个技能目录。首次工具调用把只读载荷安装到 `<DSH_HOME>/dsh-runtimes/dsh-primary-runtime`，应用内文件不被改写；缺载荷/资产时宿主照常启动、能力如实缺席。这些能力只服务本地实例——gateway 与 SSH 远端实例不挂载（deviations 记录），真机/打包态验收见发布检查单（design 18 §4.2、design 25 §4.3/§3.2）。
- **设置 → 通用新增「性能与内存」只读组（含手动释放）** —— 常驻来源表逐行显示状态（活动 / 常驻 / 启动中 / 失败 / 已释放）、隐藏时长与 DOM 节点估算，面板下方显示最近一次释放的来源与原因，并给每个来源一个两次点击确认的「释放 UI」动作；页面 JS 堆与整机内存读数只呈现平台确实可得的读数，不可得时显示「不可得」而不是猜数。该组只在调试模式开启时挂载，释放只拆 UI 壳，不动实例进程、隧道与后台任务（design 15 §D5、design 05 §4.1）。
- **侧栏各来源的面板入口按该来源自己的注册渲染** —— 每个已挂载壳把自己的 `sidebar.panellist` 快照发布到页面级单例（`{id, order, label}`，未知 id 隐藏），非活动来源的 header 因此显示它自己的面板条目；未挂载但仍连接的来源回落固定默认组合（时钟）。点击先激活目标来源，再把一次性 `selectPanel` 意图交给该来源自己的壳：意图跨 boot 挂起、TTL 从点击时刻起算，目标只对自己真正注册过的面板调用 selectPanel（design 05 §2、design 06 §4.3/§4.7、design 09 §3.6）。
- **设置页的更新入口新增状态指示器与技术详情** —— 设置 → 客户端（`__general`）的更新触发行在宽布局下渲染一个只有图标的指示器（Tooltip + aria 标签，无可见文案）：`none` 不渲染、`busy` 转圈且 `aria-disabled`、`available` 下载字形、`error` 红点；点击打开设置并落在「更新」组，状态行仍是唯一的进度面。更新失败行新增可折叠的「技术详情」（复用已脱敏的 `update.error`，空错误不渲染入口），两者都从本页已共享的 update-store 投影派生（design 05 §5、design 15 §1、design 25 §7）。
- **深链 `dsh-chamber://open` 可唤醒已有窗口** —— 新增免参数深链：只接受 hostname 恰为 `open`、path 为空或 `/`、且无 userinfo/端口/query/fragment 的 URL（其余变体 loud 拒绝）；sidecar 经既有 brokered host 把意图交给 Swift 壳，壳恢复/激活已有窗口并聚焦；冷启动尚无窗口时走既有深链缓冲路径，sidecar ready 后按序补发（design 16 §3.1）。

### 变更
- **捆绑 dsh 基线升至 0.2.2-rc.3（38a6a5c9）** —— 本版跨 rc.1 → rc.2 → rc.3 两代上游：rc.2 是 76 条 release note 的界面/契约代次（官方 forge 审阅面、SubAgent 具名多层协作与 AgentTeam 成员/任务面板、聊天向上回看加载更早消息与带增删配色/按文件语言高亮的 diff、模型请求重试条件与次数/等待时间、DeepSeek Search API 默认网页搜索、Gemini 原生提供方与推理等级、Office 原生工具），rc.3 在官方 New Session 行新增 `sidebar.session.action` HOC 装饰座并带来实验性 DeepSeek 会话导入插件；源码线、运行期、三份 `@deepseek-ai/*` fork 副本与发布锚同批换锚（现行值单源 = `harness.commit` 与 `packages/desktop/vendor/dsh/pnpm-lock.yaml`）。chamber 同批适配：侧栏按上游同形声明并渲染 `sidebar.session.action` 座、Office 启动行与 bundle 行按 rc.2 资产面/Config 重排、会话流自动恢复改锚 `ISessions.binding(id)`、chat-import 上传在插件装载缝补 base 锚点、Swift 壳窗口拖拽面与「粘贴并匹配样式」按 rc.2 口径对齐（design 02 §3.1、design 09、design 19）。
- **右栏「浏览器」改为 Swift 原生 guest 载体（每 tab 一个子 `WKWebView`）** —— 0.4.4 的系统浏览器启动器与 v2 的 iframe 载体整代退役：每个 tab occurrence 独占一个由 Swift 壳持有的子 `WKWebView`（独立 web content process、按（source 身份, workspace 键）分区的非持久 `WKWebsiteDataStore`），renderer 只保留上游的地址栏/历史/store/标题/恢复/失败条与占位几何；8 个上游 UI 文件逐字节同源并 SHA-256 冻结，`BrowserPage` 是唯一 fork-diff 面。目标站的 XFO/`frame-ancestors` 不再造成白屏、站内 `_blank` 在面板内开新 tab（按 tab occurrence 6 次/60s 限流）；唯一功能差异仍是 SSH 反代（forward wire 升到 v3、逻辑 URL 与 alias 投影分离、关 tab 释放 consumer），桌面壳 CSP 的 `frame-src` 收窄回 `blob:`（design 28 §1/§3/§5/§9、ADR-0004）。
- **N-ctx 壳改为 keep-all 常驻** —— 用户打开过的来源壳在页面生命周期内保持挂载，旧「隐藏壳最多保留 1 个 + 连续隐藏 60s 回收」机制整体删除；系统投机壳（空闲预热 / 首屏收割）仍只占 1 个后台槽。释放只剩显式路径（来源退役、boot 失败、135s 挂死、遮罩放弃、收割让位、手动释放、硬上限 12、平台内存压力阀），内存压力阀按 30s 采样的整机可用内存分档（`constrained` 保留至多 1 个最近使用的常驻壳、`critical` 释放全部可释放壳，按档连续 2 次判定、250ms 错峰）。代价如实登记：每壳字节内存读不到（单 renderer 架构），`critical` 下后台壳里未提交的草稿可能随释放丢失（design 05 §4.1）。
- **Electron flavor 冻结归档，唯一出货 flavor = macOS Swift 原生壳（破坏性，分发范围）** —— Electron 主进程入口/edge/preload 迁入 `packages/desktop/electron/` 归档（文件保留、可复活；范围清单与复活检查表见 `docs/progress/electron-frozen.md`），Electron 打包/更新腿、Windows/Linux 桌面腿与 Electron-only 测试冻结；发布只出 Swift 与 gateway 产物，macOS Swift 用户是唯一仍收到本版的桌面用户（macOS Electron 与 Windows/Linux 用户停留在 0.4.4）。共享 sidecar 业务核心、host 契约与 Swift 腿共用的代码继续维护，恢复需重开范围（AGENTS.md、design 25）。
- **更新通道改为用户偏好：设置页可订阅预览版（beta）更新** —— 版本后缀不再决定通道；native 发布构建都在装配期成对注入 stable 与滚动 beta 两条 appcast URL，运行期由设置 → 通用「更新」组的「接收预览版（beta）更新」开关（或 `DSH_CHAMBER_UPDATE_CHANNEL=beta`）二选一，默认 stable——因此 beta 构建默认也走稳定通道，打开开关后 beta 订阅跨版本保留。未注入两条通道 feed 的旧构建里该开关禁用并说明原因（design 25 §7、design 15 §2）。
- **随包运行时 pin 与上游对齐（Node 24.21.0、pnpm 11.28.5）** —— primary-runtime 载荷的 Node 升到 24.21.0（archive sha256 逐字取自上游 pin 锁），内嵌 pnpm 升到 11.28.5；载荷锁、锁文件与第三方声明同批刷新。用户可见面 = 随包 Node/pnpm 版本与运行时版本行。
- **隐藏或遮挡的窗口不再推进前台渲染、轮询与补偿** —— Swift 壳在可见性变化时向页面派发 `dsh-chamber:shell-visibility`（`{visible, occluded}`，覆盖 orderOut/最小化/Cmd+H/失去 key/遮挡与另一可见 Space/恢复/导航重放；同值去重、派发失败 loud 不阻断），页面把它与页面可见性合成统一前台相位门 `background-phase.ts#shouldRunBackgroundPhase`：轮询、看门狗、keep-awake、通知压制、常驻壳内存压力阀与恢复补偿（250ms 去重窗）都经该门判定，恢复可见（且未遮挡）时经同一去重窗补偿一轮。keep-awake 同步收紧为「设置开启且窗口可见」才持有 `ProcessInfo.beginActivity`；壳侧拖拽板轮询与渲染看门狗也停表（design 25 §5.7、design 14 §D1）。
- **事实发布的重复帧与每秒抖动被消除** —— 网关与直连 mux 两侧的事实观察者改为单一 `emit()` 出口的内容摘要去重：行 wire 内容与来源级渲染/判定输入（hostState/serviceable/mode/stale）都没变、只有 cursor 或 lastEventAt 前进的空帧不再发布；运行时上报签名里的渲染字段 `factAt` 量化到 1s 桶（原始 `factAt` 仍原样进入 report 与证据锚）。用户可见面 = 多来源页面里徽标与侧栏的逐帧重渲染、App 提交与电池开销下降，身份/投影两条签名路径同批收敛（design 14）。
- **多壳页面只保留一份主题样式与图标 sprite** —— `ui-theme` 的 8 张 theme 样式表与 icon sprite 此前由每个实例壳各自安装同一份（隐藏壳也不卸载）；现在补丁用 `Symbol.for` 把 registry 挂在 document 上，跨壳共享、按 refcount 到最后一个 owner 释放才移除，sprite 的 markup map 共享且同主题重复应用为 no-op（跨壳 `theme/change` 以最后一次为准）。多来源页面的 document 级样式表与 SVG symbol 不再随壳数线性增长（design 09 §3.6）。
- **首屏体积因 simple-icons 改走 ESM 入口而下降** —— vendor 的图标表此前经 CJS 入口把全量图标带进复合构建的首屏图；现在 vite 在通用 `require` 解析之前把裸 `simple-icons` 解析到包声明的 `exports["."].import` ESM 入口（`resolveSimpleIconsEsmEntry`，缺入口或指向不存在的文件 loud 失败）。同一工作树 A/B 实测 chamber 入口原始体积 −60.8%、gzip −72.1%，只有 chamber 入口变化，图标渲染结果不变（预算阈值未因这次下降重定）。
- **聊天滚动几何、侧栏行位移与实例代理解析不再逐帧重复计算** —— `ui-chat` 的滚动交付合并为每帧一次几何读（`onScrollEnd` 先同步 flush、detach 取消、无 rAF 时同步 fallback）；侧栏的悬停门控子树扫描只在行键序列变化时才做，行位移动画（FLIP）把两次起始批的最小间隔定为 250ms、只给本帧正在位移且扫描时不在 `:hover` 的行加 `data-hover-gate`。同批 WebSocket 帧扫描不再逐字节：非 CLOSE 帧一步越过 payload（跨 chunk 只扣剩余长度），CLOSE 仍走字节路径取关闭码。
- **原生壳窗口几何对齐上游视口** —— 内容区取上游桌面视口 1280×792、最小 520×572（上游外框 1280×820 / 520×600 减 28pt 标题栏），尺寸单源 = `WindowMetrics`，与红绿灯/标题栏重排同批（design 25 §5.6）。
- **后台更新检查在回前台/唤醒时补一次，安装前先退出全屏** —— 复用既有 noteActivity 判据（相位门 + 距上次完成检查 ≥ `SUScheduledCheckInterval`（缺省 600s）+ 60s 合并窗）补一次 `checkForUpdatesInBackground`，检查周期与退避不变；「重启并安装」在执行前做全屏退出准备（判据单源 = 壳的全屏标记，最多等 5s），超时返回稳定错误码 `fullscreen-timeout` 供页面给出可重试提示（design 25 §7）。
- **checkout 行与工作树对话框的交互面收敛** —— checkout 行的「有改动 / 已锁定 / 状态未知」只在行内动作揭示时出现（状态胶囊移入 `data-git-occupant` 容器，静息行只留中性分支字形与计数徽标）；新建工作树对话框的分支候选改为打开时现场读取新增的只读 `gitWorkTree/branches`（与 `previewCreate` 同源门禁、失败显式报错而不是空数组、旧宿主 404 回落 `snapshot.branches`）；新建会话与 `gitWorkTree/enter` 后强制一次会话列表重读，新 id 一个 RTT 进壳、揭幕即刻结算（design 08 §2.1/§4.1）。
- **托管宿主继承用户登录 shell 环境（rc.2 对齐）** —— Dock/Finder 启动只继承 session manager 的环境；现在两个桌面入口各发起一次进程级读取（账号记录的登录 shell → `/bin/zsh` → `/bin/bash` → `/bin/sh`，`<shell> -ilc` 包住 `command env -0`），shell 值覆盖继承值但探测环境键、探测会话变量与 `DSH_*`/`ELECTRON_*` 命名空间除外。控制面与窗口构造不等它，单候选默认 10s、超时/中止换下一候选、全部失败回退继承环境并逐条告警；gateway/standalone 不读（design 02 §3.1）。
- **系统注销/关机不再被退出确认挂住** —— `NSWorkspace.willPowerOffNotification` 到达即置 sessionEnding 门：`applicationShouldTerminate` 首行豁免该门、直接放行，不再弹「退出确认」或让系统等待 `.terminateLater`；随后 `didBecomeActive` 复位该门，正常退出的确认与在飞决策合并语义不变（design 14 §D2）。

### 修复
