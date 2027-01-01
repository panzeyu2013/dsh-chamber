import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import afterPack, {
  ELECTRON_PAYLOAD_REQUIRED,
  PACKAGED_CLIENT_CLOSURE_SAMPLE,
  PACKAGED_PNPM_VERSION,
  PACKAGED_RUNTIME_MODULES,
  electronPayloadEntries,
  verifyPackagedDshRuntime,
  verifyPackagedElectronPayload,
  verifyPackagedOfficeSkills,
  verifyPackagedRuntimeSupport,
} from './after-pack-adhoc-sign.mjs';
// Cross-module pin lockstep: the Swift sidecar assembly reads the same
// desktop manifest field, so a drift between the two builds fails HERE.
import { PNPM_PINNED_VERSION } from './build-sidecar.mjs';
// 安装期抽样与本文件的打包期抽样必须一一对应：两个模块不能各写一份
// 名单后各自漂移（.mjs import .ts 运行时由 node 类型擦除支持；typecheck 面
// 不含 scripts/，故这里不会给 tsc 引入 .mjs 声明问题）。
import { RUNTIME_CLIENT_CLOSURE_SAMPLE } from '../runtime-tree-check.ts';

const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve('electron-builder'));

function fixture(platform = 'win32-x64', version = '0.1.1-rc.2') {
  const resourcesDir = mkdtempSync(path.join(tmpdir(), 'dsh-chamber-packaged-runtime-'));
  const runtimeDir = path.join(resourcesDir, 'vendor', 'dsh');
  const dshDir = path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(dshDir, { recursive: true });
  writeFileSync(path.join(runtimeDir, 'package.json'), JSON.stringify({
    dependencies: { '@deepseek-ai/dsh': version },
    dsh: { platform },
  }));
  writeFileSync(path.join(dshDir, 'package.json'), JSON.stringify({ version }));
  // 上游 client-plugin 闭包抽样：真实封装里这些包由 pnpm 安装进
  // node_modules/@deepseek-ai/，fixture 必须造出同一形态，否则"完整运行时"
  // 用例本身就缺件。
  for (const name of PACKAGED_CLIENT_CLOSURE_SAMPLE) {
    const pluginDir = path.join(runtimeDir, 'node_modules', ...name.split('/'));
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ name, version: '0.1.5-rc.2' }));
  }
  return resourcesDir;
}

function supportFixture() {
  const resourcesDir = mkdtempSync(path.join(tmpdir(), 'dsh-chamber-packaged-support-'));
  const pnpmDir = path.join(resourcesDir, 'pnpm');
  mkdirSync(path.join(pnpmDir, 'bin'), { recursive: true });
  mkdirSync(path.join(pnpmDir, 'dist'), { recursive: true });
  writeFileSync(path.join(pnpmDir, 'package.json'), JSON.stringify({ name: 'pnpm', version: PACKAGED_PNPM_VERSION }));
  writeFileSync(path.join(pnpmDir, 'bin', 'pnpm.cjs'), 'import("./pnpm.mjs")');
  writeFileSync(path.join(pnpmDir, 'bin', 'pnpm.mjs'), 'await import("../dist/pnpm.mjs")');
  writeFileSync(path.join(pnpmDir, 'dist', 'pnpm.mjs'), '');
  const unpacked = path.join(resourcesDir, 'app.asar.unpacked');
  mkdirSync(unpacked, { recursive: true });
  for (const name of PACKAGED_RUNTIME_MODULES) writeFileSync(path.join(unpacked, name), '');
  return resourcesDir;
}

/** Build a real app.asar containing the complete Electron payload, or
 * omit the named asar-relative entries to prove the assertion fails closed. */
async function withPayloadAsar(resourcesDir, omit = []) {
  const asar = require('@electron/asar');
  const srcDir = mkdtempSync(path.join(tmpdir(), 'dsh-chamber-payload-asar-'));
  for (const relative of electronPayloadEntries()) {
    if (omit.includes(relative)) continue;
    const target = path.join(srcDir, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, relative.endsWith('.html') ? '<!doctype html><title>dsh-chamber</title>' : 'export {};');
  }
  await asar.createPackage(srcDir, path.join(resourcesDir, 'app.asar'));
  rmSync(srcDir, { recursive: true, force: true });
}

/** Build a real app.asar (like electron-builder does) containing the shared
 * runtime core's dist — or a dist-less one when `includeDist` is false. */
