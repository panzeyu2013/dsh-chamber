/**
 * prune-runtime.mjs 规则测试（design 18 §3.7 / §4.1）——`docs/` 下的 Markdown 是
 * 插件管理器 bundle 详情页的运行时内容（locale `meta.detail` 指名），任意深度保留；
 * `PRUNE_DIR_NAMES` 的附属物目录即使位于 `docs/` 内也整目录删除（已知例外）；
 * `skills/` 与 `references/` 下的 Markdown 是技能正文/参考文档（provider 以包内相对
 * 路径读取、`import.meta.resolve` 的路径被写进 prompt），同样任意深度保留；`collectDeclaredDetailFiles` 只认上游 `dsh-plugin-detail` 接受的
 * 声明、`collectRuntimeSkillFiles` 收集技能保留面，供 bundle-dsh 在 prune 前后核对。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  PRUNE_RULES_REVISION,
  collectDeclaredDetailFiles,
  collectRuntimeSkillFiles,
  judgeRuntimeMarkdownRetention,
  pruneRuntimeArtifacts,
} from '../../src/prune-runtime.mjs';

/** A throwaway install tree whose paths are written as posix-relative strings. */
function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-prune-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = (rel: string) => join(root, ...rel.split('/'));
  return {
    root,
    put(rel: string, content: string | Buffer = 'x'): string {
      mkdirSync(dirname(at(rel)), { recursive: true });
      writeFileSync(at(rel), content);
      return at(rel);
    },
    has: (rel: string) => existsSync(at(rel)),
  };
}

/** Minimal PE image with the requested COFF machine type. */
function peBytes(machine = 0x8664): Buffer {
  const pe32Plus = machine === 0x8664 || machine === 0xaa64;
  const optionalSize = pe32Plus ? 240 : 224;
  const bytes = Buffer.alloc(0x40 + 24 + optionalSize + 40);
  bytes.write('MZ', 0, 'ascii');
  bytes.writeUInt32LE(0x40, 0x3c);
  bytes[0x40] = 0x50; bytes[0x41] = 0x45;
  bytes.writeUInt16LE(machine, 0x44);
  bytes.writeUInt16LE(1, 0x46);
  bytes.writeUInt16LE(optionalSize, 0x54);
  bytes.writeUInt16LE(pe32Plus ? 0x20b : 0x10b, 0x58);
  bytes.writeUInt32LE(16, 0x58 + (pe32Plus ? 108 : 92));
  return bytes;
}
const machoBytes = (): Buffer => Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
const elfBytes = (): Buffer => Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]);
const locale = (meta: unknown) => JSON.stringify({ meta });

test('pruneRuntimeArtifacts: docs/ 下的 Markdown 任意深度保留（design 18 §3.7）', (t) => {
  const tree = fixture(t);
  const kept = [
    'node_modules/@deepseek-ai/x/docs/DETAIL.md',
    'node_modules/@deepseek-ai/x/docs/DETAIL.zh.md',
    'node_modules/@deepseek-ai/x/docs/notes.markdown',
    'node_modules/@deepseek-ai/x/docs/docs/api/Fetch.md',
    'node_modules/@deepseek-ai/x/Docs/UP.md',
  ];
  const pruned = [
    'node_modules/@deepseek-ai/x/docs/type.d.ts',
    'node_modules/@deepseek-ai/x/docs/x.map',
    'node_modules/@deepseek-ai/x/README.md',
    'node_modules/@deepseek-ai/x/CHANGELOG.md',
  ];
  for (const rel of kept) tree.put(rel, '# doc');
  for (const rel of pruned) tree.put(rel);
  tree.put('node_modules/@deepseek-ai/x/lib/index.js');

  const result = pruneRuntimeArtifacts(tree.root);

  for (const rel of kept) assert.ok(tree.has(rel), `${rel} must survive the prune`);
  for (const rel of pruned) assert.ok(!tree.has(rel), `${rel} must be pruned`);
  assert.ok(tree.has('node_modules/@deepseek-ai/x/lib/index.js'));
  assert.deepEqual(result, { removedFiles: 4, removedDirs: 0 });
});

