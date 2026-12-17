import { useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { Modal, RiskConfirmation } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SettingsBridgeKey } from '../locales.ts'
import type { BridgeServerRow } from './bridge-servers.ts'
import type { RemoteLogin } from './remote-login.ts'

interface PromptProps {
  login: RemoteLogin
  server: BridgeServerRow
  t: (key: SettingsBridgeKey, params?: Record<string, unknown>) => string
}

export function RemoteLoginPrompt(props: PromptProps) {
  const { login, t } = props
  const prompt = useSyncExternalStore(login.subscribe, login.getSnapshot)
  useLayoutEffect(() => () => login.reset(), [login])
  if (!prompt) return null
  if (prompt === 'confirm' || prompt === 'connecting')
    return <Confirm {...props} connecting={prompt === 'connecting'} />
  return (
    <Modal open title={t('remoteLoginTitle')} closeLabel={t('close')} onClose={() => login.reset()}>
      <p>
        {t(
          prompt === 'busy'
            ? 'remoteLoginBusy'
            : prompt === 'unsupported'
              ? 'remoteLoginUnsupported'
              : 'remoteLoginFailed',
        )}
      </p>
    </Modal>
  )
}

// Unmounting the dialog also forgets its acknowledgment on access revocation.
function Confirm({ login, server, t, connecting }: PromptProps & { connecting: boolean }) {
  const [acknowledged, setAcknowledged] = useState(false)
  return (
    <RiskConfirmation
      open
      title={t('remoteLoginTitle')}
      description={t('remoteLoginWarning', {
        name: server.label,
        target: `${server.id} · ${server.transport === 'ssh' ? 'SSH' : 'HTTPS'}`,
      })}
      acknowledgeLabel={t('remoteLoginTrust')}
      confirmLabel={t(connecting ? 'remoteLoginConnecting' : 'remoteLoginContinue')}
      closeLabel={t('close')}
      cancelLabel={t('remoteLoginCancel')}
      disabled={connecting}
      acknowledged={acknowledged}
      onAcknowledgedChange={setAcknowledged}
      onCancel={() => login.reset()}
      onConfirm={() => {
        if (!acknowledged) return
        void login.confirm()
      }}
    />
  )
}
