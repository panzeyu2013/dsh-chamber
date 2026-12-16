/**
 * Merged connection-form contract tests: the desktop-authority metadata gates
 * (host-validation.ts patterns/limits must stay byte-for-byte aligned with
 * packages/desktop's transport/ssh providers) and the draft/schema behavior
 * (transport registry, credential capability matrix, SPKI eligibility,
 * write-only field isolation, round-trip backfill). Plain node:test, no DOM.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { INSTANCE_ID_PATTERN as UI_INSTANCE_ID_PATTERN, MAX_INSTANCE_LABEL_CHARS as UI_MAX_INSTANCE_LABEL_CHARS, MAX_REMOTE_DSH_HOME_CHARS as UI_MAX_REMOTE_DSH_HOME_CHARS, MAX_SERVICE_NAME_CHARS as UI_MAX_SERVICE_NAME_CHARS, MAX_SSH_HOST_CHARS as UI_MAX_SSH_HOST_CHARS, MAX_SSH_PASSWORD_CHARS as UI_MAX_SSH_PASSWORD_CHARS, MAX_SSH_USER_CHARS as UI_MAX_SSH_USER_CHARS, REMOTE_DSH_HOME_PATTERN as UI_REMOTE_DSH_HOME_PATTERN, SERVICE_NAME_PATTERN as UI_SERVICE_NAME_PATTERN, SSH_HOST_PATTERN as UI_SSH_HOST_PATTERN, SSH_USER_PATTERN as UI_SSH_USER_PATTERN } from '../../src/client/host-validation.ts';
import type { SshInstanceSpec, TransportKind, TransportMethod } from '../../src/global.d.ts';
import { browserAuthNoticeRequired, changeDraftEndpointUrl, changeDraftKind, changeDraftTransport, credentialCapabilitiesFor, draftFromSpec, draftToInput, EMPTY_DRAFT, nextDefaultedRemotePort, SERVICE_NAME_PATTERN, spkiPinEligible, spkiPinValidationError, TRANSPORT_FORM_OPTIONS, transportFormSchema, transportSupportsTarget, validTransportPort, type HostDraft } from '../../src/client/connection-form.ts';

test('connection ports are decimal and only the SSH port may be blank', () => {
  for (const raw of ['', '  ']) {
    assert.equal(validTransportPort(raw), false)
    assert.equal(validTransportPort(raw, true), true)
  }
  for (const raw of ['1', ' 00022 ', '65535']) assert.equal(validTransportPort(raw), true, raw)
  for (const raw of ['0', '-1', '0x10', '1e2', '1.0', '65536']) assert.equal(validTransportPort(raw, true), false, raw)
})

const desktopAuthority = [
  '../../../desktop/transport-provider.ts',
  '../../../desktop/ssh-provider.ts',
  // MAX_SSH_PASSWORD_CHARS is declared in the credential-store leaf; the
  // provider re-exports it, but the authority scan needs the declaration.
  '../../../desktop/ssh-credentials.ts',
].map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n')

function assertDesktopExport(name: string, value: RegExp | number): void {
  const literal = value instanceof RegExp ? value.toString() : String(value)
  assert.ok(
    desktopAuthority.includes(`export const ${name} = ${literal}`),
    `desktop authority must export ${name} = ${literal}`,
  )
}

test('connection form metadata gates stay byte-for-byte aligned with desktop authority', () => {
  assertDesktopExport('INSTANCE_ID_PATTERN', UI_INSTANCE_ID_PATTERN)
  assertDesktopExport('SSH_HOST_PATTERN', UI_SSH_HOST_PATTERN)
  assertDesktopExport('SSH_USER_PATTERN', UI_SSH_USER_PATTERN)
  assertDesktopExport('SERVICE_NAME_PATTERN', UI_SERVICE_NAME_PATTERN)
  assertDesktopExport('REMOTE_DSH_HOME_PATTERN', UI_REMOTE_DSH_HOME_PATTERN)
  assertDesktopExport('MAX_INSTANCE_LABEL_CHARS', UI_MAX_INSTANCE_LABEL_CHARS)
  assertDesktopExport('MAX_SSH_HOST_CHARS', UI_MAX_SSH_HOST_CHARS)
  assertDesktopExport('MAX_SSH_USER_CHARS', UI_MAX_SSH_USER_CHARS)
  assertDesktopExport('MAX_SERVICE_NAME_CHARS', UI_MAX_SERVICE_NAME_CHARS)
  assertDesktopExport('MAX_REMOTE_DSH_HOME_CHARS', UI_MAX_REMOTE_DSH_HOME_CHARS)
  assertDesktopExport('MAX_SSH_PASSWORD_CHARS', UI_MAX_SSH_PASSWORD_CHARS)
})

test('remoteDshHome rejects traversal/empty segments and accepts safe home roots', () => {
  for (const invalid of ['/srv/../tmp', '~/../tmp', '/srv/./dsh', '/srv//dsh', '/srv/dsh/']) {
    assert.equal(UI_REMOTE_DSH_HOME_PATTERN.test(invalid), false, invalid)
  }
  for (const valid of ['~/.dsh', '/srv/dsh', '/srv/dsh-home_1']) {
    assert.equal(UI_REMOTE_DSH_HOME_PATTERN.test(valid), true, valid)
  }
})

test('the connections form validates with the mirrored gates and limits, never an inline copy', () => {
  // The component must not re-spell weaker inline regexes (e.g. a remoteDshHome
  // one that accepted /srv/../tmp, /srv//dsh and /srv/dsh/). This lock keeps the
  // form wired to the AUTHORITY the parity test above pins to desktop.
  const source = readFileSync(new URL('../../src/client/ConnectionsSection.tsx', import.meta.url), 'utf8')
  assert.match(source, /INSTANCE_ID_PATTERN\.test\(id\)/u, 'id')
  assert.match(source, /SSH_HOST_PATTERN\.test\(host\)/u, 'host')
  assert.match(source, /SSH_USER_PATTERN\.test\(user\)/u, 'user')
  assert.match(source, /REMOTE_DSH_HOME_PATTERN\.test\(remoteDshHome\)/u, 'remoteDshHome')
  assert.match(source, /value\.label\.length > MAX_INSTANCE_LABEL_CHARS/u, 'label cap')
  assert.match(source, /host\.length > MAX_SSH_HOST_CHARS/u, 'host cap')
  assert.match(source, /user\.length > MAX_SSH_USER_CHARS/u, 'user cap')
  assert.match(source, /value\.password\.length > MAX_SSH_PASSWORD_CHARS/u, 'ssh password cap')
  assert.match(source, /serviceName\.length > MAX_SERVICE_NAME_CHARS/u, 'service cap')
  assert.match(source, /remoteDshHome\.length > MAX_REMOTE_DSH_HOME_CHARS/u, 'dsh-home cap')
  assert.doesNotMatch(source, /\^~\?\\\/\[a-zA-Z0-9\._\/-\]\+\$/u, 'the weak inline remoteDshHome regex must not come back')
})

test('service names cannot be parsed as systemctl options', () => {
  assert.equal(UI_SERVICE_NAME_PATTERN.test('--help'), false)
  assert.equal(UI_SERVICE_NAME_PATTERN.test('-Hattacker'), false)
  assert.equal(UI_SERVICE_NAME_PATTERN.test('dsh-chamber.service'), true)
  assert.equal(UI_SERVICE_NAME_PATTERN.test('dsh@worker.service'), false)
  assert.equal(UI_SERVICE_NAME_PATTERN.test('team:worker.service'), false)
})

const PIN = 'A1'.repeat(32)

function draft(overrides: Partial<HostDraft>): HostDraft {
  return { ...EMPTY_DRAFT, id: 'one', label: 'One', ...overrides }
}

function spec(overrides: Partial<SshInstanceSpec>): SshInstanceSpec {
  return {
    id: 'one', label: 'One', kind: 'dsh', transport: 'ssh', host: 'host.example.com',
    user: null, sshPort: null, remotePort: 30800, serviceName: null, remoteDshHome: null,
    insecureHttp: false, sourceFingerprint: 'test-proof:one', ...overrides,
  }
}

test('transport schema registry: gateway gets both transports, dsh is ssh-only (dsh×http disabled 2026-09)', () => {
  assert.deepEqual(TRANSPORT_FORM_OPTIONS.map(schema => schema.method), ['ssh', 'http'])
  assert.equal(transportFormSchema('ssh').fieldGroup, 'ssh')
  assert.equal(transportFormSchema('http').fieldGroup, 'url')
  assert.equal(transportSupportsTarget('ssh', 'dsh'), true)
  assert.equal(transportSupportsTarget('http', 'dsh'), false, 'dsh×http is disabled (0.1.2 browser-auth gate blocks direct dsh attach)')
  assert.equal(transportSupportsTarget('ssh', 'gateway'), true)
  assert.equal(transportSupportsTarget('http', 'gateway'), true)
  assert.deepEqual(transportFormSchema('ssh').defaultRemotePort, { dsh: 30800, gateway: 30801 })
})

test('service unit input rejects option-shaped names and accepts normal systemd units', () => {
  assert.equal(SERVICE_NAME_PATTERN.test('-x'), false)
  assert.equal(SERVICE_NAME_PATTERN.test('--user'), false)
  assert.equal(SERVICE_NAME_PATTERN.test('my-unit.service'), true)
})

test('the add-form default draft is a shipped, attachable pair (gateway × ssh)', () => {
  // The default must not walk the user into the browser-auth trap: a bare dsh over SSH answers
  // HTTP 401 on a gated remote Host, while a gateway's loopback listener is reached by the same
  // SSH tunnel and keeps its own authentication. dsh × ssh stays explicitly selectable.
  assert.equal(EMPTY_DRAFT.kind, 'gateway', 'the default target must be a shipped attachable target')
  assert.equal(EMPTY_DRAFT.transport, 'ssh', 'the default transport keeps the SSH field group')
  assert.equal(transportSupportsTarget(EMPTY_DRAFT.transport, EMPTY_DRAFT.kind), true, 'the default pair must be a shipped combination')
  assert.equal(
    EMPTY_DRAFT.remotePort,
    String(transportFormSchema('ssh').defaultRemotePort[EMPTY_DRAFT.kind]),
    'the defaulted port must follow the ssh schema default for the default target',
  )
  assert.equal(transportSupportsTarget('ssh', 'dsh'), true, 'dsh × ssh stays explicitly selectable')
  assert.equal(transportSupportsTarget('http', 'dsh'), false, 'dsh × http stays schema-disabled')
})

test('only a bare dsh over SSH carries the inline BrowserAuth caveat', () => {
  assert.equal(browserAuthNoticeRequired({ kind: 'dsh', transport: 'ssh' }), true)
  assert.equal(browserAuthNoticeRequired({ kind: 'gateway', transport: 'ssh' }), false)
  assert.equal(browserAuthNoticeRequired({ kind: 'gateway', transport: 'http' }), false)
  // Wiring lock: the modal renders the caveat through the pure gate and the shared dictionary key,
  // so the warning can never be dropped while the pure helper still claims the behavior.
  const modal = readFileSync(new URL('../../src/client/ConnectionFormModal.tsx', import.meta.url), 'utf8')
  assert.match(modal, /browserAuthNoticeRequired\(draft\)/u, 'the modal must consult the pure gate')
  assert.match(modal, /t\('dshSshBrowserAuthHint'\)/u, 'the modal must render the shared dictionary key')
})

test('credential capability matrix keeps gateway target auth and SSH transport auth independent', () => {
  const matrix: Array<[TransportKind, TransportMethod, { sshPassword: boolean; gatewayAuth: boolean }]> = [
    ['dsh', 'ssh', { sshPassword: true, gatewayAuth: false }],
    ['dsh', 'http', { sshPassword: false, gatewayAuth: false }],
    ['gateway', 'ssh', { sshPassword: true, gatewayAuth: true }],
    ['gateway', 'http', { sshPassword: false, gatewayAuth: true }],
  ]
  for (const [kind, method, expected] of matrix) {
    assert.deepEqual(credentialCapabilitiesFor(kind, method), expected, `${kind}+${method}`)
  }
})

test('draftToInput derives all four target/transport combinations without leaking inapplicable fields', () => {
  const dshSsh = draftToInput(draft({
    kind: 'dsh', transport: 'ssh', host: 'ssh.example.com', user: 'alice', sshPort: '2222', remotePort: '30800',
    gatewayToken: 'must-not-leak', gatewayPassword: 'must-not-leak', spkiPin: PIN,
  }))
  assert.deepEqual(dshSsh, {
    kind: 'dsh', transport: 'ssh', id: 'one', label: 'One', host: 'ssh.example.com',
    user: 'alice', sshPort: 2222, remotePort: 30800,
  })

  const dshHttp = draftToInput(draft({
    kind: 'dsh', transport: 'http', gatewayUrl: 'https://dsh.example.com:30800',
    gatewayToken: 'must-not-leak', gatewayPassword: 'must-not-leak', password: 'must-not-leak', spkiPin: PIN,
  }))
  assert.deepEqual(dshHttp, {
    kind: 'dsh', transport: 'http', id: 'one', label: 'One', host: 'dsh.example.com',
    remotePort: 30800, insecureHttp: false,
  })

  const gatewaySsh = draftToInput(draft({
    kind: 'gateway', transport: 'ssh', host: 'tunnel.example.com', remotePort: '30801', spkiPin: PIN,
  }))
  assert.deepEqual(gatewaySsh, {
    kind: 'gateway', transport: 'ssh', id: 'one', label: 'One', host: 'tunnel.example.com', remotePort: 30801,
  })

  const gatewayHttps = draftToInput(draft({
    kind: 'gateway', transport: 'http', gatewayUrl: 'https://gateway.example.com', spkiPin: PIN,
  }))
  assert.deepEqual(gatewayHttps, {
    kind: 'gateway', transport: 'http', id: 'one', label: 'One', host: 'gateway.example.com',
    remotePort: 443, insecureHttp: false, spkiPin: PIN.toLowerCase(),
  })
})

test('SPKI is HTTPS-gateway-only and explicit plaintext editing clears the draft pin', () => {
  const https = draft({ kind: 'gateway', transport: 'http', gatewayUrl: 'https://gateway.example.com', spkiPin: PIN })
  assert.equal(spkiPinEligible(https), true)
  assert.equal(spkiPinValidationError(PIN), null)
  assert.equal(spkiPinValidationError('ab12'), 'format')

  const plaintext = changeDraftEndpointUrl(https, 'http://gateway.example.com')
  assert.equal(plaintext.spkiPin, '')
  assert.equal(spkiPinEligible(plaintext), false)
  assert.equal('spkiPin' in draftToInput({ ...plaintext, spkiPin: PIN }), false, 'stale hidden pin must not be submitted')
  assert.equal('spkiPin' in draftToInput({ ...https, kind: 'dsh' }), false, 'non-gateway pin must not be submitted')
  assert.equal('spkiPin' in draftToInput({ ...https, transport: 'ssh', host: 'gateway.example.com', remotePort: '30801' }), false, 'SSH pin must not be submitted')
})

test('edit backfill round-trips dsh+http and preserves a gateway HTTPS pin on label-only saves', () => {
  const directDsh = draftFromSpec(spec({ kind: 'dsh', transport: 'http', host: 'dsh.example.com', remotePort: 30800 }))
  assert.equal(directDsh.gatewayUrl, 'https://dsh.example.com:30800')
  assert.equal(directDsh.spkiPin, '')

  const pinned = spec({
    kind: 'gateway', transport: 'http', host: 'gateway.example.com', remotePort: 443, spkiPin: PIN.toLowerCase(),
  })
  const edited = draftFromSpec(pinned)
  assert.equal(edited.spkiPin, PIN.toLowerCase())
  assert.equal(edited.gatewayUrl, 'https://gateway.example.com')
  assert.deepEqual(draftToInput({ ...edited, label: 'Renamed' }), {
    kind: 'gateway', transport: 'http', id: 'one', label: 'Renamed', host: 'gateway.example.com',
    remotePort: 443, insecureHttp: false, spkiPin: PIN.toLowerCase(),
  })
  assert.equal('spkiPin' in draftToInput({ ...edited, spkiPin: '' }), false, 'explicit clear removes the registry pin')
})

test('edit backfill covers all four target/transport combinations with write-only fields empty', () => {
  const cases: Array<[SshInstanceSpec, Partial<HostDraft>]> = [
    [spec({ kind: 'dsh', transport: 'ssh', remotePort: 30800 }), { kind: 'dsh', transport: 'ssh', gatewayUrl: '' }],
    [spec({ kind: 'dsh', transport: 'http', host: 'dsh.example.com', remotePort: 30800 }), { kind: 'dsh', transport: 'http', gatewayUrl: 'https://dsh.example.com:30800' }],
    [spec({ kind: 'gateway', transport: 'ssh', remotePort: 30801 }), { kind: 'gateway', transport: 'ssh', gatewayUrl: '' }],
    [spec({ kind: 'gateway', transport: 'http', host: 'gateway.example.com', remotePort: 443, spkiPin: PIN.toLowerCase() }), {
      kind: 'gateway', transport: 'http', gatewayUrl: 'https://gateway.example.com', spkiPin: PIN.toLowerCase(),
    }],
  ]
  for (const [entry, expected] of cases) {
    const editDraft = draftFromSpec(entry)
    assert.deepEqual({
      kind: editDraft.kind,
      transport: editDraft.transport,
      gatewayUrl: editDraft.gatewayUrl,
      ...(editDraft.spkiPin === '' ? {} : { spkiPin: editDraft.spkiPin }),
    }, expected, `${entry.kind}+${entry.transport}`)
    assert.equal(editDraft.password, '', 'SSH password remains write-only')
    assert.equal(editDraft.gatewayToken, '', 'gateway token remains write-only')
    assert.equal(editDraft.gatewayPassword, '', 'gateway password remains write-only')
    const roundTripped = draftToInput(editDraft)
    assert.equal(roundTripped.kind, entry.kind)
    assert.equal(roundTripped.transport, entry.transport)
    assert.equal(roundTripped.host, entry.host)
    assert.equal(roundTripped.remotePort, entry.remotePort)
  }
})

test('kind and transport changes preserve what the new combination supports and move defaulted ports', () => {
  // dsh×http cannot exist: a kind switch INTO dsh must move
  // an http draft onto ssh — the only dsh transport.
  const httpGateway = draft({
    kind: 'gateway', transport: 'http', remotePort: '443', gatewayUrl: 'https://gw.example.com',
    password: 'ssh-secret', gatewayToken: 'token', gatewayPassword: 'password', spkiPin: PIN,
  })
  const dsh = changeDraftKind(httpGateway, 'dsh')
  assert.equal(dsh.transport, 'ssh', 'kind switch into dsh must leave the disabled http transport')
  assert.equal(dsh.remotePort, '30800', 'the still-defaulted port moves to the ssh dsh default')
  assert.equal(dsh.password, '')
  assert.equal(dsh.gatewayToken, '')
  assert.equal(dsh.gatewayPassword, '')
  assert.equal(dsh.spkiPin, '')

  // dsh → gateway on ssh preserves the supported transport and moves the
  // still-defaulted port to the gateway ssh default.
  const gateway = changeDraftKind({ ...dsh, password: 'ssh-secret' }, 'gateway')
  assert.equal(gateway.transport, 'ssh', 'kind change must preserve a supported transport')
  assert.equal(gateway.remotePort, '30801')
  assert.equal(gateway.password, '', 'kind change clears transient credentials')

  const tunneled = changeDraftTransport({ ...gateway, gatewayToken: 'new-token', gatewayPassword: 'new-password', spkiPin: PIN }, 'http')
  assert.equal(tunneled.kind, 'gateway', 'transport change must preserve target')
  assert.equal(tunneled.remotePort, '443')
  assert.equal(tunneled.gatewayToken, 'new-token', 'gateway target auth survives a transport choice change')
  assert.equal(tunneled.gatewayPassword, 'new-password')
  assert.equal(tunneled.spkiPin, '', 'SPKI cannot survive leaving direct HTTPS')

  assert.equal(nextDefaultedRemotePort('9443', 'gateway', 'http', 'dsh', 'ssh'), '9443', 'custom port survives')
})