test('pruneRuntimeArtifacts: 附属物目录在 docs/ 内仍整目录删除（已知例外）', (t) => {
  const tree = fixture(t);
  tree.put('node_modules/@deepseek-ai/x/docs/DETAIL.md');
  tree.put('node_modules/@deepseek-ai/x/docs/test/fixture.md');
  tree.put('node_modules/@deepseek-ai/x/docs/examples/demo.js');

  const result = pruneRuntimeArtifacts(tree.root);

  assert.ok(tree.has('node_modules/@deepseek-ai/x/docs/DETAIL.md'));
  assert.equal(tree.has('node_modules/@deepseek-ai/x/docs/test'), false);
  assert.equal(tree.has('node_modules/@deepseek-ai/x/docs/examples'), false);
  assert.deepEqual(result, { removedFiles: 2, removedDirs: 2 });
});

test('pruneRuntimeArtifacts: skills/ 与 references/ 下的 Markdown 任意深度保留（技能正文与参考文档，design 18 §3.7）', (t) => {
  const tree = fixture(t);
  const kept = [
    'node_modules/@deepseek-ai/dsh-plugin-recommendations/skills/official-plugins.md',
    'node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/SKILL.md',
    'node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/mcp-bundle.md',
    'node_modules/@deepseek-ai/x/dist/skills/nested/notes.md',
    'node_modules/@deepseek-ai/x/Skills/UP.md',
    'node_modules/@deepseek-ai/dsh-creation-recommendations/references/sidebar-right.md',
    'node_modules/@deepseek-ai/x/References/UP.md',
    'node_modules/@deepseek-ai/x/dist/references/nested/notes.md',
  ];
  const pruned = [
    'node_modules/@deepseek-ai/x/README.md',
    'node_modules/@deepseek-ai/x/CHANGELOG.md',
    'node_modules/@deepseek-ai/x/skills/types.d.ts',
    'node_modules/@deepseek-ai/x/skills/index.js.map',
    'node_modules/@deepseek-ai/x/references/types.d.ts',
    'node_modules/@deepseek-ai/x/references/index.js.map',
  ];
  for (const rel of kept) tree.put(rel, '# skill');
  for (const rel of pruned) tree.put(rel);

  const result = pruneRuntimeArtifacts(tree.root);

  for (const rel of kept) assert.ok(tree.has(rel), `${rel} must survive the prune`);
  for (const rel of pruned) assert.ok(!tree.has(rel), `${rel} must be pruned`);
  assert.deepEqual(result, { removedFiles: 6, removedDirs: 0 });
});

test('pruneRuntimeArtifacts: 附属物目录在 skills/ 内仍整目录删除（同 docs/ 的已知例外）', (t) => {
  const tree = fixture(t);
  tree.put('node_modules/@deepseek-ai/x/skills/official-plugins.md');
  tree.put('node_modules/@deepseek-ai/x/skills/fixtures/demo.md');
  tree.put('node_modules/@deepseek-ai/x/skills/templates/run.js');

  const result = pruneRuntimeArtifacts(tree.root);

  assert.ok(tree.has('node_modules/@deepseek-ai/x/skills/official-plugins.md'));
  assert.equal(tree.has('node_modules/@deepseek-ai/x/skills/fixtures'), false);
  assert.ok(tree.has('node_modules/@deepseek-ai/x/skills/templates/run.js'));
  assert.deepEqual(result, { removedFiles: 1, removedDirs: 1 });
});

