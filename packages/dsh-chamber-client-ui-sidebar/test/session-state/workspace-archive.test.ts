import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { recordInstanceGraphRelease } from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'
import { sessionDeleteRequest } from '../../src/client/session-delete.ts'
import { awaitingWorkspaceBaseline, observeWorkspaceArchive, deletionOwner, observeDeletion, bindWorkspaceArchive, type WorkspaceArchiveRequest } from '../../src/client/workspace-archive.ts'
import { workspaceMenuActions } from '../../src/client/workspace-menu.ts'

const id = 'ssh-dev'
const fingerprint = 'a'.repeat(64)
const row = { id: 'w', title: 'Project', sessions: [], sessionIds: [] }
const server: ChamberServerAggregate = {
  id, sourceFingerprint: fingerprint, label: 'Dev', connected: true, workspaces: [row],
  kind: 'dsh', transport: 'ssh', phase: 'ready', updatedAt: 0,
}
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn()
  chamberBridge.publish([])
  recordInstanceGraphRelease(id, undefined)
})

function mount(generation = 1, available: { archiveAllSessions?: boolean; deleteSession?: boolean } = {}) {
  const calls: unknown[] = []
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    const invoke = () => listener()
    listeners.add(invoke)
    return () => listeners.delete(invoke)
  }
  const state = {
    capabilities: undefined as { sessionDelete: boolean } | undefined, deleting: [] as string[],
    allowed: true, phase: 'ready', ids: ['one', 'hidden', 'already'],
    archive: async (): Promise<readonly string[]> => ['one', 'hidden'],
  }
  const uiWorkspace: Record<string, unknown> = {}
  if (available.deleteSession !== false)
    uiWorkspace.deleteSession = async (id: string) => { calls.push(['delete',id]); return [id] }
  if (available.archiveAllSessions !== false)
    uiWorkspace.archiveAllSessions = (...args: unknown[]) => { calls.push(args); return state.archive() }
  const services: Record<string, unknown> = {
    chamberInstanceId: id, chamberSourceFingerprint: fingerprint, chamberBootGeneration: generation,
    uiWorkspace,
  }
  const ctx = {
    get: (key: string) => services[key],
    inject: (_deps: string[], apply: (scope: unknown) => void) => apply(ctx),
    effect: (effect: () => (() => void) | undefined) => { const retire = effect(); if (retire) cleanup.push(retire) },
    workspaces: { list: { subscribe, getSnapshot: () => ({
      capabilities: state.capabilities, deletingSessionIds: state.deleting, phase: state.phase, state: 'idle', archivedSessionIds: ['already'], items: [{ workspaceId: 'w', sessionIds: state.ids }],
    }) } },
    remoteAccess: { source: (...args: string[]) => {
      if (args[0] === 'session') assert.deepEqual(args, ['session', args[1], 'workspace/deleteSession'])
      else assert.deepEqual(args, ['workspace', 'w', 'workspace/archiveAllSessions'])
      return { subscribe, getSnapshot: () => state.allowed }
    } },
    emit: (...args: unknown[]) => { calls.push(args) },
  }
  bindWorkspaceArchive(ctx as unknown as Context)
  chamberBridge.publish([server])
  recordInstanceGraphRelease(id, '0.2.3-alpha.4')
  return { state, calls, listeners }
}

function action(source = server) {
  let request: WorkspaceArchiveRequest | undefined
  const menu = workspaceMenuActions(source, 'w', {
    t: key => key,
    onArchiveWorkspace: value => { request = value },
    onDeleteWorkspace: () => assert.fail('unexpected delete'),
    armWorkspaceRename: () => assert.fail('unexpected rename'),
  }).find(entry => entry.id === 'archiveAllSessions')
  menu?.run?.()
  return { menu, request }
}

test('the menu needs a mounted, supported, allowed owner with a ready workspace baseline', () => {
  assert.equal(action().menu, undefined)
  const { state } = mount()
  assert.ok(action().menu)
  for (const version of [undefined, 'malformed', '0.2.3-alpha.3']) {
    recordInstanceGraphRelease(id, version)
    assert.equal(action().menu, undefined)
  }
  recordInstanceGraphRelease(id, '0.3.0-alpha.1')
  state.allowed = false
  assert.equal(action().menu, undefined)
  state.allowed = true
  state.phase = 'pending'
  assert.equal(action().menu, undefined)
  state.phase = 'ready'
  state.ids = ['already']
  assert.equal(action().menu?.disabled, true)
  assert.equal(action().request, undefined)
})

