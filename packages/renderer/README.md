# @dsh-chamber/renderer

**源码复用自建**的 dsh 官方前端（设计 [09](../../docs/design/client/09-client-plugin-runtime-loading.md)、[19](../../docs/design/client/19-notifications.md)）：把官方 web shell 编译进 chamber 自己的入口，在一个页面里以 N 个 cordis context 承载 N 个来源的 shell。

## 契约与边界

- **一个页面一个复合入口**：控制面只注入 chamber 自己的 `__DSH_BOOT__` 行；各实例的额外行由该实例自己的宿主图（`clientGraph/graph`）取回、按 covered 集合过滤后在 `AppWebEntry` 构造前预载（`host-graph.ts`）。行内 `url` 是上游 rc.8+ 的**单 id combo 形态**（document-relative `plugins/??<id>/client.js&rev=<rev>`；0.1.6 及更早为宿主根相对，两种形状都接受；`rev` 是缓存一致性锚，不是内容哈希）；图中的 multi-id combo BATCHES 被合并**忽略**（只读 `entries`）。
- **每实例作用域（第三方 client 插件契约 v1，design 09 §4）**：`chamberInstanceId` / `chamberBasePath` / `chamberTransport` / `chamberSourceFingerprint` 逐入口注入；`chamberBasePath` 恒为 `/api/i/<id>`（无尾斜杠），第三方 `dsh.client` 插件用 `ctx.get('chamberBasePath')` 读它并拼自己的宿主路由，缺失 = 原生 dsh 页面、按 origin root 原样请求；Swift 托管远端另向仓内载波和装载适配器提供带来源指纹的内部路径。详见 [design 09 §4](../../docs/design/client/09-client-plugin-runtime-loading.md#4-信任模型与边界)。
- **不做第二套 UI**：聊天/会话/设置/插件清单等界面全部来自官方前端；本包只做入口装配、来源编排与边沿投影（通知边沿：`notifications/edges.ts`）。
- **文档级全局是已知风险面**：单一 renderer 文档下 body portal 等全局共享（逐条登记在 owning design 的「已知限制」段与 [TODO](../../docs/progress/TODO.md)）；document `drop` 曾属该族，现由两条构建期 vendor 补丁按 drop 落点所属视图做 intake containment（design 25 §5.7）。`<html lang>` 已由页级归属器持有（`src/page-language.ts` + `src/locale-ownership.ts`，design 06 §4.6「页面语言归属」），不再属于该清单。
- **vendor 补丁是构建期精确文本重写**（`scripts/vendor-patches.mjs` 是补丁清单与锚点数的单一来源），永不写 vendor 源码；`verify-vendor-patch-applied` 在构建链上验证命中；每条补丁声明 `retireCheck`（上游修复形态）或 `noRetireForm`（无可断言形态的理由），C9 据此区分 `retire-candidate` 与漂移。

## 构建与检查

`pnpm run build:renderer`：**步骤与顺序单源 = `packages/renderer/package.json` 的 `build` 脚本**（本文不复述第二份清单）；现行链 = gen-typert-remotes → vite build → `assert-client-version-inline`（客户端元数据 define 生效断言）→ gen-boot-manifest → `check-chunk-budgets` → vendor 补丁校验（产物 `packages/desktop/dist/web`）。
