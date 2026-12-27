# @dsh-chamber/dsh-chamber-wire

宿主与客户端共享的中性 wire 契约（[design 24](../../docs/design/plugins/24-archived-session-cleanup.md) 的 `archiveCleanup`、[design 26](../../docs/design/client/26-page-channel.md) 的 page-channel、P1-A 的 `./session-state` / `./json-guards` / `./mux-frame`）：域名与方法名、参数表、帧形状与预算常量。零运行期依赖、无 I/O，源码由 seed 与客户端 bundle 内联。

## 契约与边界

- 共享协议字面量、类型、解析与事实索引。观察周期和事件处理由调用者管理，UI、状态机与执行面不进本包。
- 消费面以 [package.json](./package.json) 的 exports 为准。消费者使用包入口或已声明的子路径。
- 不新增运行期依赖，不引入 DOM / Node 专属 API。

## 主要模块

- `src/index.ts` — 汇总入口与跨域常量。
- `src/session-state.ts` / `mux-frame.ts` / `json-guards.ts` — 会话状态、mux 帧与 JSON 守卫的单源。
- [session-index.ts](./src/session-index.ts) 统一待决请求的查找和子代理后代计数，索引只包含投影字段。
- `archive-cleanup.ts` / `forward.ts` / `page-channel.ts` / `plugin-manifest.ts` / `plugin-row.ts` / `runtime-status.ts` / `net-budget.ts` — 各宿主域形状与预算推导。

开放项/已知限制见 owning design 的「已知限制」段与 [TODO](../../docs/progress/TODO.md)。
