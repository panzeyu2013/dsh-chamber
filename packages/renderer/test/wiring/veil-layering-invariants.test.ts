/**
 * 遮罩层叠不变量。
 * 加载遮罩期间官方 composer 会画在遮罩之上：运行构建里的
 * `.instance-loading{z-index:1}` 与 `[data-phase=active] .composerSeat{z-index:7}` 同处
 * `.instance-view` 的 stacking context，而 `.instance-shell` 是静态元素——数值上 7>1，
 * 绘制上穿透。边界因此画在租客根上（`.instance-shell{isolation:isolate}`），使遮罩按结构
 * 获胜，与壳内未来的任何 z 值无关。本文件用源码文本把不变量钉住（node 直跑，无 DOM 依赖）：
 *  1. `.instance-shell` 必须声明 `isolation: isolate`，遮罩仍是 z-index:1；
 *  2. `.instance-view.instance-veil-held .instance-shell` 必须 `visibility:hidden`，
 *     三种隐藏态都必须抑制实际有动效的元素；
 *  3. 只有活动视图带 `view-transition-name`，非活动显式 `none`；`cut` 意图把命名组硬切；
 *  4. 揭幕读容器内会话根相位、窗口基准是**本次持有起点**（不是 settle 时刻），
 *     且兜底/外层两个上界是导出常量。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

/** Source locks must see code, not comments: a commented-out line must not satisfy them. */
const read = (relative: string): string => stripComments(readFileSync(new URL(relative, import.meta.url), 'utf8'))
const readCss = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '')

/**
 * 取"选择器列表含 selector"的**全部**规则的声明体合并文本（去注释、空白归一）。
 * 一个选择器可以出现在多条规则里（基础态 + 隐藏态 + 过渡态），只取第一条会漏判。
 */
function decls(css: string, selector: string): string {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const re = /([^{}]+)\{([^{}]*)\}/g
  const found: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(clean)) !== null) {
    const selectors = m[1].split(',').map(part => part.trim().replace(/\s+/g, ' '))
    if (selectors.includes(selector)) found.push(m[2].replace(/\s+/g, ' '))
  }
  assert.notEqual(found.length, 0, `规则缺失：${selector}`)
  return found.join(' ')
}

test('P0：租客根是 stacking context（veil 由结构获胜，不靠 z 值约定）', () => {
  const css = readCss('../../src/styles.css')
  assert.match(
    decls(css, '.instance-shell'),
    /(^| )isolation: isolate( |;|$)/,
    '.instance-shell 必须声明 isolation: isolate——否则壳内任何 z-index>1 的定位元素都会画在 .instance-loading(z-index:1) 之上',
  )
  assert.match(decls(css, '.instance-loading'), /z-index: 1/, '遮罩层级保持 1：结构由租客边界保证，不升 z')
})

test('P1：遮罩持有期隐藏租客，并和其他隐藏态一样抑制 CSS 动效', () => {
  const css = readCss('../../src/styles.css')
  assert.match(
    decls(css, '.instance-view.instance-veil-held .instance-shell'),
    /visibility: hidden/,
    '持有期必须是 visibility:hidden（保留 layout；不用 content-visibility 以免每次持有付缓存失效）',
  )
  const guard = css.match(/:is\(([^()]+)\)\s+\.instance-shell \[data-chamber-instance-motion\]([^{}]*)\{([^}]*)\}/u)
  assert.ok(guard)
  assert.deepEqual(guard[1].split(',').map(part => part.trim()).sort(), [
    '.instance-hidden', '.instance-pending', '.instance-veil-held',
  ])
  for (const pseudo of ['::before', '::after']) {
    assert.ok(guard[2].includes(`:is(${guard[1]}) .instance-shell [data-chamber-instance-motion]${pseudo}`))
  }
  assert.match(guard[3], /animation: none !important/u)
  assert.match(guard[3], /transition: none !important/u)
  const view = read('../../src/components/InstanceView.tsx')
  assert.match(view, /const shellHeld = settled && veilHeld/, '隐藏判定耦合帧的 held 事实（P2 释放时同帧恢复可见）')
  assert.ok(view.includes('instance-veil-held'), '状态类必须存在')
  assert.ok(
    view.includes('className="instance-shell"'),
    '容器 div 的 JSX 是 baseline-harvest 用例钉住的字面量，不得改动',
  )
})

