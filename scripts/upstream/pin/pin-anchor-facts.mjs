/**
 * pin-anchor-facts.mjs — the gate-side view of the single pin-derivative table.
 *
 * apply-pin.mjs owns PIN_TARGETS (the one table the writer writes and the upgrade
 * pipeline renders). This module only derives C10's views from it: every 'version'
 * target must carry the runtime version (REQUIRED) and may carry it (ALLOWED anchor),
 * plus the runtime lockfile itself (the single source). A 'commit' target (the
 * primary-runtime provenance) is not a dsh version literal and stays out of C10.
 *
 * The gate stays independent: it reads the table, it never writes targets.
 */
import { PIN_TARGETS, RUNTIME_LOCK } from './apply-pin.mjs'

/**
 * Derive C10 REQUIRED/ALLOWED from one derivative table.
 * @param {readonly {id: string, kind: string, file: string, label: string}[]} [targets] - override for tests.
 * @returns {{required: string[], allowed: Map<string, {anchor: true, reason: string}>}}
 */
export function c10AnchorFacts(targets = PIN_TARGETS) {
  const versionTargets = targets.filter(target => target.kind === 'version')
  return {
    required: [...versionTargets.map(target => target.file), RUNTIME_LOCK],
    allowed: new Map([
      ...versionTargets.map(target => [
        target.file,
        { anchor: true, reason: 'PIN_TARGETS 派生物（' + target.label + '）' },
      ]),
      [
        RUNTIME_LOCK,
        { anchor: true, reason: '运行时版本的单一来源（C10 的 current 读自此处；bundle:dsh 生成且已提交）' },
      ],
    ]),
  }
}
