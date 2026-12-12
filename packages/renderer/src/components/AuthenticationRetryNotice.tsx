import { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx'

/** Available even when the selected shell booted successfully and kept its draft. */
export function AuthenticationRetryNotice({
  message,
  action,
  retry,
}: {
  message: string
  action: string
  retry(): void
}) {
  return (
    <div className="session-stall-layer">
      <div className="session-stall">
        <div className="session-stall-text" role="status">
          {message}
        </div>
        <div className="session-stall-actions">
          <Button variant="outline" onClick={retry}>
            {action}
          </Button>
        </div>
      </div>
    </div>
  )
}