test('P2：活动视图唯一命名 + cut 意图硬切', () => {
  const css = readCss('../../src/styles.css')
  assert.match(
    decls(css, '.instance-view:not(.instance-hidden):not(.instance-pending)'),
    /view-transition-name: active-instance/,
    '活动视图必须带唯一的过渡组名',
  )
  // 两条分别断言（拼起来 match 等价于"任一条有即可"，与"名字必须唯一"的意图不符）。
  assert.match(decls(css, '.instance-view.instance-hidden'), /view-transition-name: none/, '隐藏视图不得持有名字')
  assert.match(decls(css, '.instance-view.instance-pending'), /view-transition-name: none/, '待开视图不得持有名字')
  assert.match(
    decls(css, "html[data-vt-intent='cut']::view-transition-old(active-instance)"),
    /opacity:\s*0\s*;/,
    'cut 意图下旧快照必须**完全不透明地不可见**（/opacity: 0/ 会放过 0.5 —— 半透明旧快照就是部分混色）',
  )
  assert.match(
    decls(css, "html[data-vt-intent='cut']::view-transition-group(active-instance)"),
    /animation: none/,
    'cut 意图下命名组的 morph 也必须停掉（否则两个全屏视图仍走 250ms 组动画）',
  )
  const wrapper = read('../../src/view-transition.ts')
  assert.match(wrapper, /data-vt-intent/, 'view-transition.ts 必须写/清 data-vt-intent')
  assert.match(wrapper, /export type PaintIntent = 'crossfade' \| 'cut'/, '绘制意图类型是导出的契约')
})

