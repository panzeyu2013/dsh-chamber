# 03 · 连接模型与每实例通用反代

> 本地实例 = 控制面 catalog 单行；远程实例 = 桌面主进程注册表。两者都经每实例通用反代 `/api/i/<id>/*`（HTTP/WS/SSE 全量透传）被前端 N-ctx 消费。远程连接模型的权威定义在 [17-server-side-gateway.md](../gateway/17-server-side-gateway.md) §2（kind × transport × 认证 × 通道四维正交）与 §9.1（注册表 schema），本文 §2.2 的 schema 即其当前形态。控制面/桌面契约见 [05-connection-manager.md](./05-connection-manager.md) §7；管理 REST 与数据文件见 [04-control-plane-api-data.md](./04-control-plane-api-data.md)；宿主进程托管见 [02-host-management-deployment.md](../runtime/02-host-management-deployment.md)；安全不变量见 05 §8。

## 1. 目标与范围

### 1.1 目标

1. 统一连接模型：本地实例一条 catalog 行、远程实例一条桌面注册表行，两形态边界清晰，控制面 catalog **绝不 seed 远程实例**。
2. 每实例同源反代：`/api/i/<id>/*` 全量透传（任意 HTTP 方法 / WS upgrade / SSE），是前端 N-ctx 访问自己实例的唯一通道（05 §1/§7.1）。
3. 反代是诚实失败面（无隧道 503，fail-loud）；v1 无认证门禁（匿名可达，仅 loopback 监听）。

### 1.2 范围

- **in**：本地 catalog 单行的 schema 与 CRUD 语义；远程注册表（`ssh-instances.json`）schema 与 IPC 契约；每实例反代的路径映射、失败与收敛语义。
- **out**：宿主进程托管（02）；管理 REST 端点全表（04）；连接认证、凭据与审计（17 §7/§13.4）；隧道与 systemd 实现（desktop transport-manager / ssh provider），本文只定其契约边界。

### 1.3 连接模型边界（移除项）

- 无 project / 绑定 / 适配器 / broker / 会话索引：catalog 多行、kind 分支、lease 生命周期、session-index 全部移除；会话业务归 dsh 前端 runtime（N-ctx，每实例一个完整 dsh shell）。
- 远程实例不再经注入适配器 seed 控制面（连接注入适配器 / broker / 绑定均移除），处置映射见 01 §4/§5。

## 2. 连接模型

### 2.1 本地实例：控制面 catalog 单行（connectionId 'local'）

文件：`<stateDir>/catalog.json`（缺省 `~/.dsh-chamber`，`$DSH_CHAMBER_STATE` 可覆写；04 §6）：

```jsonc
{
  "schemaVersion": 2,          // CATALOG_SCHEMA_VERSION
  "revision": 7,               // 每次持久化递增（原子写协议，见下）
  "connections": [
    {
      "connectionId": "local",
      "kind": "local",
      "label": "Local dsh",
      "accentColor": "#1a1a2e"
    }
  ]
}
```

- **单行固定**：`local` 恒存在、不可删除（DELETE = 停止实例，§2.1.1）；无 kind 分支、无 projects 子表——「本地实例」就是唯一一行。
- **status / dshPort / error 只在 wire 投影**：由当前 PlaneHandle 内存状态派生，从不写回 catalog；文件只持久化 `label / accentColor`（用户可改项）。legacy 行的运行态字段加载时剥离，避免第二个 control-plane 用 stale lifecycle 覆盖共享元数据（01 §5 原则 4）。
- **原子写**：同步 write-through 事务 + 随机 O_EXCL temp + file/parent fsync + rename；普通失败回滚并向调用者抛错；rename 已在线但 parent fsync 报错时以 exact readback 保留在线 revision、仍向调用者报告 durability unknown。损坏 → 大声失败（绝不冒充空行）并从备份恢复（04 §6 同一协议）。
- **跨进程边界**：单个 JsonStore 只串行本进程事务，revision 不是文件系统 CAS；共享同一 stateDir 的两个 control-plane 同时改 label/accentColor 仍 last-writer-wins；高可靠多 writer 需另行批准 kernel-backed 跨平台锁 + 锁内 reload/字段 intent，不能用可陈旧 pidfile/mkdir lock 冒充。

#### 2.1.1 CRUD 语义

模型视角：`local` 恒存在、不可删除（`DELETE` = 优雅停止实例，02 §3.7，行保留）；`POST /api/connections` 仅接受 `kind:'local'`（幂等启动，远程实例不在此面）；`PATCH` 只改 `label / accentColor`；`status / dshPort` 是运行态投影。端点、请求/响应与幂等细节以 04 §3.2 为准。

### 2.2 远程实例：桌面主进程注册表（`ssh-instances.json`，schema v2）

- **位置与所有权**：`<userData>/ssh-instances.json`，由**桌面宿主进程**（Electron 腿 `main.ts` / Swift 腿 sidecar 的 transport-manager + 实例注册表；Windows Electron 见 design 23，macOS Swift 见 design 25）读写；**不进控制面 catalog**（05 §1）。
- **schema v2**（17 §9.1 同源；05 §7.4 的 IPC spec 同源）：`kind` 是目标类型（dsh|gateway，17 §2.1），`transport` 独立成维（ssh|http，开放联合，provider 按 transport 注册，17 §2.2）：

