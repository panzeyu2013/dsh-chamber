/**
 * Chamber table cell renderers extracted from PluginDialog.tsx (design 21 §6.6) to keep the
 * dialog within its file budget. Pure descriptor → JSX mapping: every label is a locale KEY
 * resolved by the caller's t(), never localized text here.
 */

import type { ReactNode } from 'react'
import type { SettingsConnectionsKey } from '../locales.ts'
import { chamberApplyBadge, type ChamberRowDescriptor } from './plugin-inventory-text.ts'
import { chamberBadgeClass } from './plugin-dialog-status.ts'
import css from './ConnectionsSection.module.css'

/**
 * One chamber row's version cell: the derived version text, the gateway seed-cache suffix, the
 * existing copy markers (未同步 / 版本漂移) and — gateway only — the row's apply-state badge.
 * The badge comes from the pure matrix; drift and not-synced stay with the version markers they
 * already have (no second claim, no restart prompt).
 */
export function ChamberVersionCell({ row, t }: {
  row: ChamberRowDescriptor
  t: (key: SettingsConnectionsKey) => string
}): ReactNode {
  if (row.versionHintKey !== null) return <span className={css.dim}>{t(row.versionHintKey)}</span>
  const applyBadge = chamberApplyBadge(row.applyState)
  return (
    <span className={css.chamberCell}>
      <span className={css.dim}>{row.versionText ?? '—'}</span>
      {row.cacheVersionText !== null ? <span className={css.dim}> · gateway {row.cacheVersionText}</span> : null}
      {row.cacheNotSynced ? <span className={css.dim}> · {t('chamberNotSynced')}</span> : null}
      {row.driftState === 'drift'
        ? (
          <span
            className={css.pluginWarn}
            title={`${t('chamberVersionDrift')}: ${row.versionText ?? 'v?'} ≠ gateway ${row.cacheVersionText ?? 'v?'}`}
          >
            · {t('chamberVersionDrift')}
          </span>
        )
        : null}
      {applyBadge !== null
        ? <span className={chamberBadgeClass(applyBadge.tone)}>{t(applyBadge.labelKey)}</span>
        : null}
    </span>
  )
}
