/**
 * pluginNavigation provider (`plugin-navigation.ts`): all four methods queue a page
 * target and surface the settings dialog. Either consumer may arrive late (both peers
 * are deferred chunks), so a queued request must never be dropped or thrown.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createOpenRetryScheduler,
  createPluginNavigation,
  type PluginNavigationTarget,
} from '../../src/client/plugin-navigation.ts'

test('a built-in item supersedes an earlier bundle and survives both deferred peers', () => {
  let ready = false
  const navigation = createPluginNavigation({ openSettingsSection: () => ready })
  navigation.provider.openBundle('old')
  navigation.provider.openItem('ui-cua')
  const targets: PluginNavigationTarget[] = []
  navigation.attach(target => targets.push(target))
  ready = true
  assert.equal(navigation.retryOpen(), true)
  assert.equal(navigation.retryOpen(), false)
  assert.deepEqual(targets, [{ kind: 'item', id: 'ui-cua' }])
  navigation.provider.openItem('other')
  assert.deepEqual(targets[1], { kind: 'item', id: 'other' })
})

test('a request before the page store exists applies on attach', () => {
  const opens: string[] = []
  const navigation = createPluginNavigation({
    openSettingsSection: () => {
      opens.push('open')
      return true
    },
  })
  navigation.provider.openList()
  assert.deepEqual(opens, ['open'], 'the dialog half is requested even before the store binds')
  const targets: PluginNavigationTarget[] = []
  const detach = navigation.attach(target => {
    targets.push(target)
  })
  assert.deepEqual(targets, ['list'])
  navigation.provider.openBundle('@deepseek-ai/plugin')
  assert.deepEqual(
    targets,
    ['list', { kind: 'package', name: '@deepseek-ai/plugin' }],
    'openBundle queues the package view target; applyNavigation supplies the settings detail tab',
  )
  detach()
  navigation.provider.openList()
  assert.equal(targets.length, 2, 'a detached store receives nothing; the target queues again')
})

test('an absent seat keeps the open queued until retryOpen flushes it once', () => {
  let present = false
  let opens = 0
  const navigation = createPluginNavigation({
    openSettingsSection: () => {
      if (present) opens += 1
      return present
    },
  })
  navigation.provider.openList()
  assert.equal(opens, 0)
  present = true
  navigation.retryOpen()
  assert.equal(opens, 1)
  navigation.retryOpen()
  assert.equal(opens, 1, 'a flushed open is not repeated')
})

test('a later successful request clears a previously queued open', () => {
  let present = false
  let opens = 0
  const navigation = createPluginNavigation({
    openSettingsSection: () => {
      if (present) opens += 1
      return present
    },
  })
  navigation.provider.openList()
  assert.equal(opens, 0)
  present = true
  navigation.provider.openList()
  assert.equal(opens, 1)
  navigation.retryOpen()
  assert.equal(opens, 1, 'the queued open was cleared by the successful request')
})

test('the latest target wins while the store is absent', () => {
  const navigation = createPluginNavigation({ openSettingsSection: () => true })
  navigation.provider.openBundle('first')
  navigation.provider.openList()
  const targets: PluginNavigationTarget[] = []
  navigation.attach(target => {
    targets.push(target)
  })
  assert.deepEqual(targets, ['list'])
})

test('retryOpen reports whether a queued open was flushed', () => {
  let present = false
  const navigation = createPluginNavigation({ openSettingsSection: () => present })
  assert.equal(navigation.retryOpen(), false, 'nothing queued: nothing flushed')
  navigation.provider.openList()
  assert.equal(navigation.retryOpen(), false, 'still refused: stays queued')
  present = true
  assert.equal(navigation.retryOpen(), true)
  assert.equal(navigation.retryOpen(), false, 'a flushed open is not repeated')
})

test('the bounded retry scheduler stops on success, exhausts, and cancels', () => {
  const runs: (() => void)[] = []
  const cancelCalls: number[] = []
  let opens = 0
  let flushed = false
  const scheduler = createOpenRetryScheduler({
    retryOpen: () => {
      opens += 1
      return flushed
    },
    schedule: run => {
      runs.push(run)
      return () => {
        cancelCalls.push(runs.length)
      }
    },
    maxAttempts: 3,
  })
  scheduler.request()
  scheduler.request()
  assert.equal(runs.length, 1, 'one retry in flight: no duplicate timers')
  runs[0]!()
  assert.equal(opens, 1)
  assert.equal(runs.length, 2, 'a refused retry re-arms while attempts remain')
  runs[1]!()
  assert.equal(runs.length, 3)
  runs[2]!()
  assert.equal(runs.length, 3, 'exhausted: the series stops')
  // A fresh click starts a fresh bounded series (the previous one exhausted).
  scheduler.request()
  assert.equal(runs.length, 4)
  // Success stops the series immediately.
  flushed = true
  runs[3]!()
  assert.equal(runs.length, 4, 'a successful retry stops the series')
  // Teardown cancels the pending retry and refuses further arming.
  scheduler.request()
  assert.equal(runs.length, 5)
  scheduler.cancel()
  runs[4]!()
  assert.equal(runs.length, 5, 'a cancelled scheduler never re-arms')
  assert.deepEqual(cancelCalls, [5], 'cancel releases the injected timer')
})

test('openSection queues the upstream section target and surfaces the settings dialog', () => {
  let ready = false
  const navigation = createPluginNavigation({ openSettingsSection: () => ready })
  navigation.provider.openSection('connectors', 'remote-fs')
  const targets: PluginNavigationTarget[] = []
  navigation.attach(target => {
    targets.push(target)
  })
  assert.deepEqual(
    targets,
    [{ kind: 'section', sectionId: 'connectors', entryId: 'remote-fs' }],
    'the page store applies the target as soon as it attaches; the shell open retries separately',
  )
  assert.equal(navigation.retryOpen(), false, 'an absent seat keeps the shell open queued for retry')
  ready = true
  assert.equal(navigation.retryOpen(), true)
  assert.equal(navigation.retryOpen(), false, 'a flushed open is not repeated')
})
