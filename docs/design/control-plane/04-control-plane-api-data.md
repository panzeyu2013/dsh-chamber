# 04 · 控制面 API 与数据模型

> 控制面对外暴露的全部 API 面与持久化数据模型。权威契约：[05-connection-manager.md](./05-connection-manager.md) §7（控制面/桌面契约）；连接模型：[03-connections-proxy.md](./03-connections-proxy.md)；宿主进程托管：[02-host-management-deployment.md](../runtime/02-host-management-deployment.md)。**无认证边界**：全部端点匿名可达、仅 loopback 监听（05 §8 安全不变量）；该匿名边界仅约束普通 loopback 控制面，gateway 部署的认证/凭据/审计见 [17-server-side-gateway.md](../gateway/17-server-side-gateway.md)。薄壳时代的 sessions / projects / project-sessions / interactions / events SSE / config / external / runtime 透传族与认证/审计面（`/api/auth/*`、`/api/passkeys*`、`/api/audit`）**全部删除**——业务由 dsh 前端 runtime 经每实例反代消费（03 §3）。

## 1. 目标与范围

**范围**：控制面对外暴露的全部 API 面与持久化数据模型，分四块：

1. **管理 REST**：`/health`、`/api/connections`（仅 local）、`/api/host/logs`——桌面 chamber 插件（侧栏 / 管理视图）与 CLI 的消费面。
2. **每实例反代**：`/api/i/<id>/*` 的 HTTP 形状（错误码 / 收敛），契约定义在 03 §3。
3. **前端服务**：静态 dist + `__DSH_BOOT__` 启动图清单。
4. **页面级长活流**：`/api/page-channel`（WS，[26-page-channel.md](../client/26-page-channel.md)）——页面唯一属于 HTTP 池的长连接，health/sessionFacts 两族逻辑订阅按 `instanceId` 定址（§4.4；pluginGraph 族已退役，HMR 改 per-instance Remote 流）。

**不在本文档范围**：宿主进程托管（02）、连接模型细节（03）、会话业务（dsh 前端 runtime，本仓不承载）、远程隧道与 systemd（desktop transport-manager / ssh provider，03 §2.2）。gateway 的认证（password/token/JWT cookie）、凭据存储（safeStorage）与审计见 17 §7/§12/§13.4。

## 2. 设计要点

### D1 · 统一错误契约

- 所有错误响应 `{ "error": string, "code"?: string }`；4xx 携带可展示的安全消息；**5xx 永不回显上游细节**（host:port、URL、凭据、路径）。
- 控制面码 snake_case 带域前缀（`connection_*` / `host_*` / `system_*`）；dsh 业务码（kebab-case）只出现在反代透传面，原样透传不做重映射。

### D2 · v1 无认证边界

- 管理面 `/api/*` 与反代面 `/api/i/*` 一律匿名；暴露面不变量：控制面 HTTP 仅监听 loopback（127.0.0.1）。
- API/upgrade 的 Host 必须是 loopback authority（拒绝 DNS rebinding）；HTTP 在路由与 body/副作用前、WS 在 upgrade 转发前再执行同一 Origin 门禁（当前 Host 精确同源或显式 `corsOrigins` allowlist；其他回环端口与 `null` 均拒绝），非法来源 403 `origin_forbidden`。响应不带 CORS 头本身不是写操作防线。

### D3 · 连接唯一：catalog 单行（local）

- 数据权威 = `catalog.json` 单行（03 §2.1）；status / dshPort 为 PlaneHandle 投影（02 §3.5），控制面只持久化 label / accentColor；`POST` 只接受 `kind:'local'`（幂等启动），远程实例在桌面注册表，不进本面。

### D4 · 前端服务 = 静态 dist + `__DSH_BOOT__` 清单

