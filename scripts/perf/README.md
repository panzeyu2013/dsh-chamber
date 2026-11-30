# scripts/perf — 性能实测工具（T0 场景表 / 整改前后对照）

> **Electron/CDP 冻结归档（2026-11）**：本目录的 CDP 驱动（`boot/switch/eval-measure.mjs`、`measure-ui.mjs`、
> `switch-frame-probe.mjs`、`cdp-lib.mjs`）随 Electron flavor 冻结、仅作复活参考；**现行 Swift 测量 = `shell.log` /
> `[shell-fps]` 行 + Safari Web Inspector**（design 25），不再有 CDP 注入面。`disk-walk-baseline.mjs`（合成
> fixture）与 `scripts/perf/data/` 历史数据不受影响。

本目录是 dsh-chamber 性能整改的实机测量工具箱。全部为**零新依赖**的纯 Node
（`ws` 复用 control-plane 包依赖解析，`node:` 内置模块 + node 24 类型擦除直跑
TS）。**「只读」措辞的精确含义**（2026-09 review nit6）：脚本不修改被测应用的
数据/存储，但会**改变被测页面运行时**——boot/eval/switch 经 CDP 向页面注入
`window.__dshPerf` 标记并注册 `PerformanceObserver`（longtask/layout-shift/
paint/resource，buffered），boot/eval 每个 run 还执行 `Page.reload`（switch
为合成点击驱动切换）；仅 `disk-walk-baseline.mjs` 跑在合成 fixture 上、完全
不触被测应用。

| 文件 | 用途 |
|---|---|
| `cdp-lib.mjs` | CDP 公共库：target 发现、ws 连接、早期性能观察者注入（longtask/layout-shift/paint/resource，buffered）、状态轮询（单次 evaluate 4s 超时守卫）、`__dshPerf` 汇总 |
| `boot-measure.mjs` | 场景① 启动（骨架 → 内容）：`Page.reload` 冷启 ×N，记录长任务/CLS/区间 |
| `switch-measure.mjs` | 场景② 跨来源切换 / 场景③ 连点 ×N（热切换面；口径见本文「指标口径」节）。**I9**：目标按 `[data-chamber-section]` + 行文本定位（可用 `--source-a/-workspace-a/-source-b/-workspace-b` 指定），`NOROW/HIDDEN/NOSECTION` 即退出 1；结果含 `paintSeen/paintAfterSettle`（"安静"≠"切到了"）。**I15**：`--require-switch` 为严格档——未在安静样本上绘制目标实例即失败 |
| `eval-measure.mjs` | T6/H3 归因探针：每 run 新建 CDP 连接（导航竞态下旧 ws 会挂起）→ reload → 长任务 + JS 资源清单 |
| `disk-walk-baseline.mjs` | T3 磁盘统计曲线：合成 .pnpm-store 形态 fixture（深层嵌套/符号链接/硬链接去重面）上同步 vs 异步实现描点（`--async` 切换测量目标） |
| `measure-ui.mjs` | **稳态基线尺子**（2026 性能整改验收）：附加运行中实例，采 DOM 节点/挂载视图数/JS 堆基数 + 空闲 N 秒长任务 + 合成输入帧间隔 + 可选 5s CPU profile，输出固定 schema 基线 JSON 供 A/B 对照 |
| `switch-frame-probe.mjs` | 切源帧判据采集：注入 `perf-marks` 标记 → 采样帧 → 用 `switchFrameVerdict` 判「无可见视图帧 / 平色 #fff 帧 / 主题不匹配进度面」三形态白帧（Leg A rAF + Leg B 屏幕录制 `--screencast`） |
| `collect-boot.mjs` | **启动账采集（现行 Swift 腿）**：`[perf] boot` 的壳侧 6 锚点（`logConfigured`/`webViewReady`/`sidecarSpawned`/`sidecarReady`/`controlPlaneReady`/`firstFrame`）+ `[perf] sidecar` 的 7 分段标记与 `pageReady`（renderer handshake）。**`firstFrame` = document commit（窗口呈现），`pageReady` = 页面可用**，两者分开汇报。按每次重启的字节偏移切片（轮转安全），p50/p95 用 nearest-rank。会重启 app：必须 `--yes`；退出先等进程真正退出（最多 15s，优雅清理最坏 ~7s），再 SIGTERM，SIGKILL 另需 `--force-quit`；`--self-test` 跑解析/轮转/分位自检 |
| `budget-check.mjs` | **分档预算验收判据**（plan 决定 9）：读入基线 A 与候选 B 两份采集 JSON，对「每壳 DOM + p95 帧时 + 长任务 + 堆 + 档位一致性」逐项给上限与判决，超限 exit 1；`--warn-only` 只看不拦，`--self-test` 跑内置 6 例 |
| `render-interaction-probe.js` | **交互渲染计数探针（现行 Swift 腿）**：页面控制台粘贴，`__perfProbe.arm("switch" | "typing", ms)` 自动 report（qSA/每键存储写/帧分布/渲染计数；ghost 为 opt-in）；判据见 [渲染/功耗性能验收](../../docs/checklists/acceptance/render-perf-acceptance.md)。 |
| `staged-window-probe.js` | **分级上屏 A/B 取数（现行 Swift 腿）**：页面控制台粘贴，`__dshStagedProbe.start()/stop()/dump()`；记首行上屏、50 ms 洞采样、按键→rAF/任务延迟；协议与判据单源 = design 09 §3.6 默认 A/B 口径（既有准入组不补测） |
| `data/*.json` | 各轮测量落盘（基线/中间态/after），`gitignore` 白名单入库供前后对照 |