test('confirm sends one Host command for the complete membership and reports only newly archived ids', async () => {
  const { calls, state } = mount()
  state.archive = async () => ['hidden']
  const { request } = action()
  assert.deepEqual(calls, [])
  assert.equal(request?.count, 2)
  const removed: unknown[] = []
  cleanup.push(chamberBridge.onSessionRemoved(fact => removed.push(fact)))
  assert.equal(await request?.confirm(), 'archived')
  assert.deepEqual(calls, [['w'], ['workspace/sessions-archived', ['hidden']]])
  assert.deepEqual(removed, [{ sourceId: id, sessionId: 'hidden' }])
})

test('active work refuses the whole command without stopping or announcing any member', async () => {
  const { state, calls } = mount()
  state.archive = async () => { throw Object.assign(new Error(), { rpcError: { code: 'workspace/sessions-active' } }) }
  assert.equal(await action().request?.confirm(), 'active')
  assert.deepEqual(calls, [['w']])
})

test('lost and malformed bulk replies request reconciliation without replaying the command or inventing removals', async () => {
  const { state, calls } = mount()
  const removed: unknown[] = []
  cleanup.push(chamberBridge.onSessionRemoved(fact => removed.push(fact)))
  state.archive = async () => { throw new Error('response lost') }
  assert.equal(await action().request?.confirm(), 'unknown')
  state.archive = async () => ['one', 42] as unknown as string[]
  assert.equal(await action().request?.confirm(), 'unknown')
  state.archive = async () => { throw { rpcError: { code: 'workspace/not-found' } } }
  assert.equal(await action().request?.confirm(), 'failed')
  assert.deepEqual(calls, [['w'], ['w'], ['w']])
  assert.deepEqual(removed, [])
})

test('a confirmed empty source projection disables the command even before the owner snapshot catches up', () => {
  const { calls } = mount()
  const { menu, request } = action({ ...server, workspaces: [{ ...row, hasUnarchivedMember: false }] })
  assert.equal(menu?.disabled, true)
  assert.equal(request, undefined)
  assert.deepEqual(calls, [])
})

test('confirm rechecks permissions, membership, and boot identity before dispatch', async () => {
  const { state, calls } = mount()
  const { request } = action()
  state.allowed = false
  assert.equal(await request?.confirm(), 'changed')
  state.allowed = true
  state.ids = ['one', 'changed']
  assert.equal(await request?.confirm(), 'changed')
  state.ids = ['one', 'hidden']
  const next = mount(2)
  assert.equal(await request?.confirm(), 'changed')
  assert.deepEqual(calls, [])
  mount(1)
  assert.equal(await action().request?.confirm(), 'archived')
  assert.deepEqual(next.calls[0], ['w'])
})

test('an in-flight response from an obsolete source cannot update the replacement', async () => {
  const { calls } = mount()
  const removed: unknown[] = []
  cleanup.push(chamberBridge.onSessionRemoved(fact => removed.push(fact)))
  const pending = action().request?.confirm()
  chamberBridge.publish([{ ...server, sourceFingerprint: 'b'.repeat(64) }])
  await pending
  assert.deepEqual(calls, [['w']])
  assert.deepEqual(removed, [])
})

test('delete needs capability, session access and the same boot through confirmation', async () => {
  const { state, calls } = mount()
  const request = () => sessionDeleteRequest(server, 'one', 'One')
  assert.equal(request(), undefined)
  state.capabilities = { sessionDelete: true }
  const owner = deletionOwner(server)!
  assert.equal(owner.allowed('one', true), false)
  assert.equal(owner.allowed('already', true), true)
  const first = request()!
  state.allowed = false
  assert.equal(request(), undefined)
  assert.equal(await first.confirm(), 'changed')
  state.allowed = true
  state.deleting.push('one')
  assert.equal(request(), undefined)
  state.deleting.length = 0
  assert.equal(await request()!.confirm(), 'deleted')
  const stale = request()!
  const next = mount(2)
  next.state.capabilities = { sessionDelete: true }
  assert.equal(await stale.confirm(), 'changed')
  assert.deepEqual(calls, [['delete', 'one']])
  assert.deepEqual(next.calls, [])
})

test('a missing archiveAllSessions hides archive-all without blocking the deletion owner', async () => {
  const { state, calls } = mount(1, { archiveAllSessions: false })
  const { menu, request } = action()
  assert.equal(menu, undefined, 'archive-all stays unavailable without its Host command')
  assert.equal(request, undefined)
  state.capabilities = { sessionDelete: true }
  const owner = deletionOwner(server)
  assert.ok(owner, 'the deletion owner is built without archiveAllSessions')
  state.deleting.length = 0
  const deleteRequest = sessionDeleteRequest(server, 'one', 'One')
  assert.ok(deleteRequest, 'deletion controls stay available through the same owner')
  assert.equal(await deleteRequest.confirm(), 'deleted')
  assert.deepEqual(calls, [['delete', 'one']])
  const next = mount(2, { archiveAllSessions: false })
  next.state.capabilities = { sessionDelete: true }
  assert.ok(deletionOwner(server), 'a replacement boot keeps deletion ownership')
  assert.equal(action().menu, undefined, 'the replacement boot also hides archive-all')
})

