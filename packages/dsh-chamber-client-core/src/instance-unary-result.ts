import { HttpBudgetUnscheduledError } from './http-budget.ts'
import { InstanceRpcError } from './instance-rpc-error.ts'
import {
  InstanceDomainMissingError,
  MutationOutcomeUnknownError,
  NotForwardedError,
  ResponseLostError,
} from './instance-call-errors.ts'
import { InstanceUnavailableError } from './wire-error.ts'

export interface RemoteFailure {
  readonly code: string
  readonly message: string
  readonly details: unknown
}

/**
 * New generic-RPC unary result (`ConnectionRpcResult`): the `server-response`
 * result slot decoded flat — `{ok:true, value}` or `{ok:false,
 * error:{code,message,details}}`. Transport failures THROW instead.
 */
export type UnaryResult<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false
      readonly error: RemoteFailure
    }

/**
 * Wrap a wire failure with an honest prefix: not-ready 503s vs transport loss.
 * AbortError/TimeoutError pass through untouched — superseding a scan or a
 * wire-side timeout is not an unreachability fact.
 */
function wrapWireError(err: unknown): Error {
  if (err instanceof InstanceUnavailableError) {
    // Keep the class identity (isInstanceUnavailable) and the additive phase
    // state — the message gets the honest not-ready prefix.
    return new InstanceUnavailableError(`实例未就绪：${err.message}`, err.state)
  }
  if (err instanceof InstanceDomainMissingError) {
    // Keep the class identity: the message already carries the honest recovery
    // text.
    return err
  }
  // Budget refusals carry provenance: never hide them behind the unreachable prefix.
  if (err instanceof HttpBudgetUnscheduledError || err instanceof NotForwardedError) return err
  if (err instanceof MutationOutcomeUnknownError) return err
  if (err instanceof ResponseLostError) return err
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return err
  }
  return new Error(`实例不可达：${err instanceof Error ? err.message : String(err)}`)
}

/** Keep transport failures separate from resolved business refusals. */
export async function callAndThrow<T>(
  call: () => Promise<UnaryResult<T>>,
  refusal?: (error: RemoteFailure) => Error,
): Promise<{ readonly ok: true; readonly value: T }> {
  let result: UnaryResult<T>
  try {
    result = await call()
  } catch (error) {
    throw wrapWireError(error)
  }
  if (result.ok === true) return result
  const { error } = result
  if (refusal) throw refusal(error)
  throw new InstanceRpcError(
    typeof error.code === 'string' && error.code !== '' ? error.code : 'unknown',
    typeof error.message === 'string' && error.message !== '' ? error.message : '未知错误',
    error.details,
  )
}
