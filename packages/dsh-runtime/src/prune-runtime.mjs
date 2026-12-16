/**
 * 运行时附属物裁剪（bundle-dsh 与运行期安装器共用，抽为独立模块以便对任意目录直接验证）。
 *
 * 清理运行期不需要的内容（安装期/构建期产物）：
 * - node-pty 的构建源料（deps/third_party/src/scripts/typings/binding.gyp）
 *   与异平台预编译归档：node-pty@1.1 的运行时二进制**只随包自带**于
 *   prebuilds/<platform>/pty.node（无 build/Release），loader 按
 *   build/Release → build/Debug → prebuilds/<platform> 顺序加载——因此保留
 *   当前平台的 prebuilds 子目录，只删其余平台（darwin-x64/win32/linux…）
 * - libreoffice-kit frame-forwarding 的跨平台 prebuilds 同样只保留目标
 *   `<platform>-<arch>`；Windows 目标下再按 PE header magic 扫描整个
 *   node_modules，删除所有非目标 PE（Mach-O/ELF/PE arm64/MZ 损坏等）的
 *   `.node`，保证 electron-builder `win.signExts` 只对真实 x64 PE 调用 signtool
 * - mistralai / openai 的 TS 源码、示例、测试（运行时只用编译产物 esm|lib）
 * - 全树测试/示例/基准/CI 目录（test/tests/__tests__/fixtures/examples/
 *   benchmark/.github 等）与文档/许可/CI 配置文件（README/CHANGELOG/
 *   LICENSE、NOTICE、dotfiles、tsconfig*.json、*.test.* 与 *.spec.*）——
 *   运行期零使用。**例外：`docs/` 下的 Markdown 保留**——dsh 0.2.2-alpha.3
 *   起，插件管理器的 bundle 详情页在运行期读取 locale `meta.detail` 指名的
 *   文档，随安装分发的 bundle 都把它放在 `docs/DETAIL*.md`；删掉它会让详情页
 *   以 `invalid` 失败（「插件声明的详细介绍文件无效」，重试也无效）。保留整个
 *   `docs/` 的 Markdown 不依赖上游的文档命名习惯：新增一份 `docs/` 文档无需
 *   再加规则；其余位置的 Markdown 仍按原规则裁掉（`skills/`、`references/` 是另外两条保留面）。
 *   除缩减体积外，这直接关系 Windows 安装体验：NSIS 安装器要**逐文件**解压
 *   这些内容（Windows Defender 实时扫描每个新建文件会把安装拖到"看起来
 *   卡死"，且文件被锁时安装器会进入"重解压→再拷贝"的重试循环，进度条来回
 *   反复）——文件数越少，安装越快、被锁触发循环的概率越低。保留面本身：
 *   详情文档（`meta.detail` 指名）、`skills/` 与 `references/` 下的技能面 Markdown，
 *   以及第三方包自带的 `docs/` 文档（同钉版 `undici@8.11.2` 一家 46 个 / 约
 *   405 KiB）；相对 hoisted 树（约 3.3 万文件）是零头，数量以两个 collector 实测
 *   为准、不硬编码清单（设计口径见 design 18 §3.7）。**已知例外**：附属物目录名
 *   （{@link PRUNE_DIR_NAMES}）在 `docs/` 内仍整目录删除（`docs/test/**`
 *   等是测试素材而不是文档）——声明的详情文档若落在那里，`bundle-dsh` 的
 *   核对会让封装失败，不会静默发出去（design 18 §3.7）。
 * - **另外两条保留面：`skills/` 与 `references/` 下的 Markdown**——上游
 *   `dsh-plugin-recommendations` / `dsh-creation-recommendations` 的技能 provider 以
 *   `new URL('../skills/<name>.md', import.meta.url)` 读正文，`dsh-skill-filesystem`
 *   扫 `skills/` 下任意深度的 `SKILL.md`；`dsh-creation-recommendations` 还把
 *   `import.meta.resolve` 得到的 `references/` 下 Markdown 路径写进创建流程 prompt。
 *   这些文件只能从包内相对路径读到（没有外部 `assetRoot` 可替代，与 office skill
 *   不同）：裁掉即让技能装载以 ENOENT 失败、或让提示词指向不存在的文件——技能
 *   目录照常列出条目、点开才报错。规则 = 任意名为 `skills` 或 `references` 的
 *   目录下的 Markdown（任意深度、名字大小写不敏感，与 `docs/` 同规）；附属物目录
 *   在这三个面内仍整目录删除（同 `docs/` 的已知例外）。
 * - 全树 *.d.ts / *.d.cts / *.d.mts / *.map（类型声明与源码映射，运行期零使用）
 *
 * 版本无关：包级特化规则（node-pty/mistralai/openai）同时覆盖 hoisted
 * （顶层实体目录）与 isolated（.pnpm/<name>@<ver>[_peer]/node_modules/<name>）
 * 两种 pnpm 布局，找不到（版本重构）时静默跳过；通用规则全树生效。
 * 正确性由 bundle-dsh 安装后的冒烟检查与 `collectDeclaredDetailFiles` /
 * `collectRuntimeSkillFiles` 的 prune 前后核对兜底（design 18 §4.1）。
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Target PE machine types for Windows native addons. */
const PE_MACHINE_BY_ARCH = Object.freeze({ x64: 0x8664, arm64: 0xaa64, ia32: 0x14c })

