## Intent

<!-- 解决什么用户/维护者问题？行为如何变化？ -->

## Non-goals

<!-- 哪些邻近行为刻意不在本 PR 范围？仅在范围明确无歧义时写 "None"。 -->

## Affected surfaces

<!-- 涉及哪些 packages、运行时、持久化/外部契约、用户可见状态？解释为何看似相关的运行时不受影响。 -->

## Repository guidance

<!-- 列出本次改动适用的 AGENTS.md 规则、相关设计/进度文档。解释每项为何适用及遵循的关键约束，不要只列文件名。 -->

| Guidance | 为何适用 | 改动如何符合 |
|---|---|---|
|  |  |  |

<!-- 契约类改动（设计契约 / 跨包边界 / 已发布行为）必须在所属 docs/design/0X-*.md 补一节
     「被否方案」：还考虑过什么、为什么没选它。这是**评审责任而非门禁**——没有脚本能判断
     替代方案是否被认真权衡，所以评审者必须检查本项；绿灯不代表它已满足。 -->

- [ ] 契约类改动已在所属 design 文档补「被否方案」一节；或本 PR 不含契约类改动
- [ ] 跨包能力边界：职责仍在 `AGENTS.md`「Runtime Boundaries」的唯一归属内，跨包依赖走既有 seam，未把执行面 / 事实权威带进 `control-plane` 或 renderer
- [ ] 新 prose 语义：完整命题（actor / 条件 / 模态 / 负面保证）保留，推理过程未写进结论
- [ ] 双语对（若改动）：中英结构一致且译文准确（`verify:i18n` 只证明结构与哈希一致，不证明译文）
- [ ] 文档与代码同一事实：命令 / 默认值 / 错误文案已按源码与运行时核对（不以旧文档为准）

## Validation

<!-- 逐项写明最终提交、平台、实际命令和结果。测试附 [test-evidence] 数字及 [test-skip] 原因，产物注明比对或重建结果。区分模拟、原生和未验证环境。 -->

| Check | Result |
|---|---|
| `node scripts/gates/runners/run-checks.mjs <static\|tests\|typecheck>`（跨面改动跑 `full`；升级类必须显式跑 `typecheck`） |  |
|  |  |

## Upstream touchpoint self-check

<!-- 改动含下列任一项 ⇒ 必须登记/刷新单一来源 scripts/upstream/registry/registry.json，并跑
     registry-views.mjs --write 重生成 docs/checklists/upgrade/upstream-touchpoints.md 的 GENERATED 块
     （漏登 = CI C1/C3 硬失败；手改生成块 = verify:registry 硬失败）： -->

- [ ] 无上游接触面改动（新增 `@deepseek-ai/*` 深导入、改 fork 副本、镜像 wire、新再生物、covered/assembly 行）——或已登记进 `scripts/upstream/registry/registry.json` 并重生成生成块
- [ ] `node scripts/upstream/verify/verify-upstream-touchpoints.mjs` 通过（若改动触及触点面）
- [ ] `node scripts/upstream/registry/verify-registry.mjs` 与 `node scripts/upstream/anchors/check-anchors.mjs` 通过（结构登记改动时；新锚点写 `path#symbol`）
- [ ] 运行期装载补丁不进 registry（design 09 §4）：若改/删 `packages/renderer/src/client-plugin-patches.ts`，在 PR 描述写清删除条件与每 pin 复核证据（`node scripts/upstream/verify/verify-runtime-plugin-patches.mjs --require`）
- [ ] 可选 profile 适配（`packages/renderer/src/profile-plugin-adapters.ts` / `profile-plugin-registry.ts`）：改动附 `node packages/renderer/scripts/verify-profile-plugin-adapter.mjs --package … --artifact …` 输出与逐条删除条件（框架-only 改动免做）；框架/设计/测试/checklists 不得把具体包名或版本写成语义（注册表是唯一数据面）；登记项须确认工厂体无一次性页面副作用（或已移入 apply），并附 `evidence.sha256` 与 `evidence.artifact`

## Risks and failure behavior

<!-- 覆盖相关失败、回滚、清理、兼容性、安全、性能、数据丢失、跨运行时问题。除非有具体理由，不要写 "None identified"。 -->
