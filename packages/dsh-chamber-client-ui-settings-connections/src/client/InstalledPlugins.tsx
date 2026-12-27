import type { ReactNode } from 'react'
import clsx from 'clsx'
import { gatewayReadFenceText } from './managed-restart.ts'
import { errorMessage } from './error-text.ts'
import { pluginRowsOf, projectInstalledRows, type InstalledRowView } from './plugin-model.ts'
import { inventoryErrorText } from './plugin-inventory-api.ts'
import {
  chamberBadgeClass,
  categoryLabel,
  roleBadgeClass,
  roleLabel,
  type InstalledCategory,
} from './plugin-dialog-status.ts'
import {
  indexLiveEntries,
  installedRowLiveState,
  thirdPartyEntries,
  thirdPartyLiveState,
  type ChamberRowDescriptor,
  type ThirdPartyLiveState,
} from './plugin-inventory-text.ts'
import css from './ConnectionsSection.module.css'
import { type PluginInventory, type PluginTranslate } from './use-plugin-inventory.ts'

export function InstalledPlugins({
  t,
  inventory,
  chamberRows,
}: {
  t: PluginTranslate
  inventory: PluginInventory
  chamberRows: ChamberRowDescriptor[]
}): ReactNode {
  const { target, local, remote, live, installed } = inventory
  const snapshot = live.value
  const index = indexLiveEntries(snapshot)
  /** One row's live-state cell (thirdPartyLiveState): a badge-family chip when the Loader
   *  snapshot answers, a neutral dash when it is unavailable — never a state claim from an
   *  unreadable snapshot. */
  const liveStateCell = (state: ThirdPartyLiveState | null): ReactNode =>
    state === null ? (
      <span className={css.dim}>—</span>
    ) : (
      <span className={chamberBadgeClass(state.tone)}>{t(state.labelKey)}</span>
    )

  /** 一行安装列表的角色徽标：角色来自后端 rows 投影，渲染端只渲染；受保护行的 title 指向 protectedHint。 */
  const roleBadge = (row: InstalledRowView): ReactNode => {
    const key = roleLabel(row.role)
    if (key === null) return null
    return (
      <span
        className={clsx(css.pluginKindBadge, roleBadgeClass(row.role))}
        title={row.protected ? t('pluginsProtectedHint') : undefined}
      >
        {t(key)}
      </span>
    )
  }

  /** 受保护行的只读提示：受保护 = 安装组合 / chamber 播种 / 运行时线族成员（后端判定），与「无移除按钮」一起构成只读语义。 */
  const protectedHint = (row: InstalledRowView): ReactNode =>
    row.protected ? (
      <span className={css.dim} title={t('pluginsProtectedHint')}>
        {t('pluginsProtectedHint')}
      </span>
    ) : null

  /** 一行的 spec 格：依赖值优先（file: 值掩码芯片化，不直显本地路径）；掩码后无值落到已装版本，两者都有时版本作 dim 后缀。 */
  const installedSpecCell = (row: InstalledRowView, unsyncReason?: string | undefined): ReactNode => (
    <>
      {row.spec !== null && row.spec.startsWith('file:') ? (
        <span className={clsx(css.pluginKindBadge, css.pluginKindPlain)} title={unsyncReason ?? t('installedFromMask')}>
          {t('installedFromMask')}
        </span>
      ) : row.spec !== null ? (
        <code className={css.pluginSpec} title={unsyncReason}>
          {row.spec}
        </code>
      ) : row.version !== null ? (
        <code className={css.pluginSpec} title={unsyncReason}>
          {row.version}
        </code>
      ) : (
        <span className={css.dim}>—</span>
      )}
      {row.spec !== null && row.version !== null ? <span className={css.dim}> · {row.version}</span> : null}
    </>
  )

  const loading = <p className={css.dim}>{t('pluginsLoading')}</p>
  if (target.kind === 'http') {
    if (snapshot === null) return live.pending ? loading : null
    const thirdParty = thirdPartyEntries(
      snapshot,
      chamberRows.flatMap(row => (row.name === null ? [] : [row.name])),
    )
    if (thirdParty.length === 0) return <p className={css.dim}>{t('inventoryNoThirdParty')}</p>
    return (
      <div className={css.pluginStack}>
        {thirdParty.map(entry => (
          <div key={entry.entryId} className={css.pluginChamberRow}>
            <code className={css.pluginName}>{entry.moduleName}</code>
            {liveStateCell(thirdPartyLiveState(index, entry.moduleName))}
          </div>
        ))}
      </div>
    )
  }
  const isLocal = target.kind === 'local'
  const isSsh = target.kind === 'ssh'
  const primary = isLocal ? local : isSsh ? remote : installed
  const error =
    primary.error !== null
      ? target.kind === 'gateway'
        ? inventoryErrorText(primary.error, t)
        : errorMessage(primary.error)
      : remote.value?.error || null
  const manifest = primary.value
  function list(): ReactNode {
    if (error !== null)
      return (
        <p className={css.error} role="alert">
          {error}
        </p>
      )
    if (!manifest) return loading
    if ('ok' in manifest && !manifest.ok) {
      return (
        <p className={css.pluginBanner} role="status">
          {manifest.code === 'runtime_busy'
            ? gatewayReadFenceText(manifest.refusalCode, 409, 'gatewayReadFencedBusy', t)
            : manifest.code === 'profile_absent'
              ? t('profileAbsentBanner')
              : t('profileCorruptBanner')}
        </p>
      )
    }
    if (remote.value && !remote.value.profileExists)
      return (
        <p className={css.pluginBanner} role="status">
          {t('pluginsProfileNotInitialized')}
        </p>
      )

    // Only dependencies with backend role/protection facts form installation rows.
    const rows = projectInstalledRows(manifest.dependencies, pluginRowsOf(manifest))
    if (rows.length === 0)
      return <p className={css.pluginEmptyLead}>{t(isLocal ? 'pluginsNoLocalPlugins' : 'installedEmpty')}</p>
    const meta = isLocal ? local.value : null
    const bundles = new Set(meta?.bundles)
    const clients = new Set(meta?.clientLines)
    const unsyncable = new Map(meta?.unsyncable.map(item => [item.name, item]))
    const columns = isLocal
      ? css.pluginRowsColsLocalLive
      : isSsh
        ? css.pluginRowsColsRemote
        : css.pluginRowsColsRemoteLive
    return (
      <div className={clsx(css.pluginRows, columns)}>
        <div className={clsx(css.pluginRow, css.pluginRowHead)}>
          <span className={css.pluginCellName}>{t('pluginsColName')}</span>
          {isLocal ? <span className={css.pluginCellCat}>{t('pluginsColCategory')}</span> : null}
          <span className={css.pluginCellSpec}>{t(isLocal ? 'pluginsLocalCol' : 'pluginsRemoteCol')}</span>
          {!isSsh ? <span className={css.pluginCellKind}>{t('pluginsColLiveState')}</span> : null}
        </div>
        <div className={css.pluginRowsBody}>
          {rows.map(row => {
            const rowCategory: InstalledCategory = bundles.has(row.name)
              ? 'bundle'
              : clients.has(row.name)
                ? 'client'
                : 'plain'
            const unsync = unsyncable.get(row.name)
            const liveCell = liveStateCell(installedRowLiveState(index, row))
            return (
              <div key={row.name} className={clsx(css.pluginRow, unsync !== undefined && css.pluginRowGray)}>
                <span className={clsx(css.pluginCell, css.pluginCellName)}>
                  <code className={css.pluginName}>{row.name}</code>
                  {roleBadge(row)}
                  {protectedHint(row)}
                </span>
                {isLocal ? (
                  <span className={clsx(css.pluginCell, css.pluginCellCat)}>
                    <span
                      className={clsx(
                        css.pluginKindBadge,
                        rowCategory === 'bundle' && css.pluginKindBundle,
                        rowCategory === 'client' && css.pluginKindClient,
                        rowCategory === 'plain' && css.pluginKindPlain,
                      )}
                    >
                      {t(categoryLabel(rowCategory))}
                    </span>
                  </span>
                ) : null}
                <span className={clsx(css.pluginCell, css.pluginCellSpec)}>
                  {/* 与 gateway 列表对称：file: 掩码芯片化，不直显本地路径。 */}
                  {installedSpecCell(row, unsync?.reason)}
                  {unsync !== undefined && !(row.spec ?? '').startsWith('file:') ? (
                    <span className={css.pluginKindUnsync}> · {t('pluginsRowUnsyncable')}</span>
                  ) : null}

                  {isSsh && snapshot !== null ? liveCell : null}
                </span>
                {!isSsh ? <span className={clsx(css.pluginCell, css.pluginCellKind)}>{liveCell}</span> : null}
              </div>
            )
          })}
        </div>
      </div>
    )
  }
  return (
    <div className={css.pluginStack}>
      <p className={css.pluginChamberTitle}>{t('installedTab')}</p>
      {list()}
    </div>
  )
}
