import clsx from 'clsx'
import { inventoryErrorText } from './plugin-inventory-api.ts'
import { chamberBadgeClass } from './plugin-dialog-status.ts'
import { chamberApplyHintKey, deriveChamberRows, sshChamberGates } from './plugin-inventory-text.ts'
import { ChamberVersionCell } from './chamber-version-cell.tsx'
import css from './ConnectionsSection.module.css'
import type { PluginInventory, PluginTranslate, useChamberActions } from './use-plugin-inventory.ts'

export function projectChamberPackages({ target, local, remote, live, seed }: PluginInventory) {
  const chamber = local.value?.chamber
  const expected = chamber?.ok ? chamber.packages : null
  const localSideFailed = local.error !== null || chamber?.ok === false
  const isGateway = target.kind === 'gateway'
  const seedCache = seed.value
  const chamberRows = deriveChamberRows({
    target: target.kind,
    expected,
    localManifestChamber: expected,
    remoteChamber: remote.value?.chamber ?? null,
    inventory: live.value,
    seedCache: isGateway ? seedCache : null,
    localSideFailed,
  })
  return { chamberRows, localSideFailed }
}

export function ChamberPackages({
  t,
  inventory,
  projection,
  actions,
}: {
  t: PluginTranslate
  inventory: PluginInventory
  projection: ReturnType<typeof projectChamberPackages>
  actions: ReturnType<typeof useChamberActions>
}) {
  const { target, remote, seed, officialPage } = inventory
  const { chamberRows, localSideFailed } = projection
  const { busy, pendingRestart, failure, note, run } = actions
  const seedCache = seed.value
  const seedCacheError = seed.error === null ? null : inventoryErrorText(seed.error, t)
  const isGateway = target.kind === 'gateway'
  const isSsh = target.kind === 'ssh'
  const sshRemoteChamber = remote.value?.chamber
  const chamberCacheAbsent = chamberRows.some(row => row.cacheAbsent)
  /** The one derived apply hint (null = no row needs a pointer); hostState picks the unknown cause. */
  const applyHintKey = isGateway ? chamberApplyHintKey(chamberRows, seedCache?.hostState) : null

  // BOTH boot rows of EVERY APPLICABLE registry package must be present for the chamber
  // host layer to be complete — derived over the whole registry-driven list. sshChamberGates
  // filters `localOnly` first: the remote probe reports such a row as a synthesized
  // installed:false without asking the remote, so counting it would pin 「注入」 true forever.
  const sshGates = sshChamberGates(sshRemoteChamber)
  const remoteNeedsSeed = isSsh && sshGates.needsSeed
  const remoteInjectedNotLive = isSsh && sshGates.injectedNotLive
  const restartPending = remoteInjectedNotLive || pendingRestart

  return (
    <div className={css.pluginChamber}>
      <p className={css.pluginChamberTitle}>
        {t('chamberInjectedTitle')}
        <span className={css.dim}> · {t('chamberInjectedHint')}</span>
        {/* chamber 区降级标签：seed-cache 读失败 = 该区数据源不可达——区标题如实标注，不静默。 */}
        {isGateway && seedCacheError !== null ? (
          <span className={css.error}> · {t('instanceNotReadyZone')}</span>
        ) : null}
      </p>
      {isGateway && seedCacheError !== null ? (
        <p className={css.error} role="alert">
          {seedCacheError}
        </p>
      ) : null}
      {isGateway && chamberCacheAbsent ? (
        <p className={css.hint} role="status">
          {t('chamberSeedCacheAbsent')}
        </p>
      ) : null}
      {/* C 分层：用户插件管理交还实例内官方 Plugins 页（2026-09 裁决）。能力门：
          该页只在实例启动图带 ui-plugin-manager 行时存在；不可用就只提示（绝不恢复
          chamber 写面），探测失败不表态。 */}
      {officialPage === 'available' ? <p className={css.hint}>{t('pluginsOfficialPageHint')}</p> : null}
      {officialPage === 'unavailable' ? (
        <p className={css.hint} role="status">
          {t('pluginsOfficialPageUnsupported')}
        </p>
      ) : null}
      <div className={css.chamberTable}>
        <div className={clsx(css.chamberTableRow, css.chamberTableHead)}>
          <span>{t('pluginsColName')}</span>
          <span>{t('pluginsLocalCol')}</span>
          <span>{t('pluginsRemoteCol')}</span>
          <span>{t('pluginsColVersion')}</span>
        </div>
        {chamberRows.map(row => (
          <div key={row.key} className={css.chamberTableRow}>
            <span className={css.chamberCell}>
              {row.nameLabelKey !== null ? t(row.nameLabelKey) : null}
              {row.name !== null ? (
                <code className={css.pluginName}>{row.name}</code>
              ) : (
                <span className={css.dim}>—</span>
              )}
            </span>
            <span className={css.chamberCell}>
              {row.localBadge !== null ? (
                <span className={chamberBadgeClass(row.localBadge.tone)}>{t(row.localBadge.labelKey)}</span>
              ) : (
                <span className={css.dim}>—</span>
              )}
            </span>
            <span className={css.chamberCell}>
              {row.remoteBadge !== null ? (
                <span className={chamberBadgeClass(row.remoteBadge.tone)}>{t(row.remoteBadge.labelKey)}</span>
              ) : (
                <span className={css.dim}>—</span>
              )}
            </span>
            <ChamberVersionCell row={row} t={t} />
          </div>
        ))}
      </div>
      {isGateway ? (
        <p className={css.hint}>
          <button
            type="button"
            className={css.chamberSeedButton}
            disabled={busy !== null}
            title={t('chamberSyncCacheOnlyHint')}
            onClick={() => {
              void run('sync')
            }}
          >
            {busy === 'sync' ? t('chamberSyncBusy') : t('chamberSyncNow')}
          </button>
        </p>
      ) : null}

      {note !== null ? (
        <p className={css.hint} role="status">
          {t(note)}
        </p>
      ) : null}
      {/* No new action here: the derived key names the existing action/cause (restart card + settings section / start card / refresh / upgrade). */}
      {applyHintKey !== null ? (
        <p className={css.hint} role="status">
          {t(applyHintKey)}
        </p>
      ) : null}
      {isSsh && remoteNeedsSeed ? (
        <button
          type="button"
          className={css.chamberSeedButton}
          disabled={busy !== null || remote.pending}
          onClick={() => {
            void run('seed')
          }}
        >
          {busy === 'seed' ? t('chamberSeeding') : t('chamberSeed')}
        </button>
      ) : isSsh && restartPending ? (
        <button
          type="button"
          className={css.chamberSeedButton}
          disabled={busy !== null || remote.pending}
          onClick={() => {
            void run('restart')
          }}
        >
          {busy === 'restart' ? t('restartManagedDshBusy') : t('restartApplyInPanel')}
        </button>
      ) : null}

      {failure !== null ? (
        <p className={css.error} role="alert">
          {t(
            failure.action === 'seed'
              ? 'chamberSeedFailed'
              : failure.action === 'restart'
                ? 'chamberRestartFailed'
                : 'chamberSyncFailed',
          )}
          {failure.message}
        </p>
      ) : null}
      {isSsh && sshRemoteChamber !== undefined && !sshRemoteChamber.ok ? (
        <p className={css.error} role="alert">
          {sshRemoteChamber.error}
        </p>
      ) : null}
      {target.kind !== 'local' && localSideFailed ? <p className={css.hint}>{t('pluginsStartLocalFirst')}</p> : null}
    </div>
  )
}
