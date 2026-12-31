import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import beforePack, { applyPnpmNativeFilters, assertPackNativeAddons, collectForeignPnpmNativeFilters, materializeRuntimeCore, prepareWindowsPackInputs, resolveNodeApiHeaders, restoreRuntimeCoreLink } from './before-pack.mjs';

const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve('electron-builder'));

const MODULE_URL = pathToFileURL(fileURLToPath(new URL('./before-pack.mjs', import.meta.url))).href;
const MODULE_PATH = fileURLToPath(new URL('./before-pack.mjs', import.meta.url));
const CUA_FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'dsh-cua-windows-win-x64');

/** A workspace-shaped fixture: <root>/dsh-runtime + <root>/desktop/node_modules/@dsh-chamber/dsh-runtime link. */
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-chamber-before-pack-'));
  const sourceDir = path.join(root, 'dsh-runtime');
  mkdirSync(path.join(sourceDir, 'dist'), { recursive: true });
  mkdirSync(path.join(sourceDir, 'src'), { recursive: true });
  writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify({ name: '@dsh-chamber/dsh-runtime', exports: { types: './src/index.ts' } }));
  writeFileSync(path.join(sourceDir, 'dist', 'index.js'), 'export const runtime = 1\n');
  writeFileSync(path.join(sourceDir, 'src', 'index.ts'), 'export declare const runtime: number\n');
  const targetDir = path.join(root, 'desktop', 'node_modules', '@dsh-chamber', 'dsh-runtime');
  mkdirSync(path.dirname(targetDir), { recursive: true });
  symlinkSync(path.relative(path.dirname(targetDir), sourceDir), targetDir, 'junction');
  // What readlink reports is platform-dependent (Node rewrites a Windows
  // junction target to an absolute path), so the fixture records the REAL
  // value instead of assuming the text it wrote.
  return { root, sourceDir, targetDir, linkTarget: readlinkSync(targetDir) };
}

