/**
 * 插件管理页深导入面登记锁（design 05 §5/§6）。
 *
 * 本包以上游 `ui-plugin-manager` 的十二个 `src/client/*` 源文件作为复用面（上游没有
 * 公开的可嵌入页面 outlet，见 design 05 的退役条件）。深导入是显式登记的例外：
 * 上游改路径/导出签名时，这里与根 typecheck 会同时报警，而不是页面在运行期静默崩。
 * 本锁只读本包 src 与 pin 住的 vendor 源；缺 vendor 树的默认口径与仓内其它 vendor
 * 锁一致——响亮失败；`DSH_CHAMBER_VENDOR_ABSENT=skip` 只是本地调试出口（CI 不设）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const SRC_DIR = fileURLToPath(new URL('../../src/', import.meta.url))
const VENDOR_CLIENT_DIR = fileURLToPath(
  new URL('../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-plugin-manager/src/client/', import.meta.url),
)
const MISSING = !existsSync(VENDOR_CLIENT_DIR)
const OPT_OUT = process.env.DSH_CHAMBER_VENDOR_ABSENT === 'skip'

if (MISSING) {
  console.error(`[vendor-lockstep] vendor 树未物化：${VENDOR_CLIENT_DIR}`)
  console.error(
    OPT_OUT
      ? '[vendor-lockstep] DSH_CHAMBER_VENDOR_ABSENT=skip 已显式设置 ⇒ 存在性用例跳过（CI 不设该变量）。'
      : '[vendor-lockstep] 默认失败：本 lockstep 必须读 pin 住的 vendor 源。',
  )
}

/** 缺 vendor 树时：默认按断言失败处理（响亮），只有显式 opt-out 才 skip。 */
const vendorTest = (name: string, body: () => void) => {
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

/**
 * 复用面 = 这十二个上游源文件（design 05 §6 登记）。集合相等是双向锁：
 * 新增深导入或上游改名都必须同时改本表与 design 登记。
 */
const EXPECTED_VENDOR_SOURCES = [
  'config-ledger.ts',
  'locales.ts',
  'manager-store.ts',
  'navigation-store.ts',
  'PluginDetailShell.tsx',
  'PluginManagerPage.tsx',
  'PluginRefreshToast.tsx',
  'plugin-reference.ts',
  'removed-package-selection.ts',
  'section-ledger.ts',
  'slot-contract.ts',
  'tab-ledger.ts',
]

/** 从一段源码文本抽取对上游插件管理页 src/client 的深导入文件名。 */
const extractVendorSources = (text: string) =>
  [...text.matchAll(/'@deepseek-ai\/dsh-client-ui-plugin-manager\/src\/client\/([A-Za-z0-9_.-]+)'/gu)].map(
    match => match[1],
  )

/** 遍历本包 src（递归、只读 .ts/.tsx），汇总全部深导入文件名。 */
function collectVendorSources() {
  const found = new Set()
  for (const entry of readdirSync(SRC_DIR, { recursive: true })) {
    const name = String(entry)
    if (!/\.(?:ts|tsx)$/u.test(name)) continue
    // Strip comments and normalize whitespace before extraction: a commented-out specifier
    // must not keep this lock green after a real deep import was removed.
    const code = normalize(stripComments(readFileSync(join(SRC_DIR, name), 'utf8')))
    for (const source of extractVendorSources(code)) found.add(source)
  }
  return [...found].sort()
}

test('the reused upstream page face is exactly the twelve registered deep imports', () => {
  assert.deepEqual(
    collectVendorSources(),
    [...EXPECTED_VENDOR_SOURCES].sort(),
    '深导入面漂移：新增/删除上游 src/client 导入时必须同步本表与 design 05 §6 登记',
  )
})

vendorTest('every reused upstream source exists in the pinned vendor tree', () => {
  for (const source of EXPECTED_VENDOR_SOURCES) {
    assert.ok(
      existsSync(join(VENDOR_CLIENT_DIR, source)),
      'pin 住的 vendor 树缺少复用文件：' + source + '（上游改名/移动 ⇒ 重锚本表与 design 05 §6）',
    )
  }
})

test('the extractor sees a synthetic deep import (negative control)', () => {
  const fixture = "import { x } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/example.ts'"
  assert.deepEqual(extractVendorSources(fixture), ['example.ts'], '固定夹具证明抽取器不是恒空')
})
