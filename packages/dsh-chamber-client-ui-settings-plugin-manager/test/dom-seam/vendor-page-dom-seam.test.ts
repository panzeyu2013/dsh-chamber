/**
 * 插件管理页容纳层的上游 DOM 缝锁（design 05 §5；checklist §3 末条 / §7 第 6 步）。
 *
 * 管理页现在是设置面的独立 `settings.section`，页面自己的页头/工具栏/分页就是分节内容；
 * 容纳层不再消费 h1 的位置、`data-plugin-group` 的组形或 `data-window-drag` 的两子序列。
 * 它只消费三个上游自有事实：
 *   - 页根 `data-plugin-panel`（root 去主面板 padding/height/scroll 与 inset）；
 *   - 页头/详情两处 `data-window-drag`（清零 28px inset）；
 *   - MyPluginsWorkspace 内的 `plugins.bundle.activation` 槽锚点（occupant 取得页面列宽）。
 * 另加注册子座席表锁：页面不加载上游 apply()，renderSlot 的每个键都必须在本包 children 表里。
 *
 * 缺 vendor 树的口径与仓内其它 vendor 锁一致：默认**响亮失败**；
 * `DSH_CHAMBER_VENDOR_ABSENT=skip` 只是本地调试出口——本文件每个用例（含不读 vendor 的计数器
 * 负控）都挂 vendorTest，全跳过会被本包 test 的零测试守卫判红，换不来「本地绿」；CI 不设该变量。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { createPluginNavigation } from '../../src/client/plugin-navigation.ts'

/** pin 住的 vendor 链接树（`scripts/dev/bootstrap/ensure-harness-vendor.mjs` 建链）。 */
const VENDOR_PAGE_DIR = fileURLToPath(
  new URL('../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-plugin-manager/src/client/', import.meta.url),
)
const MISSING = !existsSync(VENDOR_PAGE_DIR)
const OPT_OUT = process.env.DSH_CHAMBER_VENDOR_ABSENT === 'skip'

if (MISSING) {
  console.error(`[vendor-lockstep] vendor 树未物化：${VENDOR_PAGE_DIR}`)
  console.error(
    OPT_OUT
      ? '[vendor-lockstep] DSH_CHAMBER_VENDOR_ABSENT=skip 已显式设置 ⇒ 本文件跳过（CI 不设该变量）。'
      : '[vendor-lockstep] 默认失败：本 lockstep 必须读 pin 住的 vendor 源。' +
          '若确为无 submodule 的本地 worktree，显式设 DSH_CHAMBER_VENDOR_ABSENT=skip。',
  )
}

/** 缺树时：默认按断言失败处理（响亮），只有显式 opt-out 才 skip。 */
const vendorTest = (name: string, body: () => void): void => {
  test(
    name,
    { skip: MISSING && OPT_OUT ? 'vendor tree absent; explicit DSH_CHAMBER_VENDOR_ABSENT=skip' : false },
    () => {
      if (MISSING) {
        assert.fail(
          'vendor/harness-packages 未物化：本 lockstep 读 pin 住的 vendor 源，缺树即失败' +
            '（显式 DSH_CHAMBER_VENDOR_ABSENT=skip 才跳过）。',
        )
      }
      body()
    },
  )
}

