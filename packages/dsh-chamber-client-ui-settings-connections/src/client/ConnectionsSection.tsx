/**
 * Connections settings section (design 05 §5): the local instance card (/health
 * status, /api/connections row, graceful stop behind a confirm, host rolling log)
 * beside the remote connection roster: registry CRUD (non-secret metadata only),
 * connect/disconnect over the transport IPC, SSH-only systemd control and logs.
 * Everything rides page-level surfaces (window.dshChamber.desktopSsh IPC and the
 * control-plane REST client); no host frames, no dsh runtime objects.
 * Credentials are write-only here. The desktop owns the private mirrors and never returns secrets.
 */

import { officialPluginsPageSourceId } from './plugin-capability.ts'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { Button, IconPlusOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SshInstanceSpec } from '../global.d.ts'
import { ConnectionLogsDialog, type LogTarget } from './ConnectionLogs.tsx'
import { PluginDialog, type PluginDialogTarget } from './PluginDialog.tsx'
import css from './ConnectionsSection.module.css'
import { ssh, connectionKey } from './connection-rows.ts'
import { LocalConnectionSection } from './LocalConnectionSection.tsx'
import { useConnectionDialog, useConnectionRoster } from './use-connection-roster.ts'
import { ConnectionCard } from './ConnectionCard.tsx'
import { ConnectionEditor } from './ConnectionEditor.tsx'

import type { ConnectionsSectionProps } from './connections-section-props.ts'
export type {
  ConnectionsSectionProps,
  ConnectionsSectionInjected,
  PluginDiagnostic,
} from './connections-section-props.ts'