```jsonc
{
  "id": "dsh-inst-7",            // 反代 id = dsh-<id>（ssh-<id> legacy 映射保留，17 §2.2）
  "kind": "dsh",                 // 目标类型：dsh | gateway（kind 决定目标语义，17 §2.1）
  "transport": "ssh",            // 传输：ssh | http（开放联合，17 §2.2）
  "label": "home-server",
  "host": "192.0.2.10",          // 文档保留网段占位（RFC 5737）
  "user": "root",                // transport=ssh 时必填
  "sshPort": 2222,               // SSH 守护端口（null = ssh 默认 22 / config Port）
  "remotePort": 30800,           // ssh 隧道远端端口 / http 直连端口（02 §3.9 部署参考；
                                 //  dsh 缺省 30800 / gateway 缺省 30801，17 §2.2）
  "serviceName": "dsh-chamber",  // ssh 时：远端 systemd 单元（dsh.service /
                                 //  dsh-chamber-gateway.service；null = 不托管起停）
  "remoteDshHome": null,         // 远端 dsh home（$DSH_HOME），插件同步/seed 的远端路径基准
                                 // （null = ssh 默认 home；白名单见 13 §7.2）
  "insecureHttp": false,         // transport=http：true = http 明文（缺省 false = https，17 §9.1）
  "spkiPin": null,               // S23 可选 SPKI pin：hex sha256 of SPKI DER（^[0-9a-fA-F]{64}$）；
                                 //  仅 gateway+https 有效，http 明文拒绝（17 §9.1）
  "dshChamber": {                // 宿主内部元数据：spec 之外的命名空间键（页面永不提交、旧读者忽略）
    "manualDisconnectSessionId": "9f2c…"   // 本应用会话内被手动断开的行；换会话作废
  }
}
```

- **行内宿主元数据（spec 之外）**：行对象可带 `dshChamber` 命名空间键（当前字段 `manualDisconnectSessionId`），由注册表唯一写者读写在**同一次整文件原子写**里（与行同生共死，删除即随行消失、同 id 重加无意图）；它不进 `TransportInstanceSpec`、不经 provider 白名单、不出现在 `listInstances()` 的 spec 投影。加载对旧行/未知键宽容：缺字段视为无意图、形状坏只丢该字段（不丢行、不计入 `droppedCount`），新版本写、旧版本读者忽略。
- **连接意图语义**：`manualDisconnectSessionId` 记录「本应用会话内用户显式断开了这一行」；值不等于当前应用会话 ID 即作废（完全退出重开 = 新会话 = 默认连接，同会话 sidecar 重启保留）。意图只由注册表唯一的意图写入口设置/清除，写盘失败时内存保持用户事实并 loud 报告（volatile，跨重启不保证）；名册 degraded/incomplete 时拒绝写盘，但内存意图照常生效（volatile）且显式动作当次生效。它是**用户意图**而非 liveness：不改变隧道/服务的实时判定口径。