test('collectDeclaredDetailFiles: 收集存在的合法声明（去重、排序、相对包含 locale 的目录解析）', (t) => {
  const tree = fixture(t);
  const first = tree.put('node_modules/@deepseek-ai/a/docs/DETAIL.md');
  tree.put('node_modules/@deepseek-ai/a/locale/en.json', locale({ detail: 'docs/DETAIL.md' }));
  tree.put('node_modules/@deepseek-ai/a/locale/zh.json', locale({ detail: 'docs/DETAIL.md' }));
  const second = tree.put('node_modules/@deepseek-ai/b/dist/docs/N.md');
  tree.put('node_modules/@deepseek-ai/b/dist/locale/en.json', locale({ detail: 'docs/N.md' }));

  assert.deepEqual(collectDeclaredDetailFiles(tree.root), [first, second].sort());
});

test('collectDeclaredDetailFiles: 畸形声明、不存在的目标与非 JSON locale 文件都跳过', (t) => {
  const tree = fixture(t);
  const only = tree.put('node_modules/@deepseek-ai/a/docs/OK.md');
  const dir = 'node_modules/@deepseek-ai/a/locale';
  tree.put(`${dir}/en.json`, locale({ detail: 'docs/OK.md' }));
  tree.put(`${dir}/scheme.json`, locale({ detail: 'https://example.com/x.md' }));
  tree.put(`${dir}/traversal.json`, locale({ detail: '../escape.md' }));
  tree.put(`${dir}/empty-segment.json`, locale({ detail: 'docs//x.md' }));
  tree.put(`${dir}/extension.json`, locale({ detail: 'docs/x.txt' }));
  tree.put(`${dir}/blank.json`, locale({ detail: '   ' }));
  tree.put(`${dir}/missing.json`, locale({ detail: 'docs/MISSING.md' }));
  tree.put(`${dir}/broken.json`, '{not json');
  tree.put(`${dir}/notes.txt`, locale({ detail: 'docs/OK.md' }));

  assert.deepEqual(collectDeclaredDetailFiles(tree.root), [only]);
});

test('collectDeclaredDetailFiles + prune: docs 内的声明目标存活，docs 外的被裁掉（bundle-dsh 因此失败）', (t) => {
  const tree = fixture(t);
  tree.put('node_modules/@deepseek-ai/a/docs/DETAIL.md');
  tree.put('node_modules/@deepseek-ai/a/locale/en.json', locale({ detail: 'docs/DETAIL.md' }));
  const outside = tree.put('node_modules/@deepseek-ai/b/DETAIL.md');
  tree.put('node_modules/@deepseek-ai/b/locale/en.json', locale({ detail: 'DETAIL.md' }));

  // bundle-dsh 的顺序：先记录声明目标，再裁剪，最后核对删掉了谁。
  const declared = collectDeclaredDetailFiles(tree.root);
  pruneRuntimeArtifacts(tree.root);

  assert.deepEqual(declared.filter((file) => !existsSync(file)), [outside]);
  assert.equal(declared.length, 2);
});

test('collectRuntimeSkillFiles: 只收 skills/ 与 references/ 下的 Markdown（跳过 docs、assets、其他位置与附属物目录），prune 后不变', (t) => {
  const tree = fixture(t);
  const body = tree.put('node_modules/@deepseek-ai/a/skills/official-plugins.md');
  const skill = tree.put('node_modules/@deepseek-ai/a/skills/dsh-doc/SKILL.md');
  const ref = tree.put('node_modules/@deepseek-ai/a/skills/dsh-doc/references/x.md');
  const nested = tree.put('node_modules/@deepseek-ai/b/dist/skills/n.md');
  const refsFile = tree.put('node_modules/@deepseek-ai/a/references/sidebar-right.md');
  const refsUpper = tree.put('node_modules/@deepseek-ai/c/References/UP.md');
  tree.put('node_modules/@deepseek-ai/a/skills/types.d.ts');
  tree.put('node_modules/@deepseek-ai/a/docs/DETAIL.md');
  tree.put('node_modules/@deepseek-ai/a/README.md');
  tree.put('node_modules/@deepseek-ai/a/assets/dsh-badge.md');
  tree.put('node_modules/@deepseek-ai/a/skills/fixtures/f.md');

  // bundle-dsh 的顺序：先记录保留面，再裁剪，最后核对删掉了谁。
  const collected = collectRuntimeSkillFiles(tree.root);
  pruneRuntimeArtifacts(tree.root);

  assert.deepEqual(collected, [body, skill, ref, nested, refsFile, refsUpper].sort());
  assert.deepEqual(collected.filter((file) => !existsSync(file)), []);
});

