/**
 * Upstream patch-channel lockstep (upgrade plan §17-C / §22.0-2).
 *
 * The runtime bundle must install the PINNED upstream patch set: without it the
 * packaged runtime ships unpatched node-pty / pi-ai while the upstream checkout
 * looks fine. These tests pin the three facts the bundler relies on — the vendor
 * workspace owns a parseable patchedDependencies block, every referenced patch
 * file exists, and the COMMITTED runtime lockfile records exactly that set (so a
 * pin upgrade that changes the patch set fails here until
 * `bundle:dsh --force --refresh-lockfile` regenerates it).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  VENDOR_PATCHES,
  assertPatchesApplied,
  hasCurrentRuntimePatchFiles,
  parsePatchedDependencies,
  patchOverrides,
  renderRuntimeWorkspace,
  runtimePatchedDependencies,
  stageUpstreamPatches,
  upstreamPatchFiles,
  upstreamPatchedDependencies,
} from './upstream-patches.mjs'
import { RUNTIME_LOCKFILE } from './upstream-patches.mjs'

const block = upstreamPatchedDependencies()
const entries = parsePatchedDependencies(block)
const runtimeBlock = runtimePatchedDependencies(block)
const runtimeEntries = parsePatchedDependencies(runtimeBlock)

test('上游 patch 集合可解析：specifier → patches/*.patch', () => {
  assert.ok(entries.length >= 1, 'the pinned vendor block carries at least one patch')
  for (const entry of entries) assert.match(entry.file, /^patches\/[^/]+\.patch$/u)
  assert.equal(new Set(entries.map(e => e.spec)).size, entries.length, 'no duplicate specifier')
  assert.equal(new Set(patchOverrides(block).map(o => o.name)).size, entries.length,
    'one override key per package: a duplicated name cannot be pinned and must be rejected by patchOverrides')
})

test('每个条目都有对应的 patch 文件，且目录内没有未登记文件', () => {
  const files = upstreamPatchFiles()
  const registered = entries.map(e => e.file.slice('patches/'.length)).sort()
  assert.deepEqual(files, registered, VENDOR_PATCHES + ' 与 vendor-workspace 的登记集合必须一致')
})

test('渲染出的运行期 workspace 只带闭包内的 overrides 和补丁', () => {
  const text = renderRuntimeWorkspace('  "node-pty": true', runtimeBlock)
  assert.ok(text.startsWith('minimumReleaseAge: 0\noverrides:\n'), 'overrides 必须在 patch 块之前派生')
  assert.ok(text.includes(runtimeBlock), 'staging 与 workspace 使用同一 patch 块')
  assert.doesNotMatch(text, /^allowUnusedPatches:/mu)
  assert.equal(parsePatchedDependencies(text).length, runtimeEntries.length)
  for (const { name, version } of patchOverrides(runtimeBlock)) {
    assert.ok(text.includes("  '" + name + "': " + version + '\n'), name + ' 必须钉到补丁声明版本')
  }
})

test('staging 把 pin 的文件按字节拷进 work 目录', () => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-patches-'))
  try {
    const staged = stageUpstreamPatches(work, runtimeBlock)
    assert.equal(staged, runtimeEntries.length)
    assert.deepEqual(readdirSync(join(work, 'patches')).sort(),
      runtimeEntries.map(entry => entry.file.slice('patches/'.length)).sort())
    const nodePty = entries.find(entry => entry.spec.startsWith('node-pty@'))?.file.slice('patches/'.length)
    assert.ok(nodePty !== undefined, 'the pinned set carries the node-pty patch')
    assert.deepEqual(
      readFileSync(join(work, 'patches', nodePty)),
      readFileSync(join(VENDOR_PATCHES, nodePty)),
      '字节一致（patch 内容即上游 pin 的内容）',
    )
    assert.ok(hasCurrentRuntimePatchFiles(work, runtimeBlock))
    writeFileSync(join(work, 'patches', nodePty), 'stale bytes at the same version')
    assert.equal(hasCurrentRuntimePatchFiles(work, runtimeBlock), false)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('提交的运行期锁文件记录同一 patch 集合（pin 升级必须重生成）', () => {
  const lock = readFileSync(RUNTIME_LOCKFILE, 'utf8')
  const lockBlock = /^patchedDependencies:\n(?: {2}.*\n)+/mu.exec(lock)?.[0]
  assert.ok(lockBlock !== undefined, 'runtime lockfile 必须有 patchedDependencies')
  // The lockfile records specifier → patch hash (the patch path lives in the
  // workspace file), so this block is parsed with its own shape.
  const lockEntries = [...lockBlock.matchAll(/^ {2}'?([^':\n]+)'?: ([0-9a-f]{64})$/gmu)]
    .map(match => ({ spec: match[1], hash: match[2] }))
  assert.deepEqual(lockEntries.map(e => e.spec).sort(), runtimeEntries.map(e => e.spec).sort())
  assert.equal(new Set(lockEntries.map(e => e.hash)).size, lockEntries.length, '每个 specifier 一个独立 patch hash')
  // The lock's hash is self-describing; only the VENDOR bytes prove the lock was
  // regenerated after the patch content changed (same spec, new bytes).
  const fileBySpec = new Map(entries.map(entry => [entry.spec, entry.file.slice('patches/'.length)]))
  for (const entry of lockEntries) {
    const file = fileBySpec.get(entry.spec)
    assert.ok(file !== undefined, entry.spec + ' must resolve to one vendor patch file')
    const vendorHash = createHash('sha256').update(readFileSync(join(VENDOR_PATCHES, file))).digest('hex')
    assert.equal(entry.hash, vendorHash,
      entry.spec + ' 的锁内 hash 必须等于 vendor 补丁字节的 sha256；不等即锁未随补丁重生成')
  }
})

test('被补丁依赖在运行期与根两条安装腿都解析出 patch_hash（allowUnusedPatches 静默窗口）', () => {
  // pnpm 11 reduces a version-mismatched patch key to a warning under
  // allowUnusedPatches, so a package that resolves past its patch would ship
  // unpatched while the spec-set comparison above stays green. The shared
  // assertion derives in-graph membership from the lock itself.
  assertPatchesApplied(readFileSync(RUNTIME_LOCKFILE, 'utf8'), block, 'runtime lock')
  assertPatchesApplied(readFileSync(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8'), block, 'root lock')
})

test('图内补丁未带 patch_hash 时断言必须红（fail-loud）', () => {
  const hash = 'a'.repeat(64)
  const patchBlock = 'patchedDependencies:\n' + "  '@earendil-works/pi-ai@1.0.2': patches/@earendil-works__pi-ai@1.0.2.patch\n"
  const lockWith = (...keys) => 'patchedDependencies:\n' + "  '@earendil-works/pi-ai@1.0.2': " + hash
    + '\n\nsnapshots:\n\n' + keys.map(key => "  '" + key + "': {}\n").join('')
  const patchedKey = '@earendil-works/pi-ai@1.0.2(patch_hash=' + hash + ')'
  assert.throws(
    () => assertPatchesApplied(lockWith('@earendil-works/pi-ai@1.1.0'), patchBlock, 'fake lock'),
    /补丁未生效/u,
  )
  assert.throws(
    () => assertPatchesApplied(lockWith(patchedKey, '@earendil-works/pi-ai@1.1.0'), patchBlock, 'fake lock'),
    /snapshot @earendil-works\/pi-ai@1\.1\.0 缺少/u,
  )
  assert.throws(
    () => assertPatchesApplied(lockWith(patchedKey, '@earendil-works/pi-ai@1.0.2(peer@3)'), patchBlock, 'fake lock'),
    /补丁未生效/u,
  )
  assert.doesNotThrow(() => assertPatchesApplied(
    lockWith(patchedKey, patchedKey + '(peer@3)'), patchBlock, 'fake lock'))
  assert.doesNotThrow(() => assertPatchesApplied(
    lockWith('@deepseek-ai/dsh@0.2.1-alpha.2'), patchBlock, 'fake lock'), '图外条目无需安装补丁')
})

test('缺少 patchedDependencies 块的上游 workspace 必须红', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-patch-ws-'))
  try {
    const plain = join(dir, 'pnpm-workspace.yaml')
    writeFileSync(plain, 'packages:\n  - packages/*\n')
    assert.throws(() => upstreamPatchedDependencies(plain), /patchedDependencies/u)
    assert.throws(() => upstreamPatchedDependencies(join(dir, 'missing.yaml')), /读不到/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bundle-dsh 在交换产物前与幂等 skip 退出前都调用运行期插件补丁锚点门', () => {
  const source = readFileSync(new URL('./bundle-dsh.mjs', import.meta.url), 'utf8')
  // Call ORDER is the contract here (a skipped gate must not be made green by a rerun); the
  // gate arguments themselves are locked as data in the next test, not as source layout.
  const commit = source.indexOf('commitBundleSwap(work, dest, backup);')
  const skipExit = source.indexOf('process.exit(0);')
  const skipAt = source.indexOf('await verifyRuntimePluginPatches(dest);')
  const workAt = source.indexOf('await verifyRuntimePluginPatches(work);')
  assert.ok(commit >= 0, 'bundle-dsh 仍以交换产物结束物化')
  assert.ok(skipExit >= 0, 'bundle-dsh 仍保留幂等 skip 分支')
  assert.ok(skipAt >= 0 && skipAt < skipExit, '幂等 skip 的 exit(0) 之前必须先跑门：gate 红不可通过重跑绕过')
  assert.ok(workAt >= 0 && workAt < commit, '非 skip 路径在交换产物前跑门：门红必须保留旧 dest/backup')
  assert.match(source, /补丁锚点缺失\/重复\/形态漂移/, '门失败必须让封装失败并报出原因')
})

test('bundle-dsh 补丁门契约：常量/行为锁（--check --require、封装不自动 --refresh、人工三步）', async () => {
  // P3-13: lock the CONTRACT as data + decisions, not the source layout of bundle-dsh.mjs.
  const {
    RUNTIME_PATCH_GATE_FILE,
    missingRuntimePatchPayloads,
    runtimePatchGateArgs,
    runtimePatchGateFailurePlan,
    runtimePatchManualSteps,
  } = await import('./bundle-dsh-gate.mjs')
  // The one gate spawn is freshness + anchors (--check --require) on the exact runtime tree.
  assert.equal(RUNTIME_PATCH_GATE_FILE, 'scripts/upstream/verify/verify-runtime-plugin-patches.mjs')
  const gateArgs = runtimePatchGateArgs('/work/tree')
  assert.deepEqual(gateArgs, ['--check', '--require', '--vendor-root', '/work/tree'],
    'the gate must validate the tree being bundled with --check --require')
  // D2: the bundler never writes tracked evidence itself. --refresh appears ONLY in the printed
  // manual instruction, never as a spawn argument.
  assert.equal(gateArgs.includes('--refresh'), false, 'the bundler gate must not write the manifest')
  const steps = runtimePatchManualSteps('/repo/gate.mjs', '/work/tree')
  assert.deepEqual(steps.map((step) => step.slice(1)), [
    ['--require', '--vendor-root', '/work/tree'],
    ['--refresh', '--vendor-root', '/work/tree'],
    ['--check', '--require', '--vendor-root', '/work/tree'],
  ], 'the printed manual order is --require -> --refresh -> --check --require')
  // Only the pin-upgrade failure retains the payload root; every other failure cleans up.
  assert.deepEqual(
    runtimePatchGateFailurePlan({ refreshLockfile: true, gatePath: '/repo/gate.mjs', vendorRoot: '/work/tree' }),
    { preserveWorkOnExit: true, steps },
  )
  assert.deepEqual(
    runtimePatchGateFailurePlan({ refreshLockfile: false, gatePath: '/repo/gate.mjs', vendorRoot: '/work/tree' }),
    { preserveWorkOnExit: false, steps: [] },
  )
  // The retention flag is recorded BEFORE the instruction is printed: process.exit(1) in the
  // printed branch must see the flag, or the exit cleanup deletes the retained tree.
  const source = readFileSync(new URL('./bundle-dsh.mjs', import.meta.url), 'utf8')
  assert.equal(source.includes("'--refresh'"), false, 'bundle-dsh must not auto-run the manifest writer')
  const preserveAt = source.indexOf('preserveWorkOnExit = plan.preserveWorkOnExit')
  const printAt = source.indexOf('已保留 payload 根')
  assert.ok(preserveAt >= 0 && printAt > preserveAt, 'the retained payload root is recorded before the instruction')
  // hasPayload: a materialized runtime missing EVERY registered payload is fail-closed; a
  // partial payload is left to the gate's --require.
  const root = mkdtempSync(join(tmpdir(), 'bundle-gate-payloads-'))
  try {
    const patches = [{ packageId: 'pkg-a' }, { packageId: 'pkg-b' }]
    assert.deepEqual(missingRuntimePatchPayloads(patches, root).map((patch) => patch.packageId), ['pkg-a', 'pkg-b'])
    mkdirSync(join(root, 'node_modules', 'pkg-b', 'lib'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'pkg-b', 'lib', 'client.js'), 'payload\n')
    assert.deepEqual(missingRuntimePatchPayloads(patches, root).map((patch) => patch.packageId), ['pkg-a'])
    mkdirSync(join(root, 'node_modules', 'pkg-a', 'lib'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'pkg-a', 'lib', 'client.js'), 'payload\n')
    assert.deepEqual(missingRuntimePatchPayloads(patches, root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('已物化 pi-ai 的补丁语义：流式工具参数与 Gemini thought_signature 回放（SSE 冒烟）', async () => {
  // The dist patch is an upstream-byte mirror (Gemini-only after 1.8.0); the retired
  // chamber partial-suppression hunks mean this smoke is the per-pin evidence that
  // streaming consumers never read malformed arguments and that the Gemini signature
  // round-trips. Resolve through the vendor workspace link the root install creates.
  const openaiCompletions = new URL(
    '../../../vendor/harness-checkout/packages/llm/llm-pi-ai/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js',
    import.meta.url,
  )
  let stream
  try {
    ({ stream } = await import(openaiCompletions.href))
  } catch (error) {
    assert.fail('已物化的 pi-ai dist 不可读（先跑根 pnpm install）：' + error.message)
  }
  const model = {
    id: 'smoke', name: 'smoke', api: 'openai-completions', provider: 'google',
    baseUrl: 'http://pi-ai-smoke.invalid', reasoning: false, input: ['text'],
  }
  const chunk = (delta, finishReason = null) => 'data: ' + JSON.stringify({
    id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'smoke',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }) + '\n\n'
  const DONE = 'data: [DONE]\n\n'
  const sse = [
    chunk({ role: 'assistant', content: '' }),
    chunk({
      tool_calls: [{
        index: 0, id: 'call_1', type: 'function',
        function: { name: 'get_weather', arguments: '{"city":' },
        extra_content: { google: { thought_signature: 'sig123' } },
      }],
    }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }),
    chunk({}, 'tool_calls'),
    DONE,
  ].join('')
  const fetchSse = (text) => async (_url, init) => {
    if (init?.body !== undefined) capturedRequest = JSON.parse(init.body)
    return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  let capturedRequest
  const events = []
  const livePartials = []
  for await (const event of stream(model, { messages: [{ role: 'user', content: 'weather in Paris?' }] }, {
    apiKey: 'smoke', fetch: fetchSse(sse),
  })) {
    events.push(event)
    // event.partial aliases the live output message, so snapshot the arguments at
    // delivery time: after the loop every event would show the final object.
    if (event.type === 'toolcall_delta') livePartials.push(structuredClone(event.partial.content[0].arguments))
  }
  const deltas = events.filter((event) => event.type === 'toolcall_delta')
  assert.equal(deltas.length, 2, 'the SSE carries two tool-call argument deltas')
  assert.deepEqual(livePartials, [{}, { city: 'Paris' }],
    '1.8 ToolCallArgumentsStream publishes tolerant partial arguments as they arrive')
  const finished = events.find((event) => event.type === 'toolcall_end')
  assert.deepEqual(finished.toolCall.arguments, { city: 'Paris' }, 'the final arguments parse exactly')
  assert.equal(finished.toolCall.thoughtSignature, 'sig123', 'the Gemini signature is captured from the tool-call delta')

  // Replay half of the same upstream patch: a same-model assistant tool call keeps the
  // signature and convertMessages emits extra_content.google.thought_signature; without
  // the signature the tool call stays byte-identical upstream.
  const textSse = chunk({ role: 'assistant', content: 'ok' }) + chunk({}, 'stop') + DONE
  async function replayedToolCall(thoughtSignature) {
    const context = {
      messages: [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant', api: model.api, provider: model.provider, model: model.id,
          content: [{
            type: 'toolCall', id: 'call_1', name: 'get_weather', arguments: { city: 'Paris' },
            ...(thoughtSignature === undefined ? {} : { thoughtSignature }),
          }],
        },
        { role: 'toolResult', toolCallId: 'call_1', toolName: 'get_weather', content: [{ type: 'text', text: '22C' }] },
        { role: 'user', content: 'and tomorrow?' },
      ],
    }
    for await (const _event of stream(model, context, { apiKey: 'smoke', fetch: fetchSse(textSse) })) { /* drain */ }
    return capturedRequest.messages.find((message) => message.role === 'assistant').tool_calls[0]
  }
  assert.deepEqual((await replayedToolCall('sig123')).extra_content, { google: { thought_signature: 'sig123' } },
    'a same-model replayed tool call carries the Gemini signature')
  assert.equal((await replayedToolCall(undefined)).extra_content, undefined,
    'a tool call without a signature stays on the upstream wire shape')
})

test('bundle-dsh 在 refresh 模式下缺 DSH_CHAMBER_DSH_VERSION 必须报错（无兜底字面量）', () => {
  const env = { ...process.env }
  delete env.DSH_CHAMBER_DSH_VERSION
  const repoRoot = new URL('../../..', import.meta.url).pathname
  const result = spawnSync(process.execPath, [new URL('./bundle-dsh.mjs', import.meta.url).pathname, '--refresh-lockfile'], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
  })
  assert.equal(result.status, 1, 'refresh without the explicit version must exit before any install/write')
  assert.match(result.stderr, /--refresh-lockfile 必须显式给出 DSH_CHAMBER_DSH_VERSION/u)
  const source = readFileSync(new URL('./bundle-dsh.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /return '\d+\.\d+\.\d+(-(?:alpha|beta|rc)\.\d+)?';/u,
    'the bundle fallback literal must stay deleted (apply-pin owns the value)')
})
