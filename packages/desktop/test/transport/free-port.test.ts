/**
 * findFreePort tests: backoff over the dev control-plane port range.
 * Pure node:net — no Electron binary involved.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:net'
import { findFreePort } from '../../free-port.ts'

/** Bind a real server on 127.0.0.1 and return its port (listening stays on). */
function occupyPort(requestedPort = 0): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer()
    server.once('error', reject)
    server.listen(requestedPort, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({
        port,
        close: () =>
          new Promise((done) => {
            server.close(() => done())
          }),
      })
    })
  })
}

/** Reserve both ports so an unrelated test cannot own the successor from the start. */
async function occupyAdjacentPorts() {
  for (let attempt = 0; attempt < 16; ++attempt) {
    const successor = await occupyPort()
    try {
      const base = await occupyPort(successor.port - 1)
      return { base, successor }
    } catch (error) {
      await successor.close()
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    }
  }
  throw new Error('could not reserve two adjacent loopback ports for the backoff test')
}

test('returns start when the base port is free', async () => {
  // Use a just-freed ephemeral port as base instead of the fixed dev default
  // (17520): a dev instance running during the test would otherwise occupy it
  // and turn this into a spurious backoff failure.
  const ephemeral = await occupyPort()
  const base = ephemeral.port
  await ephemeral.close()
  const first = await findFreePort(base, { attempts: 1 })
  assert.equal(first, base)
})
test('backs off past an occupied port', async () => {
  const { base, successor } = await occupyAdjacentPorts()
  try {
    await successor.close()
    const first = await findFreePort(base.port, { attempts: 2 })
    assert.equal(first, successor.port)
  } finally {
    await base.close()
  }
})
test('rejects when the whole range is occupied', async () => {
  const first = await occupyPort()
  try {
    await assert.rejects(
      () => findFreePort(first.port, { attempts: 1 }),
      (err: unknown) => err instanceof RangeError && /no free port/.test(err.message),
    )
  } finally {
    await first.close()
  }
})
test('validates start and attempts', async () => {
  await assert.rejects(() => findFreePort(-1), RangeError)
  // 0 means "OS-assigned ephemeral" and is not a probe base.
  await assert.rejects(() => findFreePort(0), RangeError)
  await assert.rejects(() => findFreePort(70000), RangeError)
  await assert.rejects(() => findFreePort(17520, { attempts: 0 }), RangeError)
})