test('prune + collector: .pnpm 隔离布局下的技能面同样保留并被收集（两种布局同一规则）', (t) => {
  const tree = fixture(t);
  const skill = tree.put('node_modules/.pnpm/@deepseek-ai+dsh-agent-preset@1.2.3/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/SKILL.md');
  const reference = tree.put('node_modules/.pnpm/@deepseek-ai+dsh-creation-recommendations@1.2.3/node_modules/@deepseek-ai/dsh-creation-recommendations/references/sidebar-right.md');

  const collected = collectRuntimeSkillFiles(tree.root);
  pruneRuntimeArtifacts(tree.root);

  assert.deepEqual(collected, [skill, reference].sort());
  assert.deepEqual(collected.filter((file) => !existsSync(file)), []);
});

test('judgeRuntimeMarkdownRetention: kept / empty / dropped 三分支（bundle-dsh 的失败策略）', () => {
  const declared = ['/x/skills/a.md', '/x/references/b.md'];
  assert.deepEqual(judgeRuntimeMarkdownRetention(declared, { exists: () => true }), { ok: true, kind: 'kept', missing: [] });
  assert.deepEqual(judgeRuntimeMarkdownRetention([], { exists: () => true }), { ok: false, kind: 'empty', missing: [] });
  assert.deepEqual(
    judgeRuntimeMarkdownRetention(declared, { exists: (file) => file !== '/x/references/b.md' }),
    { ok: false, kind: 'dropped', missing: ['/x/references/b.md'] },
  );
});

test('Office assets survive both runtime layouts while unrelated assets are still pruned', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-prune-office-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const layout of ['node_modules', 'node_modules/.pnpm/office@1/node_modules']) {
    const keep = join(root, layout, '@deepseek-ai/dsh-skill-office/assets/office/SKILL.md')
    const remove = join(root, layout, '@deepseek-ai/other/assets/office/SKILL.md')
    for (const file of [keep, remove]) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, '# asset')
    }
    assert.ok(collectRuntimeSkillFiles(root).includes(keep))
    pruneRuntimeArtifacts(root)
    assert.ok(existsSync(keep))
    assert.equal(existsSync(remove), false)
  }
})

test('pruneRuntimeArtifacts: node-pty keeps only the target-platform prebuild (win32-x64 simulated on POSIX)', (t) => {
  const tree = fixture(t);
  for (const platform of ['darwin-arm64', 'linux-x64', 'win32-x64', 'win32-arm64']) {
    tree.put('node_modules/node-pty/prebuilds/' + platform + '/pty.node', platform === 'win32-x64' ? peBytes() : machoBytes());
  }
  tree.put('node_modules/node-pty/deps/third_party/src/winpty.cc');
  tree.put('node_modules/node-pty/lib/index.js');
  pruneRuntimeArtifacts(tree.root, { platform: 'win32', arch: 'x64' });
  assert.ok(tree.has('node_modules/node-pty/prebuilds/win32-x64/pty.node'), 'the target win32-x64 prebuild survives');
  for (const platform of ['darwin-arm64', 'linux-x64', 'win32-arm64']) {
    assert.equal(tree.has('node_modules/node-pty/prebuilds/' + platform), false, platform + ' prebuild must be pruned');
  }
  assert.equal(tree.has('node_modules/node-pty/deps'), false, 'node-pty build sources are pruned');
  assert.ok(tree.has('node_modules/node-pty/lib/index.js'), 'runtime loader stays');
})

