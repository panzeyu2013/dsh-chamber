import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { Button, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  formatRuntimeBytes,
  preferredRuntimeVersion,
  type RuntimeBadgeView,
  type RuntimeVersionEntry,
} from '@dsh-chamber/dsh-chamber-client-core/runtime-management'
import { type RemoteRuntimeStatus } from '@dsh-chamber/dsh-chamber-client-core'
import { RUNTIME_BADGE_KEYS, RUNTIME_BADGE_TONE_CLASS, type RuntimeTranslate } from './runtime-display.ts'
import css from './SettingsShell.module.css'

export const NPMJS = 'https://registry.npmjs.org'
const NPMMIRROR = 'https://registry.npmmirror.com'
const CUSTOM_REGISTRY = '__custom__'

/**
 * ONE version-selection state machine for both runtime shapes: an explicit choice
 * survives pushes/re-pulls until it leaves the listed versions; before the user
 * chooses, the active version wins, then the builtin anchor, then the recommendation
 * (the shape-specific projection only feeds the facts).
 */
export function useRuntimeSelection(
  hydrated: boolean,
  versions: readonly RuntimeVersionEntry[],
  latest: string | null,
  active: string | null,
  builtin: string | null,
): { chosen: string | null; choose: (version: string) => void } {
  const [selected, setSelected] = useState<string | null>(null)
  const selectionExplicit = useRef(false)
  useEffect(() => {
    if (!hydrated) return
    setSelected(current => {
      const stillExplicit =
        selectionExplicit.current && current !== null && versions.some(entry => entry.version === current)
      if (!stillExplicit) selectionExplicit.current = false
      return preferredRuntimeVersion(stillExplicit ? current : null, versions, latest, active, builtin)
    })
  }, [active, builtin, hydrated, latest, versions])
  return {
    chosen: preferredRuntimeVersion(selectionExplicit.current ? selected : null, versions, latest, active, builtin),
    choose: version => {
      selectionExplicit.current = true
      setSelected(version)
    },
  }
}

/* One coloured status badge vocabulary shared by both branches — label keys +
   dsw tone classes; it names the machine state, never a registry verdict. */
export function RuntimeBadge({ view, t }: { view: RuntimeBadgeView; t: RuntimeTranslate }) {
  return (
    <span className={clsx(css.runtimeBadge, RUNTIME_BADGE_TONE_CLASS[view.tone])} role="status">
      {t(RUNTIME_BADGE_KEYS[view.label])}
    </span>
  )
}

export function RuntimeProgress({ label, percent }: { label: string; percent: number | null }) {
  return (
    <div className={css.runtimeProgressBlock} role="status" aria-live="polite">
      <span className={css.runtimeProgressLabel}>{label}</span>
      <div className={css.runtimeProgressTrack}>
        <div
          className={percent === null ? css.runtimeProgressBarIndeterminate : css.runtimeProgressBar}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
    </div>
  )
}

export function RuntimeDiskFacts({
  t,
  snapshotText,
  disk,
}: {
  t: RuntimeTranslate
  snapshotText: string | null
  disk: RemoteRuntimeStatus['diskUsage']
}) {
  if (snapshotText === null && disk === null) return null
  const unclassifiedBytes = disk?.unclassifiedBytes ?? 0
  return (
    <div className={clsx(css.generalGroupTitleBlock, css.runtimeDiskFacts)}>
      {snapshotText !== null && (
        <div className={css.runtimeFactRow}>
          <span className={css.runtimeFactLabel}>{t('dshRuntimeSnapshotLabel')}</span>
          <span className={css.runtimeFactValue}>{snapshotText}</span>
        </div>
      )}
      {disk !== null && (
        <div className={css.runtimeFactRow}>
          <span className={css.runtimeFactValue}>
            {t('dshRuntimeDiskSummary', {
              total: formatRuntimeBytes(disk.totalBytes),
              trees: disk.versionTrees,
              treeBytes: formatRuntimeBytes(disk.versionTreeBytes),
              storeBytes: formatRuntimeBytes(disk.storeBytes),
              cacheBytes: formatRuntimeBytes(
                disk.cacheBytes + disk.installHomeBytes + disk.xdgCacheBytes + disk.workBytes,
              ),
              snapshotBytes: formatRuntimeBytes(disk.snapshotBytes),
              recoveryBytes: formatRuntimeBytes(disk.preRollbackBytes + disk.restoreBackupBytes + disk.failureBytes),
            })}
            {unclassifiedBytes > 0 &&
              t('dshRuntimeDiskUnclassified', { unclassifiedBytes: formatRuntimeBytes(unclassifiedBytes) })}
          </span>
        </div>
      )}
    </div>
  )
}

interface RegistryProps {
  t: RuntimeTranslate
  registryOrigin: string
  mutationDisabled: boolean
  checkingVersions: boolean
  registryBusy: boolean
  checkDisabled: boolean
  registryError: string | null
  originError?: string | null
  onApplyRegistry: (origin: string) => Promise<boolean>
  onRefreshVersions: () => void
}

