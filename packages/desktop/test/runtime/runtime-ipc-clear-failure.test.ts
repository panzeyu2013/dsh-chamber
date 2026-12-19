/**
 * A6: RUNTIME_CLEAR_FAILURE must honor the direct managementSupported gate:
 * read-only platforms never clear/rewrite failure evidence; managed platforms
 * remove the selected failure record and refresh the runtime projection.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordRuntimeFailure } from '@dsh-chamber/dsh-runtime'
import { IPC_CHANNELS } from '../../ipc-events.ts'
import { registerRuntimeHandlersB } from '../../shell-ipc-runtime.ts'

function fixture(root: string, managementSupported: boolean) {
  const handlers = new Map<string, (args: unknown) => Promise<unknown>>()
  let refreshed = 0
  const state = { phase: 'failed', source: 'user', managementSupported }
  const ctx = {
    deps: {
      ipc: { handle(channel: string, handler: (args: unknown) => Promise<unknown>) { handlers.set(channel, handler) } },
      ctx: {
        refreshRuntimeEvidence: async () => { refreshed += 1 },
        runStorePruneIfNeeded: async () => {},
        runtimeActionAllowed: () => managementSupported,
        runtimeBaseDir: root,
        runtimeController: { getState: () => state },
        runtimeOperationBusy: () => false,
        runtimeWriterFence: { busy: false, tryAcquire: () => ({ release: () => {} }) },
        settingsIO: { current: () => ({ registryOrigin: 'https://registry.npmjs.org' }) },
      },
    },
    confirmRuntimeMutation: async () => true,
    runRuntimeCheck: async () => state,
  }
  registerRuntimeHandlersB(ctx as unknown as Parameters<typeof registerRuntimeHandlersB>[0])
  const handler = handlers.get(IPC_CHANNELS.RUNTIME_CLEAR_FAILURE)
  assert.ok(handler !== undefined, 'clear-failure handler registered')
  return { handler, state, refreshed: () => refreshed }
}

test('clear failure: read-only platform does not delete failure evidence or refresh projection', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-clear-failure-ro-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  recordRuntimeFailure(root, { version: '1.0.0', phase: 'probe', error: 'failed' })
  const failure = join(root, 'dsh-runtime', 'failures', '1.0.0.json')
  assert.equal(existsSync(failure), true)
  const f = fixture(root, false)
  const result = await f.handler({ version: '1.0.0' })
  assert.equal(result, f.state)
  assert.equal(existsSync(failure), true, 'read-only platform keeps failure evidence')
  assert.equal(f.refreshed(), 0, 'read-only platform does not refresh/clear projection')
})

test('clear failure: managed platform deletes the selected failure record and refreshes evidence', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-clear-failure-rw-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  recordRuntimeFailure(root, { version: '1.0.0', phase: 'probe', error: 'failed' })
  const failure = join(root, 'dsh-runtime', 'failures', '1.0.0.json')
  assert.equal(existsSync(failure), true)
  const f = fixture(root, true)
  await f.handler({ version: '1.0.0' })
  assert.equal(existsSync(failure), false, 'managed platform deletes the failure record')
  assert.equal(f.refreshed(), 1, 'managed platform refreshes the runtime projection')
})