const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
])

/**
 * Classify a native binary by header magic (MZ/PE machine, ELF, Mach-O) without
 * loading the whole file. Used to prune non-Windows `.node` prebuilds before the
 * Windows signer sees them; extension-only checks cannot distinguish a Mach-O
 * `.node` from a PE addon.
 * @param file - absolute path to a candidate binary.
 * @returns {{kind: 'pe', machine: number} | {kind: 'macho'|'elf'|'mz-invalid'|'other'|'unreadable'}}
 */
function inspectNativeBinary(file) {
  let fd
  try {
    fd = openSync(file, 'r')
    const header = Buffer.alloc(64)
    if (readSync(fd, header, 0, 64, 0) < 4) return { kind: 'other' }
    if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
      return { kind: 'elf' }
    }
    if (MACH_O_MAGICS.has(header.readUInt32BE(0)) || MACH_O_MAGICS.has(header.readUInt32LE(0))) {
      return { kind: 'macho' }
    }
    if (header[0] === 0x4d && header[1] === 0x5a) {
      const fileSize = statSync(file).size
      const peOffset = header.readUInt32LE(0x3c)
      if (peOffset < 64 || peOffset > 0x7fffffff || peOffset + 24 > fileSize) return { kind: 'mz-invalid' }
      const readAt = (length, position) => {
        const buffer = Buffer.alloc(length)
        return readSync(fd, buffer, 0, length, position) === length ? buffer : null
      }
      const coff = readAt(24, peOffset)
      if (coff === null || coff.readUInt32LE(0) !== 0x4550) return { kind: 'mz-invalid' }
      const machine = coff.readUInt16LE(4)
      const sections = coff.readUInt16LE(6)
      const optionalSize = coff.readUInt16LE(20)
      if (sections < 1 || sections > 96 || optionalSize < 2) return { kind: 'mz-invalid' }
      const optionalStart = peOffset + 24
      if (optionalStart + optionalSize > fileSize) return { kind: 'mz-invalid' }
      const magicBytes = readAt(2, optionalStart)
      if (magicBytes === null) return { kind: 'mz-invalid' }
      const magic = magicBytes.readUInt16LE(0)
      if (magic !== 0x10b && magic !== 0x20b) return { kind: 'mz-invalid' }
      const pe32Plus = magic === 0x20b
      if ((machine === 0x8664 || machine === 0xaa64) && !pe32Plus) return { kind: 'mz-invalid' }
      if ((machine === 0x14c || machine === 0x1c0 || machine === 0x1c4) && pe32Plus) return { kind: 'mz-invalid' }
      if (optionalSize < (pe32Plus ? 112 : 96)) return { kind: 'mz-invalid' }
      const sectionTable = optionalStart + optionalSize
      const sectionTableEnd = sectionTable + sections * 40
      if (sectionTableEnd > fileSize) return { kind: 'mz-invalid' }
      const sectionBytes = readAt(sections * 40, sectionTable)
      if (sectionBytes === null) return { kind: 'mz-invalid' }
      for (let index = 0; index < sections; index += 1) {
        const rawSize = sectionBytes.readUInt32LE(index * 40 + 16)
        const rawPointer = sectionBytes.readUInt32LE(index * 40 + 20)
        if (rawSize > 0 && (rawPointer > fileSize || rawSize > fileSize - rawPointer)) return { kind: 'mz-invalid' }
      }
      return { kind: 'pe', machine }
    }
    return { kind: 'other' }
  } catch {
    return { kind: 'unreadable' }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** 运行期零使用的目录名（测试/示例/基准/CI 附属物）——整目录删除。注意
 * 只收"语义明确为附属物"的名字：yaml 的 `dist/doc/` 是 Document 模型的
 * 运行时代码（目录名 doc 但实际是代码），因此 `doc`/`docs` 不进此表，文档
 * 文件由 PRUNE_FILE_PATTERNS 的 *.md 规则单独清理（`docs/` 下的 Markdown
 * 是详情页运行时内容，见 {@link RUNTIME_MARKDOWN_DIRS}）。整目录删除先于
 * 文件规则，所以 `docs/` 内的同名目录照样整体删除（design 18 §3.7 的已知
 * 例外）。 */
const PRUNE_DIR_NAMES = new Set([
  'test',
  'tests',
  '__tests__',
  '__snapshots__',
  'fixtures',
  'test-fixtures',
  'examples',
  'example',
  'benchmark',
  'bench',
  'perf',
  'coverage',
  '.github',
  '.nyc_output',
])

/**
 * 运行期 Markdown 目录：其中的 Markdown 是运行时内容，任何深度都保留——
 * - `docs/`：插件管理器 bundle 详情页读 locale `meta.detail` 指名的文档；
 * - `skills/`：技能正文（provider 读 `skills/<name>.md` / `SKILL.md`）；
 * - `references/`：技能参考文档（`import.meta.resolve` 的路径被写进创建流程 prompt）。
 * 目录本身不整体删，目录内其它文件模式照旧。名字按大小写不敏感匹配——macOS/Windows
 * 宿主上 `Docs/` 与 `docs/` 是同一个目录，规则不该因打包容器的文件系统而分叉。
 */
const RUNTIME_MARKDOWN_DIRS = new Set(['docs', 'skills', 'references'])

/** The bundled Office provider reads this package's Markdown under assets/. */
function isOfficeAssetDirectory(path) {
  return ('/' + path.replaceAll('\\', '/')).endsWith('/node_modules/@deepseek-ai/dsh-skill-office/assets')
}

/** @param name - 目录名。 */
const isRuntimeMarkdownDir = name => RUNTIME_MARKDOWN_DIRS.has(name.toLowerCase())

/**
 * 技能面目录：`skills/` 与 `references/`（`docs/` 由 `collectDeclaredDetailFiles`
 * 按 locale 声明单独核对，不进这个收集器）。
 */
const SKILL_FACE_DIRS = new Set(['skills', 'references'])

/** @param name - 目录名。 */
const isSkillFaceDir = name => SKILL_FACE_DIRS.has(name.toLowerCase())

/**
 * 裁剪规则集版本：保留面或删除面一变就递增。`bundle-dsh` 把它写进封装
 * manifest 的 `dsh.pruneRevision`，幂等跳过据此判定——否则同版本同平台的旧
 * 树会被直接复用，规则变更永远进不了安装包。v2 = `docs/` 之外的运行期
 * Markdown（`skills/`、`references/`）纳入保留面，v3 加入 Office 包内技能资产，
 * v4 增加 libreoffice-kit prebuilds 与 Windows 非目标 `.node` 裁剪。
 */
export const PRUNE_RULES_REVISION = 4

/** Markdown 文件：默认按「运行期零使用」裁剪；`docs/`、`skills/`、`references/`
 * 是保留面，其它目录（如 `assets/`）仍走默认裁剪——已知限制见 design 18 §4.1。 */
const MARKDOWN_FILE = /\.md$/i

/** 运行期零使用的文件模式（文档/许可/CI 配置/测试文件/构建中间产物）。 */
const PRUNE_FILE_PATTERNS = [
  MARKDOWN_FILE,
  /^(licen[cs]e|notice|authors|patents|copying)(\.|$)/i,
  /\.(test|spec)\.(js|cjs|mjs|mts|cts|ts|tsx|jsx)$/i,
  /^tsconfig.*\.json$/,
  /^\.(gitignore|npmignore|editorconfig|prettierrc.*|eslintrc.*|eslintignore|prettierignore|babelrc.*|yarnrc|npmrc|gitattributes|dockerignore|travis\.yml|appveyor\.yml|nycrc.*|gitmodules)$/,
  /\.tsbuildinfo$/,
]

/**
 * 对已安装的 pnpm 运行时树执行裁剪（原地删除）。
 * @param root - 安装根（内含 node_modules/.pnpm，如 bundle-dsh 的 work 目录或
 *   已封装的 vendor/dsh）。
 * @param options - 目标平台注入（默认 process.platform/arch；测试可在 POSIX 上模拟 win32-x64）。
 * @returns {{removedFiles: number, removedDirs: number}} — 删除的文件数
 *   （含整目录内的）与整目录数。
 */
export function pruneRuntimeArtifacts(root, options = {}) {
  const targetPlatform = options.platform ?? process.platform
  const targetArch = options.arch ?? process.arch
  const pnpmDir = join(root, 'node_modules', '.pnpm')

  /**
   * 某包在树里的全部实体目录：hoisted 布局（node-linker=hoisted，顶层为真实
   * 目录）与 isolated 布局（顶层为符号链接、实体在 .pnpm/<name>@<ver>[_peer]/
   * node_modules/<name>）都覆盖；用 Set 去重（两种布局互斥，去重仅为防御）。
   * @param rel - 包相对 node_modules 的路径（如 'node-pty'、'@mistralai/mistralai'）。
   */
  function packageDirs(rel) {
    const dirs = new Set()
    const top = join(root, 'node_modules', rel)
    if (existsSync(top)) dirs.add(top)
    let pnpmEntries = []
    try {
      pnpmEntries = readdirSync(pnpmDir)
    } catch {
      /* hoisted 布局可能没有 .pnpm 目录 */
    }
    for (const entry of pnpmEntries) {
      const pkg = join(pnpmDir, entry, 'node_modules', rel)
      if (existsSync(pkg)) dirs.add(pkg)
    }
    return [...dirs]
  }

  let removedFiles = 0
  let removedDirs = 0
  const countFiles = dir => {
    let n = 0
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) n += countFiles(full)
      else n += 1
    }
    return n
  }
  const prunePlatformPrebuilds = (prebuilds, current) => {
    if (!existsSync(prebuilds)) return
    for (const entry of readdirSync(prebuilds)) {
      if (entry === current) continue
      const full = join(prebuilds, entry)
      if (existsSync(full)) {
        removedFiles += countFiles(full)
        removedDirs += 1
      }
      rmSync(full, { recursive: true, force: true })
    }
  }
  for (const pkg of packageDirs('node-pty')) {
    for (const sub of ['deps', 'third_party', 'src', 'scripts', 'typings', 'binding.gyp']) {
      rmSync(join(pkg, sub), { recursive: true, force: true })
    }
    prunePlatformPrebuilds(join(pkg, 'prebuilds'), `${targetPlatform}-${targetArch}`)
  }
  for (const pkg of packageDirs('@deepseek-ai/libreoffice-kit')) {
    prunePlatformPrebuilds(join(pkg, 'frame-forwarding', 'prebuilds'), `${targetPlatform}-${targetArch}`)
  }
  for (const rel of ['@mistralai/mistralai', 'openai']) {
    for (const pkg of packageDirs(rel)) {
      for (const sub of ['src', 'examples', 'tests']) rmSync(join(pkg, sub), { recursive: true, force: true })
    }
  }
  const expectedWinMachine = targetPlatform === 'win32' ? PE_MACHINE_BY_ARCH[targetArch] : undefined
  if (expectedWinMachine !== undefined) {
    const scanNodeModules = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          scanNodeModules(full)
          continue
        }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.node')) continue
        const binary = inspectNativeBinary(full)
        if (binary.kind === 'pe' && binary.machine === expectedWinMachine) continue
        rmSync(full, { force: true })
        removedFiles += 1
      }
    }
    const nodeModules = join(root, 'node_modules')
    if (existsSync(nodeModules)) scanNodeModules(nodeModules)
  }
  /**
   * @param inRuntimeDir - 当前目录位于某个运行期 Markdown 目录（docs/、skills/、
   *   references/）之下：其中的 Markdown 是运行时内容，必须保留。
   */
  const walk = (dir, inRuntimeDir = false) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (PRUNE_DIR_NAMES.has(entry.name)) {
          removedFiles += countFiles(full)
          removedDirs += 1
          rmSync(full, { recursive: true, force: true })
          continue
        }
        walk(full, inRuntimeDir || isRuntimeMarkdownDir(entry.name) || isOfficeAssetDirectory(full))
      } else if (
        !(inRuntimeDir && MARKDOWN_FILE.test(entry.name)) &&
        (PRUNE_FILE_PATTERNS.some(pattern => pattern.test(entry.name)) ||
          /\.d\.(ts|cts|mts)$/.test(entry.name) ||
          entry.name.endsWith('.map'))
      ) {
        rmSync(full, { force: true })
        removedFiles += 1
      }
    }
  }
  walk(root)
  return { removedFiles, removedDirs }
}