- **注册表写入原子性**：renderer 提交完整候选集；任一条目非法、kind 不匹配或 id 重复时，主进程在写盘/断连/内存替换前拒绝**整个**候选集，原文件、运行中隧道与内存注册表均不变。只有启动加载旧文件时容错恢复：非法/kind 不匹配/重复条目响亮告警后丢弃（重复 id 首胜）。写路径不得复用加载路径的「尽量恢复」语义，否则一次非法编辑会静默删掉既有主机；现行 add/edit 只走精确单行 `desktop_ssh_save_connection`，bulk `instances_set` 为 exact no-op-only，该原则仍约束主进程规范化与 metadata-last 提交。
- **凭据不进注册表**：`sshPasswordSet`/`tokenSet`/`passwordSet` 是主进程凭据存储的实时**非秘密投影**（`instances_get` 读时合并，仅供 UI「已设置」提示；secret 值绝不回填）。凭据 retarget 按域比较而非复用 transport 全字段：gateway auth 绑定 kind+host+remotePort，SSH password 绑定 host+user+sshPort；元数据与三凭据由主进程单次补偿事务保存（17 §9.1）。两类 durable mirror 把 binding 与 secret 同次原子写，读取/注入时复验当前 registry，故 secret→registry 两次 fsync 间崩溃只会隐藏新值，不会把它发给旧目标。同 id 新增/进入/离开/retarget 留空也会强制 clear/rebind，防止半事务 secret 复活；非当前 schema 的凭据文件（旧 v1/v2 或无版本）fail closed、保留为 `*.corrupt` 并要求重录（无就地迁移）。
- **输入契约**（17 §2.2/§9.1）：registry 载入、保存 IPC 与 provider 选择都要求条目自带当前 `kind`+`transport`；pre-v2 形状不再就地映射（旧行在载入时响亮丢弃）；source id 的 `ssh-` 前缀保留 legacy 兼容映射（deep link 可用）。
- **生命周期（transport=ssh）**：SSH 隧道（`ssh -N [-p <sshPort>] -L <localPort>:127.0.0.1:<remotePort> <user@host>`，sshPort null 时不传 `-p`，走 ssh 默认/config）+ systemd exec（`start/stop/is_active`，固定 argv `systemctl <action> -- <serviceName>`，serviceName 校验 `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`、首字符必须为字母或数字；复用 host-logs 的 RING_BUFFER 日志环与 AUTH_FAILURE_PATTERNS）。
- **生命周期（transport=http）**：无子进程——直接 http(s) 访问目标端点（17 §2.2/§9.2）。
- **phase 投影**：隧道 / 服务 / 直连状态 → `idle / connecting / ready / degraded / error` 投影给 renderer；**隧道 URL 与直连端点 URL 永不进 renderer**——renderer 只见 localPort / phase 投影（05 §7.4；直连端点仅主进程持有，17 §9.3）。
- **连接/exec generation**：`serviceName` 与 `remoteDshHome` 的编辑同时属于 transport 与 exec identity 变化（字段集单源 = `packages/desktop/credential-identity.ts`）。主进程先提升 generation/`execEpoch`，撤销旧 live transport、重连/探针与全部 exec child（SIGTERM→SIGKILL），再按旧连接是否非 idle 决定以新参数重启；多步 exec 每次下一次 spawn 前复验 generation，迟到日志、状态投影、`serviceActive` 与结果都不能跨代提交。kind/serviceName 变化还会把旧 `serviceActive` 复位为未知。
- **逻辑来源身份（proof 与退役的唯一口径）**：`packages/desktop/credential-identity.ts#logicalSourceIdentity` 是「两个 spec 是否同一来源」的唯一分类：gateway = `kind + host + remotePort`（SSH 登录与 SSH 守护端口只是到达机制），dsh = `kind + host + user + sshPort + remotePort`（user/sshPort 就是目标身份）。通知 proof 轮换、renderer 来源退役（`retiredIds`）与 `sourceRetire` 维度只由它派生；传输机制本身（`transport` 字、gateway 的 user/sshPort、scheme/SPKI）不是来源身份——SSH↔HTTP 改绑重建传输与壳但保留来源历史，同 gateway 换 SSH 账号也不轮换 proof。凭据域绑定复用同一身份（gateway 凭据 = kind+host+remotePort，SSH 密码 = host+user+sshPort）。
- **名册变更集（`RosterChangeSet`）**：一次权威保存/删除先在注册表内算一个纯函数差分（`packages/desktop/roster-change.ts#computeRosterChangeSet(before, after)`），随后每个后果只由自己的维度驱动，消费者不各自重列身份字段：

| 维度 | 触发（同 id 编辑 / 删除） | 消费者（宿主侧后果） |
|---|---|---|
| `displayOnly` | 仅 label 变且无其它维度 | 安装新行，不 teardown、不轮换 |
| `transportRebuild` | live transport identity 变 | 断开旧隧道代并重建 |
| `execRevoke` | exec identity 变（endpoint/service/home/transport） | 撤销在途/排队 exec 与 provider 投影 |
| `sourceRetire` | 逻辑来源身份变，或行被删除 | proof 轮换、通知 incarnation 与壳退役（`retiredIds`） |
| `bootCapability` | `transport` 字变且来源未退役 | 壳按新 carrier 重挂（不退役来源） |
| `forwardRevoke` | 旧 ssh forward 腿失效：离开 ssh、ssh 端点或转发端口变、kind 变、删除 | 释放该来源的 forward 租约与别名命名空间 |
| `seedRevoke` | operational fingerprint（endpoint + serviceName + remoteDshHome）变 | 撤销 chamber 宿主包 seed 归属 |
| `seedReseed` | dsh×ssh 目标 service/home 改且已完成 seed | 就绪后重新 seed 一次 |

