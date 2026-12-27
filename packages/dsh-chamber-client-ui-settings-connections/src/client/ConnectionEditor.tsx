import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SshConfigDiscovery, SshConfigHost, SshInstanceSpec } from '../global.d.ts'
import { createConnectionRows } from './connection-rows.ts'
import { ConnectionFormModal } from './ConnectionFormModal.tsx'
import { credentialReentryEdit, gatewayUrlErrorText, slugifyAlias } from './connection-helpers.ts'
import { errorMessage } from './error-text.ts'
import { CLEAR_GATEWAY_PASSWORD, CLEAR_GATEWAY_TOKEN, CLEAR_SSH_PASSWORD, clearCredential } from './clear-credential.ts'
import {
  INSTANCE_ID_PATTERN,
  MAX_INSTANCE_LABEL_CHARS,
  MAX_REMOTE_DSH_HOME_CHARS,
  MAX_SERVICE_NAME_CHARS,
  MAX_SSH_HOST_CHARS,
  MAX_SSH_PASSWORD_CHARS,
  MAX_SSH_USER_CHARS,
  REMOTE_DSH_HOME_PATTERN,
  SSH_HOST_PATTERN,
  SSH_USER_PATTERN,
} from './host-validation.ts'
import { parseGatewayUrl } from './gateway-url.ts'
import {
  draftFromSpec,
  draftToInput,
  validTransportPort,
  EMPTY_DRAFT,
  SERVICE_NAME_PATTERN,
  spkiPinEligible,
  spkiPinValidationError,
  transportFormSchema,
  type HostDraft,
} from './connection-form.ts'
import { gatewayPasswordValidationError, saveHostWithConnectionCredentials } from './save-host.ts'
import { ssh } from './connection-rows.ts'
import { type ConnectionsSectionProps } from './connections-section-props.ts'

const MIN_GATEWAY_TOKEN_CHARS = 32