/** The editor owns uncommitted fields. A cancellation or a changed canonical
 * registry discards the unapplied values for both types of source. */
export function RuntimeRegistry({
  t,
  registryOrigin,
  mutationDisabled,
  checkingVersions,
  registryBusy,
  checkDisabled,
  registryError,
  originError,
  onApplyRegistry,
  onRefreshVersions,
}: RegistryProps) {
  const registryMode = registryOrigin === NPMJS || registryOrigin === NPMMIRROR ? registryOrigin : CUSTOM_REGISTRY

  const [registryEditing, setRegistryEditing] = useState(false)
  const [registrySelection, setRegistrySelection] = useState(registryMode)
  const [customOrigin, setCustomOrigin] = useState(registryMode === CUSTOM_REGISTRY ? registryOrigin : '')
  const submitting = useRef(false)
  async function apply(origin: string) {
    if (submitting.current || mutationDisabled || !origin) return
    submitting.current = true
    try {
      if (await onApplyRegistry(origin)) setRegistryEditing(false)
    } finally {
      submitting.current = false
    }
  }
  return (
    <>
      <h4 className={clsx(css.generalGroupTitle, css.generalGroupTitleBlock)}>{t('dshRuntimeGroupSource')}</h4>

      {/* 内联字段无标签（select 用 aria-label）；外层是 div——select 与按钮不可同处
          一个 label（labeled control 之外不得含其他 labelable 元素）。 */}
      <div className={css.generalRow}>
        {registryEditing ? (
          <div className={css.runtimeSelectRow}>
            <span className={css.runtimeSelectWrap}>
              <select
                className={clsx(css.runtimeField, css.runtimeSelect)}
                aria-label={t('dshRuntimeRegistryLabel')}
                value={registrySelection}
                disabled={mutationDisabled}
                onChange={event => {
                  const value = event.target.value
                  setRegistrySelection(value)
                  if (value !== CUSTOM_REGISTRY) setCustomOrigin('')
                }}
              >
                <option value={NPMJS}>{t('dshRuntimeRegistryNpmjs')}</option>
                <option value={NPMMIRROR}>{t('dshRuntimeRegistryNpmmirror')}</option>
                <option value={CUSTOM_REGISTRY}>{t('dshRuntimeRegistryCustomLabel')}</option>
              </select>
              <IconChevronDownOutlineRegular className={css.runtimeSelectChevron} aria-hidden="true" />
            </span>
            {registrySelection === CUSTOM_REGISTRY && (
              <input
                type="url"
                className={css.runtimeField}
                aria-label={t('dshRuntimeRegistryCustomLabel')}
                value={customOrigin}
                placeholder="https://registry.example.com"
                disabled={mutationDisabled}
                onChange={event => setCustomOrigin(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && customOrigin.trim() !== '') {
                    void apply(customOrigin.trim())
                  }
                }}
              />
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={mutationDisabled || (registrySelection === CUSTOM_REGISTRY && customOrigin.trim() === '')}
              onClick={() => {
                void apply(registrySelection === CUSTOM_REGISTRY ? customOrigin.trim() : registrySelection)
              }}
            >
              {registryBusy ? t('dshRuntimeRegistryApplying') : t('dshRuntimeRegistryApply')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={registryBusy}
              onClick={() => {
                // Cancel resets the controls to the still-effective origin —
                // a stale unapplied choice must not survive reopening the form.
                setRegistryEditing(false)
                setRegistrySelection(registryMode)
                if (registryMode === CUSTOM_REGISTRY) setCustomOrigin(registryOrigin)
                else setCustomOrigin('')
              }}
            >
              {t('dshRuntimeRegistryCancel')}
            </Button>

            {originError != null && (
              <p className={css.generalError} role="alert">
                {originError}
              </p>
            )}
          </div>
        ) : (
          <div className={css.updateStatusLine}>
            <span className={css.generalHint}>
              {t('dshRuntimeRegistryCurrent', { origin: registryOrigin !== '' ? registryOrigin : '—' })}
            </span>
            <Button variant="outline" size="sm" disabled={checkDisabled} onClick={onRefreshVersions}>
              {checkingVersions ? t('dshRuntimeRegistryChecking') : t('dshRuntimeRegistryCheck')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={mutationDisabled}
              onClick={() => {
                setRegistrySelection(registryMode)
                setCustomOrigin(registryMode === CUSTOM_REGISTRY ? registryOrigin : '')
                setRegistryEditing(true)
              }}
            >
              {t('dshRuntimeRegistryEdit')}
            </Button>
          </div>
        )}
      </div>

      {registryError !== null && (
        <p className={css.generalError} role="alert">
          {registryError}
        </p>
      )}
    </>
  )
}