test('archive-all remains available while a missing deleteSession only unbinds deletion', () => {
  const { state, calls } = mount(1, { deleteSession: false })
  const { menu, request } = action()
  assert.ok(menu, 'archive-all does not depend on deleteSession')
  assert.equal(request?.count, 2)
  state.capabilities = { sessionDelete: true }
  assert.equal(deletionOwner(server), undefined)
  assert.equal(sessionDeleteRequest(server, 'one', 'One'), undefined)
  assert.deepEqual(calls, [])
})

test('deletion permission changes update open controls, rebind on reboot and detach on close', () => {
  const first = mount()
  first.state.capabilities = { sessionDelete: true }
  const visible: boolean[] = []
  const off = observeDeletion(id, fingerprint, ['one']).subscribe(() => {
    visible.push(sessionDeleteRequest(server, 'one', 'One') !== undefined)
  })
  assert.equal(first.listeners.size, 2)
  first.state.allowed = false
  for (const refresh of first.listeners) refresh()
  assert.equal(visible.at(-1), false)
  const next = mount(2)
  assert.equal(first.listeners.size, 0)
  assert.equal(next.listeners.size, 2)
  next.state.capabilities = { sessionDelete: true }
  for (const refresh of next.listeners) refresh()
  assert.equal(visible.at(-1), true)
  off()
  assert.equal(next.listeners.size, 0)
})

test('a cold popup borrows the projected source only when subscribed and updates on live baseline', async () => {
  chamberBridge.publish([server])
  const popup = observeDeletion(id, fingerprint, ['already'])
  assert.equal(chamberBridge.sourceResidences().size, 0)
  const visible: boolean[] = []
  const off = popup.subscribe(() => visible.push(deletionOwner(server)?.allowed('already', true) === true))
  assert.equal(chamberBridge.sourceResidences().get(id), fingerprint)
  assert.equal(deletionOwner(server), undefined)
  assert.equal(awaitingWorkspaceBaseline(id, fingerprint), true)
  const { state, listeners } = mount()
  state.phase = 'pending'
  state.capabilities = { sessionDelete: true }
  for (const refresh of listeners) refresh()
  assert.equal(visible.at(-1), false)
  state.phase = 'ready'
  for (const refresh of listeners) refresh()
  assert.equal(visible.at(-1), true)
  assert.equal(awaitingWorkspaceBaseline(id, fingerprint), false)
  const request = sessionDeleteRequest(server, 'already', 'Archived')!
  off()
  const close = chamberBridge.retainSource(id, fingerprint)
  await Promise.resolve()
  assert.ok(chamberBridge.sourceResidences().has(id))
  close()
  const pending = request.confirm()
  await Promise.resolve()
  assert.ok(chamberBridge.sourceResidences().has(id))
  assert.equal(await pending, 'deleted')
  assert.equal(chamberBridge.sourceResidences().size, 0)
})

test('workspace archive watches access on a cold owner and protects an outstanding command', async () => {
  chamberBridge.publish([server])
  const available: boolean[] = []
  const off = observeWorkspaceArchive(id, fingerprint, 'w').subscribe(() => available.push(!!action().menu))
  const { state, listeners } = mount()
  state.allowed = false
  for (const refresh of listeners) refresh()
  assert.equal(available.at(-1), false)
  state.allowed = true
  for (const refresh of listeners) refresh()
  assert.equal(available.at(-1), true)
  let complete!: (ids: readonly string[]) => void
  state.archive = () => new Promise(resolve => { complete = resolve })
  const pending = action().request!.confirm()
  off()
  await Promise.resolve()
  assert.ok(chamberBridge.sourceResidences().has(id))
  complete(['one'])
  assert.equal(await pending, 'archived')
  assert.equal(chamberBridge.sourceResidences().size, 0)
})

test('independent releases and stale tokens cannot release a replacement source', async () => {
  chamberBridge.publish([server])
  const first = chamberBridge.retainSource(id, fingerprint)
  const second = chamberBridge.retainSource(id, fingerprint)
  first()
  first()
  await Promise.resolve()
  assert.ok(chamberBridge.sourceResidences().has(id))
  const next = 'b'.repeat(64)
  chamberBridge.publish([{ ...server, sourceFingerprint: next }])
  assert.equal(chamberBridge.sourceResidences().size, 0)
  const release = chamberBridge.retainSource(id, next)
  second()
  chamberBridge.retainSource(id, fingerprint)()
  await Promise.resolve()
  assert.equal(chamberBridge.sourceResidences().get(id), next)
  release()
  await Promise.resolve()
  assert.equal(chamberBridge.sourceResidences().size, 0)
})
