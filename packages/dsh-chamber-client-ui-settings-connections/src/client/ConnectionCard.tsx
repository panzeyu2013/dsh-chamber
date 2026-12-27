import clsx from 'clsx'
import {
  Button,
  IconChecklistOutlineRegular,
  IconCloseOutlineRegular,
  IconDataOutlineRegular,
  IconEditOutlineRegular,
  IconLinkOutlineRegular,
  IconPlayOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconStopFillRegular,
  IconTrashOutlineRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { linkReady } from '@dsh-chamber/dsh-chamber-client-core'
import type { SshInstanceSpec } from '../global.d.ts'
import { type LogTarget } from './ConnectionLogs.tsx'
import { PluginManageIcon16 } from './ConnectionAuthFields.tsx'
import { phaseKey } from './connection-helpers.ts'
import { runtimeBlocksRestart } from './managed-restart.ts'
import { STARTABLE_RUNTIME_STATES } from './runtime-states.ts'
import { type PluginDialogTarget } from './PluginDialog.tsx'
import { PluginDiagnosticLine } from './plugin-diagnostic.tsx'
import { formatGatewayUrl } from './gateway-url.ts'
import { actionHintKey } from './action-hint.ts'
import { HostKeyTrust } from './HostKeyTrust.tsx'
import css from './ConnectionsSection.module.css'
import { memo } from 'react'
import { ssh } from './connection-rows.ts'
import { type ConnectionsSectionProps } from './connections-section-props.ts'
import { useManagedDsh } from './use-managed-dsh.ts'
import { type useConnectionRoster } from './use-connection-roster.ts'

type Roster = ReturnType<typeof useConnectionRoster>
export const ConnectionCard = memo(function ConnectionCard({
  spec,
  projectedStatus,
  specBusy,
  opError,
  runConnectionOp,
  sshPasswordSupported,
  setPendingDelete,
  loadRemote,
  rows,
  t,
  pluginDiagnostics,
  bootGaps,
  setPluginDialogFor,
  setLogTarget,
  openEdit,
}: Pick<Roster, 'runConnectionOp' | 'sshPasswordSupported' | 'setPendingDelete' | 'loadRemote' | 'rows'> &
  Pick<ConnectionsSectionProps, 't' | 'pluginDiagnostics' | 'bootGaps'> & {
    spec: SshInstanceSpec
    projectedStatus: Roster['statuses'][string] | undefined
    specBusy: boolean
    opError: string | undefined
    setPluginDialogFor: (target: PluginDialogTarget) => void
    setLogTarget: (target: LogTarget) => void
    openEdit: (target: SshInstanceSpec) => void
  }) {
  // Registry and status pushes are independent: suppress a stale old-provider projection during a kind switch instead of showing the replacement as falsely ready.
  const status = projectedStatus?.kind === spec.kind ? projectedStatus : undefined
  const phase = status?.phase
  const connected = phase === 'ready' || phase === 'degraded'
  // 链路子态（design 27 §3.3）：传输 ready 但链路 down = 新请求被快速拒绝；徽标/提示按不可用呈现，动作与壳保留。
  const linkDown = status !== undefined && phase === 'ready' && !linkReady(status)

  const { runtimeConnectionState, restartNote, confirm, setConfirm, run, startBusy, restarting } = useManagedDsh(
    spec,
    connected,
    t,
    loadRemote,
  )
  const runtimeStartable = runtimeConnectionState !== undefined && STARTABLE_RUNTIME_STATES.has(runtimeConnectionState)
  // 重启门：核心路由只接受 ready/degraded，探针已给出其它终态时点击必然 409（停机态
  // 的恢复面是「启动实例」）——按钮提前禁用，而不是放行注定被拒的请求。探针无答案
  // （未探/已清条目）不禁用：缺探针不得隐藏健康来源。
  const restartBlocked = runtimeBlocksRestart(runtimeConnectionState)
  const serviceActive = status?.serviceActive
  // systemd control rides the ssh transport (dsh or gateway over a tunnel both
  // exec systemctl over ssh); http direct endpoints have no service channel.
  const serviceConfigured = spec.transport === 'ssh' && spec.serviceName !== null
  // 终态失败提示按类别选择（action-hint.ts）：endpoint 类意味着隧道正常、问题在远端实例——绝不展示 SSH 认证失败提示。
  const hintKey = actionHintKey(spec, status, phase, sshPasswordSupported)
  return (
    <li className={css.card}>
      <div className={css.cardHead}>
        {/* 两行布局：身份行与徽标行分开——单行 flex-wrap 在 268px 网格底线处换行不可预测，名称会被挤压成省略号。 */}
        <div className={css.cardHeadIdentity}>
          <span className={css.cardName} title={spec.label}>
            {spec.label}
          </span>
          <span className={css.kindBadge}>{spec.kind === 'gateway' ? t('kindGateway') : t('kindDsh')}</span>
        </div>
        <div className={css.cardHeadBadges}>
          <span
            className={clsx(
              css.badge,
              (phase === 'error' || phase === 'degraded' || status?.requiresUserAction === true || linkDown) &&
                css.badgeBad,
              phase === 'ready' && !linkDown && css.badgeOk,
            )}
          >
            {t(phaseKey(phase))}
          </span>
          {/* 诚实状态: the plaintext and no-auth postures stay visible after
                            configuring. 「无认证」 only when NEITHER gateway credential is stored
                            (passwordSet is authoritative). 配色：姿态徽标统一描边+彩色文字，与状态徽标填充区分。 */}
          {spec.insecureHttp ? <span className={clsx(css.badge, css.badgeWarn)}>{t('badgeHttpPlaintext')}</span> : null}
          {spec.kind === 'gateway' && spec.tokenSet === false && spec.passwordSet === false ? (
            <span className={clsx(css.badge, css.badgeWarn)}>{t('badgeNoAuth')}</span>
          ) : null}
          {spec.kind === 'gateway' && spec.transport === 'http' && !spec.insecureHttp && spec.spkiPin !== undefined ? (
            <span className={clsx(css.badge, css.badgeSuccess)}>{t('badgeSpkiPinned')}</span>
          ) : null}
        </div>
      </div>
      <div className={css.cardMeta}>
        <code className={css.cardHost}>
          {spec.transport === 'http'
            ? formatGatewayUrl(spec.host, spec.remotePort, spec.insecureHttp)
            : `${spec.user !== null && spec.user !== '' ? `${spec.user}@` : ''}${spec.host}${spec.sshPort !== null ? `:${spec.sshPort}` : ''}`}
        </code>
        {spec.transport === 'ssh' ? (
          <span className={css.mono}>
            {spec.kind === 'gateway' ? t('gatewayPort') : t('dshPort')}：{spec.remotePort}
          </span>
        ) : null}
        {status?.localPort !== null && status?.localPort !== undefined ? (
          <span className={css.mono}>
            {t('tunnelPort')}：{status.localPort}
          </span>
        ) : null}
      </div>
      <code className={css.cardId}>{spec.id}</code>
      {serviceConfigured ? (
        <span className={css.serviceLine}>
          <IconChecklistOutlineRegular />
          {spec.serviceName}
          {' · '}
          {serviceActive === true ? t('serviceOn') : serviceActive === false ? t('serviceOff') : t('serviceNone')}
        </span>
      ) : null}
      {status?.logSummary !== '' ? <p className={css.hint}>{status?.logSummary}</p> : null}
      {hintKey !== null ? (
        <p className={css.hint}>{t(hintKey)}</p>
      ) : linkDown ? (
        <p className={css.hint} role="status">
          {t('linkDownHint')}
        </p>
      ) : null}
      {/* P0-3 最小入口：hostkey 终态显示指纹 +「信任并连接」（probe → trust → 重连）。 */}
      <HostKeyTrust
        spec={spec}
        status={status}
        t={t}
        busy={specBusy || phase === 'connecting'}
        bridge={ssh()}
        onTrusted={() => {
          void runConnectionOp(spec, 'connect')
        }}
      />
      {opError !== undefined ? (
        <p className={css.error} role="alert">
          {opError}
        </p>
      ) : null}
      {restartNote !== undefined && restartNote !== null ? (
        restartNote.tone === 'error' ? (
          <p className={css.error} role="alert">
            {restartNote.text}
          </p>
        ) : (
          <p className={css.hint} role="status">
            {restartNote.text}
          </p>
        )
      ) : null}
      {spec.transport === 'ssh' && spec.serviceName === null && spec.kind === 'dsh' ? (
        <p className={css.hint}>{t('serviceUnconfiguredHint')}</p>
      ) : null}
      <PluginDiagnosticLine
        diagnostic={pluginDiagnostics?.[`${spec.kind}-${spec.id}`]}
        bootGap={bootGaps?.[`${spec.kind}-${spec.id}`]}
        t={t}
      />
      <Button
        variant={connected ? 'outline' : 'primary'}
        size="sm"
        className={css.connectButton}
        icon={connected ? <IconCloseOutlineRegular /> : <IconLinkOutlineRegular />}
        disabled={specBusy || phase === 'connecting'}
        onClick={() => {
          void runConnectionOp(spec, connected ? 'disconnect' : 'connect')
        }}
      >
        {connected ? t('disconnect') : phase === 'connecting' ? t('phaseConnecting') : t('connect')}
      </Button>
      {spec.kind === 'gateway' && (
        <>
          <Button
            variant="outline"
            size="sm"
            className={css.restartTip}
            // 此按钮不带 data-tip；aria-label 保留——busy/未连接/未运行时携带禁用原因，常态回退可见标签。
            aria-label={
              restarting
                ? t('restartManagedDshBusy')
                : !connected
                  ? t('restartNotConnected')
                  : restartBlocked
                    ? t('restartNotRunning')
                    : t('restartManagedDsh')
            }
            disabled={specBusy || !connected || restartBlocked || restarting || startBusy}
            onClick={() => {
              setConfirm(true)
            }}
          >
            {restarting ? t('restartManagedDshBusy') : t('restartManagedDsh')}
          </Button>
          {/* 「启动实例」：托管 dsh 处于 stopped/error/restart-exhausted（runtime
                            探针投影）且传输已连接时出现；在飞期间保持渲染（busy 标签）。 */}
          {(runtimeStartable || startBusy) && (
            <Button
              variant="outline"
              size="sm"
              className={css.restartTip}
              // aria 配对：tip 存在（禁用原因）即为 aria-label，否则回退可见标签。
              data-tip={!connected ? t('restartNotConnected') : undefined}
              aria-label={
                !connected ? t('restartNotConnected') : startBusy ? t('startManagedDshBusy') : t('startManagedDsh')
              }
              disabled={specBusy || !connected || startBusy || restarting}
              onClick={() => {
                if (rows.owns(spec)) void run('start')
              }}
            >
              {startBusy ? t('startManagedDshBusy') : t('startManagedDsh')}
            </Button>
          )}
        </>
      )}
      {spec.transport === 'ssh' && (
        <Button
          variant="outline"
          size="sm"
          className={css.restartTip}
          disabled={specBusy || !serviceConfigured}
          // aria 配对：tip 存在（未配置原因 / gateway 的 systemd 重启说明）即为 aria-label，否则回退可见标签。
          data-tip={
            !serviceConfigured ? t('serviceUnconfigured') : spec.kind === 'gateway' ? t('restartServiceTip') : undefined
          }
          aria-label={
            !serviceConfigured
              ? t('serviceUnconfigured')
              : spec.kind === 'gateway'
                ? t('restartServiceTip')
                : t('restartInstance')
          }
          onClick={() => {
            void runConnectionOp(spec, 'restart_service')
          }}
        >
          {spec.kind === 'gateway' ? t('restartGatewayService') : t('restartInstance')}
        </Button>
      )}
      <div className={css.cardFoot}>
        {/* 插件入口对每个连接渲染，统一开 PluginDialog：SSH 通道的 dsh 目标走 ssh
                          后端；gateway（任意传输）走 gateway 后端；http 直连无执行表面，只读 Loader 清单。 */}
        <button
          type="button"
          className={css.iconButton}
          disabled={specBusy}
          data-tip={t('pluginsOpen')}
          aria-label={`${t('pluginsOpen')}: ${spec.label}`}
          onClick={() => setPluginDialogFor({ kind: spec.kind === 'gateway' ? 'gateway' : spec.transport, spec })}
        >
          <PluginManageIcon16 />
        </button>
        <span className={css.footSpacer} />
        {spec.transport === 'ssh' ? (
          <>
            <button
              type="button"
              className={css.iconButton}
              disabled={!serviceConfigured || specBusy}
              data-tip={
                !serviceConfigured
                  ? t('serviceUnconfigured')
                  : serviceActive === true
                    ? t('serviceStop')
                    : t('serviceStart')
              }
              aria-label={
                !serviceConfigured
                  ? t('serviceUnconfigured')
                  : serviceActive === true
                    ? t('serviceStop')
                    : t('serviceStart')
              }
              onClick={() => {
                void runConnectionOp(spec, serviceActive === true ? 'stop_service' : 'start_service')
              }}
            >
              {serviceActive === true ? <IconStopFillRegular /> : <IconPlayOutlineRegular />}
            </button>
            <button
              type="button"
              className={css.iconButton}
              disabled={!serviceConfigured || specBusy}
              data-tip={t('serviceCheck')}
              aria-label={`${t('serviceCheck')}: ${spec.label}`}
              onClick={() => {
                void runConnectionOp(spec, 'is_active')
              }}
            >
              <IconRefreshOutlineRegular />
            </button>
          </>
        ) : null}
        {spec.kind === 'gateway' ? (
          <button
            type="button"
            className={css.iconButton}
            disabled={specBusy}
            data-tip={t('gatewayHostLogs')}
            aria-label={`${t('gatewayHostLogs')}: ${spec.label}`}
            onClick={() => {
              setLogTarget({ kind: 'gateway', spec })
            }}
          >
            <IconDataOutlineRegular />
          </button>
        ) : null}
        <button
          type="button"
          className={css.iconButton}
          disabled={specBusy}
          data-tip={t('logs')}
          aria-label={`${t('logs')}: ${spec.label}`}
          onClick={() => {
            setLogTarget({ kind: 'connection', spec })
          }}
        >
          <IconSearchOutlineRegular />
        </button>
        <button
          type="button"
          className={css.iconButton}
          disabled={specBusy}
          data-tip={t('edit')}
          aria-label={`${t('edit')}: ${spec.label}`}
          onClick={() => {
            openEdit(spec)
          }}
        >
          <IconEditOutlineRegular />
        </button>
        <button
          type="button"
          className={`${css.iconButton} ${css.iconDanger}`}
          disabled={specBusy}
          data-tip={t('delete')}
          aria-label={`${t('delete')}: ${spec.label}`}
          onClick={() => {
            setPendingDelete(spec)
          }}
        >
          <IconTrashOutlineRegular />
        </button>
      </div>

      {confirm && (
        <Modal
          open
          onClose={() => {
            if (!restarting) setConfirm(false)
          }}
          title={t('restartManagedDshConfirmTitle')}
          closeLabel={t('close')}
          description={t('restartManagedDshConfirmDescription')}
          className={css.deleteDialog}
          footer={
            <>
              <Button
                variant="outline"
                autoFocus
                disabled={restarting}
                onClick={() => {
                  setConfirm(false)
                }}
              >
                {t('cancel')}
              </Button>
              <Button
                variant="outline"
                className={css.deleteConfirm}
                disabled={restarting || startBusy || !connected || restartBlocked || specBusy}
                onClick={() => {
                  if (rows.owns(spec)) void run('restart')
                }}
              >
                {restarting ? t('restartManagedDshBusy') : t('restartManagedDsh')}
              </Button>
            </>
          }
        />
      )}
    </li>
  )
})