/** Run the real hook (default export) in a child process that then exits. */
function runHook(sourceDir, targetDir, { verifyFail = false } = {}) {
  const script = `
    const mod = await import(process.env.BP_MODULE)
    try {
      await mod.default({
        sourceDir: process.env.BP_SOURCE,
        targetDir: process.env.BP_TARGET,
        log: (line) => console.log(line),
        verifyInputs: (options) => {
          console.log('verify ' + options.mode + ' requirePresence=' + options.requirePresence)
          if (process.env.BP_VERIFY_FAIL === '1') throw new Error('stale pack inputs')
        },
      })
    } catch (error) {
      console.error('materialize failed: ' + error.message)
      process.exitCode = 1
    }
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, BP_MODULE: MODULE_URL, BP_SOURCE: sourceDir, BP_TARGET: targetDir, BP_VERIFY_FAIL: verifyFail ? '1' : '0' },
  });
}

test('materialize replaces the workspace link with a dist-only directory', () => {
  const { root, sourceDir, targetDir, linkTarget } = fixture();
  try {
    const result = materializeRuntimeCore({ sourceDir, targetDir, log: () => {} });
    assert.equal(result.replacedLink, true);
    assert.equal(result.linkTarget, linkTarget, 'the replaced link text is reported for a faithful restore');
    assert.equal(lstatSync(targetDir).isSymbolicLink(), false, 'the link must be gone');
    assert.equal(readFileSync(path.join(targetDir, 'dist', 'index.js'), 'utf8'), 'export const runtime = 1\n');
    assert.equal(JSON.parse(readFileSync(path.join(targetDir, 'package.json'), 'utf8')).name, '@dsh-chamber/dsh-runtime');
    // the shipped set stays scoped: src/ never enters the materialized tree
    assert.throws(() => readFileSync(path.join(targetDir, 'src', 'index.ts')));
    // a second pass refreshes instead of re-replacing
    const second = materializeRuntimeCore({ sourceDir, targetDir, log: () => {} });
    assert.equal(second.replacedLink, false);
    assert.equal(second.linkTarget, null, 'nothing to restore after the tree arrived materialized');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('materialize drops artifacts the current build no longer produces', () => {
  const { root, sourceDir, targetDir } = fixture();
  try {
    materializeRuntimeCore({ sourceDir, targetDir, log: () => {} });
    writeFileSync(path.join(targetDir, 'dist', 'stale.js'), 'export const stale = 1\n');
    materializeRuntimeCore({ sourceDir, targetDir, log: () => {} });
    assert.throws(() => readFileSync(path.join(targetDir, 'dist', 'stale.js')), 'a refreshed tree must match the current build');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('restore puts the workspace link back, pointing at the workspace package', () => {
  const { root, sourceDir, targetDir, linkTarget } = fixture();
  try {
    const materialized = materializeRuntimeCore({ sourceDir, targetDir, log: () => {} });
    const restored = restoreRuntimeCoreLink({ sourceDir, targetDir, linkTarget: materialized.linkTarget });
    assert.equal(restored.restored, true);
    assert.equal(lstatSync(targetDir).isSymbolicLink(), true, 'the path must be a link again');
    // the original link text is reused (platform-normalized by the OS, so the
    // resolved target is what both platforms must agree on)
    assert.equal(path.resolve(path.dirname(targetDir), readlinkSync(targetDir)), sourceDir);
    assert.equal(readlinkSync(targetDir), linkTarget);
    // the type surface is reachable again — the exact failure the restore prevents
    assert.equal(readFileSync(path.join(targetDir, 'src', 'index.ts'), 'utf8'), 'export declare const runtime: number\n');
    // idempotent: an existing link is left alone
    assert.deepEqual(restoreRuntimeCoreLink({ sourceDir, targetDir }), { restored: false, reason: 'already a workspace link' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('restore heals a tree a killed pack left materialized (no link to inspect)', () => {
  const { root, sourceDir, targetDir } = fixture();
  try {
    // simulate a SIGKILLed pack: the directory is real, the link is long gone
    materializeRuntimeCore({ sourceDir, targetDir, log: () => {} });
    assert.equal(materializeRuntimeCore({ sourceDir, targetDir, log: () => {} }).replacedLink, false);
    assert.equal(restoreRuntimeCoreLink({ sourceDir, targetDir }).restored, true, 'the link is recomputed when nothing was recorded');
    assert.equal(lstatSync(targetDir).isSymbolicLink(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('restore refuses to create a dangling link when the workspace package is gone', () => {
  const { root, sourceDir, targetDir } = fixture();
  try {
    materializeRuntimeCore({ sourceDir, targetDir, log: () => {} });
    rmSync(sourceDir, { recursive: true, force: true });
    assert.deepEqual(restoreRuntimeCoreLink({ sourceDir, targetDir }), { restored: false, reason: `workspace package missing at ${sourceDir}` });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('materialize refuses a source without a built runtime', () => {
  const { root, sourceDir, targetDir } = fixture();
  try {
    rmSync(path.join(sourceDir, 'dist'), { recursive: true, force: true });
    assert.throws(
      () => materializeRuntimeCore({ sourceDir, targetDir, log: () => {} }),
      /dsh-runtime source missing/,
    );
    assert.equal(lstatSync(targetDir).isSymbolicLink(), true, 'a refused run must not touch the link');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the packaged hook restores the link when the pack process exits', () => {
  // The exit/signal wiring is the whole point of the hook and only exists in
  // the default export, so it is exercised in a real child process.
  const { root, sourceDir, targetDir, linkTarget } = fixture();
  try {
    const run = runHook(sourceDir, targetDir);
    assert.equal(run.status, 0, `child failed: ${run.stderr}`);
    assert.match(run.stdout, /materialized @dsh-chamber\/dsh-runtime/);
    assert.match(run.stdout, /restored the workspace link/);
    assert.equal(lstatSync(targetDir).isSymbolicLink(), true, 'the link must be back after the process exits');
    assert.equal(readlinkSync(targetDir), linkTarget);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a materialization failure still restores the link (handler armed first)', () => {
  // materializeRuntimeCore clears the link before it copies, so a failure in
  // between must not leave the workspace without it.
  const { root, sourceDir, targetDir, linkTarget } = fixture();
  try {
    // make the copy fail after the link is already gone
    rmSync(path.join(sourceDir, 'package.json'), { force: true });
    mkdirSync(path.join(sourceDir, 'package.json'));
    const run = runHook(sourceDir, targetDir);
    assert.notEqual(run.status, 0, 'the child must report the materialization failure');
    assert.match(`${run.stdout}${run.stderr}`, /materialize failed/);
    assert.equal(lstatSync(targetDir).isSymbolicLink(), true, 'the link must be restored even though the copy failed');
    assert.equal(readlinkSync(targetDir), linkTarget);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the packaged hook verifies electron-pack inputs before materializing', () => {
  const { root, sourceDir, targetDir } = fixture();
  try {
    const run = runHook(sourceDir, targetDir);
    assert.equal(run.status, 0, `child failed: ${run.stderr}`);
    assert.match(run.stdout, /verify electron-pack requirePresence=true/);
    assert.ok(
      run.stdout.indexOf('verify electron-pack') < run.stdout.indexOf('materialized @dsh-chamber/dsh-runtime'),
      'the pack-input guard must run before the workspace link is replaced',
    );
    assert.match(run.stdout, /restored the workspace link/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a stale pack-input verdict aborts before touching the workspace link', () => {
  const { root, sourceDir, targetDir, linkTarget } = fixture();
  try {
    const run = runHook(sourceDir, targetDir, { verifyFail: true });
    assert.notEqual(run.status, 0, 'the child must fail when the pack inputs are stale');
    assert.match(`${run.stdout}${run.stderr}`, /stale pack inputs/);
    assert.equal(lstatSync(targetDir).isSymbolicLink(), true, 'the workspace link must be untouched');
    assert.equal(readlinkSync(targetDir), linkTarget);
    assert.doesNotMatch(run.stdout, /materialized @dsh-chamber\/dsh-runtime/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveNodeApiHeaders prefers DSH_NODE_API_HEADERS and falls back to installed vendor headers', () => {
  assert.equal(resolveNodeApiHeaders({ DSH_NODE_API_HEADERS: '/custom/headers' }, []), '/custom/headers');
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-node-api-'));
  try {
    const headers = path.join(root, 'node-api-headers');
    mkdirSync(path.join(headers, 'include'), { recursive: true });
    mkdirSync(path.join(headers, 'def'), { recursive: true });
    writeFileSync(path.join(headers, 'include', 'node_api.h'), '// headers');
    writeFileSync(path.join(headers, 'def', 'node_api.def'), 'EXPORTS');
    assert.equal(resolveNodeApiHeaders({}, [headers]), headers);
    assert.equal(resolveNodeApiHeaders({}, [path.join(root, 'missing')]), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prepareWindowsPackInputs builds textures into lib/native/win32-x64 then the host launcher', () => {
  const calls = [];
  const desktop = '/fake/desktop';
  const result = prepareWindowsPackInputs({
    desktopDir: desktop,
    env: { DSH_NODE_API_HEADERS: '/headers' },
    spawn: (command, args, options) => { calls.push({ command, args, options }); return { status: 0, stdout: '', stderr: '' }; },
    log: () => {},
  });
  assert.equal(result.headers, '/headers');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args, [
    path.join(desktop, 'scripts', 'build-textures.mjs'),
    '--out', path.join(desktop, 'lib', 'native', 'win32-x64'),
    '--arch', 'x64',
  ]);
  assert.equal(calls[0].options.env.DSH_NODE_API_HEADERS, '/headers');
  assert.deepEqual(calls[1].args, [path.join(desktop, 'scripts', 'build-host-launcher.mjs')]);
  assert.deepEqual(calls[2].args, [path.join(desktop, 'scripts', 'prepare-office-assets.mjs')]);
  assert.throws(
    () => prepareWindowsPackInputs({
      desktopDir: desktop,
      env: {},
      candidates: [],
      spawn: () => ({ status: 0 }),
      log: () => {},
    }),
    /node-api-headers not found/,
  );
  assert.throws(
    () => prepareWindowsPackInputs({
      desktopDir: desktop,
      env: { DSH_NODE_API_HEADERS: '/headers' },
      spawn: (command, args) => ({ status: args[0].endsWith('build-textures.mjs') ? 1 : 0 }),
      log: () => {},
    }),
    /shared-texture build failed/,
  );
  assert.throws(
    () => prepareWindowsPackInputs({
      desktopDir: desktop,
      env: { DSH_NODE_API_HEADERS: '/headers' },
      spawn: (command, args) => ({ status: args[0].endsWith('prepare-office-assets.mjs') ? 1 : 0 }),
      log: () => {},
    }),
    /Office skill assets build failed/,
  );

});

test('beforePack rejects non-Windows Electron packaging platforms', async () => {
  for (const platform of ['linux', 'darwin']) {
    await assert.rejects(
      () => beforePack({ electronPlatformName: platform, prepareInputs: false }),
      /supports Windows \(win32\) only/,
    );
  }
});

test('beforePack filters foreign pnpm native binaries and guards runtime PE magic', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-before-pack-native-'));
  try {
    const pe = (machine = 0x8664) => {
      const pe32Plus = machine === 0x8664 || machine === 0xaa64;
      const optionalSize = pe32Plus ? 240 : 224;
      const bytes = Buffer.alloc(0x40 + 24 + optionalSize + 40);
      bytes.write('MZ', 0, 'ascii'); bytes.writeUInt32LE(0x40, 0x3c);
      bytes[0x40] = 0x50; bytes[0x41] = 0x45;
      bytes.writeUInt16LE(machine, 0x44); bytes.writeUInt16LE(1, 0x46); bytes.writeUInt16LE(optionalSize, 0x54);
      bytes.writeUInt16LE(pe32Plus ? 0x20b : 0x10b, 0x58);
      bytes.writeUInt32LE(16, 0x58 + (pe32Plus ? 108 : 92));
      return bytes;
    };
    const macho = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
    const pnpmDir = path.join(root, 'desktop', 'node_modules', 'pnpm');
    const put = (rel, content) => { const file = path.join(root, rel); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, content); return file; };
    const darwin = put('desktop/node_modules/pnpm/dist/node_modules/@reflink/reflink-darwin-arm64/reflink.node', macho);
    const arm = put('desktop/node_modules/pnpm/dist/node_modules/@reflink/reflink-win32-arm64-msvc/reflink.node', pe(0xaa64));
    const win = put('desktop/node_modules/pnpm/dist/node_modules/@reflink/reflink-win32-x64-msvc/reflink.node', pe());
    const random = put('desktop/node_modules/pnpm/dist/node_modules/@reflink/reflink-random.node', 'not a PE');
    const fastlistX86 = put('desktop/node_modules/pnpm/dist/vendor/fastlist-0.3.0-x86.exe', pe(0x14c));
    const fastlistX64 = put('desktop/node_modules/pnpm/dist/vendor/fastlist-0.3.0-x64.exe', pe());
    put('desktop/node_modules/pnpm/dist/pnpm.mjs', 'export {}');
    const filters = collectForeignPnpmNativeFilters(pnpmDir);
    assert.deepEqual(filters, [
      '!dist/node_modules/@reflink/reflink-darwin-arm64/reflink.node',
      '!dist/node_modules/@reflink/reflink-random.node',
      '!dist/node_modules/@reflink/reflink-win32-arm64-msvc/reflink.node',
      '!dist/vendor/fastlist-0.3.0-x86.exe',
    ]);
    const config = { extraResources: [{ from: 'node_modules/pnpm', to: 'pnpm', filter: ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/**/*'] }] };
    const added = applyPnpmNativeFilters(config, pnpmDir);
    assert.deepEqual(added, filters);
    assert.deepEqual(applyPnpmNativeFilters(config, pnpmDir), [], 'filters are idempotent');
    const { FileMatcher } = builderRequire('app-builder-lib/out/fileMatcher.js');
    const matcher = new FileMatcher(pnpmDir, path.join(root, 'out'), (value) => value, config.extraResources[0].filter);
    const filter = matcher.createFilter();
    assert.equal(filter(win, { isDirectory: () => false }), true, 'target win32-x64 PE is copied/signed');
    assert.equal(filter(fastlistX64, { isDirectory: () => false }), true, 'pnpm x64 fastlist is kept and signed');
    for (const foreign of [darwin, arm, random, fastlistX86]) {
      assert.equal(filter(foreign, { isDirectory: () => false }), false, 'foreign native binary is excluded from extraResources');
    }
    const desktopDir = path.join(root, 'desktop');
    const stale = put('desktop/vendor/dsh/node_modules/@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/darwin-arm64/frame-forwarding.node', macho);
    const staleConpty = put('desktop/vendor/dsh/node_modules/node-pty/prebuilds/win32-arm64/conpty/conpty.dll', pe(0xaa64));
    const target = put('desktop/vendor/dsh/node_modules/@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/win32-x64/frame-forwarding.node', pe());
    assert.throws(() => assertPackNativeAddons({ desktopDir }), /non-Windows-x64 native binaries remain/);
    rmSync(stale);
    assert.throws(() => assertPackNativeAddons({ desktopDir }), /non-Windows-x64 native binaries remain/, 'foreign arm64 dll is caught too');
    rmSync(staleConpty);
    assert.doesNotThrow(() => assertPackNativeAddons({ desktopDir }));
    assert.ok(existsSync(target));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('installed pnpm package exposes foreign reflink prebuilds that must be filtered (win32-x64 kept)', { skip: !existsSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'pnpm')) }, () => {
  const pnpmDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'pnpm');
  const filters = collectForeignPnpmNativeFilters(pnpmDir);
  assert.ok(filters.some(pattern => pattern.includes('reflink-darwin-arm64')), 'darwin-arm64 prebuild must be excluded: ' + filters.join(', '));
  assert.ok(filters.some(pattern => pattern.includes('reflink-darwin-x64')), 'darwin-x64 prebuild must be excluded');
  assert.ok(filters.some(pattern => pattern.includes('reflink-win32-arm64-msvc')), 'win32-arm64 prebuild must be excluded');
  assert.equal(filters.some(pattern => pattern.includes('reflink-win32-x64-msvc')), false, 'target win32-x64 prebuild must be kept');
  assert.ok(filters.includes('!dist/vendor/fastlist-0.3.0-x86.exe'), 'pnpm bundled x86 fastlist must be excluded: ' + filters.join(', '));
  assert.equal(filters.includes('!dist/vendor/fastlist-0.3.0-x64.exe'), false, 'pnpm bundled x64 fastlist must be kept');
  const config = { extraResources: [{ from: 'node_modules/pnpm', to: 'pnpm', filter: ['package.json', 'bin/pnpm.cjs', 'bin/pnpm.mjs', 'dist/**/*'] }] };
  const added = applyPnpmNativeFilters(config, pnpmDir);
  assert.ok(added.includes('!dist/vendor/fastlist-0.3.0-x86.exe'));
  const { FileMatcher } = builderRequire('app-builder-lib/out/fileMatcher.js');
  const matcher = new FileMatcher(pnpmDir, path.join(pnpmDir, 'out'), (value) => value, config.extraResources[0].filter);
  const filter = matcher.createFilter();
  assert.equal(filter(path.join(pnpmDir, 'dist/vendor/fastlist-0.3.0-x86.exe'), { isDirectory: () => false }), false);
  assert.equal(filter(path.join(pnpmDir, 'dist/vendor/fastlist-0.3.0-x64.exe'), { isDirectory: () => false }), true);
});

test('beforePack guard accepts real dsh-cua-windows AnyCPU DLLs and rejects native x86 exe/node', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-before-pack-cua-'));
  try {
    const desktopDir = path.join(root, 'desktop');
    const binDir = path.join(desktopDir, 'vendor', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua-windows', 'native', 'bin', 'win-x64');
    mkdirSync(binDir, { recursive: true });
    for (const file of ['Microsoft.WindowsAPICodePack.dll', 'CuaProtocol.dll', 'dsh-cua-windows.exe']) {
      cpSync(path.join(CUA_FIXTURE_DIR, file), path.join(binDir, file));
    }
    assert.doesNotThrow(() => assertPackNativeAddons({ desktopDir }), 'managed AnyCPU PE32 DLLs and x64 PE are allowed');
    const pe = (machine) => {
      const bytes = Buffer.alloc(128);
      bytes.write('MZ', 0, 'ascii'); bytes.writeUInt32LE(0x40, 0x3c);
      bytes[0x40] = 0x50; bytes[0x41] = 0x45; bytes.writeUInt16LE(machine, 0x44);
      return bytes;
    };
    const nativeX86Exe = path.join(binDir, 'native-x86.exe');
    writeFileSync(nativeX86Exe, pe(0x14c));
    assert.throws(() => assertPackNativeAddons({ desktopDir }), /non-Windows-x64 native binaries remain/);
    rmSync(nativeX86Exe);
    const nativeX86Node = path.join(binDir, 'native-x86.node');
    writeFileSync(nativeX86Node, pe(0x14c));
    assert.throws(() => assertPackNativeAddons({ desktopDir }), /non-Windows-x64 native binaries remain/, 'native x86 .node is still rejected');
    rmSync(nativeX86Node);
    assert.doesNotThrow(() => assertPackNativeAddons({ desktopDir }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
