/**
 * Escape ownership tests. The panel's document-level Escape guard excludes the
 * panel's own node by identity: a blanket
 * `document.querySelector('[aria-modal="true"]') !== null` query would self-match the
 * panel (`role="dialog" aria-modal="true"`) and Escape would silently do nothing; the
 * wiring lock below keeps the shell passing it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nestedModalOwnsEscape } from '../../src/client/escape-owner.ts';

test('the panel own node never blocks its own Escape', () => {
  const panel = { id: 'panel' };
  assert.equal(nestedModalOwnsEscape([panel], panel), false, 'only our panel open: Escape closes it');
  assert.equal(nestedModalOwnsEscape([{ id: 'sidebar' }, panel], panel), false, 'the drawer is behind settings')
  assert.equal(nestedModalOwnsEscape([], panel), false, 'no modal at all');
});

test('a foreground modal owns Escape (nested dialog first Esc closes only that layer)', () => {
  const panel = { id: 'panel' };
  assert.equal(nestedModalOwnsEscape([panel, { id: 'nested' }], panel), true, 'nested dialog');
  assert.equal(nestedModalOwnsEscape([{ id: 'foreign' }], panel), true, 'another layer overlay');
  assert.equal(nestedModalOwnsEscape([panel], undefined), true,
    'no panel node in the document (unexpected while open): stay inert rather than close blind');
});

test('the shell wires the rule with its own panel node and an accessible trigger name', () => {
  const source = readFileSync(new URL('../../src/client/SettingsShell.tsx', import.meta.url), 'utf8');
  assert.match(source, /nestedModalOwnsEscape\(document\.querySelectorAll\('\[aria-modal="true"\]'\), panelRef\.current\)/,
    'the guard must compare by node identity, passing the panel ref');
  assert.match(source, /<div\s+ref=\{panelRef\}\s+className=\{css\.panel\}\s+role="dialog"\s+aria-modal="true"/,
    'the ref must be attached to the panel node the rule excludes');
  assert.doesNotMatch(source, /document\.querySelector\('\[aria-modal="true"\]'\) !== null/,
    'a blanket aria-modal query self-matches the panel and kills Escape');
  assert.match(source, /aria-label=\{t\('more'\)\}\s+aria-haspopup="menu"/,
    'the icon-only rail launcher needs an accessible name and a menu announcement');
});

test('settings uses the active document portal and resolves each icon against the selected ledger', () => {
  const source = readFileSync(new URL('../../src/client/SettingsShell.tsx', import.meta.url), 'utf8')
  assert.match(source, /const Portal = props\.useDocumentPortal\(\)/u)
  assert.match(source, /open && onboardingInActiveView && \(\s*<Portal>\s*<SettingsPanel/u)
  assert.match(source, /slots=\{face\.slots\}\s+locale=\{face\.locale\}\s+standard=\{face\.seats\}\s+slotKey="settings\.section\.icon"/u)
  assert.match(source, /<span className=\{css\.navIcon\} aria-hidden="true">\s*\{face === undefined/u)
  assert.match(source, /onFocus=\{event => event\.currentTarget\.scrollIntoView\(\{ block: 'nearest', inline: 'nearest' \}\)\}/u)
  assert.ok(source.includes('ownerProps={{ size: 16, active: row.id === active }}'))
  assert.ok(source.includes('opts={{ only: row.id, fallback: navIcon(row.id) }}'))
})