test('pruneRuntimeArtifacts: libreoffice-kit keeps only the target prebuild and is idempotent', (t) => {
  const tree = fixture(t);
  for (const layout of ['node_modules/@deepseek-ai/libreoffice-kit', 'node_modules/.pnpm/@deepseek-ai+libreoffice-kit@0.2.5/node_modules/@deepseek-ai/libreoffice-kit']) {
    for (const platform of ['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64']) {
      tree.put(layout + '/frame-forwarding/prebuilds/' + platform + '/frame-forwarding.node', platform === 'win32-x64' ? peBytes() : machoBytes());
    }
    tree.put(layout + '/lib/index.js');
  }
  const first = pruneRuntimeArtifacts(tree.root, { platform: 'win32', arch: 'x64' });
  for (const layout of ['node_modules/@deepseek-ai/libreoffice-kit', 'node_modules/.pnpm/@deepseek-ai+libreoffice-kit@0.2.5/node_modules/@deepseek-ai/libreoffice-kit']) {
    assert.ok(tree.has(layout + '/frame-forwarding/prebuilds/win32-x64/frame-forwarding.node'), 'win32-x64 prebuild must survive');
    for (const platform of ['darwin-arm64', 'darwin-x64', 'win32-arm64']) {
      assert.equal(tree.has(layout + '/frame-forwarding/prebuilds/' + platform), false, platform + ' prebuild must be pruned');
    }
    assert.ok(tree.has(layout + '/lib/index.js'), 'runtime loader stays');
  }
  assert.deepEqual(first, { removedFiles: 6, removedDirs: 6 });
  assert.deepEqual(pruneRuntimeArtifacts(tree.root, { platform: 'win32', arch: 'x64' }), { removedFiles: 0, removedDirs: 0 });
});

test('pruneRuntimeArtifacts: Windows scan removes non-x64 .node by PE/Mach-O/ELF magic and keeps x64 PE', (t) => {
  const tree = fixture(t);
  const root = 'node_modules/@example/cross/prebuilds';
  tree.put(root + '/darwin-x64/a.node', machoBytes());
  tree.put(root + '/linux-x64/a.node', elfBytes());
  tree.put(root + '/win32-arm64/a.node', peBytes(0xaa64));
  tree.put(root + '/win32-x64/a.node', peBytes(0x8664));
  tree.put(root + '/random.node', Buffer.from('not a native binary'));
  const truncated = peBytes(0x8664).subarray(0, 0x58);
  const zeroOptional = Buffer.from(peBytes(0x8664)); zeroOptional.writeUInt16LE(0, 0x54);
  tree.put(root + '/truncated-optional.node', truncated);
  tree.put(root + '/zero-optional.node', zeroOptional);
  const first = pruneRuntimeArtifacts(tree.root, { platform: 'win32', arch: 'x64' });
  assert.ok(tree.has(root + '/win32-x64/a.node'), 'only the target x64 PE addon survives');
  for (const file of ['darwin-x64/a.node', 'linux-x64/a.node', 'win32-arm64/a.node', 'random.node', 'truncated-optional.node', 'zero-optional.node']) {
    assert.equal(tree.has(root + '/' + file), false, file + ' must be pruned');
  }
  assert.deepEqual(first, { removedFiles: 6, removedDirs: 0 });
  assert.deepEqual(pruneRuntimeArtifacts(tree.root, { platform: 'win32', arch: 'x64' }), { removedFiles: 0, removedDirs: 0 });
  // The magic scan is Windows-only; a macOS target does not remove unrelated .node files.
  const mac = fixture(t);
  mac.put(root + '/darwin-arm64/a.node', machoBytes());
  mac.put(root + '/linux-x64/a.node', elfBytes());
  pruneRuntimeArtifacts(mac.root, { platform: 'darwin', arch: 'arm64' });
  assert.ok(mac.has(root + '/darwin-arm64/a.node'));
  assert.ok(mac.has(root + '/linux-x64/a.node'));
});

test('PRUNE_RULES_REVISION: 规则集版本显式登记（改规则即改版本与封装跳过语义）', () => {
  assert.equal(PRUNE_RULES_REVISION, 4);
});