/**
 * 收集树内各包 locale/*.json 的 meta.detail 实际存在的目标文件，供封装期核对
 * prune 没有删掉运行期文档。只认上游 dsh-plugin-detail 接受的形态：相对路径、
 * 无反斜杠与 scheme、无空段/./..、以 .md|.markdown 结尾；畸形 locale、畸形
 * 声明与不存在的目标静默跳过——那是上游打包的事，prune 只对自己删掉的文件负责。
 * @param root - 安装树根（与 {@link pruneRuntimeArtifacts} 同一入参）。
 * @returns 存在的详情文档绝对路径，去重并按字典序排列。
 */
export function collectDeclaredDetailFiles(root) {
  const found = new Set()
  const collectFrom = (localeDir, packageDir) => {
    let names
    try {
      names = readdirSync(localeDir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.json')) continue
      let meta
      try {
        meta = JSON.parse(readFileSync(join(localeDir, name), 'utf8'))?.meta
      } catch {
        continue
      }
      const detail = typeof meta === 'object' && meta !== null ? meta.detail : undefined
      if (typeof detail !== 'string' || detail.trim() === '') continue
      if (detail.includes('\\') || URL.canParse(detail)) continue
      if (detail.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) continue
      if (!/\.(?:md|markdown)$/iu.test(detail)) continue
      const file = join(packageDir, ...detail.split('/'))
      if (existsSync(file)) found.add(file)
    }
  }
  const walk = dir => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = join(dir, entry.name)
      if (entry.name === 'locale') collectFrom(full, dir)
      walk(full)
    }
  }
  walk(root)
  return [...found].sort()
}

