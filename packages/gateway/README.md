# @dsh-chamber/gateway

**显式启动的 server 部署形态**（设计 [17](../../docs/design/gateway/17-server-side-gateway.md)）：同一个本地宿主管理器，放在**默认开启认证**的公网请求边界之后。

## 契约与边界

- **不被自动启动、不被控制面 import**：desktop 控制面从不拉起它；它也不对 dsh 事实取得权威（`AGENTS.md` Purpose）。
- **认证默认开启**：浏览器会话（cookie）+ 可选 Bearer token；`--no-auth` 是需二次确认、带安全警告的**有界例外**，不是静默默认。
- **远程账号登录**要求令牌或密码会话。桌面通过 `HEAD /chamber/oauth/callback` 探测能力，再通过已认证的 POST 转交回调。DeepSeek 授权保存在网关托管的 dsh，共享该实例的人也可能使用它。[安全边界](../../docs/design/gateway/17-server-side-gateway.md#6-单一公网请求策略)
- **只代理单个本地 dsh**：`gateway-proxy.ts` 是单目标全量透传；它不承担多来源连接管理（那是控制面）。
- **职责面**：认证壳 + 代理 + 运行时管理（`runtime-manager.ts`）+ 凭据面板 + 种子注册表 + 只读插件投影（`/chamber/plugins/installed`）+ 只读会话状态镜像；第三方插件写入面已退役（design 21），业务/会话面一律不下沉。
- **凭据从不出现在投影里**：只经 write-only 表输入；日志与任务投影使用与 desktop 同族的 `sanitize-error` 家族清洗（第三方插件写面已退役；错误清洗与 desktop 共用 `sanitize-error` 家族）。

## 运行与交付

`pnpm run build:gateway` 构建；CLI 入口 `node packages/gateway/src/cli.ts serve|auth status|reset-password|clear`。分发走 GitHub Release 的 `.tgz`（**不发布到 npm**）。

未完成门禁（重连窗口、运维页缺 `recover-metadata` / `cleanup-version` / `restore-pre-rollback` 等）见 owning design（design 17/21）的「已知限制」段与 [TODO](../../docs/progress/TODO.md)。