test('P3：揭幕信号来自会话面 DOM 事实，窗口锚在本次持有起点', () => {
  const view = read('../../src/components/InstanceView.tsx')
  assert.ok(view.includes('readSessionSurfacePhase(el)'), '观察器必须读容器内的会话根相位')
  assert.ok(view.includes('SESSION_PHASE_ATTRIBUTE,'), '相位属性名取自 leaf 模块，不在组件里另写字面量')
  assert.ok(
    view.includes('const [holdStartedAt, setHoldStartedAt] = useState<number | null>(null)'),
    '兜底窗基准必须是**本次持有**起点（review MAJOR：锚在 settle 时刻会让暖壳上的揭示门整体失效）',
  )
  assert.ok(view.includes('holdStartedAtMs: holdStartedAt'), '判定必须吃这个基准')
  assert.equal(
    view.includes('settledAtRef'),
    false,
    '不得再回到"以 shell 的 settle 时刻为基准"的实现',
  )
  // 合成式（未 settle ⇒ 遮罩；持有意图未释放 ⇒ 遮罩；失败覆盖层在场 ⇒ 无遮罩）
  // 与相位→上界映射都在共享 arbiter。本锁钉**单一所有者**：组件必须消费
  // arbiter 的帧，且不得把合成式或映射在组件里再写一遍（组件里的第二份实现）。
  // 两条规则的真值表由 presentation 包套件覆盖（含 absent 2s 含边界、hero/settling 70s）。
  assert.ok(view.includes("const veilHeld = presentation.veil === 'held'"), '遮罩覆盖事实必须来自 arbiter 的帧')
  assert.ok(view.includes('PRESENTATION_THRESHOLDS'), '阈值必须来自共享表，不得在组件里另存一份')
  assert.equal(view.includes('holdVeil === true && !surfaceRelease'), false, '不得在组件里再写一遍合成式')
  assert.equal(view.includes('surfaceHoldBoundMs('), false, '不得在组件里再写一遍相位→上界映射')
  assert.ok(view.includes('const delay = planVeilTimer(presentation, frameNowMs)'), '兜底时钟只从帧的绝对 releaseAtMonoMs 换算（planVeilTimer），不得再重算窗口')
  // 接线行为锁：组件级真实渲染在本 worktree 跑不了，
  // 这六条文本锁各自对应一个"改坏也不红"的点：
  // 单向闩锁、观察器 deps 混入 surfaceRelease、观察器改成文档级作用域、
  // 观察器回调不再重采样、删掉上升沿相位复位、定时器丢掉相位档。
  assert.ok(view.includes('if (!surfaceHoldActive) return'), '观察器必须只在持有窗内装，但不得因一次释放就断开（电平，不是闩锁）')
  assert.ok(
    view.includes('}, [surfaceHoldActive, retryToken, openIntentId])'),
    '观察器/持有窗 deps 只认持有窗、容器更换与请求身份（释放不得 teardown；换代必须重采相位）',
  )
  assert.ok(view.includes('openIntentId?: string'), '请求身份是显式 prop（不靠 App 内部的闭包）')
  assert.equal(view.includes('[surfaceHoldActive, surfaceRelease, retryToken]'), false, 'surfaceRelease 不得进观察器依赖（每次释放都会 teardown/重订阅）')
  assert.ok(view.includes('observer.observe(el, {'), '观察器必须观察本视图容器（文档级作用域会配错遮罩与锚点，同类假红）')
  assert.match(view, /attributeFilter: \[SESSION_PHASE_ATTRIBUTE\]/, '观察器必须监听 data-phase 属性变化')
  // 观察器回调必须继续重采样（只剩挂载时一次 ⇒
  // 相位永不更新），但不得"每次变更排一帧"——boot 窗口里那等于每帧一次 React 同步
  // commit。采样走 frame-coalescer：首帧一次、窗口内合并、尾部必采；三条语义由
  // test/view-runtime/frame-coalescer.test.ts 逐条钉住。
  assert.ok(
    view.includes('const observer = new MutationObserver(() => sampler.request())'),
    '观察器回调必须重采样（只剩挂载时一次 ⇒ 相位永不更新）',
  )
  assert.ok(
    view.includes('createFrameCoalescer({') && view.includes('minIntervalMs: SURFACE_SAMPLE_MIN_INTERVAL_MS'),
    '采样必须走合并器，且间隔取自 session-surface 的导出常量（不得在组件里写死数字）',
  )
  assert.ok(
    view.split('sampler.request()').length - 1 >= 2,
    '挂载时必须立即采一次，观察器回调也必须继续请求采样',
  )
  assert.equal(
    view.includes('requestAnimationFrame(() => { frame = 0; sample() })'),
    false,
    '不得回到"每次变更排一帧"的旧形态（每帧一次 commit）',
  )
  assert.ok(view.includes("setSurfacePhase('absent')"), '持有上升沿必须复位相位（与 leaf 时钟门双重保险）')
  assert.ok(view.includes('absentSinceMs: absentSince'), 'absent 必须把"连续缺失起点"交给 leaf')
  assert.ok(view.includes('const frameNowMs = monotonicNow()'), '判定的时基必须是单调钟（墙钟回拨会让外层保险静默失效）')
  assert.ok(view.includes('nowMs: frameNowMs'), '判定必须吃同一拍单调钟读数（帧的绝对期限与它同基）')
  assert.ok(
    view.includes('}, [delay, presentation.releaseAtMonoMs, surfaceFallbackTick])'),
    '定时器 deps 必须含计划延时、绝对期限与到期 tick（提前触发只重算，不再 0ms 空转）',
  )
  // P2 露屏接线：计划出的 delay 必须是 setTimeout 的入参，released/坏钟必须走 null
  // 早退；旧字段与渲染端阈值副本不得复活。
  assert.match(view, /const delay = planVeilTimer\(presentation, frameNowMs\)[\s\S]*?setTimeout\(/,
    'the planned delay must be what setTimeout is armed with')
  assert.ok(view.includes('if (delay === null) return'), 'null must return before the timer is armed')
  assert.equal(view.includes('Number.isFinite(delay)'), false, 'a numeric 0 can never reach setTimeout')
  assert.equal(view.includes('presentation.reevaluateInMs'), false, 'the old delay field must be gone')
  assert.equal(view.includes('presentation.veilVisible'), false, 'the old visibility field must be gone (the local veilVisible deriviation is present)')
  assert.equal(view.includes('VEIL_ACTIONS_AFTER_MS'), false, 'the renderer must not keep a copy of the feedback window')
  const leaf = read('../../src/session-surface.ts')
  assert.equal(leaf.includes('SURFACE_ABSENT_FALLBACK_MS'), false, 'absent 兜底窗已收归共享表，leaf 不得留副本')
  assert.equal(leaf.includes('SURFACE_MAX_HOLD_MS'), false, 'hero/settling 外层保险已收归共享表，leaf 不得留副本')
  assert.ok(
    leaf.includes('SESSION_SCROLL_ANCHOR'),
    '相位读取必须从 [data-conversation-scroll] 反查祖先（composer 也发 data-phase，first-match 不可靠）',
  )
  // App 侧接线锁：paint resolver 是纯接线、node 单测覆盖不到，
  // 只能按本仓既有惯例（baseline-harvest/session-authority-wiring 同款）读源码钉住——
  // 否则"改回静态 cut 或漏传第三参"会让命名组硬切静默消失。
  const app = read('../../src/App.tsx')
  const reveal = read('../../src/app-hooks/use-view-reveal.ts')
  const gate = read('../../src/reveal-gate.ts')
  assert.ok(gate.includes('if (remaining === 0) return { reveal: true'),
    'an expired hold reveals without scheduling another timer')
  assert.ok(
    reveal.includes("el.querySelector('.instance-loading') === null ? 'crossfade' : 'cut'"),
    'App 的 paint 判据必须按目标视图落地后的遮罩事实（settled 镜像不是判据）',
  )
  assert.ok(reveal.includes(", 'view', paint)"), 'W3 揭示节必须把 resolver 交给 view 键过渡')
  assert.ok(
    app.includes('openIntentId={openIntents[viewId]}'),
    '持有窗的请求身份必须来自 openIntents（同视图换代＝新一次持有，窗口重新起算）',
  )
})

/**
 * 可见性 = paintedView（屏上），选择 = activeView（意图）。这些锁各自对应一条
 * "改坏也不红"的接线（判定本体在 view-runtime/reveal-gate.test.ts，这里钉 App 的
 * 装配）：可见性绑定、揭示回调的重验守卫、释放/回收跟随屏上、侧栏 current 高亮跟随
 * 屏上、退役回落、失败/控制面不可达强制释放持有。
 * 阅读/蓝点武装（notify requireHidden / reconcile 的 readingCurrent / 清 current
 * 蓝点 effect）按同一语义也应当读 paintedView，但那三处位于 runtime-facts handler
 * 与完成修正臂 store 内；本工作流的写权限冻结在它们之外
 * （App.tsx 的 paintedView 声明注释同样写明）。
 */
test('P4/W3：可见性由 paintedView 驱动，选择与绘制分离', () => {
  const app = read('../../src/App.tsx')
  assert.match(
    app,
    /const \[viewStore\] = useState\(\(\) => createViewStore\(LOCAL_INSTANCE_ID\)\)/,
    '视图对必须由 host/view-store.ts 单一持有（初始 = local）',
  )
  assert.match(app, /const paintedView = view\.painted/, 'paintedView 是与 activeView 并列的同一份 store 快照')
  assert.ok(app.includes('active={paintedView === viewId}'), 'InstanceView 的可见性必须绑定 paintedView')
  assert.equal(
    /active=\{activeView === viewId\}/.test(app),
    false,
    '不得回到 activeView 驱动可见性——那会让持有窗内目标壳提前露出（未 settle 时是 pending）',
  )
  const reveal = read('../../src/app-hooks/use-view-reveal.ts')
  assert.match(app, /useViewReveal\(viewStore, view, shellStates, mountedViews,\s+liveServerIdsRef, deferredBootReasons\.get\(activeView\)\)/u,
    'the App passes selection and target recovery to the reveal hook')
  assert.match(reveal, /const ownsReveal = .* !disposed && !revealSignal\?\.aborted && viewStore\.getSnapshot\(\) === view/u,
    'a new route, cancelled navigation or replaced session invalidates the older reveal')
  assert.ok(reveal.split('if (!ownsReveal()) return').length - 1 >= 2,
    'guard across both the microtask and a queued transition')
  assert.ok(reveal.includes('if (viewStore.getSnapshot().painted === target) return'))
  assert.ok(reveal.includes('queueMicrotask('), 'the transition cannot flush inside a layout commit')
  assert.ok(reveal.includes('setTimeout(() => setRevealTick(tick => tick + 1), verdict.wakeAfterMs)'),
    'the reveal timer uses the gate decision')
  assert.ok(reveal.includes('revealHoldStartedAt(holdStartedAt.current, {'),
    'anchor the hold once, including while a user changes targets')
  assert.match(reveal, /const mode = sessionRevealMode\(targetState, targetDeferral\)\s+if \(preserveSidebar && \(!targetMountable \|\| mode === 'wait'\)\) return/u,
    'a sidebar session open must keep the outgoing source through manual disconnection, cold mount or failure')
  assert.match(reveal, /targetBootDeferred: targetDeferral !== undefined && mode === 'wait'/u,
    'a resident source awaiting cached rows must keep observing past the source-only deadline')
  assert.match(reveal, /surface === null \|\| revealSession === undefined \? 'unbound' : presentation\(surface, revealSession\)/u,
    'a settled shell must still wait for its requested main conversation')
  assert.match(reveal, /targetSessionPending = revealSession !== undefined && initial !== 'ready'/u,
    'an unbound or pending target must not be treated as a ready shell')
  assert.match(reveal, /readSessionPresentation\(root, sessionId, mode\)/u,
    'session readiness must observe the requested main conversation surface')
  assert.match(reveal, /mode === 'cached' &&\s+state === 'ready'\s+&&\s+readInstanceSessionStreamHealth\(sourceId, sessionId\)\?\.openState !== 'open'\s*\)\s+return 'pending'/u,
    'an error, missing session or opening editor cannot satisfy a cached handoff')
  assert.match(reveal, /mode === 'live' &&\s+state !== 'unbound' &&\s+state !== 'ready'/u,
    'the active connection error fallback must never bypass the cached handoff guard')
})