/**
 * 收集树内运行期技能面 Markdown（任意 `skills/`、`references/` 目录下的
 * Markdown），供 `bundle-dsh` 在 prune 前后核对：规则漂移（把这两面重新列入
 * 删除面）即封装失败，而不是让装好的应用在技能装载时以 ENOENT 失败、或让创建
 * 流程的提示词指向不存在的参考文档。附属物目录（{@link PRUNE_DIR_NAMES}）在这
 * 两个面内本来就会被整目录删除，故收集时同样跳过——核对只对保留面负责。
 * `docs/` 不进这里：它由 `collectDeclaredDetailFiles` 按 locale 声明单独核对。
 * @param root - 安装树根（与 {@link pruneRuntimeArtifacts} 同一入参）。
 * @returns 技能面 Markdown 绝对路径，去重并按字典序排列。
 */
export function collectRuntimeSkillFiles(root) {
  const found = new Set()
  /** @param inSkillFace - 当前目录位于某个 skills/ 或 references/ 之下。 */
  const walk = (dir, inSkillFace) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (PRUNE_DIR_NAMES.has(entry.name)) continue
        walk(full, inSkillFace || isSkillFaceDir(entry.name) || isOfficeAssetDirectory(full))
        continue
      }
      if (inSkillFace && MARKDOWN_FILE.test(entry.name)) found.add(full)
    }
  }
  walk(root, false)
  return [...found].sort()
}

/**
 * 运行期 Markdown 保留面的 prune 前后裁决——`bundle-dsh` 的唯一判定；`exists` 可注入，
 * 便于对「空保留面」与「prune 删掉了收集到的文件」两条失败分支直接做单测。
 * @param declared - prune 前 {@link collectRuntimeSkillFiles} 的结果。
 * @param options.exists - 存在性判定（默认 `fs.existsSync`）。
 * @returns `{ok, kind, missing}`：`kind` ∈ `kept`（通过）、`empty`（收集面为空——
 *   上游把技能面移出 `skills/`/`references/` 或收集器失效）、`dropped`（prune 删掉了
 *   收集到的文件，`missing` 是被删的路径）。
 */
export function judgeRuntimeMarkdownRetention(declared, { exists = existsSync } = {}) {
  if (declared.length === 0) return { ok: false, kind: 'empty', missing: [] }
  const missing = declared.filter(file => !exists(file))
  if (missing.length > 0) return { ok: false, kind: 'dropped', missing }
  return { ok: true, kind: 'kept', missing: [] }
}
