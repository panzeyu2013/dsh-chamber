---
name: chamber-repo-hygiene
description: Use when auditing or cleaning repository redundancy in dsh-chamber (dead code, tombstone docs, reverse locks, compliance receipts, stale references, process codes, ledger-style registries), or after a user ruling that deletes/skips a feature; gives the type-based scan, keep/remove judgment and the validate-and-restore flow distilled from iterative red-team rounds.
---

# chamber-repo-hygiene

冗余清理与重构审计的执行流程。规则本体仍以根 [`AGENTS.md`](../../../AGENTS.md) 与 [`docs/AGENTS.md`](../../../docs/AGENTS.md) 为准；本 skill 只写「按类型找、按判据留、按证据收」。

## 何时用

- 用户要求「仓库冗余检查 / 清理 / 删掉某功能后复查」；
- 怀疑 agent 为某条指令留下了「合规证明」（逆向锁、墓碑文档、过程码）；
- 大清理分批推进（一轮一类判据），需要报告命中数、处理项与负结果。

## 判据表（一轮只推一类，先取证再动手）

| 类型 | 识别式（grep 起点） | 默认处置 |
|---|---|---|
| 逆向锁/删除回执 | 源码文本缺席断言、`existsSync(src/x.ts)===false`、locale 键缺席、标题含 retired/gone/不得复活 | 删；把仍成立的契约留给 owning design |
| 墓碑文档 | 「以下均不存在，不要恢复」「已删除且不得复活」「旧实现…」、旧节号对照表（有引用者除外） | 改写成当前契约；历史归 git/CHANGELOG/design「被否方案」 |
| 无主过程码 | `PR\d`、`R\d-[A-Z]`、`P\d-\d`、`plan v0`、`第N轮 review/审计`、`BLOCKER` | 先找登记处（S/T/G 有 deviations 台账，其余无主）→ 去码留机制 |
| 弱/戏剧测试 | 唯一断言是 `typeof`、零断言块、恒 skip、断言注释文本、与 typecheck 重复 | 先确认是否经 helper 断言（rejectsCode/waitFor 属正常）；真 theater 才删/加强 |
| 僵死面 | 冻结平台的 win32/Electron 分支、孤儿 env、无消费者的 flag | 不可达≠可删：冻结面须登记复活清单，不按死码删（需用户裁决才能删） |
| 手抄数字 | 文档里的计数/文件数/键数/通道数 | 对源码单源逐条核；改成「以 X 为单源」 |
| 台账式 note | file-budgets 等登记表 note 里的 `+N`/轮次/评审码 | 压成「当前职责 + target」；gate 不读 note，但别留假账 |
| 失效引用 | 指向已删 test/源码/脚本/章节/命令的路径 | 改指现存单源；test 文件引用要全仓找同名 |
| 死产物 | 零引用 export/CSS 类/locale 键/fixture/脚本 | 删前做零引用负向对照；上游 verbatim/冻结面保留 |
| 重复事实 / TODO 无触发 | 同一规则多处复述；TODO 条目缺「触发/退出/判据」 | 一处事实一个家；容器段标注「本节是容器」 |

## 不判为问题（负面对照）

安全/凭据不变量、单源防漂移锁、已登记回归的防复发锁、vendor/跨语言锁步、Electron/Windows 复活面、上游逐字节副本、copyleft 文案钉。把它们删掉是另一种事故。

## 流程

1. **分批**：一轮一类判据，产出「命中数 / 删除候选 / 改写候选 / 保留（理由）」。
2. **取证**：每条给 `path:line` + 负向对照（grep 检索式与命中数）+ `【实测】/【推断】/未证实`。注意注释剥离器会把代码吃掉造成假绿/假红——是否删过一律用原文再数一遍。
3. **判定**：区分源码事实、设计声明、用户裁决；设计说「没有 X」时要 grep 原文，不采信摘要。
4. **清理**：最小改动；整段删除或改成当前态；同步 owning design；删导出时同批清登记（`verify-no-dead-exports` 的 entryless seam、`file-budgets` 棘轮下调、test manifest、i18n record）。
5. **验证**：`node scripts/gates/runners/run-checks.mjs static`、受影响的包测试、`verify-md-links`、编辑文件 esbuild 解析；不小心改大预算文件就恢复行数而不是抬棘轮；跑不了写 NOT RUN 与原因。
6. **还原**：临时 node_modules/vendor/dist/.audit 脚手架全部还原；未获授权不跑 git。
7. **批量替换红线**：不做全树正则改写——先产出候选清单与 diff，单批可回滚。全树 text-replace 的事故恢复 = 用会话事件日志重放（DSH 的 `session.v4.jsonl.zstd` 记录每条 `tool/ptc-dispatch` 的 write/edit 参数）：以主工作区基提交为底，按 seq 重放**成功**的 edit/write，再补做脚本式改写与事故后手工修补。

## 报告与协作

- 结论先行；序号 + `path:line` + 原文 ≤120 字 + 判定 + 动作；实测/推断分开；NOT RUN 明列。
- 队友报告必须复核：计数/路径常有偏差，以 lead 复算为准；分域 read-only 队友 + 单一写者。