## 前置条件

- dev Electron 实例已启动并带 `--remote-debugging-port=9333`
  （`packages/desktop/scripts/electron-dev.mjs` 起 dev 实例；CDP 端口经
  electron 命令行加参传入）。首次测量前确认 `packages/desktop/dist/preload.cjs`
  存在——主进程模态错误框会挂起 CDP 可观测性。
- 测量环境差异会实质影响绝对值（沙箱化启动、GPU/合成器、实例冷热）。**前后
  对照必须在同一环境内做 A/B**（换构建产物 → 同实例 reload → 复测），绝对
  值跨环境不可比（2026-09 实测：同机两轮会话的"每启长任务数"形态即不同）。

## 复测命令

```sh
node scripts/perf/boot-measure.mjs 3 --out scripts/perf/data/boot-after-xxx.json   # 场景①
node scripts/perf/switch-measure.mjs 2 --out scripts/perf/data/switch-xxx.json      # 场景②（A→B→A）
node scripts/perf/switch-measure.mjs 1 --rapid 10 --out scripts/perf/data/rapid-xxx.json  # 场景③
node scripts/perf/switch-measure.mjs 2 --source-a 本地实例 --workspace-a Desktop \
     --source-b test --workspace-b test --out scripts/perf/data/switch-xxx.json         # 显式指定 A/B（I9）
node scripts/perf/switch-measure.mjs 2 --require-switch --out scripts/perf/data/switch-strict.json  # 严格档（I15）
node scripts/perf/eval-measure.mjs 3 --out scripts/perf/data/eval-xxx.json          # H3 归因
node scripts/perf/disk-walk-baseline.mjs            --out scripts/perf/data/disk-walk-before.json  # 同步（改造前）
node scripts/perf/disk-walk-baseline.mjs --async    --out scripts/perf/data/disk-walk-after.json   # 异步（改造后）
node scripts/perf/measure-ui.mjs --idle 15 --clicks 5 --out scripts/perf/data/measure-ui-before.json  # 稳态基线（整改前）
node scripts/perf/measure-ui.mjs --profile         --out scripts/perf/data/measure-ui-profile.json    # 附 5s CPU profile
node scripts/perf/budget-check.mjs --baseline scripts/perf/data/measure-ui-before.json \
     --candidate scripts/perf/data/measure-ui-after.json --tier 4                      # 分档预算判决（超限 exit 1）
node scripts/perf/budget-check.mjs --self-test                                        # 判据自测（6 例）
```

> --out 一律写 `scripts/perf/data/`（.gitignore 白名单例外入库供前后对照）；写到
> 仓库根 `data/` 会被忽略且不随整改台账保存。

## measure-ui 口径（2026 性能整改基线尺子）

- 不 reload 页面、不改被测数据/存储（2026 评审警告）：`--clicks` 的合成输入臂
  会向活动视图**首个可交互元素**派发真实鼠标事件序列（mousedown/up/click），
  可能命中并触发真实动作（打开会话/设置/新建等导航副作用）——**不要在有未保存
  数据的实例上跑 --clicks**；每击解析到的目标记录在 JSON `input.clicks[].target`
  （aria-label/文本前 40 字符/标签名），A/B 前 reload 页面、对比时核对 target。
  注入与 cdp-lib 同款长任务观察者 + 一个 rAF 帧间隔采样器（仅记录，不驱动渲染）。
- 字段语义：`dom.totalNodes` = 全文档元素数（验收表"全视图 DOM 节点"）；
  `dom.perInstanceNodes[]` 按 `data-instance` 分壳；`idle` 窗长任务过滤自
  `__dshPerfIdleMark`（注入时刻）之后，**不含**注入前残留；`input.clicks[].worstFrameMs`
  为每击后 1s 窗最坏帧间隔（验收表"合成输入无 >500ms 帧间隔"）；`frames` 为
  全程采样窗 p95/最坏。单步失败降级为字段缺失并记 `errors[]`，仅连接/参数
  错误非零退出——脚本可挂在整改前后各跑一次做同环境 A/B。
- 注意：视图保留回收整改后"挂载视图数/每壳节点"应下降、堆应无净增长；空闲
  长任务与帧间隔对后台周期拉取门控敏感（对比时保持同一实例同批视图）。

## 指标口径（settle 语义的下界，2026-09 review minor2）

`switch-measure.mjs` 场景②的 `clickToSettledMs` 与场景③（`--rapid`）的
`lastClickToQuietMs` 都定义为 **click（末次 click）→ 首个「安静」轮询的间隔**，
是 settle 时长的**下界、不是内容稳定证明**：轮询只断言 `!skeleton && quietMs`
超过阈值（场景② 700ms / 场景③ 900ms），**不校验目标视图/内容确已切换**——
同文档热切换形态下可能首轮即安静（数值≈0 属正常形态），真实内容就绪只会晚
于该刻度；对照解读时把它当「安静下界」而非「切换完成点」。

## 已知限制（诚实测量纪律）

- longtask `attribution` 对 module 脚本为空（Chromium 只对可定位 culprits
  填值）——H3 归因靠 JS 资源加载序 + 时长预算推断，不做超长任务级精确归因；
- 骨架窗口：skeletonWindowMs 以 120ms 轮询全量 trail 计算（实测窗口常
  <120ms → null）；落盘 pollTrail 为每 5 条抽样（600ms），只作过程留痕；
- 场景②③在本环境为同文档热切换形态（无骨架/无 chamber View Transition），
  冷挂载路径需真实会话/多来源，列真实机清单。
