/** Real disk image and ZIP round trips and injected DMG orchestration. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_NAME, appLayout, dmgConvertArgs, dmgCreateArgs, parseBuildSwiftAppArgs, stageDmgVolume } from '../../../macos/scripts/build-swift-app.mjs'
import { createStyledDmg } from '../../../macos/scripts/dmg.mjs'
import { tempOut, runFixtureBuildSwiftApp, removeSwiftAppTestOutput, unregisterSwiftAppTestBundles, onTerminalCleanup } from '../test/support/build-swift-app-fixtures.mjs'

test('release ZIP preserves the payload and ticket with a prepared or corrupted private archive', () => {
  const out = tempOut()
  try {
    const app = path.join(out, 'ZIP fixture.app')
    const contents = path.join(app, 'Contents')
    const pendingZip = path.join(out, 'private.zip')
    mkdirSync(contents, { recursive: true })
    writeFileSync(path.join(contents, 'payload'), 'unchanged payload')
    const packed = spawnSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, pendingZip], { encoding: 'utf8' })
    assert.equal(packed.status, 0, packed.stderr)
    const ticket = Buffer.from([12, 0, 255, 1])
    const ticketFile = path.join(contents, 'CodeResources')
    writeFileSync(ticketFile, ticket)
    // macOS can attach provenance to files created by the test process.
    const metadata = spawnSync('/usr/bin/xattr', [ticketFile], { encoding: 'utf8' })
    assert.equal(metadata.status, 0, metadata.stderr)
    const script = fileURLToPath(new URL('../../../scripts/release/feed/finalize-native-zip.sh', import.meta.url))
    for (const input of ['prepared', 'corrupted']) {
      if (input === 'corrupted') writeFileSync(pendingZip, 'interrupted ZIP')
      const finalZip = path.join(out, `${input}.zip`)
      const mode = input === 'prepared' && metadata.stdout.trim() === '' ? 'append-ticket' : 'full-archive'
      const result = spawnSync('/bin/bash', [script, app, pendingZip, finalZip], { encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      assert.ok(result.stdout.includes(`mode=${mode}`), result.stdout)
      assert.equal(existsSync(pendingZip), false)
      const archived = spawnSync('/usr/bin/unzip', ['-p', finalZip, 'ZIP fixture.app/Contents/CodeResources'])
      assert.equal(archived.status, 0, String(archived.stderr))
      assert.deepEqual(archived.stdout, ticket)
      assert.equal(spawnSync('/usr/bin/unzip', ['-p', finalZip, 'ZIP fixture.app/Contents/payload'], { encoding: 'utf8' }).stdout, 'unchanged payload')
    }
  } finally {
    removeSwiftAppTestOutput(out)
  }
})

test('⑥b 注入式 DMG 执行器：调用参数与步骤序列（不真造 DMG）', async () => {
  const out = tempOut()
  try {
    const logs = []
    const io = { log: (line) => logs.push(line), error: () => {} }
    const calls = []
    const deps = {
      createStyledDmg: (options) => {
        // 执行器必须在装配**完成之后**拿到最终 .app（Info.plist 已写、图标已就位）。
        assert.ok(existsSync(path.join(options.appDir, 'Contents', 'Info.plist')),
          '执行器拿到的必须是已装配完成的 .app')
        options.io.log('  [dmg-executor]')
        calls.push(options)
        return { outPath: options.outPath, bytes: 1 }
      },
    }
    const layout = appLayout(out)
    const result = await runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--skip-build', '--skip-web-dist', '--skip-sidecar', '--no-sign', '--no-zip',
    ]), io, deps)
    assert.equal(result.dryRun, false)
    assert.equal(calls.length, 1, '未 --no-dmg 时执行器必须恰好调用一次')
    assert.equal(calls[0].appDir, layout.appDir, 'DMG 卷内容必须是最终 .app')
    assert.equal(calls[0].appName, APP_NAME, '卷名必须来自 --app-name 的解析结果')
    assert.equal(calls[0].outPath, layout.dmgPath, '产物路径必须是 artifactBasename 派生的精确 .dmg')
    assert.equal(calls[0].io, io, '执行器必须复用同一个 io（日志出口一处）')
    // 步骤序列：[6] 计划行 → 执行器 → 完成日志（顺序不得倒）。
    const planIndex = logs.findIndex((line) => /\[6\] dmg →/.test(line))
    const callIndex = logs.indexOf('  [dmg-executor]')
    const doneIndex = logs.findIndex((line) => line.includes('完成：'))
    assert.ok(planIndex >= 0 && callIndex > planIndex && doneIndex > callIndex,
      `步骤序列错误（plan=${planIndex} call=${callIndex} done=${doneIndex}）：${logs.join('\n')}`)

    // --no-dmg：执行器绝不调用（开关真的收敛了这一步）。
    await runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--skip-build', '--skip-web-dist', '--skip-sidecar', '--no-sign', '--no-zip', '--no-dmg',
    ]), io, deps)
    assert.equal(calls.length, 1, '--no-dmg 时执行器不得再被调用')
  } finally {
    removeSwiftAppTestOutput(out)
  }
})

test('⑥c 注入式 DMG 执行器失败必须 loud 冒泡（不打印完成）', async () => {
  const out = tempOut()
  try {
    const logs = []
    await assert.rejects(
      runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
        '--out', out, '--skip-build', '--skip-web-dist', '--skip-sidecar', '--no-sign', '--no-zip',
      ]), { log: (line) => logs.push(line), error: () => {} }, {
        createStyledDmg: () => { throw new Error('Finder 未在时限内写出内容级拖拽布局') },
      }),
      /Finder 未在时限内写出内容级拖拽布局/,
      '执行器失败必须从 runBuildSwiftApp 冒泡——吞掉后照报「完成」就是发出没有拖拽提示的 DMG',
    )
    assert.ok(!logs.some((line) => line.includes('完成：')), '失败路径不得打印完成日志')
  } finally {
    removeSwiftAppTestOutput(out)
  }
})

test('in-place DMG staging refuses extra inputs and output inside the private directory', () => {
  const out = tempOut()
  try {
    const parent = path.join(out, 'staged')
    const appDir = path.join(parent, 'fixture.app')
    mkdirSync(appDir, { recursive: true })
    chmodSync(parent, 0o700)
    assert.throws(() => createStyledDmg({
      appDir, appName: 'fixture', outPath: path.join(out, 'archive.dmg'), useAppParent: true,
    }), /readable and traversable/)
    chmodSync(parent, 0o755)
    assert.throws(() => createStyledDmg({
      appDir, appName: 'fixture', outPath: path.join(parent, 'archive.dmg'), useAppParent: true,
    }), /output outside/)
    const extra = path.join(parent, 'private.txt')
    writeFileSync(extra, 'not a distribution input')
    assert.throws(() => createStyledDmg({
      appDir, appName: 'fixture', outPath: path.join(out, 'archive.dmg'), useAppParent: true,
    }), /containing only the named .app/)
    assert.equal(existsSync(extra), true)
    assert.equal(existsSync(appDir), true)
  } finally {
    removeSwiftAppTestOutput(out)
  }
})

test('⑬ 真实 DMG：卷内含 .app + /Applications 链接，卷名 = --app-name', async (t) => {
  if (!existsSync('/usr/bin/hdiutil')) {
    t.skip('hdiutil 不可用')
    return
  }
  const out = tempOut()
  let primaryError
  try {
    await runFixtureBuildSwiftApp(parseBuildSwiftAppArgs([
      '--out', out, '--app-name', 'dsh-chamber',
      '--artifact-basename', 'dsh-chamber-9.9.9-macos-arm64',
      '--skip-build', '--skip-sidecar', '--skip-web-dist', '--no-sign', '--no-zip', '--no-dmg',
    ]), { log: () => {}, error: () => {} })
    // 本测试只做真 hdiutil 往返：stage → UDRW → 挂载查内容/卷名 → ULFO 转换 → 再挂载。
    // 不跑 createStyledDmg 的 Finder 布局步：它会把卷挂到 /Volumes 并驱动 Finder 弹出带
    // 背景图的 DMG 窗口（测试没有理由占屏，且 stub 装配的窗口与真实产物并不一致）；布局的
    // 内容级判据由发布路径（createStyledDmg → verifyDmgLayout，每次出 DMG 都跑）与纯测试
    // ⑬/⑬d–⑬f 钉住，这里不再重复，也不再断言 .DS_Store。
    const dmg = path.join(out, 'dsh-chamber-9.9.9-macos-arm64.dmg')
    const rw = path.join(out, 'dsh-chamber.rw.dmg')
    const stage = path.join(out, 'stage')
    // /Volumes 是全局命名空间。用唯一卷名避免并发装配互抢挂载点，保留卷名断言。
    const volumeName = `dsh-chamber-t${process.pid}-${Math.random().toString(36).slice(2, 6)}`
    // macOS 27 起 hdiutil create 被弃用并在 stderr 恒定打弃用警告：它是**警告不是失败**
    // （用户实测 create.status 仍为 0），断言消息里滤掉；status 仍严格判 0。
    const clean = (r) => (r.stderr + r.stdout).split('\n')
      .filter((line) => !/is deprecated/.test(line)).join('\n')
    const sleep = (seconds) => spawnSync('sleep', [String(seconds)])
    // 并发池下的瞬时失败退避重试；最终失败仍 loud（消息含完整输出，不再是只有尾部）。
    const runRetry = (cmd, args, attempts = 3) => {
      let last = spawnSync(cmd, args, { encoding: 'utf8' })
      for (let index = 1; index < attempts && last.status !== 0; index += 1) {
        sleep(0.5 * index)
        last = spawnSync(cmd, args, { encoding: 'utf8' })
      }
      return last
    }
    stageDmgVolume(path.join(out, 'dsh-chamber.app'), stage, volumeName)
    const create = runRetry('hdiutil', dmgCreateArgs(volumeName, stage, rw))
    assert.equal(create.status, 0, clean(create))
    const convert = runRetry('hdiutil', dmgConvertArgs(rw, dmg))
    assert.equal(convert.status, 0, clean(convert))
    assert.ok(existsSync(dmg), 'DMG 应产出')
    // 挂到 /Volumes（与发布路径 createStyledDmg 相同）：把挂载点放进 RAM 卷时
    // hdiutil attach 会以「权限被拒绝」失败（实测），所以不指定 -mountpoint。
    const mount = path.join('/Volumes', volumeName)
    // 终态信号（runner 超时/兄弟文件失败）下先卸卷再清目录：卷还挂着时
    // rmSync 会 EBUSY，把整块内存盘连同未卸的镜像一起留在 /Volumes。
    onTerminalCleanup(() => { spawnSync('hdiutil', ['detach', mount, '-force'], { encoding: 'utf8' }) })
    // 与发布路径 attach 对齐（macos/scripts/dmg.mjs 的 -noverify -noautoopen）：
    // 默认 attach 会先做整镜像校验（实测 ≈4s），发布腿用 -noverify，测试不应额外付这笔。
    const attach = runRetry('hdiutil', ['attach', dmg, '-noverify', '-noautoopen', '-readonly', '-nobrowse'])
    assert.equal(attach.status, 0, clean(attach))
    try {
      assert.ok(existsSync(mount), 'DMG 应挂载到 /Volumes/<卷名>')
      assert.ok(existsSync(path.join(mount, `${volumeName}.app`, 'Contents', 'Info.plist')))
      assert.ok(lstatSync(path.join(mount, 'Applications')).isSymbolicLink(), '挂载卷内应有 /Applications 链接')
      // attach 返回时卷名可能尚未被 diskutil 登记（并发负载下更明显）：有界轮询到 ~5s。
      let info = spawnSync('diskutil', ['info', mount], { encoding: 'utf8' })
      for (let index = 1; index < 10; index += 1) {
        if (new RegExp('Volume Name:\\s+' + volumeName).test(info.stdout)) break
        sleep(0.5)
        info = spawnSync('diskutil', ['info', mount], { encoding: 'utf8' })
      }
      assert.match(info.stdout, new RegExp('Volume Name:\\s+' + volumeName))
    } finally {
      try {
        unregisterSwiftAppTestBundles(mount)
      } finally {
        // detach 必须真正生效：按**挂载点本身消失**判定。卷还在时外层 rmSync 会
        // EBUSY；attach 成功后即使内容断言先抛，finally 也要先卸卷。
        const detachVolume = () => {
          for (let attempt = 0; attempt < 5; attempt += 1) {
            if (!existsSync(mount)) return
            spawnSync('hdiutil', ['detach', mount, '-force'], { encoding: 'utf8' })
            if (!existsSync(mount)) return
            sleep(0.5 * (attempt + 1))
          }
          if (existsSync(mount)) {
            throw new Error('hdiutil detach 失败（挂载卷会残留并让清理 EBUSY）：hdiutil detach ' + mount + ' -force')
          }
        }
        detachVolume()
      }
      assert.ok(!existsSync(mount), '测试结束必须不残留挂载内容')
    }
  } catch (error) {
    primaryError = error
  } finally {
    try {
      removeSwiftAppTestOutput(out)
    } catch (cleanupError) {
      if (primaryError !== undefined) {
        throw new AggregateError([primaryError, cleanupError],
          primaryError.message + '；清理同时失败（挂载卷可能仍残留）：' + cleanupError.message)
      }
      throw cleanupError
    }
  }
  if (primaryError !== undefined) throw primaryError
})