async function withRuntimeCoreAsar(resourcesDir, includeDist = true) {
  const asar = require('@electron/asar');
  const srcDir = mkdtempSync(path.join(tmpdir(), 'dsh-chamber-asar-src-'));
  const distDir = path.join(srcDir, 'node_modules', '@dsh-chamber', 'dsh-runtime', 'dist');
  mkdirSync(distDir, { recursive: true });
  if (includeDist) writeFileSync(path.join(distDir, 'index.js'), 'export const marker = 1;');
  await asar.createPackage(srcDir, path.join(resourcesDir, 'app.asar'));
  rmSync(srcDir, { recursive: true, force: true });
}

test('packaged runtime verification accepts a complete matching runtime', () => {
  const resourcesDir = fixture();
  try {
    assert.doesNotThrow(() => verifyPackagedDshRuntime(resourcesDir, 'win32'));
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('afterPack and verifyPackagedDshRuntime reject non-Windows Electron platforms', async () => {
  for (const platform of ['linux', 'darwin']) {
    await assert.rejects(
      () => afterPack({ electronPlatformName: platform, appOutDir: '/nonexistent' }),
      /supports Windows \(win32\) only/,
    );
    assert.throws(
      () => verifyPackagedDshRuntime('/nonexistent', platform),
      /supports Windows \(win32\) only/,
    );
  }
});

test('packaged runtime verification rejects a missing node_modules payload', () => {
  const resourcesDir = fixture();
  try {
    rmSync(path.join(resourcesDir, 'vendor', 'dsh', 'node_modules'), { recursive: true, force: true });
    assert.throws(
      () => verifyPackagedDshRuntime(resourcesDir, 'win32'),
      /incomplete packaged dsh runtime/,
    );
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('packaged runtime verification rejects version or platform drift', () => {
  const resourcesDir = fixture('win32-x64', '0.1.1-rc.2');
  try {
    const dshManifest = path.join(resourcesDir, 'vendor', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
    writeFileSync(dshManifest, JSON.stringify({ version: '0.1.0-rc.7' }));
    assert.throws(() => verifyPackagedDshRuntime(resourcesDir, 'win32'), /version mismatch/);
    writeFileSync(dshManifest, JSON.stringify({ version: '0.1.1-rc.2' }));
    const wrongRuntime = fixture('darwin-x64');
    try {
      assert.throws(() => verifyPackagedDshRuntime(wrongRuntime, 'win32'), /wrong packaged dsh platform/);
    } finally {
      rmSync(wrongRuntime, { recursive: true, force: true });
    }
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('startup and packaging closure samples stay in lockstep (S4)', () => {
  assert.deepEqual(
    RUNTIME_CLIENT_CLOSURE_SAMPLE.map((entry) => entry.split('/').slice(0, 3).join('/')),
    PACKAGED_CLIENT_CLOSURE_SAMPLE.map((name) => `node_modules/${name}`),
    'runtime-tree-check.ts 的安装期抽样与 after-pack-adhoc-sign.mjs 的打包期抽样必须一一对应',
  );
});

test('packaged runtime verification rejects a missing upstream client-plugin closure entry (S4)', () => {
  const resourcesDir = fixture();
  try {
    rmSync(path.join(resourcesDir, 'vendor', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-client-ui-sidebar-right'),
      { recursive: true, force: true });
    assert.throws(
      () => verifyPackagedDshRuntime(resourcesDir, 'win32'),
      /missing upstream client plugins @deepseek-ai\/dsh-client-ui-sidebar-right/,
      '缺 sidebarRight 唯一 provider 的封装不得通过 afterPack',
    );
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('packaged runtime support verification accepts pinned pnpm and every runtime module', async () => {
  const resourcesDir = supportFixture();
  try {
    await withRuntimeCoreAsar(resourcesDir);
    assert.doesNotThrow(() => verifyPackagedRuntimeSupport(resourcesDir));
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('packaged runtime support verification rejects a missing shared-core dist inside app.asar', async () => {
  const resourcesDir = supportFixture();
  try {
    await withRuntimeCoreAsar(resourcesDir, false);
    assert.throws(
      () => verifyPackagedRuntimeSupport(resourcesDir),
      /app\.asar is missing node_modules\/@dsh-chamber\/dsh-runtime\/dist\/index\.js/,
    );
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('packaged office skills verification requires office/SKILL.md', () => {
  const resourcesDir = supportFixture();
  try {
    assert.throws(() => verifyPackagedOfficeSkills(resourcesDir), /incomplete packaged office skills/);
    mkdirSync(path.join(resourcesDir, 'office-skills', 'office'), { recursive: true });
    writeFileSync(path.join(resourcesDir, 'office-skills', 'office', 'SKILL.md'), '# office\n');
    assert.doesNotThrow(() => verifyPackagedOfficeSkills(resourcesDir));
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('packaged runtime support verification rejects missing pnpm or runtime modules', () => {
  const resourcesDir = supportFixture();
  try {
    rmSync(path.join(resourcesDir, 'pnpm', 'dist', 'pnpm.mjs'));
    assert.throws(() => verifyPackagedRuntimeSupport(resourcesDir), /incomplete packaged pnpm/);
    writeFileSync(path.join(resourcesDir, 'pnpm', 'dist', 'pnpm.mjs'), '');
    rmSync(path.join(resourcesDir, 'app.asar.unpacked', 'dsh-runtime-controller.ts'));
    assert.throws(() => verifyPackagedRuntimeSupport(resourcesDir), /dsh-runtime-controller\.ts/);
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('packaged runtime support verification rejects a pnpm version drift against the manifest pin (G18)', () => {
  const resourcesDir = supportFixture();
  try {
    writeFileSync(path.join(resourcesDir, 'pnpm', 'package.json'), JSON.stringify({ name: 'pnpm', version: '0.0.0-drift' }));
    assert.throws(
      () => verifyPackagedRuntimeSupport(resourcesDir),
      /wrong packaged pnpm: "pnpm"@"0\.0\.0-drift" \(expected pnpm@/,
    );
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

/** Escape one literal path for use inside a RegExp. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('electronPayloadEntries covers web dist, preload, control-plane and every host package (G27)', () => {
  const entries = electronPayloadEntries();
  for (const fixed of ELECTRON_PAYLOAD_REQUIRED) {
    assert.ok(entries.includes(fixed), `${fixed} must be a required payload entry`);
  }
  // Three host package rows × (package.json + dist/index.js).
  assert.equal(entries.length, ELECTRON_PAYLOAD_REQUIRED.length + 6);
  assert.deepEqual([...new Set(entries)], entries, 'required entries must be unique');
  assert.ok(entries.includes('dist/host-graph-package/dist/index.js'));
  assert.ok(entries.includes('dist/host-open-in-package/package.json'));
});

test('packaged Electron payload verification accepts a complete asar and fails closed per missing entry (G27)', async () => {
  // Every critical artifact is load-bearing: web dist → shell, preload → the
  // fail-closed window path, control-plane → the packaged plane import, host
  // package dist → the local seed. Each omission must name the missing entry.
  for (const omit of [
    [],
    ['dist/web/index.html'],
    ['dist/preload.cjs'],
    ['dist/control-plane/index.js'],
    ['dist/host-graph-package/dist/index.js'],
  ]) {
    const resourcesDir = mkdtempSync(path.join(tmpdir(), 'dsh-chamber-payload-asar-'));
    try {
      await withPayloadAsar(resourcesDir, omit);
      if (omit.length === 0) {
        assert.doesNotThrow(() => verifyPackagedElectronPayload(resourcesDir));
      } else {
        assert.throws(
          () => verifyPackagedElectronPayload(resourcesDir),
          new RegExp('incomplete packaged Electron payload: missing ' + escapeRegExp(omit[0])),
          `a build missing ${omit[0]} must fail closed`,
        );
      }
    } finally {
      rmSync(resourcesDir, { recursive: true, force: true });
    }
  }
});

test('packaged Electron payload verification accepts the unpacked staged app dir, rejects an empty resources dir (G27)', () => {
  const resourcesDir = mkdtempSync(path.join(tmpdir(), 'dsh-chamber-payload-staged-'));
  try {
    assert.throws(
      () => verifyPackagedElectronPayload(resourcesDir),
      /no Electron payload to verify/,
      'neither app.asar nor app/ must be loud, never a pass',
    );
    const appDir = path.join(resourcesDir, 'app');
    for (const relative of electronPayloadEntries()) {
      const target = path.join(appDir, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, relative.endsWith('.html') ? '<!doctype html>' : 'export {};');
    }
    assert.doesNotThrow(() => verifyPackagedElectronPayload(resourcesDir));
    rmSync(path.join(appDir, 'dist', 'preload.cjs'));
    assert.throws(
      () => verifyPackagedElectronPayload(resourcesDir),
      /dist\/preload\.cjs/,
      'the staged-dir arm must apply the same required set',
    );
  } finally {
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});

test('a real staged release app, when present, satisfies the payload assertion (loud skip otherwise) (G27)', () => {
  // The fixture tests above pin the assertion; this leg proves the assertion
  // against the REAL electron-builder output when a pack has run. Absence is a
  // loud SKIP, never a silent green: in CI the windows packaging rehearsal and
  // the release legs run afterPack, which calls the same function fail-closed.
  const releaseDir = fileURLToPath(new URL('../release', import.meta.url));
  const candidates = []
  if (existsSync(releaseDir)) {
    for (const entry of readdirSync(releaseDir)) {
      for (const relative of [
        path.join(entry, 'dsh-chamber.app', 'Contents', 'Resources', 'app.asar'),
        path.join(entry, 'resources', 'app.asar'),
        path.join(entry, 'dsh-chamber.app', 'Contents', 'Resources', 'app'),
        path.join(entry, 'resources', 'app'),
      ]) {
        const candidate = path.join(releaseDir, relative)
        if (existsSync(candidate)) candidates.push(candidate)
      }
    }
  }
  if (candidates.length === 0) {
    console.log(`SKIP: no staged Electron release app under ${releaseDir} — the payload assertion ran against fixtures here and runs fail-closed inside afterPack on a real pack`)
    return
  }
  for (const candidate of candidates) {
    if (candidate.endsWith('app.asar')) {
      verifyPackagedElectronPayload(path.dirname(candidate), { asarPath: candidate });
    } else {
      verifyPackagedElectronPayload(path.dirname(candidate), { stagedAppDir: candidate });
    }
  }
});

test('desktop packaging config keeps pnpm and asserted runtime modules in lockstep', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  // No second hardcoded literal — the packaged assertion, the Swift sidecar
  // assembly and the manifest all read/compare the same dependencies.pnpm.
  assert.equal(PACKAGED_PNPM_VERSION, manifest.dependencies.pnpm);
  assert.equal(PNPM_PINNED_VERSION, manifest.dependencies.pnpm, 'the Swift sidecar build must read the same pin');
  // The asar verification needs @electron/asar at packaging time.
  assert.ok(manifest.devDependencies['@electron/asar'], '@electron/asar must stay a desktop devDependency');
  for (const name of PACKAGED_RUNTIME_MODULES) {
    const sourceGlob = name.endsWith('.mjs') ? '*.mjs' : name.endsWith('.cts') ? '*.cts' : '*.ts';
    assert.ok(manifest.build.files.includes(name) || manifest.build.files.includes(sourceGlob), `${name} must be packaged`);
    assert.ok(manifest.build.asarUnpack.includes(name), `${name} must be physically assertable afterPack`);
  }
  const pnpm = manifest.build.extraResources.find((entry) => entry.to === 'pnpm');
  assert.equal(pnpm?.from, 'node_modules/pnpm');
  assert.ok(pnpm?.filter.includes('package.json'));
  assert.ok(pnpm?.filter.includes('bin/pnpm.cjs'));
  assert.ok(pnpm?.filter.includes('bin/pnpm.mjs'));
  assert.ok(pnpm?.filter.includes('dist/**/*'));
  assert.ok(manifest.build.files.includes('!**/node_modules/pnpm/**'),
    'pnpm ships only as extraResources; excluding it from app.asar prevents smartUnpack from unpacking foreign @reflink .node prebuilds');
});

test('beta builder config inherits the complete stable package config and changes only the publish channel', async () => {
  const projectDir = fileURLToPath(new URL('..', import.meta.url));
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const { getConfig } = builderRequire('app-builder-lib/out/util/config/config.js');
  const resolved = await getConfig(projectDir, 'electron-builder.beta.yml', null);

  // The desktop manifest version is the released chamber version; asserting the
  // LITERAL would break on every bump. The release
  // preflight pins every chamber package to the root version, so compare
  // against that single source instead.
  const rootVersion = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
  assert.equal(manifest.version, rootVersion);
  assert.equal(resolved.appId, manifest.build.appId);
  assert.equal(resolved.productName, manifest.build.productName);
  assert.equal(resolved.afterPack, manifest.build.afterPack);
  assert.deepEqual(resolved.asarUnpack, manifest.build.asarUnpack);
  assert.deepEqual(resolved.extraResources, manifest.build.extraResources);
  assert.deepEqual(resolved.files, [{ filter: manifest.build.files }]);
  assert.deepEqual(resolved.publish, [{
    provider: 'github',
    owner: 'panzeyu2013',
    repo: 'dsh-chamber',
    channel: 'beta',
  }]);
});