- 控制面在 `/` 服务 dsh 官方前端构建产物（dist/）并注入启动图清单（§5）；静态壳匿名加载，静态面仅 GET/HEAD 可服务。
- renderer 的管理 REST/SSE 基址以当前 shell 的 `window.location.origin` 为权威；preload 异步注入的 `controlPlaneUrl` 只作非页面 harness 回退——dev 端口或 `DSH_CHAMBER_CP_PORT` 覆盖首个 effect 即生效、不会先连固定 17500，也无需桥水合后重建长连接。
- 静态 gzip 先协商再读文件：缓存命中直接返回压缩 Buffer，miss 只读一次后压缩并入有界 cache；identity 仍只读一次，避免命中时无用分配原文件、miss 时重复读取。

### D5 · 反代 = 与 03 共享定义

- 契约定义于 03 §3；本文 §4 只补 HTTP 形状（路径 / 方法 / 错误码），两处引用同一语义，变更须同步（03 §4）。

## 3. 管理 REST 全表

> v1 无认证：以下全部端点匿名可达（仅 loopback 监听）。

| 端点 | 方法 | 说明 |
|---|---|---|
| `/health` | GET | 存活 / 自检（§3.1） |
| `/api/connections` | GET | 连接行投影（§3.2） |
| `/api/connections` | POST | 幂等启动 `{kind:'local'}`（§3.2） |
| `/api/connections/local` | PATCH | 仅 label / accentColor（§3.2） |
| `/api/connections/local` | DELETE | 优雅停止实例（§3.2） |
| `/api/host/logs` | GET | host-logs 滚动日志（§3.3） |