test('P4/W3：回收 / 侧栏高亮 / 退役都跟随 paintedView', () => {
  // 回收（唯一拆除入口）在 use-view-scheduler；投影本体已迁出 App 到 host/servers.ts
  // —— 本测试对三个落点取并集判 presence（App + scheduler + servers），无负断言，
  // 断言强度不变。隐藏窗计时/保留候选已随闲置回收策略退役（N-ctx 常驻重构 D1），
  // 不再有"按 painted 起表/清表"的接线可钉。
  const app = read('../../src/App.tsx') + '\n' + read('../../src/app-hooks/use-view-scheduler.ts') + '\n' + read('../../src/host/servers.ts')
  assert.match(
    app, /const \{ active, painted \} = viewStore\.getSnapshot\(\)\s+if \(id === active \|\| id === painted \|\| id === pendingViewRef\.current /u,
    'reclaimView 守卫必须含 painted：屏上的壳永不被回收（唯一拆除入口）',
  )
  assert.ok(
    /correctionArms,\s+paintedView,\s+pluginDiagnostics/u.test(app),
    'deriveServers 的 current 投影必须吃 paintedView（侧栏高亮跟随屏上来源）',
  )
  assert.ok(
    app.includes('viewStore.retire(retired, LOCAL_INSTANCE_ID)'),
    'painted 必须与 activeView 同帧随注册表退役回落 local（同帧回落 + 揭示门 unmountable 双保险）',
  )
  assert.ok(
    app.includes('if (activeShellError === null && !controlUnreachable) return'),
    '失败 / 控制面不可达必须强制释放持有（覆盖层不透明，不等待揭示门）',
  )
})
