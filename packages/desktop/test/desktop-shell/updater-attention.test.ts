/**
 * updater 注意力（上游 apps/desktop/src/update-attention.ts 的等价物语义，§22.3.5）：
 * 每目标一次 + 焦点即清 + 窗口已聚焦时只消费闩锁不打扰。纯 node：注入 app 双
 * （browser-window-focus 事件）与 flashFrame spy（Windows 任务栏闪烁；非 Windows 不闪）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { makeController } from '../support/updater-harness.ts'

interface AttentionSpy {
  flash: boolean[]
}

/** 注入 app 双 + flashFrame spy；focus() 派发 browser-window-focus（start() 里订阅）。 */
function attentionHarness(options: { focused?: () => boolean } = {}): {
  fake: ReturnType<typeof makeController>['fake']
  controller: ReturnType<typeof makeController>['controller']
  spy: AttentionSpy
  focus: () => void
} {
  const events = new EventEmitter()
  const spy: AttentionSpy = { flash: [] }
  const app = {
    isPackaged: false,
    on: (event: string, handler: () => void) => { events.on(event, handler) },
  }
  const { fake, controller } = makeController({
    deps: {
      app: app as never,
      flashFrame: (on: boolean) => { spy.flash.push(on) },
      ...(options.focused === undefined ? {} : { isWindowFocused: options.focused }),
    },
  })
  return { fake, controller, spy, focus: () => { events.emit('browser-window-focus') } }
}

test('attention: 同一已下载版本只提醒一次，聚焦清除后也不重复', async () => {
  const { fake, controller, spy, focus } = attentionHarness()
  await controller.start()
  fake.emit('update-downloaded', { version: '1.2.3' })
  assert.deepEqual(spy.flash, [true], 'win32 任务栏必须接到 flashFrame(true)')
  // 重复的 update-downloaded（同一版本）不得再打扰。
  fake.emit('update-downloaded', { version: '1.2.3' })
  assert.deepEqual(spy.flash, [true])
  // 焦点即清：停止任务栏闪烁。
  focus()
  assert.deepEqual(spy.flash, [true, false], '聚焦必须停止闪烁')
  // 清过之后再收到同一版本：闩锁不因清除而重置 → 仍然只有一次提醒。
  fake.emit('update-downloaded', { version: '1.2.3' })
  assert.deepEqual(spy.flash, [true, false])
})

test('attention: 已下载目标之后的不同版本完成事件被忽略（候选版本护栏，不重抬提醒）', async () => {
  const { fake, controller, spy } = attentionHarness()
  await controller.start()
  fake.emit('update-downloaded', { version: '1.2.3' })
  fake.emit('update-downloaded', { version: '1.2.4' })
  assert.deepEqual(spy.flash, [true], '与当前目标不一致的完成事件不得触发第二次注意力')
  assert.equal(controller.state().latestVersion, '1.2.3')
})

test('attention: 窗口已聚焦时只消费闩锁、不打扰；之后同一版本也不再提醒', async () => {
  let focused = true
  const { fake, controller, spy } = attentionHarness({ focused: () => focused })
  await controller.start()
  fake.emit('update-downloaded', { version: '1.2.3' })
  assert.deepEqual(spy.flash, [], '已聚焦窗口不得被打扰')
  // 闩锁在聚焦检查之前落：用户离开后同一版本不再补一次打扰。
  focused = false
  fake.emit('update-downloaded', { version: '1.2.3' })
  assert.deepEqual(spy.flash, [])
})

test('attention: 注意力失败绝不反噬更新链（flash 抛错只记日志）', async () => {
  const events = new EventEmitter()
  const { fake, controller } = makeController({
    deps: {
      app: {
        isPackaged: false,
        on: (event: string, handler: () => void) => { events.on(event, handler) },
      } as never,
      flashFrame: () => { throw new Error('flash unavailable') },
    },
  })
  const phases: string[] = []
  controller.subscribe((state) => { phases.push(state.phase) })
  await controller.start()
  fake.emit('update-downloaded', { version: '1.2.3' })
  assert.equal(phases.at(-1), 'downloaded', '注意力抛错不得影响相位')
  events.emit('browser-window-focus')
  assert.equal(phases.at(-1), 'downloaded')
})