/** Render the connections section content column. */
export function ConnectionsSection(props: ConnectionsSectionProps): ReactNode {
  const { t, pluginDiagnostics, bootGaps, onRecheckDiagnostic } = props
  // 本组件只消费上图三个 prop：设置面不再二次装载插件，没有"装不上"可报，每来源
  // 「设置组装诊断」块不在此渲染；仍然真实的诊断留在该来源卡片的「客户端插件状态」。
  const [editing, setEditing] = useState<SshInstanceSpec | 'new' | null>(null)
  const roster = useConnectionRoster(t)
  const { instances, opError, pendingDelete, setPendingDelete, deleting, rosterError } = roster
  const [logTarget, setLogTarget] = useConnectionDialog<LogTarget>(roster.rows)
  const [target, setPluginDialogFor, ownsTarget] = useConnectionDialog<PluginDialogTarget>(roster.rows)
  const sourceKey = target ? officialPluginsPageSourceId(target) : ''
  /** 虚线添加入口：有卡片时作为网格的最后一个单元格；空名单时独立通栏显示。 */
  const creatorButton = (
    <button type="button" className={css.creatorButton} onClick={() => setEditing('new')}>
      <IconPlusOutlineRegular size={14} />
      {t('addHost')}
    </button>
  )

  return (
    <div className={css.section}>
      <h2 className={css.title}>{t('nav')}</h2>
      <p className={css.intro}>{t('sectionIntro')}</p>
      {/* Plaintext-fallback visibility: when the OS keychain is unavailable main mirrors
          gateway credentials as the documented 0600 plaintext fallback (read-only projection merged onto every instances_get row). */}
      {instances.some(spec => spec.secretStorage === 'plaintext') ? (
        <p className={css.hint} role="status">
          {t('secretStoragePlaintextHint')}
        </p>
      ) : null}
      {/* Cross-flavor credential residual: secretStorageUnreadable is per-row (mirror bytes
          another flavor wrote), so this hint renders exactly when at least one row carries it. It is NOT corruption: the user must re-enter those credentials. */}
      {instances.some(spec => spec.secretStorageUnreadable === true) ? (
        <p className={css.hint} role="status">
          {t('secretStorageUnreadableHint')}
        </p>
      ) : null}
      {ssh() === null ? (
        <p className={css.error} role="alert">
          {t('desktopOnly')}
        </p>
      ) : null}

      <LocalConnectionSection
        t={t}
        bridgeUp={roster.bridgeUp}
        pluginDiagnostics={pluginDiagnostics}
        bootGaps={bootGaps}
        setPluginDialogFor={setPluginDialogFor}
      />
      <section className={css.group}>
        <h3 className={css.groupHead}>{t('remoteTitle')}</h3>
        {rosterError !== null ? (
          <p className={css.error} role="alert">
            {rosterError}
          </p>
        ) : null}
        {instances.length === 0 ? (
          <>
            {roster.rosterLoading ? (
              <p className={css.dim}>{t('loading')}</p>
            ) : (
              <p className={css.dim}>{t('hostsEmpty')}</p>
            )}
            {creatorButton}
          </>
        ) : (
          <ul className={css.cards}>
            {instances.map(spec => {
              const key = connectionKey(spec)
              return (
                <ConnectionCard
                  key={key}
                  spec={spec}
                  projectedStatus={roster.statuses[spec.id]}
                  specBusy={roster.busy.has(key)}
                  opError={opError[key]}
                  rows={roster.rows}
                  setPendingDelete={setPendingDelete}
                  loadRemote={roster.loadRemote}
                  runConnectionOp={roster.runConnectionOp}
                  sshPasswordSupported={roster.sshPasswordSupported}
                  t={t}
                  pluginDiagnostics={pluginDiagnostics}
                  bootGaps={bootGaps}
                  setPluginDialogFor={setPluginDialogFor}
                  setLogTarget={setLogTarget}
                  openEdit={setEditing}
                />
              )
            })}
            {/* 虚线添加入口：网格的最后一个单元格（与卡片同宽）。 */}
            <li className={css.creatorCell}>{creatorButton}</li>
          </ul>
        )}
      </section>

      {editing !== null && (
        <ConnectionEditor
          t={t}
          target={editing}
          rows={roster.rows}
          loadRemote={roster.loadRemote}
          sshPasswordSupported={roster.sshPasswordSupported}
          onClose={() => setEditing(null)}
        />
      )}
      <Modal
        open={pendingDelete !== null}
        onClose={() => {
          if (!deleting) setPendingDelete(null)
        }}
        title={t('deleteTitle')}
        closeLabel={t('close')}
        description={t('deleteDescription')}
        className={css.deleteDialog}
        footer={
          <>
            <Button
              variant="outline"
              autoFocus
              disabled={deleting}
              onClick={() => {
                setPendingDelete(null)
              }}
            >
              {t('cancel')}
            </Button>
            <Button
              variant="outline"
              className={css.deleteConfirm}
              disabled={deleting}
              onClick={() => {
                void roster.removeInstance()
              }}
            >
              {deleting ? t('deleting') : t('deleteConfirm')}
            </Button>
          </>
        }
      >
        {pendingDelete !== null && opError[connectionKey(pendingDelete)] !== undefined ? (
          <p className={css.error} role="alert">
            {opError[connectionKey(pendingDelete)]}
          </p>
        ) : null}
      </Modal>

      {logTarget !== null ? (
        <ConnectionLogsDialog
          key={`${logTarget.kind}:${connectionKey(logTarget.spec)}`}
          t={t}
          target={logTarget}
          onClose={() => setLogTarget(null)}
        />
      ) : null}

      {target && (
        <PluginDialog
          key={target.kind === 'local' ? 'local' : connectionKey(target.spec)}
          t={t}
          target={target}
          ownsTarget={ownsTarget}
          diagnostic={pluginDiagnostics?.[sourceKey]}
          bootGap={bootGaps?.[sourceKey]}
          onClose={() => setPluginDialogFor(null)}
          onRecheckDiagnostic={onRecheckDiagnostic === undefined ? undefined : () => onRecheckDiagnostic(sourceKey)}
        />
      )}
    </div>
  )
}