// 内嵌页跳过了上游 apply()，跨插件调用依赖本地提供的全部导航方法。
vendorTest('pluginNavigation 提供上游声明的每一个导航方法', () => {
  const source = stripComments(readFileSync(VENDOR_PAGE_DIR + 'index.ts', 'utf8'))
  const declaration = source.match(/\bpluginNavigation:\s*\{([^{}]+)\}/u)?.[1]
  assert.ok(declaration, '未找到上游 pluginNavigation 声明')
  const methods = [...declaration.matchAll(/\b(\w+)\s*\(/gu)].map(match => match[1]!)
  const { provider } = createPluginNavigation({ openSettingsSection: () => true })
  assert.ok(methods.length > 0)
  assert.deepEqual(Object.keys(provider).sort(), methods.sort())
})

/**
 * 按**符号**定位页面文件（与 `vendor-session-fact-contract.test.ts` 同口径）：路径不是契约，
 * 符号才是——上游挪文件不该让锁变红，拆文件/改名才该，且必须恰有一个命中，免得悄悄测到别的文件。
 * 注释先剥掉（`source-text.ts` 的既有口径）：一段描述形状的注释不得把锁喂饱。
 */
let pageSourceCache: string | undefined
const pageSource = (): string => {
  if (pageSourceCache !== undefined) return pageSourceCache
  const hits: string[] = []
  for (const entry of readdirSync(VENDOR_PAGE_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/u.test(entry.name)) continue
    const path = VENDOR_PAGE_DIR + entry.name
    if (readFileSync(path, 'utf8').includes('data-plugin-panel')) hits.push(path)
  }
  hits.sort()
  assert.equal(
    hits.length,
    1,
    `vendor 插件管理页里应恰有一个源文件带 data-plugin-panel（找到 ${hits.length}: ${hits.join(', ')}）——` +
      '上游若拆分/改名，维护者须重新指向本锁并按 checklist §7 第 6 步复核容纳层。',
  )
  pageSourceCache = normalize(stripComments(readFileSync(hits[0]!, 'utf8')))
  return pageSourceCache
}

vendorTest('页根钩子：data-plugin-panel 仍在页面根的 <section> 上', () => {
  assert.match(
    pageSource(),
    /<section\b[^>]*\bdata-plugin-panel\b/u,
    '容纳层的根去主面板规则以 data-plugin-panel 为唯一根钩子（类名是构建期哈希）。',
  )
})

vendorTest('chrome 行：页头 + 详情头各带 data-window-drag', () => {
  const count = pageSource().split('data-window-drag').length - 1
  assert.equal(
    count,
    2,
    `本页应恰有两条 data-window-drag（页头、详情头，实得 ${count}）：` +
      '容纳层只按「这些行带 data-window-drag」清零 28px 主面板 inset；新增/删除都要重锚 checklist §3 末条。',
  )
})

vendorTest('页面仍调用 plugins.bundle.activation（容纳层按该槽的 data-slot 锚点取宽）', () => {
  assert.match(
    pageSource(),
    /\brenderSlot\('plugins\.bundle\.activation'/u,
    '本锁只钉调用存在；占用者锚点当前位于 MyPluginsWorkspace 的 content 内（嵌套 [data-slot]），若上游把它挪走，需按 §7 重锚容纳层的 activation 宽度规则。',
  )
})

/**
 * 注册子座席表锁：本包内嵌官方插件管理页组件，但不加载其 apply()
 * （官方行在复合壳里是 covered-skip），页面里的 renderSlot(...) 绑定的是本包 registration 的
 * children 表。React 把 {renderSlot('plugins.add.actions', …)} 作为 children 传给 Menu 时即求值
 * （与菜单是否展开无关），未声明就抛 SlotOwnershipError: slot 'plugins.add.actions' is not
 * declared by this entry's children —— 打开「设置 → 插件管理」即崩。上游本代新增的
 * plugins.add.actions 正是这样漏进来的；本锁把两表双向钉死。
 */
vendorTest('注册子座席表：MANAGER_CHILDREN 与上游 registration 的 children 双向一致', () => {
  /** 取 start 的 { 起、按括号配平到对应 } 的整块（注释已剥；本表无字符串花括号）。 */
  const bracedBlock = (text: string, start: string): string => {
    const from = text.indexOf(start)
    assert.ok(from >= 0, '源里找不到 ' + start)
    const open = text.indexOf('{', from)
    assert.ok(open >= 0, start + ' 后没有 {')
    let depth = 0
    for (let index = open; index < text.length; index += 1) {
      if (text[index] === '{') depth += 1
      else if (text[index] === '}') {
        depth -= 1
        if (depth === 0) return text.slice(open, index + 1)
      }
    }
    assert.fail(start + ' 的块未闭合')
  }
  const specsOf = (block: string): Array<{ key: string; kind: string; scope: string }> =>
    [...block.matchAll(/'([^']+)':\s*\{\s*kind:\s*'(single|keyed|list|chain)'\s*[,;]\s*scope:\s*'([a-z-]+)'/gu)].map(
      match => ({ key: match[1]!, kind: match[2]!, scope: match[3]! }),
    )
  const occurrences = (block: string): number => (block.match(/:\s*\{\s*kind:\s*'/gu) ?? []).length
  const ownSource = normalize(
    stripComments(readFileSync(new URL('../../src/client/index.ts', import.meta.url), 'utf8')),
  )
  const vendorSource = normalize(
    stripComments(
      readFileSync(
        new URL(
          '../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-plugin-manager/src/client/index.ts',
          import.meta.url,
        ),
        'utf8',
      ),
    ),
  )
  assert.equal(vendorSource.split('children: {').length - 1, 1, '上游 registration 的 children 表应恰有一处')
  assert.equal(ownSource.split('const MANAGER_CHILDREN = {').length - 1, 1, '本包 MANAGER_CHILDREN 应恰有一处')
  const ownBlock = bracedBlock(ownSource, 'const MANAGER_CHILDREN = {')
  const vendorBlock = bracedBlock(vendorSource, 'children: {')
  const own = specsOf(ownBlock)
  const vendor = specsOf(vendorBlock)
  assert.ok(own.length > 0 && vendor.length > 0, '两表都要抽到座席键与 kind/scope')
  assert.equal(own.length, occurrences(ownBlock), '本地每个子座席都必须被抽取（漏抽会静默放过上游新增）')
  assert.equal(vendor.length, occurrences(vendorBlock), '上游每个子座席都必须被抽取（漏抽会静默放过新增）')
  const ownByKey = new Map(own.map(entry => [entry.key, entry]))
  const vendorByKey = new Map(vendor.map(entry => [entry.key, entry]))
  const missing = vendor.filter(entry => !ownByKey.has(entry.key)).map(entry => entry.key)
  const extra = own.filter(entry => !vendorByKey.has(entry.key)).map(entry => entry.key)
  assert.deepEqual(
    missing,
    [],
    '上游注册声明了本包未声明的子座席（页面 renderSlot 会抛 SlotOwnershipError）：' + missing.join(', '),
  )
  assert.deepEqual(
    extra,
    [],
    '本包声明了上游 registration 没有的子座席（扩展必须显式登记理由并同步本锁）：' + extra.join(', '),
  )
  for (const entry of vendor) {
    const ownSpec = ownByKey.get(entry.key)!
    assert.deepEqual(
      { kind: ownSpec.kind, scope: ownSpec.scope },
      { kind: entry.kind, scope: entry.scope },
      '座席 ' + entry.key + ' 的 kind/scope 与上游 registration 不一致（kind 决定渲染分派，漂移即崩或错渲）',
    )
  }
  // 更强的一臂：页面**实际消费**的 renderSlot 键必须全在本地 children 表里——这正是运行期
  // throw 的充要条件，且不依赖上游把自己的新槽登记进它的 children 表（上游漏登记也照样红）。
  const used = [...new Set([...pageSource().matchAll(/renderSlot\(\s*'([^']+)'/gu)].map(match => match[1]!))]
  const undeclaredUsage = used.filter(key => !ownByKey.has(key))
  assert.deepEqual(
    undeclaredUsage,
    [],
    '页面 renderSlot 直接消费但本包未声明的子座席（运行期 SlotOwnershipError）：' + undeclaredUsage.join(', '),
  )
  assert.ok(used.length > 0, '页面至少消费一个子座席（抽取失效即红，别把空集当绿）')
  // 负控：夹具证明抽取器能看见 kind/scope 与「少一个键」（且负控非恒真式）。
  const fixture = specsOf(
    "{ 'plugins.add.actions': { kind: 'list', scope: 'root' }, 'plugins.bundle.config': { kind: 'keyed', scope: 'root' } }",
  )
  assert.deepEqual(
    fixture,
    [
      { key: 'plugins.add.actions', kind: 'list', scope: 'root' },
      { key: 'plugins.bundle.config', kind: 'keyed', scope: 'root' },
    ],
    '负控：kind/scope 必须被抽取',
  )
  assert.deepEqual(
    fixture.filter(entry => entry.key !== 'plugins.add.actions').map(entry => entry.key),
    ['plugins.bundle.config'],
    '负控：差集必须能看见缺键',
  )
})
/**
 * detail Factory 名集对拍：本地嵌入体不跑上游 apply()，三个 `plugins.detail.*` Factory 必须与
 * 上游 `SlotFactoryMap` 合同和上游 `registerFactory` 注册集双向一致（scope/locale 同锁）。
 * 与 MANAGER_CHILDREN 锁同口径：从上游真源派生期望集合，防止上游改名/增删后锁表静默失真。
 */
vendorTest('detail Factory 注册名集与上游 SlotFactoryMap / registerFactory 双向一致（含 scope/locale）', () => {
  const readNormalized = (path: string): string => normalize(stripComments(readFileSync(path, 'utf8')))
  const ownSource = readNormalized(fileURLToPath(new URL('../../src/client/index.ts', import.meta.url)))
  const vendorIndexSource = readNormalized(VENDOR_PAGE_DIR + 'index.ts')
  const vendorContractSource = readNormalized(VENDOR_PAGE_DIR + 'slot-contract.ts')
  const parseRegistrations = (text: string): Array<{ name: string; scope: string; locale: string }> =>
    [
      ...text.matchAll(
        /registerFactory\(\s*\{\s*name: '([^']+)',\s*scope: '([^']+)',\s*locale: ([A-Za-z_$][\w$]*),?\s*\}/gu,
      ),
    ].map(match => ({ name: match[1]!, scope: match[2]!, locale: match[3]! }))
  const own = parseRegistrations(ownSource)
  const vendor = parseRegistrations(vendorIndexSource)
  assert.ok(own.length > 0 && vendor.length > 0, '本地与上游 registerFactory 都要被抽取（抽取失效即红）')
  const contractStart = vendorContractSource.indexOf('interface SlotFactoryMap {')
  const slotMapStart = vendorContractSource.indexOf('interface SlotMap {')
  assert.ok(contractStart >= 0 && slotMapStart > contractStart, 'target slot-contract 的 SlotFactoryMap 块必须存在')
  const factoryMapBlock = vendorContractSource.slice(contractStart, slotMapStart)
  const contract = [...factoryMapBlock.matchAll(/'([^']+)': \{\s*scope: '([^']+)'[;,]?\s*locale: '([^']+)'/gu)].map(
    match => ({ name: match[1]!, scope: match[2]!, locale: match[3]! }),
  )
  assert.ok(contract.length > 0, 'target SlotFactoryMap 的 Factory 合同必须被抽取')
  const ownNames = own.map(entry => entry.name).sort()
  const vendorNames = vendor.map(entry => entry.name).sort()
  const contractNames = contract.map(entry => entry.name).sort()
  assert.match(ownSource, /const MANAGER_NS = 'pluginManager'/u)
  assert.match(vendorIndexSource, /export const NS = 'pluginManager'/u)
  assert.deepEqual(ownNames, vendorNames, '本地注册的 Factory 名集必须与上游 registerFactory 双向相等')
  assert.deepEqual(contractNames, vendorNames, '上游 SlotFactoryMap 合同名集必须与上游 registerFactory 名集相等')
  assert.deepEqual(ownNames, contractNames, '本地注册的 Factory 名集必须与上游 SlotFactoryMap 双向相等')
  assert.ok(
    ownNames.every(name => name.startsWith('plugins.detail.')),
    '本地注册的都是 plugins.detail.* Factory',
  )
  for (const entry of own) {
    assert.equal(entry.scope, 'root', `本地 Factory ${entry.name} 的 scope 应为 root`)
    assert.equal(entry.locale, 'MANAGER_NS', `本地 Factory ${entry.name} 的 locale 应使用 MANAGER_NS`)
  }
  for (const entry of vendor) {
    assert.equal(entry.scope, 'root', `上游 Factory ${entry.name} 的 scope 应为 root`)
    assert.equal(entry.locale, 'NS', `上游 Factory ${entry.name} 的 locale 应使用 NS`)
  }
  for (const entry of contract) {
    assert.equal(entry.scope, 'root', `SlotFactoryMap ${entry.name} 的 scope 应为 root`)
    assert.equal(entry.locale, 'pluginManager', `SlotFactoryMap ${entry.name} 的 locale 应为 pluginManager`)
  }
})
