# @dsh-chamber/control-plane

连接管理器核心（设计 [02](../../docs/design/runtime/02-host-management-deployment.md)、[03](../../docs/design/control-plane/03-connections-proxy.md)、[04](../../docs/design/control-plane/04-control-plane-api-data.md)）：本地 dsh 宿主的生命周期（spawn / 就绪探针 / reaper / 健康监控 / 日志）、管理 REST、**每实例同源反代**（HTTP/WS/SSE）与前端静态服务。

## 契约与边界

- **不做执行面**：控制面只"接入与服务"——不消费宿主帧、不建会话索引、不参与聊天/审批；目标/任务/终端/设置/插件清单全部属于各实例自己的 dsh 宿主与其前端（`AGENTS.md` Purpose）。
- **单帧单源**：官方前端要求同源 `/api`，所以每个实例经 `/api/i/<id>/*` 反代；实例 id 形如 `local` / `dsh-<id>` / `gateway-<id>`（`instance-proxy.ts`）。
- **v1 匿名且 loopback-only**：非 loopback 绑定必须由组合者显式提供 CORS/中间件，否则构造即抛错；Host/Origin 围栏在路由与 upgrade 之前生效（设计 04 §3）。
- **OAuth 回调**由 `account-routes.ts` 分流。本地 `GET /oauth/callback` 固定转发给本地 dsh。桌面可通过 `POST /api/remote-login` 获得独立回环端口，`remote-login.ts` 只向确认的 SSH 或 HTTPS 实例转发。详见[远程登录回调](../../docs/design/control-plane/03-connections-proxy.md#35-远程登录回调)。
- **受保护插件集**：`protected-plugins.ts` 决定哪些插件行可被增删（P = B₀∪S∪F），并保证 profile 族一致（设计 13 / C11）。
- **写入者静默门**：无法证明写入者已静默时，本地面以 `409 connection_busy` 拒绝并保持闩锁（设计 02 §3.4）——粘滞状态只在进程重启后解除。

## 主要模块

- `index.ts` — `createControlPlane()`：服务器装配、REST 分发、reaper/闩锁接线、安全头与 CSP。
- `oauth-callback.ts` — 官方 web 账号登录的根 `/oauth/callback` 转发校验（仅 GET、loopback Host、query 上限，fail-closed）。
- `spawn-dsh.ts` — `dsh --profile web` 的 spawn、端口递增重试和 pid 记录。
- `node-executable.ts` — 选择宿主与独立子进程的 Node 解释器，提供 `resolveNodeExecutable` 和 `resolvePlainNodeExecutable`。
- [`forge-profile-compat.ts`](./src/forge-profile-compat.ts) — 托管 dsh 的 Forge 与独立 Worktree 组合包合并。上游读取锚点由 C12 核对。[Forge 接入设计](../../docs/design/plugins/08-git-worktree-plugin.md#72-p5bforge-审阅与-node)
- `local-connection.ts` — 健康/重启状态机（30s 探测、1s→60s 退避、窗口内重启上限）。
- `proxy-forward.ts` 负责 HTTP 转发和响应契约。`proxy-request-body.ts`、`proxy-upload.ts` 与 `proxy-response-flow.ts` 分别负责缓冲预算、上传和响应背压。`proxy-upgrade.ts` 管理 WebSocket 握手及双向流。两条路径通过 `proxy-upstream.ts` 共用连接池、请求头过滤和证书校验。
- `page-channel.ts` — 页面级多路复用通道（design 26）：页面唯一的长活 WS，health/sessionFacts 两族逻辑订阅按 `instanceId` 定址、每订阅信用窗口与上游拆除（pluginGraph 族已退役：HMR 改 per-instance Remote 流，design 09 §3.7）。
- `host-logs.ts` / `catalog.ts` / `json-store.ts` / `private-file.ts` — 滚动日志、连接目录、原子 JSON、私有文件原语。
- `rpc-envelope.ts` / `dsh-client.ts` — RPC 信封与统一身份探针：身份方法名/顺序/代次唯一来源是零依赖 `@dsh-chamber/dsh-chamber-wire/host-identity` 叶子；`rpc-envelope.ts` 只保留兼容 re-export，探针按叶子 arm 表走 current→previous→legacy 并以 role 报告激活结果。
- `pnpm-shim.ts` / `local-host-seeding.ts` / `bundle-row-disables.ts` — 托管宿主的 PATH 供给（随包 pnpm + P5b-0 的 `node` wrapper：默认 `nodeCommand: 'node'` 可解析，绝不写机器路径）与 per-spawn `--patch` overlay；overlay 支持给 bundle 层行（含 group 内行）发 id-targeted `disabled`：未启用 bundle = 跳过 + 诊断（幂等），已启用但行 id 不可证 = fail-closed。

开放项与剩余验收见 owning design 的「已知限制」段、[acceptance checklists](../../docs/checklists/acceptance/) 与 [TODO](../../docs/progress/TODO.md)。
