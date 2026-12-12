#!/usr/bin/env node
/**
 * 合成 .pnpm-store 目录树，测量当前 runtimeDiskSummaryAsync 的五次遍历。
 * node scripts/perf/disk-walk-baseline.mjs [--packages 2000,8000] [--out PATH]
 */
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import { runtimeDiskSummaryAsync } from '../../packages/dsh-runtime/src/dsh-runtime-store.ts'

const { values } = parseArgs({ options: {
  async: { type: 'boolean' }, // 兼容旧命令，现行实现统一异步遍历。
  out: { type: 'string', default: 'scripts/perf/data/disk-walk-baseline.json' },
  packages: { type: 'string', default: '2000,8000,32000,100000' },
} })
const outPath = values.out
const sizes = values.packages.split(',').map(Number)
if (sizes.some(n => !Number.isSafeInteger(n) || n <= 0)) throw new Error('--packages expects positive integer counts')

/** 每八个包复用一个硬链接到版本树，覆盖跨目录的设备号与 inode 去重。 */
function buildTree(root, storePkgs) {
  const runtime = join(root, 'dsh-runtime')
  const store = join(runtime, '.pnpm-store')
  const version = join(runtime, '0.2.0')
  mkdirSync(store, { recursive: true })
  mkdirSync(join(version, 'node_modules', '.pnpm'), { recursive: true })
  for (let i = 0; i < storePkgs; i++) {
    const pkg = join(store, `pkg-${i}@1.0.0`, 'node_modules', `pkg-${i}`)
    mkdirSync(pkg, { recursive: true })
    const js = join(pkg, 'index.js')
    writeFileSync(js, 'x'.repeat(1024))
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: `pkg-${i}` }))
    mkdirSync(join(store, `pkg-${i}@1.0.0`, 'node_modules', '.bin'), { recursive: true })
    symlinkSync(js, join(store, `pkg-${i}@1.0.0`, 'node_modules', '.bin', `pkg-${i}`))
    if (i % 8 === 0) {
      const vdir = join(version, 'node_modules', '.pnpm', `pkg-${i}@1.0.0`, 'node_modules', `pkg-${i}`)
      mkdirSync(vdir, { recursive: true })
      linkSync(js, join(vdir, 'index.js'))
      writeFileSync(join(vdir, 'index.mjs'), 'y'.repeat(512))
    }
  }
  mkdirSync(join(runtime, '.pnpm-cache'), { recursive: true })
  writeFileSync(join(runtime, '.pnpm-cache', 'metadata.json'), '{}')
  mkdirSync(join(runtime, 'snapshots'), { recursive: true })
  writeFileSync(join(runtime, 'snapshots', 'snap.json'), '{}')
  mkdirSync(join(root, 'state', 'dsh-home'), { recursive: true })
  writeFileSync(join(root, 'state', 'dsh-home', 'settings.yaml'), '{}')
}

const points = []
for (const n of sizes) {
  console.error('building point n=' + n)
  const root = mkdtempSync(join(tmpdir(), 'dsh-disk-walk-'))
  try {
    buildTree(root, n)
    const runs = []
    for (let i = 0; i < 5; i++) {
      const cpu = process.cpuUsage()
      const t0 = performance.now()
      const result = await runtimeDiskSummaryAsync(root)
      const elapsed = process.cpuUsage(cpu)
      runs.push({ ms: performance.now() - t0, cpuMs: (elapsed.user + elapsed.system) / 1000, totalBytes: result.totalBytes })
    }
    runs.sort((a, b) => a.ms - b.ms)
    if (runs.some(r => r.totalBytes !== runs[0].totalBytes)) throw new Error('disk accounting varied on a fixed tree')
    // 每包四目录、两文件、一条符号链接，每八包多三目录和两文件。另有八个固定节点。
    const entries = n * 7 + Math.ceil(n / 8) * 5 + 8
    points.push({ packages: n, approxEntries: entries, runsCpuMs: runs.map(r => +r.cpuMs.toFixed(1)),
      runsMs: runs.map(r => +r.ms.toFixed(1)), medianMs: +runs[2].ms.toFixed(1), maxMs: +runs[4].ms.toFixed(1), totalBytes: runs[0].totalBytes })
    console.log(`entries≈${entries.toLocaleString()}: median ${points.at(-1).medianMs}ms max ${points.at(-1).maxMs}ms bytes=${runs[0].totalBytes}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify({ impl: 'async', at: new Date().toISOString(), env: { node: process.version, platform: process.platform, arch: process.arch }, points }, null, 2))
console.log(`written: ${outPath}`)