- **forward 退役只由 `forwardRevoke` 驱动**：service/home 编辑走 `seedRevoke`/`seedReseed` 并重建传输，**不**撤 forward 租约；HTTP scheme 与 SPKI 也不是 forward 事实。删除、离开 ssh、ssh 端点或转发端口变化才释放 forward 子进程与别名命名空间。
- **IPC 白名单**（renderer ↔ main，preload 限定）：全集见 05 §7.4（另含插件编排面 `desktop_ssh_plugin_*`、`restart_service`、`seed_host_graph`、`status_changed` 等，不再枚举）。`desktop_ssh_save_connection` 是 add/edit/非空凭据写的唯一入口；删除只走精确 id-addressed `desktop_ssh_delete_connection(id)`（不存在 id 为幂等 no-op）；三个 legacy 单项 setter（`desktop_ssh_set_password` / `desktop_gateway_set_token` / `desktop_gateway_set_password`）均只接受 clear（主进程内存 + 0600 文件兜底，05 §8 例外）；`desktop_ssh_config_list`（`~/.ssh/config` 自动发现，非秘密投影：alias/hostName/user/port；IdentityFile/ProxyCommand/凭据材料绝不投影 renderer；连接表单瞬时 write-only 凭据例外仍按上条事务处理）。
- **liveness 纪律**（01 §5）：隧道 / 服务事实只取「隧道相位 + systemd is-active」的实时判定，从不持久化「已连接」状态；用户显式断开是**意图**而不是 liveness 事实——它按应用会话记在行内元数据（见上），不被隧道/服务实时判定覆盖。
- **就绪验证**。隧道接受 TCP 连接后，provider 的 `verifyUp` 还要验证目标身份。dsh 目标使用[统一身份握手](../runtime/02-host-management-deployment.md#32-就绪探测与端口占用判定tcp-统一身份探针)的两种布尔方法，只有列表签名的旧服务显示检查或升级提示。Gateway 目标验证运行时状态标识。认证头由目标类型决定，见 [Provider 探针矩阵](../gateway/17-server-side-gateway.md#92-provider-结构)。
- **确定性失败默认免重试**：目标应答了探测但证明不是（兼容的）目标（HTTP 非 200 / 错误信封 / 版本过老）→ 验证结果带 `terminal` 标记，第一次失败即落 error 终态（重试无法改变应答）。仅 provider 显式声明 `terminalRetryable`（仅「远端 dsh 版本/身份不匹配」的滚动升级窗口）例外：仍落 error + 修复提示，按滚动升级窗口上限慢重探自愈（具体时长与提示措辞由 locale/单一来源承载，不在此列档位）；远端代次门复用同一窗口：命中 `previous` 的每次失败都按该上限重探，远端升级后下一次复探命中 `current` → ready，连接页红态与 `hostArm` 一并清除（`requiresUserAction:false`、`userActionKind:null`）；凭据/配置拒绝（gateway 401/403/421、口令拒绝、非 dsh 应答）永不设该位。复探期 `phase=connecting` 但 `requiresUserAction`/`userActionKind` 保持，连接页提示不闪断。
- **UI 类别区分**：终态投影的 `userActionKind` 区分失败类别——`'auth'`（传输层认证/主机密钥/spawn）提示修复 SSH 凭据；实例层确定性失败按 provider `failureKind` 细分：`'instance-auth'`（远端 dsh 的 browser-auth 401：SSH 隧道正常，提示改用 Gateway 接入）与 `'endpoint'`（版本过旧/非 dsh 应答：展示「请检查或升级远端 dsh」）；gateway 目标保持 `'endpoint'`（其 401/403 是 gateway 凭据提示，由连接页的 `spec.kind` 分支给文案）。绝不把实例层失败展示成 SSH 认证失败提示。实例层 `'endpoint'` 再按投影 `hostArm` 分层：`hostArm:'previous'`（已证上一代宿主）→ 连接页展示代次提示 `generationActionHint`（「先升级远端 dsh；升级后本机将在滚动升级窗口内自动重试连接」，SSH 隧道与凭据无需修改），不再复用「版本过旧/非 dsh」的通用 endpoint 文案；`hostArm` 只随代次层终态出现一次（ready 与非代次失败一律清空），`logSummary` 只保留技术判词（不重复修复动作）。提示措辞的 zh/en 单源 = `dsh-chamber.settings.connections` 的 `generationActionHint`。
- **SPKI pin 的 pre-write 门**：gateway+HTTPS 配置 pin 时，桌面登录/探针与控制面 HTTP/WS 反代都必须在 TLS `secureConnect` 后先匹配 peer SPKI，匹配前不调用请求 `write/end`、不发送 HTTP/WS handshake/header/credential/body 等任何应用层字节；mismatch 显式失败，目标服务看不到请求。无 pin 的标准 CA 路径不改变。
- **两段式重连**：瞬时失败先走**快速有界突发**（半开 jitter 指数退避，1s→30s，至多 N=5 次），突发耗尽落 error（诚实红态）**但不停摆**——进入**慢速周期重探**（已连接隧道掉线后的 90 秒恢复窗内，默认以 12 秒为慢探基准。窗口过期或冷连耗尽后用 60 秒基准。每轮新建隧道，周期重探无次数上限，延迟带 ±20% 对称抖动）。瞬时故障是时变的（网络恢复、远端重启、服务拉起）；error 终态只属于终态失败（认证 / spawn / 确定性验证——failTerminal，默认不自动重试；仅 `terminalRetryable` 的升级窗口例外）。 [网络恢复 §3.1](27-network-io-resilience.md)
- **就绪窗口一次性延展**：到 ready 期限时 ssh 子进程仍存活且无认证/主机密钥失败（post-KEX 认证/LDAP/转发建立；ConnectTimeout 只覆盖建连、banner 与初始 KEX）→ 允许再延一个窗口后再判失败；TCP/KEX 黑洞通常由 ConnectTimeout 结束（不延展），DNS/配置求值等不受其约束的挂起可能吃一次延展。
- **手动与自动的边界**：手动 connect/disconnect 取消在途慢速重探；成功即 ready 并清零计数。用户选择来源后，页面根据已提交的来源向 sidecar 对账，sidecar 可提前合格的既有重试，慢速重探是自动兜底。**手动断开的意图只在当前应用会话内有效**：显式连接（覆盖层/设置页的 Connect → 精确 IPC → 主进程显式组合）清意图并连接；点击来源/打开会话的 `当前来源恢复对账` 只处理 error/degraded，不得顺手连接 idle 行。名册 degraded/incomplete 时意图写盘被拒绝（内存生效 + loud 告警，跨重启不恢复）——不可信名册不得洗成权威。

**被否方案（终态自愈）**：永久闩锁（升级窗口只能手动恢复）；对全部终态每 5min 复探（会向 gateway 401/403/421、口令拒绝等确定性拒绝重发凭据）；按 `failureKind==='protocol'` 判可重试（403 与 404 同类、口令拒绝也是 protocol+terminal）。取 provider 显式 `terminalRetryable` + 滚动升级窗口上限（档位不在此列）；凭据/配置拒绝永不设位。

**被否方案（行内元数据、来源身份与名册变更集）**

- **把意图放进 `TransportInstanceSpec`**：两个 provider 的 `validateSpec` 是白名单闭包，未知字段每次 load/save 被静默剥掉；且 `connection-save.ts` 用 `JSON.stringify(saved) === JSON.stringify(proposed)` 判「registry refused」，宿主回填字段会让每次编辑 100% 失败。拒绝，改用 spec 之外的行内命名空间键。
- **独立 intents 文件 / 渲染端存储**：独立文件会造第二个写者与跨文件原子性；渲染端存储会被页面重载清空（今天手动断开全部复活的根因）。拒绝，意图与行同一次原子写、由宿主唯一写者持有。
- **把 `transport` 纳入逻辑来源身份**：SSH↔HTTP 切换会轮换 proof 并退役来源、清 durable 通知历史，与「保留来源历史」直接冲突；gateway 的 SSH 登录也不该算部署身份。拒绝，机制只驱动 boot capability/transport rebuild。
- **沿用 exec/live 身份并集撤 forward**：service/home 编辑会误撤仍有效的 forward 租约；改为单列 `forwardRevoke` 维度、由它唯一驱动 forward 退役。拒绝并集。
- **给 `instances_changed` 推送加「壳重挂」字段**：推送载荷无门能锁（shim 重建对象并丢弃未知字段），且真值在完整快照提交期已齐全（旧行 + 权威行）。拒绝，换代只在提交期差分决定。

### 2.3 两形态对照

| 维度 | 本地（local） | 远程（dsh-<id> / gateway-<id>） |
|---|---|---|
| 权威位置 | 控制面 catalog 单行（§2.1） | 桌面主进程注册表（§2.2） |
| 进程所有权 | 控制面 spawn / reaper（02） | 远程 systemd（ssh provider exec）；http 直连无子进程（17 §2.2） |
| 反代目标 | 本机 web profile `127.0.0.1:dshPort` | 隧道 localPort / 直连端点 origin |
| 实例 id（`/api/i/<id>`） | `local` | `dsh-<id>`（ssh-<id> legacy）/ `gateway-<id>`（17 §9.3） |
| 管理面可见性 | `/api/connections`（04 §3.2） | 不可见（renderer 经 IPC 投影） |

## 3. 每实例通用反代（/api/i/<id>/*）

### 3.1 挂载与路径映射

- 控制面挂载 `/api/i/<id>` 前缀；`id ∈ {local, dsh-<id>, gateway-<id>}`（`ssh-<id>` 为 legacy 兼容段，17 §2.2/§9.1；connectionId 由 `${kind}:${id}` 派生，17 §9.3）。
- transport 注册在写入路由表前校验完整 origin/协议与目标类型：隧道目标只能是无 userinfo/path/query/hash 的 loopback HTTP；gateway 直连可为经边界评估的 HTTP(S)，HTTPS pin 在任何应用字节写出前验证。未知协议/target kind 必须 fail-loud。
- **HTTP 全量透传**：任意方法（**无方法白名单**——05 §1），保持 method/body/headers；**WS upgrade** 直通（上游 Typert Remote 流复用 `/api/remote.mux`；WS 路径集是白名单 `WS_STREAM_PATHS`，非流路径 404）；**SSE 直通**（`text/event-stream` 响应不缓冲、不逐条解析、不重封装）。
- **前缀剥离后转发**：剩余路径锚定到实例的 `/api` 根——实例只认 `/api` 前缀（dsh connection 的 node half 以 `API_PATH = '/api'` 注册整棵路由树，其余路径 webserver 404）。前端连接客户端 base 路径参数化（05 §6，唯一 dsh 源码修改面）保证全部 RPC/WS 路径落在该前缀下：

```
POST /api/i/<id>/api/session.list  → 实例 POST /api/session.list
WS   /api/i/<id>/api/remote.mux    → 实例 WS  /api/remote.mux
```

- 反代不改写上游内容；**认证头按 kind 白名单注入（17 §9.3）**：**dsh 目标禁注入**——实例信任栅栏由 loopback + trusted-host 满足（02 §2.1），Host 头保持实例自身 `127.0.0.1:<port>`（与 `--trusted-host` 一致）；**gateway 目标 0..2 个**可注入头（`Authorization` Bearer / `Cookie` `dsh_gateway_session`），白名单逐项校验、绝不允许其他头；Cookie 按 scheme + 可选 remote `Host` authority + stable connection-target scope 隔离（不含隧道 localPort / 网络 baseUrl，见 05 §8），authority 只负责路由；session generation 与 current `cookie|bearer` auth proof + refresh epoch 阻止 invalidate/retarget/delete 后的迟到注册。密码型 gateway 若 Cookie/proof 消失且无已验证 Bearer fallback，注册 fail closed 重连，绝不静默变成 headerless；provider session hooks 必须 all-or-none；上游 Host 改写为目标 origin（ssh 隧道 = loopback origin；http 直连 = 用户配置的 http(s) origin，非 loopback 放行——穿透由用户自建，SSRF 面 = 用户配置面，17 §13.4）。

### 3.2 可达性（v1 无认证边界）

- `/api/i/*` 与管理面 `/api/*` 对获准来源**匿名可达**：无登录会话 cookie 门禁；来源门禁 = Host 必须为规范 loopback authority、Origin 必须与当前 `scheme://Host` 精确同源或命中显式开发 allowlist（其他回环端口与 `null` 均拒绝，非法来源统一 403 `origin_forbidden`；完整定义见 **04 D2**），暴露面不变量 = loopback-only 监听（05 §8 安全不变量）。反代面 Host 门禁覆盖 DNS rebinding 读；静态壳（`/`、dist、`/assets/*`、`/manifest.json`）匿名加载，无敏感面。
- 控制面没有认证/审计中间件（`/api/auth/*`、`/api/audit` 不是控制面路由）——**该匿名边界只约束普通 loopback 控制面**；gateway 部署的认证边界、请求策略与 401/403/421 分类见 17 §6/§7.3。

### 3.3 失败语义（fail-loud）

- 实例传输失败**绝不伪装成空成功**：无隧道/不可服务（本地状态 ∉ `{ready, degraded}`，见 02 §3.5）/**本地回收在途（admission 关闭）** → **503**（code `instance_unavailable`）；上游连接拒绝/超时 → 502 / 504 显式错误（脱敏，不泄上游 host:port）；实例 id 未知 → 404。
- 错误码与响应形状的完整表见 **04 §4.2**（本文不再枚举）。

- **终止归属**。下游取消、上游失败和超时共用一次终止判定。先发生的下游取消只释放资源，不记传输故障，也不触发恢复。迟到的响应和销毁引发的错误不能重新计时或重复计数。上传和响应（含 SSE）收到数据时只刷新当前阶段的空闲计时器，固定总时限不延长。
- **Rejected alternatives**。按底层错误逐个计数会把同一次超时重复上报。每块数据都销毁再创建计时器会给繁忙流增加分配开销。

### 3.4 响应收敛与体积上限

- **响应头白名单**：收敛上游头，防 hop-by-hop / 凭据泄露；完整列表见 **04 §4.3**（WS upgrade 101 所需头除外）。
- **体积上限与请求体两形态**：带可信 `Content-Length` 的请求体 ≤ 300MiB；未知长度/chunked 请求体 ≤ 32MiB（避免 chunks + concat 双份峰值）；响应体 ≤ 300MiB（与上游 dsh 的 300MiB 请求体上限 / 200MiB 图片准入对齐，见 pinned vendor `client/connection/http-bridge.ts`：200MiB 图片 base64 膨胀 ~267.7MiB 后仍留余量；超限 → 413 / 取消上游流，显式而非截断静默）。
- **streaming 门槛**：声明长度 >8MiB 的请求体走 streaming（生产默认开，`DSH_CHAMBER_PROXY_STREAM_BODY=0` 回退；阈值 8MiB 可注入）：不预留缓冲、`content-length` 原样透传、上游头窗在 `finish` 后才启动；≤8MiB 声明与 chunked/无声明体仍整体缓冲。
- **buffered 时限**：分片空闲超过 30s → 408 并取消底层请求 iterator，不能用慢速上传长期占用代理槽位；缓冲路径另有 size-derived 的**体总预算** `proxyInboundBudgetMs(bytes) = clamp(max(60s, bytes/128KiB/s), 60s, 30min)`；streaming 用首字节窗 + 单笔总预算（派发前上游静默为 504 `upstream_timeout`，已派发后的体窗到期为 408）。
- **入站头窗与 Node 兜底**：Node `headersTimeout`/`requestTimeout` 均为 31min，只作死手（有效死线 = `max(headersTimeout, requestTimeout)`，扫描周期取构造期 `connectionsCheckingInterval`=5s）；真实 10s 头窗由应用层连接计时器执行（upgrade 清除、keep-alive 响应 `finish` 后重臂）。
- **请求头收敛**：剥离 cookie、authorization、proxy authentication、客户端 `content-length` 与 hop-by-hop framing；代理完成有界缓冲后，仅按实际接收字节重建 `content-length`（streaming 路径例外：原样透传声明值）。
- **压缩协商边界**：请求侧只对两类必须 identity 的请求剥离 `accept-encoding` —— HTML 文档导航（`proxy-forward.ts` `isHtmlDocumentNavigation`；S0 注入前提）与 `Accept: text/event-stream` 的 SSE 请求（`acceptsEventStream`；传输层保险），判定入口 `requiresIdentityUpstreamEncoding`，取舍见 17 §8；其余请求把协商交给上游 gzip 中间件（响应白名单放行 `content-encoding`——压缩标签必须随行，浏览器才能正确解码；反代不经手压缩字节）。
- **进程级资源预算**：并发 HTTP ≤ 64、活动 WS ≤ 64、待完成 WS 握手 ≤ 16、所有 proxy owner 共享的进程级缓冲请求体预算 ≤ 300MiB。超额统一 503 `resource_exhausted`（并发准入拒绝另带 additive `details:{kind,scope}`：`http|long-rpc`、`ws|ws-pending`、连接软上限 `connection`；请求体缓冲预算那条不带 details），计数在断连/超时/错误/完成时幂等释放；每连接另有 HTTP 16 / WS 16 / 待完成握手 4 的准入，local 全局保留 1 槽，long-RPC 池 8（远端每连接公平份额 4，local 用满池）；这些值按 owner/连接隔离，避免单连接占满进程预算（更高并发需要拆连接或抬池）。**被否**：只保留 local 保留槽的 owner 级 8 池（旧形态）——一个远端实例可占满整池，另一实例的长命令只能 503。
- **连接软上限**：应用层 192 软上限（超出即写 byte-exact raw 503 + `Connection: close`，`details:{kind:'connection',scope:'global'}`，已拒绝 socket 上的流水线请求不再派发），Node `maxConnections=256` 只作静默硬帽死手；HTTP server 在路由前另设应用层 10s 头窗与 31min Node 死手、5s keep-alive。
- **非 SSE 空闲超时**：45s 空闲超时（每数据块重新计时；chamber Git mutation 预算 30s，更短窗会在 host 已提交后截断慢速 `git worktree remove` 为 504，见 08 §5）；SSE/已升级 WS 保持长连接语义。
- **长 RPC 豁免**：`POST` 且上游 pathname **精确命中** `LONG_RPC_PATHS`（当前 `/api/commands/execute`、`/api/archiveCleanup/purge`）的 unary RPC 改用 `LONG_RPC_UPSTREAM_TIMEOUT_MS`（30 分钟）作**保险丝而非 SLA**，替代 45s 空闲窗。这类端点的宿主业务没有上游时长上限（`/compact` → commands/execute → dsh-command-compact → dsh-compaction-basic 的 LLM 摘要无时长上限；chamber 归档清理 purge 为逐会话无上限 fs 删除、客户端预算 5 分钟，见 24 §5），进度经 mux 会话事件（或 24 的文档化 no-op + 幂等收敛）带外交付，HTTP 响应只是完成回执——45s 窗等于替仍在等待的客户端伪造断开并取消合法宿主工作。（实测：~62.7 万 token 会话的手动 `/compact` 在 45 001 ms 被代理切断，宿主记 `compaction/end {error: "DeepSeek request aborted by caller"}`）。结束条件由真实活性驱动：客户端断连 abort 上游（res close）；宿主 socket 死亡显式终结为 502（health/reaper 是实例级机制，不负责单请求终结）；wedged-but-alive handler 占一个有界请求槽直到保险丝或客户端断开。豁免名单刻意狭窄（POST + 精确路径，扩展须符合同一契约——git worktree 域宿主 mutation 有 30s 硬上限，明确不入列）；豁免命中与保险丝触发均有独立计数器（`longRpcRequests`/`longRpcTimeouts`，兼作名单活性探针）。任意长命令的治本方案是上游把 `commands.execute` 改为受理即回、结果经会话事件流交付（宿主非 chamber 可写范围）。
- **WS 握手取消**。等待上游 101 期间，HTTP 服务器升级后的套接字可在对端发来 FIN 时仅触发 `end`。`end` 与 `close` 都会终止握手、撤销上游请求、清理计时器并释放名额。放弃握手不计上游失败。超时、拒绝、成功和取消中只有首次结算生效，迟到的 101 直接释放。HTTP 请求对象自身的 `close` 可在解析完请求后立即触发，不能用它判定客户端已断开。
- **代理 WS 心跳**。实例代理和网关共享[拼接逻辑](../../../packages/control-plane/src/proxy-forward.ts)，只向浏览器发送免掩码 ping。[帧扫描器](../../../packages/control-plane/src/ws-frames.ts)从双方握手头后的剩余字节开始计数。宿主帧头或载荷未完整转发时，首个和周期 ping 均推迟至落在帧边界的下一次检查，关闭期间停发。完整分片之间允许插入控制帧。[心跳](../../../packages/control-plane/src/ws-heartbeat.ts)每 30 秒检查一次，只对实际发出的 ping 计一次未答即断。浏览器的 pong 与关闭码共用一次扫描。连续落在帧内的检查会延后浏览器半开检测，上游活性仍由宿主、传输探针与套接字负责，见 [14](../runtime/14-sleep-background.md)。
- **被否方案**。在任意 TCP 块之间注入 ping 会把控制字节写进同一帧的文本、压缩或二进制载荷。缓存整帧再写会增加大消息的首字节等待和内存占用。代理只跟踪帧边界，原始字节继续沿带背压的管道转发。
- **直连腿 TCP keepalive**：对**非 loopback 上游**（direct-http(s) 目标，判别轴为解析后 baseUrl 的 host，含 gateway 与 dsh 两种 kind）经 `instance-proxy` 启用 OS 级 TCP keepalive（初始空闲 30s；`tcpKeepAliveMsForUpstream`）——ssh 隧道腿恒为 loopback（由 ssh keepalive 覆盖）、本地腿不受影响；应用层上游心跳仍不存在（TCP keepalive 是内核层惰性探测；宿主侧 mux 另有 2s/2miss 心跳，见 14 §D4 与 vendor `api/gateway/stream-server.ts`）。业务列表长时间未变时，页面只读对账，传输活性仍由代理、宿主及来源各自的探针验证。
- **背压**：写路径 Node 双流适配（`res.write === false → waitForDrain`）；浏览器断连 → abort 上游（不泄漏 socket / 流资源）。

### 3.5 远程登录回调

[ADR-0011](../decisions/0011-trusted-remote-account-login.md) 允许两个桌面壳显式启用 `remoteAccountLogin`。本地 `GET /oauth/callback` 仍只到本地 dsh。远程登录由桌面控制面的 `POST /api/remote-login` 分配临时端口，独立网关和 CLI 默认不开启。请求的 Host、Origin 必须与当前页面回环地址和控制面监听端口一致，正文为空。打包的 Swift 页面使用 `localhost`，Windows 和开发态默认使用 `127.0.0.1`。`x-chamber-instance` 和 `x-chamber-source` 指定已注册的远端和来源指纹，`x-chamber-login` 取 `begin` 时返回临时 `origin` 与撤销用的 `nonce`，取该 nonce 时关闭对应监听；取 `verify:<nonce>` 时不关闭监听，向 Host 回调路径发送固定无效 code/state 的回调 Host 探测，仅当 Host 的回调处理器回答 400（其活动 attempt 的 callbackOrigin 与本监听 authority 相同）时返回 `200 {owned:true}`，其它应答或失败返回 `{owned:false}`/502，探测不携带凭据、不消耗授权且不记录参数。请求经过页面 HTTP 调度预算。

- 每个健康连接同时只允许一次，全局最多四次，最长十分钟。同一进程内关闭的回调端口在原有效期内不会重新分配给另一请求。仅允许 SSH 或 HTTPS。网关另须有令牌或会话，并通过[能力探测](../gateway/17-server-side-gateway.md#6-单一公网请求策略)。同 ID 重新注册、撤销连接或关闭控制面会终止旧监听。网关会话原地续期时使用最新凭据。
- 仅在 `127.0.0.1` 的系统分配端口接收 `GET /oauth/callback`，校验精确 Host、16 KiB 上限和唯一非空的 `code`、`state`。只转发这两项，丢弃浏览器 Cookie、认证头和多余参数。目标来自桌面注册表，转发时重新核对来源和健康状态。直连保留回调 Host，隧道沿用现有 TCP 或 Unix socket。网关按自身 authority 鉴权，已有 SPKI 固定值在发出凭据前验证。
- 目标 dsh 负责 PKCE、state 校验、换取和保存授权。错误 state 的 400 不消耗监听。只把指向官方完成页的 302 视为成功。浏览器收到本地固定纯文本结果，远端响应体、Cookie 和重定向地址不会传给浏览器。错误日志不记录回调参数。授权页与完成页限定官方平台地址。
- 所有权只由 Host 的回调 origin 绑定证明：客户端只有在确认返回的是新建的 `initializing` attempt、随后 `verify:<nonce>` 返回 `{owned:true}` 且授权页通过官方 URL 校验后才显示、打开或复制授权链接；加入既有 attempt、无法证明所有权或探测失败一律按忙碌/失败收口，不打开、不复制、不取消对方 attempt。未证明所有权的 attempt 不调用取消，由 Host 的尝试超时回收；已证明所有权的取消、离开当前视图或来源失效继续撤销请求并关闭监听。

#### 被否方案

上游回调路径固定，state 由 dsh 管理。共用控制面根路径并靠活动实例或最近一次请求分流会导致回调归属不确定。独立端口允许不同实例并发，且无需读取账号协议帧。

## 4. 与其他文档的关系

- [05-connection-manager.md](./05-connection-manager.md)：架构契约（路径 / PlaneHandle / IPC / 补丁面）——本文是其「连接模型 + 反代」的细化；§8 安全不变量（loopback-only；隧道 URL、私钥与代理配置永不进 renderer/日志；密码仅表单瞬时 write-only 输入且绝不返回/回填）。
- [04-control-plane-api-data.md](./04-control-plane-api-data.md)：管理 REST 全表（含 connections CRUD）与反代的 HTTP 形状——**04 §4 是反代错误码与响应头白名单的权威**（本文 §3 只保留原则并指向之）。
- [02-host-management-deployment.md](../runtime/02-host-management-deployment.md)：local 实例进程托管（本文只引用其状态投影与端口语义）。
- [17-server-side-gateway.md](../gateway/17-server-side-gateway.md)：远程连接模型的权威（kind × transport × 认证 × 通道四维正交 §2；注册表 schema §9.1；反代头注入规则 §9.3；凭据 / safeStorage / 审计 §12/§13.4；安全不变量 S21–S24 §17）。
- [08-git-worktree-plugin.md](../plugins/08-git-worktree-plugin.md)：长 RPC 豁免涉及的 Git mutation 预算；[24-archived-session-cleanup.md](../plugins/24-archived-session-cleanup.md)：archiveCleanup purge 的客户端预算与 no-op 契约；[14-sleep-background.md](../runtime/14-sleep-background.md)：WS/心跳契约。