export function ConnectionEditor({
  t,
  target,
  rows,
  loadRemote,
  onClose,
  sshPasswordSupported,
}: {
  t: ConnectionsSectionProps['t']
  target: SshInstanceSpec | 'new'
  rows: ReturnType<typeof createConnectionRows>
  loadRemote: () => Promise<void>
  onClose: () => void
  sshPasswordSupported: boolean
}) {
  const { setInstances } = rows
  const { instances } = rows.getSnapshot()
  const savingRef = useRef(false)
  const [configRead] = useState(() => ({ ticket: 0 }))
  // Per-instance input ids (useId): the dialog renders inside N-ctx panels in the SAME
  // document — static ids would alias; one id per credential/pin field.
  const gatewayTokenFieldId = useId()
  const gatewayPasswordFieldId = useId()
  const spkiFieldId = useId()
  const sshPasswordFieldId = useId()

  const [editing, setEditing] = useState<SshInstanceSpec | 'new' | null>(target)
  const [draft, setDraft] = useState<HostDraft | null>(() =>
    target === 'new' ? { ...EMPTY_DRAFT } : draftFromSpec(target),
  )
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof HostDraft, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // ---- ~/.ssh/config discovery (add-host form only) ----
  const [configHosts, setConfigHosts] = useState<SshConfigHost[] | null>(null)
  const [configError, setConfigError] = useState<string | null>(null)
  const [configLoading, setConfigLoading] = useState(false)
  /** Load the ~/.ssh/config host projections (non-secret metadata only; keys/proxies/
   *  credentials never reach the renderer). A missing config is an empty list; a read failure is loud. */
  const loadConfigHosts = useCallback(async (): Promise<void> => {
    const bridge = ssh()
    if (bridge === null) return

    const ticket = ++configRead.ticket
    setConfigLoading(true)
    try {
      const result: SshConfigDiscovery = await bridge.config_list()

      if (configRead.ticket !== ticket) return
      if ('error' in result) {
        setConfigHosts(null)
        setConfigError(result.error)
      } else {
        setConfigHosts(result.hosts)
        setConfigError(null)
      }
    } catch (err) {
      if (configRead.ticket !== ticket) return
      setConfigHosts(null)
      setConfigError(errorMessage(err))
    } finally {
      if (configRead.ticket === ticket) setConfigLoading(false)
    }
  }, [configRead])

  useEffect(() => {
    if (target === 'new') void loadConfigHosts()
    return () => {
      configRead.ticket++
    }
  }, [target, loadConfigHosts, configRead])
  /** Apply a discovered config host to the draft (the alias stays so the ssh config block
   *  applies as with plain ssh). Only empty fields are filled — manual input is never
   *  overwritten — and only the errors of fields actually filled are cleared. */
  const applyConfigHost = useCallback((host: SshConfigHost): void => {
    const filled: (keyof HostDraft)[] = []
    setDraft(prev => {
      if (prev === null) return prev
      const next = { ...prev }
      if (next.id.trim() === '') {
        const slug = slugifyAlias(host.alias)
        next.id = slug !== '' ? slug : slugifyAlias(host.hostName)
        filled.push('id')
      }
      if (next.label.trim() === '') {
        next.label = host.alias
        filled.push('label')
      }
      if (next.host.trim() === '') {
        next.host = host.alias
        filled.push('host')
      }
      if (next.user.trim() === '') {
        next.user = host.user ?? ''
        filled.push('user')
      }
      if (next.sshPort.trim() === '') {
        next.sshPort = host.port === null ? '' : String(host.port)
        filled.push('sshPort')
      }
      return next
    })
    setFormError(null)
    setFieldErrors(prev => {
      if (filled.length === 0) return prev
      const next = { ...prev }
      for (const key of filled) next[key] = undefined
      return next
    })
  }, [])

  /** 清除该主机在主进程内存与 owner-only 镜像中的密码（改用密钥/ssh-agent）。 */
  const clear = async (field: Parameters<typeof clearCredential>[0]) => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      await clearCredential(field, {
        bridge: ssh(),
        editing,
        owns: rows.owns,
        valueAtDispatch: draft?.[field.draftKey],
        setDraft,
        setInstances,
        setEditing,
        setFormError,
      })
    } catch (error) {
      setFormError(errorMessage(error))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  // Retiring the edited endpoint drops its write-only form, even on same-id replacement.
  useEffect(() => {
    if (!saving && editing !== 'new' && editing !== null && !rows.owns(editing)) onClose()
  }, [rows, instances, editing, saving, onClose])

  const closeForm = () => {
    if (!savingRef.current) onClose()
  }
  /**
   * 表单只收非秘密元数据；id 格式 ^[a-zA-Z0-9_-]+$（新增查重、'local' 为本地来源保留字）、
   * 端口十进制 1–65535、host/user 与主进程同源白名单（首字符不得为 '-'，防 ssh 选项注入）、
   * serviceName 白名单 ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$（首字符必须为字母或数字）。
   */
  const validate = useCallback(
    (value: HostDraft): Partial<Record<keyof HostDraft, string>> => {
      const errors: Partial<Record<keyof HostDraft, string>> = {}
      const id = value.id.trim()
      if (id === '') errors.id = t('validationIdRequired')
      else if (id === 'local') errors.id = t('validationIdReserved')
      // The authoritative pattern already reserves 'local' (own message) and caps the length at 64.
      else if (!INSTANCE_ID_PATTERN.test(id)) errors.id = t('validationIdInvalid')
      else if (editing === 'new' && instances.some(instance => instance.id === id))
        errors.id = t('validationIdDuplicate')
      if (value.label.trim() === '') errors.label = t('validationLabelRequired')
      else if (value.label.length > MAX_INSTANCE_LABEL_CHARS) errors.label = t('validationLabelTooLong')
      // Credential dimensions are independent. Re-entry is driven by the main process's
      // non-secret existence projections plus the retarget rule (gateway+ssh may need both layers).
      if (editing !== null && editing !== 'new') {
        const reentry = credentialReentryEdit(editing, value)
        if (reentry.gatewayToken && value.gatewayToken === '')
          errors.gatewayToken = t('validationGatewayCredentialsRequired')
        if (reentry.gatewayPassword && value.gatewayPassword === '')
          errors.gatewayPassword = t('validationGatewayCredentialsRequired')
        if (reentry.sshPassword) {
          if (!sshPasswordSupported) errors.password = t('validationClearSshPassword')
          else if (value.password === '') errors.password = t('validationPasswordRequired')
        }
      }
      if (value.kind === 'gateway') {
        // The token is OPTIONAL (auth is never a mode; an empty token sends no auth header).
        // ASCII/length checks apply only when a value is present.
        if (value.gatewayToken !== '' && !/^[\x20-\x7e]+$/.test(value.gatewayToken)) {
          // Mirror the main-process gate (gatewayTokenValidationError): non-visible-ASCII bytes
          // would pass the renderer but be rejected by the main process with a vague write failure.
          errors.gatewayToken = t('validationGatewayTokenAscii')
        } else if (value.gatewayToken !== '' && value.gatewayToken.length < MIN_GATEWAY_TOKEN_CHARS) {
          errors.gatewayToken = t('validationGatewayTokenLength')
        }
        // The login password is likewise optional; when present it mirrors the server config
        // gate — 12–1024 JS characters including Unicode; the shared helper returns a machine code.
        const passwordError = gatewayPasswordValidationError(value.gatewayPassword)
        if (passwordError === 'length') errors.gatewayPassword = t('validationGatewayPasswordLength')
      }
      if (transportFormSchema(value.transport).fieldGroup === 'url') {
        // transport='http' validates/derives the URL for EVERY kind: a defensive dsh+http row
        // must not silently skip the URL gate nor fall through to host validation for unrendered fields.
        const parsed = parseGatewayUrl(value.gatewayUrl)
        if (!parsed.ok) errors.gatewayUrl = gatewayUrlErrorText(parsed, t)
        if (spkiPinEligible(value) && spkiPinValidationError(value.spkiPin) !== null) {
          errors.spkiPin = t('validationSpkiPinFormat')
        }
        return errors
      }
      const host = value.host.trim()
      if (host === '') errors.host = t('validationHostRequired')
      else if (host.length > MAX_SSH_HOST_CHARS || !SSH_HOST_PATTERN.test(host))
        errors.host = t('validationHostInvalid')
      if (value.user.trim() !== '') {
        const user = value.user.trim()
        if (user.length > MAX_SSH_USER_CHARS || !SSH_USER_PATTERN.test(user)) errors.user = t('validationUserInvalid')
      }
      // The ssh password is transient and write-only, but an over-long value would still be rejected by main.
      if (sshPasswordSupported && value.password.length > MAX_SSH_PASSWORD_CHARS)
        errors.password = t('validationPasswordTooLong')
      if (!validTransportPort(value.remotePort)) errors.remotePort = t('validationPortRange')
      if (!validTransportPort(value.sshPort, true)) errors.sshPort = t('validationPortRange')
      const serviceName = value.serviceName.trim()
      if (
        serviceName !== '' &&
        (serviceName.length > MAX_SERVICE_NAME_CHARS || !SERVICE_NAME_PATTERN.test(serviceName))
      ) {
        errors.serviceName = t('validationServiceNameInvalid')
      }
      const remoteDshHome = value.remoteDshHome.trim()
      // The authoritative mirror rejects '..', empty segments and a trailing slash — never a
      // weaker inline regex that accepts /srv/../tmp or /srv//dsh.
      if (
        remoteDshHome !== '' &&
        (remoteDshHome.length > MAX_REMOTE_DSH_HOME_CHARS || !REMOTE_DSH_HOME_PATTERN.test(remoteDshHome))
      ) {
        errors.remoteDshHome = t('validationRemoteDshHomeInvalid')
      }
      return errors
    },
    [editing, instances, sshPasswordSupported, t],
  )

  /** 新增/编辑走主进程的 save_connection 事务；编辑时 id 不可改。 */
  const saveDraft = useCallback(async (): Promise<void> => {
    const bridge = ssh()
    if (bridge === null || draft === null || editing === null) return

    if (savingRef.current || (editing !== 'new' && !rows.owns(editing))) return
    const errors = validate(draft)
    setFieldErrors(errors)
    if (Object.keys(errors).length > 0) return

    savingRef.current = true
    setSaving(true)
    try {
      const input = draftToInput(draft)
      // transport='http' derives the target from the URL for EVERY kind: validate() already
      // rejected a malformed URL loudly, and this re-check turns a parse failure at save time
      // into an explicit field error instead of a silent no-op.
      if (draft.transport === 'http') {
        const parsed = parseGatewayUrl(draft.gatewayUrl)
        if (!parsed.ok) {
          setFieldErrors(prev => ({ ...prev, gatewayUrl: gatewayUrlErrorText(parsed, t) }))
          return
        }
      }
      // One main-owned transaction receives the replacement metadata and all applicable NEW
      // write-only values; old credentials never return to the renderer (main snapshots and
      // restores them on any failure). Empty fields leave their stored dimensions untouched.
      const result = await saveHostWithConnectionCredentials(
        bridge,
        editing === 'new' ? null : editing.id,
        editing === 'new' ? input : { ...input, id: editing.id },
        // The save helper filters these values through the independent capability matrix:
        // gateway+ssh can commit both credential layers; dsh+http commits none.
        {
          sshPassword: draft.password,
          token: draft.gatewayToken,
          password: draft.gatewayPassword,
        },
        sshPasswordSupported,
      )
      if (!result.ok && result.metadataCommitted) {
        // Failed compensation can leave a new or retargeted row. Retry as an edit of
        // that exact owner. A roster received since dispatch always takes precedence.
        const committed = result.instances.find(instance => instance.id === input.id)
        if (committed) {
          if (rows.getSnapshot().instances === instances) rows.setInstances(result.instances)
          setEditing(committed)
        }
      }
      void loadRemote()
      if (!result.ok) {
        setFormError(result.error)
        return
      }
      onClose()
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [rows, instances, onClose, draft, editing, validate, loadRemote, t, sshPasswordSupported])

  return (
    <ConnectionFormModal
      t={t}
      editing={editing}
      draft={draft}
      setDraft={setDraft}
      fieldErrors={fieldErrors}
      setFieldErrors={setFieldErrors}
      formError={formError}
      setFormError={setFormError}
      saving={saving}
      closeForm={closeForm}
      saveDraft={saveDraft}
      clearPassword={() => clear(CLEAR_SSH_PASSWORD)}
      clearGatewayToken={() => clear(CLEAR_GATEWAY_TOKEN)}
      clearGatewayPassword={() => clear(CLEAR_GATEWAY_PASSWORD)}
      configHosts={configHosts}
      configLoading={configLoading}
      configError={configError}
      loadConfigHosts={loadConfigHosts}
      applyConfigHost={applyConfigHost}
      gatewayTokenFieldId={gatewayTokenFieldId}
      gatewayPasswordFieldId={gatewayPasswordFieldId}
      spkiFieldId={spkiFieldId}
      sshPasswordFieldId={sshPasswordFieldId}
      sshPasswordSupported={sshPasswordSupported}
    />
  )
}
