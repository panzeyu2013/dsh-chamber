import { connectionRead, type ConnectionReadOptions } from './connection-read.ts'
import { postUnary } from '@dsh-chamber/dsh-chamber-client-core'
import {
  httpBudgetLaneFor,
  httpBudgetLeaseFor,
  runWithHttpBudget,
} from '@dsh-chamber/dsh-chamber-client-core/http-budget'

export async function readPluginRpc(
  sourceId: string,
  method: 'clientGraph/graph' | 'pluginInventory/list',
  options: ConnectionReadOptions & { fetchImpl?: typeof fetch; origin?: string },
) {
  const { basePath, signal } = connectionRead(sourceId, options)
  const inventory = method === 'pluginInventory/list'
  const result = await runWithHttpBudget(
    {
      sourceId,
      kind: 'unary',
      signal,
      lane: httpBudgetLaneFor(sourceId),
      leaseMs: httpBudgetLeaseFor(30_000),
      queueDeadlineAt: Date.now() + 10_000,
      label: inventory ? 'plugin-inventory' : 'plugin-capability',
    },
    () =>
      postUnary(
        basePath,
        method,
        {},
        {
          signal,
          origin: options.origin,
          fetchImpl: options.fetchImpl,
          rpcId: inventory ? crypto.randomUUID() : undefined,
        },
      ),
  )
  signal.throwIfAborted()
  return result
}