> `POST /api/remote-login` 是桌面专属远程登录控制端点（仅两个桌面壳显式启用，独立网关和 CLI 默认不开启），不属于本管理 REST 全表；临时回环端口分配与撤销契约归 [design 03 §3.5](./03-connections-proxy.md#35-远程登录回调)。

### 3.1 GET /health

```
200 { "ok": true, "dsh": { "status": "ready", "port": 17510 } }
200 { "ok": true, "dsh": { "status": "starting", "error": "spawn 失败：端口 17510 被占用（P+1 重试 5 次（MAX_SPAWN_ATTEMPTS）后放弃）" } }
500 { "error": "internal" }   // 控制面自身异常
```

- `dsh.status` ∈ 02 §3.5 七态（stopped / starting / ready / degraded / restarting / restart-exhausted / error）；`port` 为 0 时即未就绪；`error` 仅在非 ready 时出现（原因摘要，脱敏）。

### 3.2 /api/connections（仅 local）

| 端点 | 请求 | 响应 | 错误 |
|---|---|---|---|
| GET | — | `{connection: {id:'local', label, accentColor?, status, dshPort?, error?}}` | 404 `connection_not_found`（无连接行） |
| POST | `{kind:'local', label?, accentColor?}` | `{connection, spawned: bool}` | 400 `connection_kind_unsupported`（kind ≠ local）；400 `connection_invalid_input`；503 `dsh_not_ready`（spawn 失败） |
| PATCH `/local` | `{label?, accentColor?}` | `{connection}` | 400 `connection_invalid_input`；404 `not_found` |
| DELETE `/local` | — | `{stopped: true}` | 409 `connection_busy`（restarting 中）；409 `dsh_writer_quiescence_unknown`（退出证明未知，带 `detail:{pid,since,reason}`）；404 `not_found` |
| GET `/local/writers` | — | `{quiescent, writers:[{name,status,pid,reason,takeOverAvailable}], errors[]}`（写者静默诊断，02 §3.4；只读） | 501 `not_implemented`（该面没有托管本地宿主） |
| POST `/local/reclaim` | — | `{reclaimed:[pid], connection, spawned}`（清理并接管：清本状态目录自己的陈旧/孤儿写者记录后启动） | 409 `connection_busy`（仍有活写者，带 `detail`）；501 `not_implemented` |

- **POST 幂等启动**：`stopped` → spawn（02 §3.1），同步返回 `starting` 态（`spawned: true`），就绪经 GET 轮询；`starting/ready/degraded/…` → 返回既有状态（`spawned: false`），绝不重复 spawn；`kind: 'local'` 以外的值一律 400（远程实例由桌面注册表管理，03 §2.2）；DELETE = 优雅停止（02 §3.7），行保留（local 不可删）。**DELETE 的成功即静止证明**：退出证明未知（写者可能仍在写 DSH_HOME）时 DELETE 不报告成功——stop 拒绝、闩锁与写租约保留、返回 409 `dsh_writer_quiescence_unknown`（`detail:{pid,since,reason}`）；后续请求可按设计 02 §3.4 重新核验原写者。
- **Rejected alternatives（DELETE 退出证明语义）**：① 回 500 `internal`——丢掉 `code`/`detail`，用户只能看到内部错误；② 回 200 并附「未证明」提示——把未知写者静默成成功，运行时可回退与 DSH_HOME 写入会与旧写者并发；③ 请求内阻塞到重启应用——DELETE 无法返回且仍然证明不了。故取 409 `dsh_writer_quiescence_unknown` + `detail`，并保留闩锁/租约直到写者退出得到证明。
- **POST 的 409 `connection_busy`** 在写者阻断时返回 `detail:{writers,errors,restartRequired,writerCause?,writerDetail?}`。每条写者记录包含 `pid`、`reason` 和 `takeOverAvailable`。连接页根据这些字段显示阻断原因和可用操作。`restartRequired:true` 表示本进程缺少重新核验所需的证据。

### 3.3 GET /api/host/logs

```
200 { "port": 17510, "lines": [ { "ts": 1720000000000, "stream": "stdout|stderr", "line": "…" } ],
      "truncated": false }
参数：?port=（缺省取 local 最近 spawn 记录）&limit=（默认 200，上限 1000）&offset=（跳过最新 N 行）
```

- 纪律：日志永不含凭据/令牌（05 §8 安全不变量）；`stream` 与 `line` 原样、时间戳服务端打；无托管记录/日志文件 → 404 `not_found`，参数非法 → 400 `invalid_argument`。

### 3.4 管理面错误码表

| code | HTTP | 条件 |
|---|---|---|
| `dsh_not_ready` | 503 | POST 启动时 spawn/就绪失败 |
| `connection_kind_unsupported` | 400 | POST 非 local kind |
| `connection_invalid_input` | 400 | label / accentColor 校验失败 |
| `connection_not_found` | 404 | GET 无连接行 |
| `connection_busy` | 409 | restarting 等过渡态中拒绝停止；本地实例被未证明静止的写者记录挡住（02 §3.4，带 `detail`） |
| `dsh_writer_quiescence_unknown` | 409 | stop 无法证明本地写者已静止（保留写者证据，02 §3.4/§3.7）：stop 不报成功、写租约保留；`detail:{pid,since,reason}` |
| `origin_forbidden` | 403 | HTTP/WS 的浏览器 Origin 不在本机/显式 allowlist |
| `invalid_argument` | 400 | host-logs 参数非法 |
| `not_found` | 404 | host-logs 无托管记录/日志文件；未知路径 |
| `not_implemented` | 501 | 该面没有托管本地宿主（`/local/writers`、`/local/reclaim`） |
| `internal` | 500 | 兜底（脱敏消息） |

## 4. 每实例反代（HTTP 形状）

> 契约定义与 [03-connections-proxy.md](./03-connections-proxy.md) §3 **共享**；本节给出 HTTP 侧请求/响应形状与错误码（两处变更须同步）。

### 4.1 路径与方法

```
挂载：/api/i/<id>/*      id ∈ {local, dsh-<id>, gateway-<id>}（ssh-<id> legacy，17 §9.1）
任意方法（GET/POST/PATCH/DELETE/…）全量透传，无方法白名单（05 §1）
WS upgrade：/api/i/<id>/api/remote.mux（上游 Typert Remote 流复用；剥前缀 → 实例 /api/remote.mux；
            WS 路径集是白名单 WS_STREAM_PATHS，非流路径 404）
SSE：text/event-stream 响应直通（不缓冲、不解析、不重封装）
```

### 4.2 错误码（v1 无门禁）

> `/api/i/*` 无登录会话 cookie 门禁、无 401 认证失败面（仅 loopback 监听 + HTTP/WS 来源门禁，03 §3.2 / 05 §8）；**该边界限定匿名 loopback 控制面**，gateway 连接经注册 transport 的认证头注入（0..2 白名单）与 401 三态分类见 17 §7.3/§9.3。

| 情形 | 结果 |
|---|---|
| Origin 非当前 Host 精确同源且不在显式 allowlist（包括 `null` 或其他回环端口） | 403 `{error, code:'origin_forbidden'}`（转发前拒绝） |
| 实例不可服务（无隧道；本地连接状态 ∉ `{ready, degraded}`；或本地回收在途、新请求入口关闭） | 503 `{error, code:'instance_unavailable'}`（fail-loud，03 §3.3；回收在途 body 不带 `details.state`） |
| 请求体上传超时（buffered：30s 空闲或体总预算到期；streaming：首字节窗/总预算到期；应用层判定，不是 Node 的 `requestTimeout`） | 408 `{error, code:'request_timeout'}` |
| 请求体预算耗尽 / 并发准入拒绝 | 503 `{error, code:'resource_exhausted'}`；准入拒绝另带 `details:{kind,scope}`（`http` / `long-rpc` / `ws` / `ws-pending` / `connection` × `connection` / `global`；缓冲预算那条不带） |
| 上游连接拒绝 / 请求失败 | 502 `{error, code:'upstream_failed'}`（脱敏） |
| 上游空闲超时（默认 45s；长 RPC 豁免 30 分钟，见 03 §3.4） | 504 `{error, code:'upstream_timeout'}` |
| id 未知 | 404 `{error, code:'instance_not_found'}` |
| WS 路径不在 `WS_STREAM_PATHS` 白名单（唯一在册路径 `/api/remote.mux`） | 404 `{error, code:'instance_not_found'}`（upgrade 前拒绝，§4.1） |
| 已声明请求体 > 300MiB、未知长度请求体 > 32MiB / 响应体 > 300MiB | 413 `{error, code:'body_too_large'}` / 取消上游流 + 413 |

- **本地 `degraded` 仍服务**：02 §3.5 把 `degraded` 定义为「失败计数 ≥1 且 < 阈值，仍在服务」，因此本地/网关反代必须把它与 `ready` 同表放行；只有状态不可服务（`starting/restarting/stopped/error/restart-exhausted`）才能 503。activation gate 关闭时 503 **不带** `details`：被隔离候选的生命周期是内部事实，公共错误面只暴露 `/health`（及同投影的 `/api/connections`）的 `starting`（尚无终态失败）或 `error` + 脱敏 reason（到达 ready 前已终态失败：启动失败，或 restart 循环终止于写者静止未证明）；候选端口与内部原因细节任何情况下都不外泄。**回收在途（admission 关闭）**：实例代理的 exposure 门随之关闭，503 不带 `details.state`；证明成功后 admission 复位，`restart-exhausted`/`stopped` 照旧带 state（客户端终态文案依赖它）。
- **状态而非端口**：`restarting` 期间端口仍可能指向已死的旧子进程（`starting` 的端口已置空），故不得用「端口存活」替代状态判定。503 body 可带 additive `details.state`，旧客户端忽略即兼容；该字段只有 HTTP 503 携带——WS upgrade 的 503 reject 帧没有 details 通道，WS 侧不得依赖它。
- **同一张表也约束幂等启动与页面自动启动**：`degraded` 的本地连接不得被 `start()` 拆掉重建，页面不得因 `degraded` 触发 `createLocal`，本地 page-channel link 也不得因此停放订阅。
- **`details.kind`**：`resource_exhausted` 的并发准入拒绝带 `kind`（`http`/`long-rpc`/`ws`/`ws-pending`/`connection`）与 `scope`（`connection`/`global`）；请求体缓冲预算耗尽那条不带 `details`。
- **after-body 语义**：body 已完整发出后上游超时/失败仍返回 504/502 + `details.phase='after-body'`（mutation 归 unknown，27 §3.3/§3.5）；该错误码/预算改动不改变它。

**Rejected alternatives（隔离期 /health 错误投影）**：

- **隔离期一律报 `starting`、隐藏 error**：到达 ready 前的终态失败（含 restart 循环的写者静止未证明）是已判定事实，伪装成「正在启动」会让客户端无限等待一个永远不会就绪的候选；`/health` 是自检面，必须报诚实状态，只隐藏端口与内部原因细节。
- **隔离期透传完整错误与候选端口**：候选端口与原始错误文本是内部事实（安装路径、端口分配），公共面只给脱敏摘要；透传会把隔离语义绑死到内部实现。

**Rejected alternatives（degraded 服务化）**：

- **继续对 `degraded` 503、靠客户端重试**：一次 5s 探针失败就让仍在服务的宿主整窗不可用（一次窗口 25–175s；最坏到 02 §3.5 的 ≈10min 检出预算），重试只会把请求堆在门口。
- **以端口存活替代状态判定**：`restarting` 期间端口仍可能指向已死的旧子进程，端口 gate 会把请求转发进死 socket；所以放行表只认状态。`starting` 反例不成立（端口已置空）——这正是不能把这条理由简化成「端口不可靠」的原因。
- **只放行反代、不放行幂等启动与页面自动启动**：`start()` 会拆掉仍在服务的子进程，而页面每轮连接行轮询都会调 `createLocal`——修复会被自己的入口抵消。
- **删掉 `degraded`（探测失败直接重启）**：重启代价远高于继续服务，且丢掉「失败计数 ≥1 但仍在服务」这一诊断事实（连接页如实的降级状态）。

**Rejected alternatives（本地回收在途的 503 面）**：

- **回收在途也带 `details.state`**：该窗口横跨两类——耗尽/stop 的证明窗仍投影 `ready`/`degraded`，普通 restart 的退役子窗已投影 `restarting`；带它会诱导客户端把「正在回收」读成可服务并继续命中旧端口，而 `restarting` 的 details 也不是稳定契约。统一不带 details 与 activation 隔离窗口同形，只留 `instance_unavailable`（终态发布后照旧带 state）。
- **新增 `reclaiming` 状态表达回收中**：状态词表是 REST `dsh.status` 契约，且证明前发布结果违反 02 §3.6 步骤 2；admission 是进程内的不发布事实，终态发布时已复位（细节见 02 §3.6 被否列表）。

### 4.3 响应头白名单

`content-type`、`content-encoding`、`content-language`、`content-range`、`content-disposition`、`accept-ranges`、`cache-control`、`etag`、`expires`、`retry-after`、`last-modified`、`location`、`vary`、`x-next-cursor`、`x-ratelimit-limit`、`x-ratelimit-remaining`、`x-ratelimit-reset`。

- `location` 解析后仍指向同一上游 origin 的相对或绝对重定向重写到实例反代前缀；`vary` 与控制面 CORS `Origin` 收敛合并；其余上游头不直通（WS upgrade 101 所需头除外）。该列表与 03 §3.4 及 `proxy-forward.ts` 的 `RESPONSE_HEADER_WHITELIST` 同步维护。

### 4.4 页面级多路复用通道（WS，design 26）

```
upgrade：/api/page-channel      精确路径匹配，不属于 /api/i/* 面
顺序：Origin 门禁（§4.2 第一行）→ 精确路径命中 → 每实例反代（/api/i/* 与其它 upgrade 路径）
帧：客户端 subscribe / unsubscribe / ack；控制面 ready / item / error / end（wire 契约 26 §4）
订阅：family ∈ {health, sessionFacts}；sessionFacts 必须带 instanceId（pluginGraph 族已退役，HMR 改 per-instance Remote 流）
```

- **I-1**：页面侧长活 HTTP 流 = 0、属于 HTTP 池的长连接 = 0，这条 WS 是页面唯一的长活连接；升级后的 WS 不占池、不计入（每实例 Remote mux 仍在 §4.1 白名单内，随来源数增长）。
- 订阅级失败以 **error 帧**表达，不是 HTTP 状态码；永久/瞬态判定见下表（wire `PageChannelErrorCode` + `isPageChannelPermanentErrorCode` 单源；未知码按瞬态重试，老客户端不因新码静默放弃）。宿主不具备通道条件（无 `WebSocket` / 无页面 origin）时客户端上报 `channel_unavailable` 并走 unary 兜底。

| error 帧 code | 分类 | 条件 |
|---|---|---|
| `instance_unavailable` | 瞬态 | 无 transport、link down 或传输化身被替换 |
| `capability_not_found` | 永久 | 目标不具备该流能力（如 non-gateway 的 sessionFacts） |
| `upstream_rejected` | 永久 | 上游 4xx（除 401/403/408/425/429）：请求本身被拒 |
| `upstream_failed` | 瞬态 | 5xx、401/403/408/425/429、3xx/未分类、超帧、非 SSE 200 |
| `upstream_timeout` | 瞬态 | 响应头期限内未收到头 |

- 宿主 404 的客户端行为：按永久 `upstream_rejected` 不重试（旧客户端的瞬态重试是兼容差异，非本设计行为）。
- **gateway 形态不挂载该端点**（26 §2）：gateway 的 upgrade 面只认 `/api/remote.mux` 与 `/api/i/*`，该路径被明确拒绝；将来若移动端要用这两族，须在 gateway 升级分发注册同一端点（17 §9）。

## 5. 前端服务契约

Swift sidecar 和 Windows Electron 在环回监听器上服务[固定 HTML 文档预览页](../client/09-client-plugin-runtime-loading.md#html-document-preview)。该地址接收精确路径的 GET/HEAD，返回固定文档和专用 CSP。**页面响应的 `frame-src` 预览源必须由该请求的 loopback Host authority + `HTML_PREVIEW_PATH` 派生；监听 bind 地址/端口、启动 flavor 不参与；畸形/非 loopback Host 不声明该源（fail-closed）。**

- **静态服务**：控制面在 `/` 匿名服务 dsh 官方前端构建产物（`dist/`）——index.html、assets（`/assets/chamber-*.js` 等）、`/manifest.json`；仅 GET/HEAD 可服务：SPA 回退（未知路径 → index.html）只对文档导航生效（`Sec-Fetch-Dest` 为 document/iframe/frame/embed/object，或缺该头时 `Accept` 含 `text/html`），非 GET/HEAD 在路径解析前统一 405 JSON（`allow: GET, HEAD`），非文档导航的未知 GET/HEAD 答 404 JSON，缺资产仍 404。**Rejected alternatives（静态层方法语义）**：非 GET/HEAD 回 404 JSON（语义不如 405 准确、偏离上游）；未知 GET/HEAD 一律回 SPA 回退（插件 GET/EventSource 宿主路由会被 200 HTML 掩盖）；静态层加 route-miss 计数/连接页投影（无消费者，成本大于收益）。
- **`__DSH_BOOT__` 启动图清单**：构建链产出 `dist/manifest.json`（renderer 的 gen-boot-manifest.mjs），控制面在响应 index.html 时注入 `window.__DSH_BOOT__`（与 dsh-client-modules 的 parseBootManifest 契约一致；权威为 vendor `dsh-client-modules/src/protocol.ts`，`manifest.ts` 仅为 re-export facade）：

```ts
interface WebBootGraph {
  rev: string // 全图一致性锚（sha1-12；= shortHash(JSON.stringify({entries, batches}))，覆盖各行全部字段与 batches）
  entries: {
    id: string // 条目名 == 包名（插件注册键）
    url: string // bundle 端点：宿主行 = combo 'plugins/??<id>/client.js&rev=…'；chamber 复合 manifest 行 = 裸 URL（无 ?rev= 查询串，见下）
    rev: string // chamber 复合 manifest：bundle 内容哈希（sha1-12）；宿主图 extra 行：文件 metadata hash（mtime/ctime/size，推导见 09 §3.5/§5）
    inject?: string[] // 工厂须先到达的依赖包行（缺席 = 无依赖）
    external?: string[] // 本行向模块表请求的非基线 specifier（缺席 = 无）
    immediately?: boolean // 一阶段预取标记
  }[]
  batches: { // 初始 combo 描述符：每个 entry 恰属一个 batch
    phase: 'bootstrap' | 'application'
    url: string
    rev: string
    entries: string[]
  }[]
}
```

- **parseBootManifest 消费**：派生 `modules[]`（模块表预取视图）与 `plugins[]`（entry 组合视图）；chamber chrome 与 dsh 原生 ui-* 的组合图在宿主侧（v4 单 entry：`@dsh-chamber/app` composite bundle，自注册进 `window.__ModuleLoader__`）。
- **每实例宿主图额外 entry 另取**（[09-client-plugin-runtime-loading.md](../client/09-client-plugin-runtime-loading.md)）：boot 时前端经反代（`/api/i/<id>`）调 chamber host 包 `@dsh-chamber/dsh-chamber-seed-client-graph` 的 Remote `clientGraph/graph` 取该实例宿主组合的客户端插件 boot 图，按 `CHAMBER_COVERED_IDS` 去重、预加载剩余 bundle、经 boot.ts `extraRows` seam 合并进 boot rows（详见 05 §6 / 09 §3.5）。
- **bundle URL 约定**：vite 产物 `/assets/chamber-<hash>.js`（**裸 URL，无 `?rev=` 查询串**：查询串会造成双模块记录——加载延迟 chunk 时二次执行入口 bundle、延迟 ui-* 族不注册；文件名哈希已是不可变标记）。gen-boot-manifest 按 `assets/chamber-*.js` 模式定位产物；vendor 图行 url 就是上方 combo，`/plugins/<id>/client.<chunk>.js?rev=…` 是 package-local chunk 路由、仅为参考——wire 只要求 id/url/rev 为字符串。
- **N-ctx**：每个实例一个 AppWebEntry（05 §4）；实例流量全部经 `/api/i/<id>/*`（03 §3）；侧栏会话行点击 → 经 `AppWebEntry.runtimeCtx` 分发打开动作（05 §2/§4）。

## 6. 数据模型

| 载体 | 路径 | 内容 | 权威方 |
|---|---|---|---|
| JSON 单行 | `<stateDir>/catalog.json`（缺省 `~/.dsh-chamber`，`$DSH_CHAMBER_STATE` 覆写） | `{schemaVersion: 2, revision, connections: [{connectionId, kind, label, accentColor}]}`；status/dshPort/error 仅由当前 PlaneHandle 投影到 wire | 控制面（03 §2.1） |
| JSON 注册表 | `<userData>/ssh-instances.json`（桌面主进程） | 远程实例 `{id, kind, transport, label, host, user, sshPort, remotePort, serviceName, remoteDshHome, insecureHttp, spkiPin}`（schema v2 以 03 §2.2 = 17 §9.1 为准；凭据不进注册表，`sshPasswordSet`/`tokenSet`/`passwordSet`/`secretStorage` 为主进程实时非秘密投影） | 桌面主进程（03 §2.2） |
| JSON 每进程一文件 | `…/managed-dsh/<pid>.json` | `{pid, ownerPid, ownerInstanceId, port, binary, profile:'web', source, startedAt}` | 控制面（02 §3.3） |

- **原子写协议**（catalog.json）：同步 write-through + 随机 O_EXCL temp + file fsync + rename + parent fsync，失败向调用者抛出。rename 后 parent fsync 报错时，exact readback 证明目标 revision 已在线则内存保留（错误仍返回，durability unknown）；未在线发布才回滚。损坏 → 回退备份并进入显式 recovery 态；主文件缺失且 backup 损坏也 fail-loud，绝不覆盖证据或冒充空行（03 §2.1 同款）。
- **owner 边界**：JsonStore 的 revision/rename 非跨进程 CAS；本进程 mutation 串行，多 control-plane 同 stateDir 的 metadata 并发仍按 03 §2.1 的 last-writer-wins 残差（不下沉 stale pidfile lock 到通用 store）。

## 7. 边界与未决问题

### 7.1 反代响应头白名单演进

上游若引入新必需响应头，需同步 03 §3.4 与本文 §4.3（一处契约两处表述，变更必须两处一致）。

### 7.2 `__DSH_BOOT__` 与 dsh 版本漂移

manifest 形状随 dsh parseBootManifest 契约（vendor 源码为准）维护；构建链变更见 05 §6（pnpm + 符号链接 + `assets/chamber-*.js` 产物）。
