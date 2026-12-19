/**
 * Writer-quiescence notice model (design 02 §3.4 / 04 §3.2).
 *
 * The local card must name the blocker and offer 清理并接管 EXACTLY when the control
 * plane says a takeover could clear it — never for a sticky verdict and never for a
 * writer whose control plane is still alive. Structured restartRequired/writerCause/
 * writerDetail and per-blocker cause/detail replace error-text inference.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writerCauseKey, writerNotice, writerReasonKey } from '../../src/client/writer-diagnosis.ts'
import type { LocalWriterDiagnosisWire } from '@dsh-chamber/dsh-chamber-client-core'

const blocker = (over: Partial<LocalWriterDiagnosisWire['writers'][number]> = {}) => ({
  name: '4242.json',
  status: 'kept' as const,
  pid: 4242,
  reason: 'identity-unverified',
  takeOverAvailable: true,
  ...over,
})

const diagnosis = (over: Partial<LocalWriterDiagnosisWire> = {}): LocalWriterDiagnosisWire => ({
  quiescent: false, writers: [blocker()], errors: [], ...over,
})

test('writerNotice: a quiescent or missing diagnosis renders nothing', () => {
  assert.equal(writerNotice(null), null)
  assert.equal(writerNotice(diagnosis({ quiescent: true, writers: [] })), null)
})

test('writerNotice: kept records are named and the takeover is offered', () => {
  const notice = writerNotice(diagnosis({ restartRequired: false }))
  assert.deepEqual(notice?.blockers, [{ pid: 4242, reason: 'identity-unverified', takeOverAvailable: true }])
  assert.equal(notice?.canTakeOver, true)
  assert.equal(notice?.restartRequired, false)
  assert.equal(notice?.cause, null)
  assert.equal(notice?.detail, null)
})

test('writerNotice: a live foreign writer never offers the takeover', () => {
  const notice = writerNotice(diagnosis({
    restartRequired: false,
    writers: [blocker({ reason: 'live-foreign-writer', takeOverAvailable: false })],
  }))
  assert.equal(notice?.canTakeOver, false)
  assert.equal(notice?.restartRequired, false)
  assert.equal(notice?.blockers.length, 1)
})

test('writerNotice: a sticky verdict uses the structured server verdict, not error text', () => {
  const notice = writerNotice(diagnosis({
    writers: [],
    restartRequired: true,
    errors: ['some prose without the legacy restart phrase'],
    writerCause: 'spawn-unknown',
    writerDetail: 'spawn state could not be proven',
  }))
  assert.equal(notice?.restartRequired, true)
  assert.equal(notice?.canTakeOver, false, 'no evidence is left to act on')
  assert.equal(notice?.blockers.length, 0)
  assert.equal(notice?.cause, 'spawn-unknown')
  assert.equal(notice?.detail, 'spawn state could not be proven')
})

test('writerNotice: missing restartRequired on a legacy surface is fail-closed (no blocker evidence -> restart)', () => {
  const notice = writerNotice(diagnosis({ writers: [], errors: ['anything at all'] }))
  assert.equal(notice?.restartRequired, true, 'error text wording is no longer parsed')
  assert.equal(notice?.canTakeOver, false)
})

test('writerNotice: a writer-unknown suspect blocker keeps pid:null/cause/detail and never offers takeover', () => {
  const notice = writerNotice(diagnosis({
    restartRequired: false,
    writerCause: 'spawn-unknown',
    writerDetail: 'spawn state could not be proven',
    writers: [blocker({
      name: 'writer-unknown',
      pid: null,
      reason: 'writer-unknown',
      takeOverAvailable: false,
      cause: 'spawn-unknown',
      detail: 'spawn state could not be proven',
    })],
  }))
  assert.deepEqual(notice?.blockers, [{
    pid: null,
    reason: 'writer-unknown',
    takeOverAvailable: false,
    cause: 'spawn-unknown',
    detail: 'spawn state could not be proven',
  }])
  assert.equal(notice?.canTakeOver, false)
  assert.equal(notice?.restartRequired, false)
})

test('writerNotice: reclaimed/removed entries are not blockers', () => {
  const notice = writerNotice(diagnosis({
    restartRequired: false,
    writers: [blocker({ status: 'reclaimed' }), blocker({ status: 'removed', pid: 4343 })],
  }))
  assert.deepEqual(notice?.blockers, [])
  assert.equal(notice?.canTakeOver, false)
})

test('writerReasonKey: every machine reason maps to a gloss', () => {
  assert.equal(writerReasonKey('identity-unverified'), 'writerReasonIdentityUnverified')
  assert.equal(writerReasonKey('identity-mismatch'), 'writerReasonIdentityMismatch')
  assert.equal(writerReasonKey('live-foreign-writer'), 'writerReasonLiveForeignWriter')
  assert.equal(writerReasonKey('port-unverified'), 'writerReasonPortUnverified')
  assert.equal(writerReasonKey('residual-group'), 'writerReasonResidualGroup')
  assert.equal(writerReasonKey('invalid-record'), 'writerReasonInvalidRecord')
  assert.equal(writerReasonKey('probe-error'), 'writerReasonProbeError')
  assert.equal(writerReasonKey('writer-unknown'), 'writerReasonWriterUnknown')
  assert.equal(writerReasonKey('claim-owner-alive'), 'writerReasonClaim')
  // Unknown tokens still render a sentence rather than a raw key.
  assert.equal(writerReasonKey('brand-new-reason'), 'writerReasonIdentityUnverified')
})

test('writerCauseKey: structured suspect/probe causes map to glosses', () => {
  assert.equal(writerCauseKey('termination-unknown'), 'writerCauseTerminationUnknown')
  assert.equal(writerCauseKey('spawn-unknown'), 'writerCauseSpawnUnknown')
  assert.equal(writerCauseKey('error-unknown'), 'writerCauseErrorUnknown')
  assert.equal(writerCauseKey('probe-error'), 'writerCauseProbeError')
  assert.equal(writerCauseKey('writer-quiescence'), 'writerCauseWriterQuiescence')
  assert.equal(writerCauseKey('brand-new-cause'), 'writerCauseUnknown')
})
