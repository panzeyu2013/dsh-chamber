/**
 * Read-only plugin inventory and boot diagnostics for the selected source.
 * Local and SSH use manifests, gateway adds installed/seed-cache facts, HTTP
 * uses the loader. Chamber provisioning and its restart hint remain separate
 * from user plugin management.
 */
import type { ReactNode } from 'react'
import clsx from 'clsx'
import { Button, IconRefreshOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SettingsConnectionsKey } from '../locales.ts'
import { inventoryErrorText } from './plugin-inventory-api.ts'
import { bannerProjection, bootGapText, type PluginDiagnostic, type ServerBootGap } from './plugin-diagnostic.ts'
import css from './ConnectionsSection.module.css'
import { type PluginDialogTarget, usePluginInventory, useChamberActions } from './use-plugin-inventory.ts'

import { ChamberPackages, projectChamberPackages } from './ChamberPackages.tsx'
import { InstalledPlugins } from './InstalledPlugins.tsx'

export type { PluginDialogTarget } from './use-plugin-inventory.ts'
/**
 * The read-only plugin dialog.
 * @param props.diagnostic - this instance's client-plugin runtime diagnostic; the dialog is its detail surface.
 */
export function PluginDialog({
  t,
  target,
  diagnostic,
  bootGap,
  onRecheckDiagnostic,
  ownsTarget,
  onClose,
}: {
  t: (key: SettingsConnectionsKey) => string
  target: PluginDialogTarget
  diagnostic?: PluginDiagnostic | undefined
  /** The instance's settled-boot gap — a DIFFERENT fact from `diagnostic`. */
  bootGap?: ServerBootGap | undefined
  onRecheckDiagnostic?: () => void
  ownsTarget: () => boolean
  onClose: () => void
}): ReactNode {
  const inventory = usePluginInventory(target, diagnostic, onRecheckDiagnostic)
  const { pending, failed, refresh, live } = inventory
  const actions = useChamberActions(target, refresh, ownsTarget, onRecheckDiagnostic)
  const projection = projectChamberPackages(inventory)
  const close = () => {
    if (actions.canClose()) onClose()
  }
  const isLocal = target.kind === 'local'
  const isGateway = target.kind === 'gateway'
  const label = target.kind === 'local' ? t('localTitle') : target.spec.label
  const title = `${t('pluginsTitle')} · ${label}`
  // diagnostic banner (bannerProjection de-dup)
  const diagnosticBanner =
    diagnostic !== undefined && diagnostic.state !== 'ok' ? bannerProjection(diagnostic, t) : null

  const footer = (
    <Button
      variant="ghost"
      icon={<IconRefreshOutlineRegular />}
      disabled={pending || actions.busy !== null}
      onClick={() => {
        refresh()
        if (target.kind === 'ssh') onRecheckDiagnostic?.()
      }}
    >
      {t(failed ? 'pluginsRetry' : 'pluginsRefresh')}
    </Button>
  )

  return (
    <Modal
      open
      onClose={close}
      title={title}
      closeLabel={t('close')}
      className={css.dialog}
      contentClassName={css.dialogContent}
      footer={footer}
    >
      {diagnosticBanner !== null ? (
        <p
          className={clsx(css.pluginDiagnostic, css.pluginDiagnosticDetail, css.pluginDiagnosticProblem)}
          role="status"
        >
          <strong>{diagnosticBanner.title}</strong>
          {diagnosticBanner.detail !== null ? (
            <span>
              {t('partialSep')}
              {diagnosticBanner.detail}
            </span>
          ) : null}
        </p>
      ) : null}
      {bootGap !== undefined ? (
        <>
          <p className={clsx(css.pluginDiagnostic, css.pluginDiagnosticDetail, css.pluginDiagnosticWarn)} role="status">
            <strong>
              {t('bootGapLabel')}：{bootGapText(bootGap, t)}
            </strong>
            {/* Services already ride the sentence; only the failed-id list is appended (sentence = count, span = ids). */}
            {(bootGap.failedIds ?? []).length > 0 ? (
              <span>
                {t('partialSep')}
                {(bootGap.failedIds ?? []).join(', ')}
              </span>
            ) : null}
          </p>
          <p className={css.hint}>{t('bootGapHint')}</p>
        </>
      ) : null}
      {diagnostic !== undefined && diagnostic.state === 'instance-version-conflict' && (isLocal || isGateway) ? (
        <p className={css.hint}>{t('pluginDiagnosticVersionConflictHint')}</p>
      ) : null}

      {(isGateway || target.kind === 'http') && live.error !== null ? (
        <p className={css.error} role="alert">
          {inventoryErrorText(live.error, t)}
        </p>
      ) : null}
      <div className={css.pluginManageSections}>
        <ChamberPackages t={t} inventory={inventory} projection={projection} actions={actions} />
        <InstalledPlugins t={t} inventory={inventory} chamberRows={projection.chamberRows} />
      </div>
    </Modal>
  )
}
