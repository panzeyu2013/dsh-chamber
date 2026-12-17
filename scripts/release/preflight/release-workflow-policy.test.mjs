import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { compareReleaseVersions, releaseChannel } from './release-semver.mjs'
import { NATIVE_BETA_ROLLING_TAG, NATIVE_STABLE_ZIP_PATTERN } from './release-artifacts.mjs'
import { CI_MACOS_VERIFICATION_STEP, CI_PACKAGE_CHECK_STEPS, REQUIRED_JOB_STEPS, REQUIRED_JOBS, judgeCandidates, judgeRun, pickCandidateRuns } from './verify-release-ci-proof.mjs'
import { CI_PACKAGE_JOB_IDS } from '../../gates/registry/gate-registry.mjs'
import { stripComments } from '../../../scripts/dev/test-support/source-text.ts'
import { deriveForkVersion } from './fork-version.mjs'
import { expectedWindowsInstallerName, parseWindowsFeed, verifyDraftReleaseAssets, verifyWindowsFeedLocal, windowsFeedFileName } from './verify-windows-feed.mjs'


/** Slice one job's text out of a workflow file (top-level job keys are 2-space indented). */
function jobBlock(text, name) {
  const match = text.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z][a-z0-9-]*:\\n|$)`))
  assert.ok(match, `workflow must define a ${name} job`)
  return match[1]
}

function macVerificationShell(ci) {
  const block = jobBlock(ci, 'test-macos')
  const header = `      - name: ${CI_MACOS_VERIFICATION_STEP}\n`
  const start = block.indexOf(header)
  assert.ok(start >= 0 && block.indexOf(header, start + header.length) === -1,
    'the macOS verification step must have one unambiguous proof name')
  const [step] = block.slice(start).split(/\n {6}- /u, 1)
  assert.doesNotMatch(block, /^ {4}["']?continue-on-error["']?\s*:/mu, 'the required macOS job must propagate failures')
  assert.doesNotMatch(step, /^ {8}["']?continue-on-error["']?\s*:/mu, 'the required macOS step must propagate failures')
  const command = step.match(/^      - name: [^\n]+\n        if: steps\.classify\.outputs\.code == 'true'\n        run: \|\n((?: {10}[^\n]*(?:\n|$)|\n)+)/u)
  assert.ok(command, 'the required macOS verification step must execute a shell block')
  return command[1].replace(/^ {10}/gmu, '')
}

const workflow = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8')
const preflightSource = readFileSync(new URL('./release-preflight.mjs', import.meta.url), 'utf8')
const desktopPackage = JSON.parse(
  readFileSync(new URL('../../../packages/desktop/package.json', import.meta.url), 'utf8'))

/** Brace-matched body of one function (source-text discipline: a substring match can be
 *  satisfied by a comment, a nested block or a dead branch). */
function functionBodyBlock(source, signature) {
  const start = source.indexOf(signature)
  assert.notEqual(start, -1, 'missing function: ' + signature)
  const open = source.indexOf('{', start)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  assert.fail('unbalanced braces for ' + signature)
}

function between(startMarker, endMarker) {
  const start = workflow.indexOf(startMarker)
  const end = workflow.indexOf(endMarker, start + startMarker.length)
  assert.notEqual(start, -1, `missing release marker: ${startMarker}`)
  assert.notEqual(end, -1, `missing following release marker: ${endMarker}`)
  return workflow.slice(start, end)
}

const tagBinding = between(
  '      - name: Bind release tag to the checked-out commit',
 ' - name: Assert version matches package.json')
const prepare = between(
  '      - name: Refuse published release and replace stale drafts for this tag',
 ' - name: Create GitHub Release (draft)')
const createJob = between('\n  create-release:', '\n  validation:')
const create = between('      - name: Create GitHub Release (draft)', '\n  validation:')
// 与 swiftBuild 同一纪律：整行注释必须先剥掉，否则被 `#` 注释掉的 release 步骤仍能满足 includes(gate) 断言。
const validation = between('\n  validation:', '\n  validation-metadata:')
  .split('\n')
  .filter((line) => !/^[ \t]*#/.test(line))
  .join('\n')
const gatewayBuild = between('\n  build-gateway:', '\n  build-windows:')
const windowsBuild = between('\n  build-windows:', '\n  build-swift:')
// 整行注释必须先剥掉，否则被 `#` 注释掉的命令仍能满足锚点断言（notarytool 提交被注释后测试仍绿）；所有 swiftBuild.* 断言只看代码行。
const swiftBuild = between('\n  build-swift:', '\n  finalize-release:')
  .split('\n')
  .filter((line) => !/^[ \t]*#/.test(line))
  .join('\n')


test('release workflow policy: commit-bound, published-immutable, beta-isolated, signed, GitHub-only gateway', () => {
  assert.match(tagBinding, /git rev-parse "\$\{TAG\}\^\{commit\}"/)
  assert.match(tagBinding, /TAG_SHA.*RELEASE_SHA/)
  assert.match(workflow, /node scripts\/release\/preflight\/release-preflight\.mjs "\$VERSION" --versions-only/)
  assert.doesNotMatch(workflow, /for PKG in/)
  assert.doesNotMatch(workflow, /all \d+ chamber packages/i)
  assert.match(workflow, /release version must be canonical SemVer/)
  assert.doesNotMatch(workflow, /VERSION="\$\{\{[^\n]*outputs\.version/)
  assert.match(workflow, /group: release-publish/)
  assert.match(workflow, /cancel-in-progress: false/)
  // Cache keys are GitHub expressions. The shell-looking `${ hashFiles(...) }` is a
  // LITERAL key: every run collides on one stale cache and the cache is never
  // re-saved (the log literally shows "Cache hit for:
  // swift-build-${ hashFiles('macos/Package.resolved') }"). ci.yml already used the
  // correct form; release.yml must not regress it again.
  const cacheKeys = workflow.split('\n').filter((line) => /^\s*key:/.test(line)).join('\n')
  assert.doesNotMatch(cacheKeys, /\$\{ hashFiles\(/,
    'cache keys must use ${{ hashFiles(...) }}, not the literal ${ hashFiles(...) }')
  const swiftCache = readFileSync(new URL('../../../.github/actions/swift-package-cache/action.yml', import.meta.url), 'utf8')
  const swiftKey = swiftCache.split('\n').find(line => /^\s*key:/.test(line)) ?? ''
  assert.match(swiftKey, /hashFiles\('macos\/Package\.swift', 'macos\/Package\.resolved'\)/)
  for (const part of ['inputs.profile', 'runner.arch', 'steps.identity.outputs.toolchain', 'macos/Sources/**', 'macos/Tests/**']) {
    assert.ok(swiftKey.includes(part), `the SwiftPM cache key must include ${part}`)
  }
  assert.match(workflow, /uses: \.\/\.github\/actions\/swift-package-cache\n\s+with:\n\s+profile: app/)
  assert.doesNotMatch(cacheKeys, /electron-toolchain-macos-/,
    'macOS Electron was removed; no macOS electron-toolchain cache key may remain')
  assert.match(cacheKeys, /key: electron-toolchain-windows-\$\{\{ hashFiles\('packages\/desktop\/package\.json'\) \}\}/,
    'the Windows electron-toolchain cache key must hash desktop package.json')
  // ensure:artifacts already builds every artifact group on a clean runner; the
  // explicit rebuild is only for a reused workspace and must stay conditional.
  // It covers all five groups (build:artifacts) because the sidecar skips its own
  // rebuild (--no-artifact-rebuild): a stale dsh-runtime would be inlined.
  assert.match(swiftBuild, /NEED_HOST_BUILD=0/,
    'the release leg must not rebuild artifacts after ensure:artifacts already built them')
  assert.match(swiftBuild, /if node scripts\/dev\/bootstrap\/ensure-artifacts\.mjs --check[\s\S]*?else\n\s+pnpm run ensure:artifacts\n\s+fi/,
    'the missing-artifacts arm must run ensure:artifacts (which builds the host packages)')
  assert.match(swiftBuild, /if \[\[ "\$NEED_HOST_BUILD" == "1" \]\]; then\n\s+pnpm run build:artifacts\n\s+fi/,
    'the reused-workspace rebuild must be guarded by NEED_HOST_BUILD=1')
  assert.equal(swiftBuild.split('pnpm run build:artifacts').length - 1, 1,
    'build:artifacts must appear exactly once (inside the NEED_HOST_BUILD guard)')
  assert.equal(swiftBuild.split('pnpm run build:host-packages').length - 1, 0,
    'the reused-workspace rebuild must cover dsh-runtime too (build:artifacts), not only the seed packages')
  const needRebuildAt = swiftBuild.search(/if \[\[ "\$NEED_HOST_BUILD" == "1" \]\]; then\n\s+pnpm run build:artifacts\n\s+fi/u)
  const bundleAt = swiftBuild.indexOf('pnpm --filter @dsh-chamber/desktop run bundle:dsh &')
  assert.ok(needRebuildAt !== -1 && bundleAt !== -1 && needRebuildAt < bundleAt,
    'the reused-workspace rebuild must run before bundle:dsh starts importing the runtime dist')
  // The draft release needs only the fast metadata job; the heavy suite is
  // required by finalize-release instead, so the pack legs run in parallel with it
  // while publishing still cannot happen without a green validation.
  assert.match(workflow, /create-release:\n(?:\s+#[^\n]*\n)*\s+needs: validation-metadata/)
  assert.match(
    workflow,
    /finalize-release:\n(?:\s+#[^\n]*\n)*\s+needs: \[[^\]]*\bvalidation\b[^\]]*\]/,
    'finalize-release must depend on validation: the split makes the publish gate, not the draft, the place the heavy suite is required')
  assert.doesNotMatch(
    workflow,
    /\n  build-gateway:\n(?:[^\n]*\n)*?\s+needs: \[create-release, validation\]/,
    'build legs must not wait for validation any more (they would lose the parallelism the split exists for)')
  assert.match(prepare, /if: \$\{\{ github\.event\.inputs\.dry_run != 'true' \}\}/)
  assert.match(prepare, /gh api --paginate --slurp/)
  assert.match(prepare, /\.draft/)
  assert.match(prepare, /PUBLISHED_IDS/)
  assert.match(prepare, /refusing destructive rerun/)
  assert.ok(
    prepare.indexOf('refusing destructive rerun') < prepare.indexOf('gh api -X DELETE'),
    'published-release guard must run before any draft deletion')

  assert.match(create, /if: \$\{\{ github\.event\.inputs\.dry_run != 'true' \}\}/)
  assert.match(create, /target_commitish: \$\{\{ github\.sha \}\}/)
  assert.match(create, /draft: true/)
  assert.match(createJob, /Require release signing credentials before mutation/)
  assert.match(createJob, /formal releases require CSC_LINK/)
  const credentialGate = between(
    '      - name: Require release signing credentials before mutation',
    '      - name: Refuse published release and replace stale drafts for this tag')
  assert.match(createJob, /sign_windows: \$\{\{ steps\.get_version\.outputs\.sign_windows \}\}/)
  assert.match(credentialGate, /SIGN_WINDOWS: \$\{\{ steps\.get_version\.outputs\.sign_windows \}\}/)
  assert.match(credentialGate, /WIN_CSC_LINK: \$\{\{ steps\.get_version\.outputs\.sign_windows == 'true' && secrets\.WIN_CSC_LINK \|\| '' \}\}/,
    'the pre-mutation credential gate must check Windows Authenticode secrets before creating the draft')
  assert.match(credentialGate, /WIN_CSC_KEY_PASSWORD: \$\{\{ steps\.get_version\.outputs\.sign_windows == 'true' && secrets\.WIN_CSC_KEY_PASSWORD \|\| '' \}\}/,
    'the pre-mutation credential gate must check WIN_CSC_KEY_PASSWORD before any Release mutation')
  assert.match(credentialGate, /WIN_CSC_LINK and WIN_CSC_KEY_PASSWORD/,
    'the missing-credential error must name both Windows signing secrets')
  assert.ok(
    createJob.indexOf('Require release signing credentials before mutation') <
      createJob.indexOf('Refuse published release and replace stale drafts for this tag'),
    'formal signing credentials (Apple and Windows) must be verified before any GitHub Release mutation')
  assert.ok(
    createJob.indexOf('Require release signing credentials before mutation') <
      createJob.indexOf('Create GitHub Release (draft)'),
    'the credential gate must precede draft creation')
  assert.doesNotMatch(workflow, /npm publish|npm dist-tag/)
  assert.match(gatewayBuild, /sha256sum/)
  assert.match(gatewayBuild, /packages\/gateway\/release\/\*\.tgz\.sha256/)
  assert.match(gatewayBuild, /Upload gateway package to the draft release/)
  // --- Swift native shell leg (design 25) -----------------------------------
  // Native artifacts ship from the same tag under a -native name; the dry run is
  // credential-free and the formal run fail-closed on the signing identity (missing Apple
  // credentials block the release, never an ad-hoc downgrade), and the leg sits after
  // build-windows and before finalize-release. Every claim is an exact string or an order assertion:
  // an alternation match could be satisfied by the wrong code, and staple-before-archive
  // order must be pinned.
  assert.match(swiftBuild, /pnpm run build:sidecar/)
  assert.match(swiftBuild, /APP_OUT="macos\/release"/u)
  assert.match(swiftBuild, /pnpm run build:swift-app --out "\$APP_OUT"/u)
  const swiftInputs = between('- name: Build Release Swift and sidecar inputs', '- name: Test native packaging scripts')
  assert.doesNotMatch(swiftInputs, /secrets\.(?!SPARKLE_PUBLIC_ED_KEY\b)/u, 'input builds must not receive private credentials')
  const beforeSwift = swiftInputs.slice(0, swiftInputs.indexOf('swift build --package-path macos'))
  assert.match(beforeSwift, /git submodule update --init --depth 1 -- vendor\/harness-checkout\n\s+node scripts\/dev\/bootstrap\/ensure-harness-vendor\.mjs/u)
  assert.match(swiftInputs, /SWIFT_BUILD_PID=\$![\s\S]+pnpm install --frozen-lockfile\n\s+git diff --exit-code -- pnpm-lock\.yaml/u)
  assert.match(swiftInputs, /if \[\[ "\$DRY_RUN" != "true" && -n "\$\{SPARKLE_PUBLIC_ED_KEY:-\}" \]\]; then\n\s+bash scripts\/release\/feed\/prefetch-signing-baseline\.sh &/u,
    'only Sparkle-enabled formal builds prefetch a signing baseline')
  const preparePayload = swiftInputs.indexOf('prepare-python-payload.mjs')
  const awaitPayload = swiftInputs.indexOf('wait "$PAYLOAD_PID"')
  const startRuntimeBundle = swiftInputs.indexOf('BUNDLE_DSH_PID=$!')
  assert.ok(swiftInputs.indexOf('pnpm install --frozen-lockfile') < preparePayload
    && preparePayload < startRuntimeBundle && startRuntimeBundle < awaitPayload
    && awaitPayload < swiftInputs.indexOf('pnpm run build:renderer'))
  // 单 Node / 全量 payload（swift-impl-contract §2.5）：Swift 腿必须 prepare
  // python+node+pnpm 全量 payload 与 office 资产，build:sidecar 的四个 --require-*
  // 把任一缺件变成 fail-closed，打包后按装配路径 --verify 复核内容。
  assert.ok(
    swiftBuild.includes('node packages/desktop/scripts/prepare-python-payload.mjs --target mac-arm64 --with-node --with-pnpm'),
    'the Swift leg must prepare the full payload (--with-node --with-pnpm)',
  )
  assert.ok(swiftBuild.includes('node packages/desktop/scripts/prepare-office-assets.mjs'),
    'the Swift leg must prepare the office skill assets')
  assert.ok(
    swiftBuild.includes('pnpm run build:sidecar --arch arm64 --require-python --require-node --require-pnpm --require-office-assets'),
    'the sidecar assembly must fail closed on python/node/pnpm/office assets',
  )
  assert.match(swiftBuild, /--no-artifact-rebuild --out "\$SIDECAR_STAGE"/,
    'the sidecar must skip its own artifact rebuild: the lane just built every group and this step fails closed on a missing output')
  assert.match(swiftInputs, /build:sidecar [^\n]+--out "\$SIDECAR_STAGE"\n\s+wait "\$SWIFT_BUILD_PID"/,
    'the sidecar assembly must not wait for the independent Swift build')
  assert.match(swiftBuild, /SIDECAR_STAGE: \$\{\{ github\.workspace \}\}\/macos\/release\/\.sidecar-assembly/u,
    'the sidecar producer and consumer need an identical absolute path across pnpm working directories')
  assert.ok(swiftInputs.includes('test -s "$SIDECAR_STAGE/sidecar.js"'),
    'the sidecar stage must be checked before the signing step')
  assert.match(swiftBuild, /--skip-build --staged-sidecar "\$SIDECAR_STAGE"/,
    'the disposable sidecar stage must be handed to the Swift assembler')
  const fixtureTests = between('      - name: Test native packaging scripts', '      - name: Assemble and sign the native app')
  assert.match(fixtureTests, /^        run: pnpm run test:macos$/mu)
  assert.doesNotMatch(fixtureTests, /^\s*(?:if|continue-on-error):/mu,
    'both dry-run and formal release must gate on the packaging fixtures')
  const verifyApp = between(
    '      - name: Verify payload, office assets and installed bundles inside the native app (mac-arm64)',
    '      - name: Verify bundled sidecar startup and renderer assets',
  )
  assert.ok(verifyApp.includes('BUILT_APP: ${{ steps.assemble-native.outputs.app_path }}'),
    'verification must follow the assembler output in both dry-run and release')
  assert.doesNotMatch(verifyApp, /^\s*if:/mu, 'the native app must be verified in both modes')
  assert.ok(
    verifyApp.includes('node packages/desktop/scripts/prepare-python-payload.mjs --verify')
    && verifyApp.includes('"$BUILT_APP/Contents/Resources/sidecar/primary-runtime"'),
    'the packaged primary-runtime payload must be verified inside the native app',
  )
  assert.ok(
    verifyApp.includes('node packages/desktop/scripts/prepare-office-assets.mjs --verify')
    && verifyApp.includes('"$BUILT_APP/Contents/Resources/sidecar/office-skills"'),
    'the packaged office skills must be verified inside the native app')
  assert.match(verifyApp,
    /^\s*node scripts\/upstream\/verify\/verify-opt-in-bundles\.mjs --app "\$BUILT_APP"$/mu,
    'the native app must pass the installed bundle check in both dry-run and release')
  assert.ok(swiftBuild.includes('--app-name dsh-chamber'))
  assert.ok(swiftBuild.includes('--artifact-basename "dsh-chamber-${VERSION}-macos-arm64"'),
    'the uploaded .zip/.dmg basename must be exact (a -native substring is not enough)')
  assert.ok(swiftBuild.includes('--identity "$IDENTITY"'),
    'the resolved Developer ID identity must actually be passed to build:swift-app')
  assert.match(swiftBuild, /ARTIFACT_ARGS=\(--no-zip --no-dmg\)\n\s+if \[\[ -s "\$RUNNER_TEMP\/chamber-sparkle-signing-baseline\.zip" \]\]; then\n\s+SIGNATURE_ARGS=\(--signed-leaf-baseline /u)
  assert.ok(swiftBuild.includes('${SIGNATURE_ARGS[@]+"${SIGNATURE_ARGS[@]}"}'),
    'a completed baseline is optional in the formal assembly command')
  assert.match(swiftBuild, /dry_run/, 'the native leg must branch on the dry-run input')
  // Formal leg is credential fail-closed: no CSC_LINK or no Developer ID identity in the
  // imported p12 → red; the no-credentials path is the explicit dry-run branch only.
  assert.ok(
    swiftBuild.includes('test -n "${CSC_LINK:-}" || { echo "::error::formal Swift release requires CSC_LINK"; exit 1; }'),
    'formal native release must fail closed when CSC_LINK is absent')
  assert.ok(swiftBuild.includes('no Developer ID Application identity in CSC_LINK'),
    'formal native release must fail closed when the p12 carries no Developer ID identity')
  // Formal signing produces only the app. The final ZIP must contain the
  // app ticket before the feed signs it. The array uses the
  // bash-3.2-safe guarded expansion (macOS runner bash + `set -u`: a bare
  // "${ARTIFACT_ARGS[@]}" on the empty dry-run array is an unbound-variable error), so pin
  // the value and exactly two expansions.
  assert.ok(swiftBuild.includes('ARTIFACT_ARGS=(--no-zip --no-dmg)'),
    'the formal signing step must leave DMG notarization and ZIP finalization to the following step')
  assert.ok(
    swiftBuild.includes('if [[ "$DRY_RUN" != "true" ]]; then')
    && swiftBuild.indexOf('ARTIFACT_ARGS=(--no-zip --no-dmg)')
      > swiftBuild.indexOf('if [[ "$DRY_RUN" != "true" ]]; then'),
    '--no-zip/--no-dmg are the FORMAL branch, never the dry run')
  assert.ok(swiftBuild.includes('${ARTIFACT_ARGS[@]+"${ARTIFACT_ARGS[@]}"}'),
    'the artifact args must use the bash-3.2-guarded array expansion')
  assert.equal((swiftBuild.split('ARTIFACT_ARGS[@]').length - 1), 2,
    'ARTIFACT_ARGS[@] must be expanded exactly twice (guard + value)')
  // Apple issues a ticket for each signed item in the submitted DMG.
  // The standalone ZIP still needs the app's own stapled ticket.
  const dmgCreate = swiftBuild.indexOf('node macos/scripts/dmg.mjs --app "$APP" --app-name dsh-chamber --out "${BASE}.dmg" --use-app-parent')
  const dmgSign = swiftBuild.indexOf('codesign --force --timestamp --identifier "$BUNDLE_ID.dmg" --sign "$SIGNING_IDENTITY" "${BASE}.dmg"')
  const dmgSubmit = swiftBuild.indexOf('xcrun notarytool submit "${BASE}.dmg"')
  const zipPrepare = swiftBuild.indexOf('/usr/bin/ditto -c -k --sequesterRsrc --keepParent "$APP" "$PENDING_ZIP" &')
  const dmgWait = swiftBuild.indexOf('xcrun notarytool wait "$DMG_ID"')
  const ticketCheck = swiftBuild.indexOf('.ticketContents[]?.cdhash')
  const dmgStaple = swiftBuild.indexOf('xcrun stapler staple "${BASE}.dmg"')
  const appStaple = swiftBuild.indexOf('xcrun stapler staple "$APP"')
  const appValidate = swiftBuild.indexOf('xcrun stapler validate "$APP"')
  const zipFinishedPreparing = swiftBuild.indexOf('wait "$zip_pid"')
  const zipWrite = swiftBuild.indexOf('bash scripts/release/feed/finalize-native-zip.sh "$APP" "$PENDING_ZIP" "${BASE}.zip"')
  const appcastPrepare = swiftBuild.indexOf('build-native-appcast.sh prepare &')
  const appcastPrepared = swiftBuild.indexOf('wait "$prepare_pid"')
  const placeFinalApp = swiftBuild.indexOf('mv "$APP" "$FINAL_APP"')
  assert.match(swiftBuild, /APP_OUT="\$\(mktemp -d "\$APP_OUT\/\.dmg-input\.XXXXXX"\)\/volume"/u)
  assert.match(swiftBuild, /mkdir -m 0755 "\$APP_OUT"/u)
  assert.match(swiftBuild, /mv "\$SIDECAR_STAGE" "\$APP_OUT\/"\n\s+SIDECAR_STAGE="\$APP_OUT\/\.sidecar-assembly"/u)
  assert.match(swiftBuild, /CHAMBER_NATIVE_APP_PATH="\$APP" \\\n\s*bash scripts\/release\/feed\/build-native-appcast\.sh prepare &/u)
  assert.ok(appcastPrepared > appValidate && placeFinalApp > appcastPrepared && zipWrite > placeFinalApp,
    'keep the signed app available in the image input tree until both consumers have finished')
  assert.ok(dmgCreate >= 0 && dmgSign > dmgCreate && dmgSubmit > dmgSign && dmgWait > dmgSubmit,
    'create and sign the DMG before submitting it')
  assert.ok(appcastPrepare >= 0 && appcastPrepare < dmgSubmit, 'prefetch Sparkle history while the DMG is notarized')
  assert.match(swiftBuild, /PENDING_ZIP="\$RUNNER_TEMP\/dsh-chamber\.before-staple\.zip"/u)
  assert.ok(dmgSubmit < zipPrepare && zipPrepare < dmgWait && zipFinishedPreparing > dmgWait
    && zipFinishedPreparing < appStaple, 'while Apple works, compress a private ZIP and finish reading the app before stapling')
  assert.equal(swiftBuild.split('xcrun notarytool submit').length - 1, 1, 'submit the signed DMG exactly once')
  assert.match(swiftBuild, /notarytool wait [^\n]+--timeout 30m --output-format json/)
  assert.ok(ticketCheck > dmgWait && dmgStaple > ticketCheck && appStaple > ticketCheck,
    'require the accepted receipt to cover the app and DMG before stapling either')
  assert.match(swiftBuild, /--arg app "\$APP_CDHASH" --arg dmg "\$DMG_CDHASH"/)
  assert.match(swiftBuild, /index\(\$app \| ascii_downcase\) != null and index\(\$dmg \| ascii_downcase\) != null/)
  assert.ok(appValidate > appStaple && zipWrite > appValidate, 'distribution ZIP contains the validated app ticket')
  assert.ok(swiftBuild.indexOf('xcrun stapler validate "${BASE}.dmg"') > dmgStaple)
  assert.match(swiftBuild, /spctl --assess --type open --context context:primary-signature --verbose=4/)
  // 卷内容断言锚共享模块（workflow 不内联 staging）。
  assert.doesNotMatch(swiftBuild, /hdiutil create/,
    'the workflow must not inline hdiutil staging — single implementation lives in macos/scripts/dmg.mjs')
  assert.doesNotMatch(swiftBuild, /DMG_STAGE|ln -s \/Applications/,
    'the workflow must not re-introduce the old inline dmg staging')
  // 内容级门禁（backgroundType/别名/窗口/坐标）只存在于 dmg.mjs；正式腿不得把它关掉
  // ——--skip-verify 仅供调试 CLI，正式腿必须对此有断言。
  assert.doesNotMatch(swiftBuild, /--skip-verify/,
    'the release leg must keep the dmg content verification on (--skip-verify is debug-only)')
  const dmgModule = readFileSync(new URL('../../../macos/scripts/dmg.mjs', import.meta.url), 'utf8')
  const swiftAssembler = readFileSync(new URL('../../../macos/scripts/build-swift-app.mjs', import.meta.url), 'utf8')
  assert.match(swiftAssembler, /from '\.\/dmg\.mjs'/,
    'the local assembly leg must import the same dmg module (single implementation)')
  assert.ok(dmgModule.includes("symlinkSync('/Applications'"),
    'the dmg volume must carry the /Applications symlink (P7)')
  assert.ok(dmgModule.includes("DMG_BACKGROUND_DIR_NAME = '.background'")
    && dmgModule.includes("DMG_BACKGROUND_FILE_NAME = 'background.tiff'"),
    'the dmg volume must carry the hidden .background/background.tiff (Finder background)')
  assert.match(dmgModule, /set background picture of viewOptions to file/,
    'the Finder layout script must set the background picture')
  assert.match(dmgModule, /export function assertDmgLayoutFacts/,
    'the dmg content assertions must stay a single, unit-testable implementation')
  // 图标坐标在模块里是常量 + 模板插值，锚常量与插值点（源文本断言，非运行值）。
  assert.match(dmgModule, /DMG_WINDOW = \{ width: 540, height: 380 \}/,
    'the Finder window size must stay pinned to the background image size')
  assert.match(dmgModule, /DMG_ICON_POSITIONS = \{ app: \{ x: 130, y: 220 \}, applications: \{ x: 410, y: 220 \} \}/,
    'the Finder layout must pin both icon positions (electron-builder default contents)')
  assert.match(dmgModule, /set position of item "\$\{appName\}\.app" of container window to \$\{appPos\}/,
    'the Finder layout script must place the app icon')
  assert.match(dmgModule, /set position of item "\$\{DMG_APPLICATIONS_LINK\}" of container window to \$\{appsPos\}/,
    'the Finder layout script must place the Applications shortcut')
  assert.match(dmgModule, /'-format', 'UDRW'/,
    'Finder needs a writable intermediate image to write .DS_Store')
  assert.match(dmgModule, /'-format', 'ULFO'/,
    'the distribution image must use the macOS LZFSE format')
  const dmgBackground = new URL('../../../macos/resources/dmg-background.tiff', import.meta.url)
  assert.ok(existsSync(dmgBackground), 'the in-repo dmg background asset must exist (nothing else paints the drag cue)')
  // 双 rep TIFF（electron-builder 同款 540×380@72dpi + 1080×760@144dpi）：钉 TIFF magic
  //（「II*\0」/「MM\0*」+ 非空，big-endian 源模板，两种字节序都接受），防资产被误换成 1x PNG。
  const dmgBackgroundBytes = readFileSync(dmgBackground)
  assert.ok(dmgBackgroundBytes.length > 1024, 'the dmg background asset must not be an empty placeholder')
  assert.ok(
    (dmgBackgroundBytes[0] === 0x49 && dmgBackgroundBytes[1] === 0x49)
    || (dmgBackgroundBytes[0] === 0x4d && dmgBackgroundBytes[1] === 0x4d),
    'the dmg background must stay a TIFF (multi-representation asset, not a 1x PNG)')
  // Fail-closed verification of the UPLOADED blobs, not only the staged .app.
  assert.ok(
    swiftBuild.split('\n').some((line) => line.trim() === 'node scripts/release/preflight/release-artifacts.mjs "$VERSION" --check-dir macos/release'),
    'release-artifacts must be a real consumer so its collision assertion observes the real tag names')
  assert.ok(swiftBuild.includes('ditto -x -k "${BASE}.zip" "$EXTRACT"'),
    'without the Sparkle cache, the zip being uploaded must be extracted (P4)')
  assert.match(swiftBuild, /ZIP_CACHE_KEY="\$\(shasum -a 256 "\$\{BASE\}\.zip"/,
    'the extraction cache lookup must use the bytes of the exact published ZIP')
  assert.ok(swiftBuild.includes('codesign --verify --deep --strict --verbose=2 "$ZIP_APP"'),
    'codesign --verify must run on the app inside the zip')
  assert.ok(swiftBuild.includes('spctl --assess --type execute --verbose=4 "$ZIP_APP"'),
    'spctl must assess the app inside the zip')
  assert.ok(swiftBuild.includes('lipo -archs "$APP/Contents/MacOS/dsh-chamber"'),
    'the .app binary architecture must be asserted')
  // 单 Node 裁决（swift-impl-contract §2.3/§2.5）：装配内唯一 Node = primary-runtime
  // payload 的 node（不重命名、无 dsh-chamber-helper）；office 资产与 payload 元数据
  // 同属装配面结构断言；上传 zip 内的 .app 也要复核 node 架构。
  assert.ok(swiftBuild.includes('test -x "$APP/Contents/Resources/sidecar/primary-runtime/dependencies/node/bin/node"'),
    'the payload node (the single Node, no helper) must be executable inside the .app')
  assert.ok(swiftBuild.includes('test -f "$APP/Contents/Resources/sidecar/primary-runtime/runtime.json"'),
    'the packaged primary-runtime must carry its runtime.json metadata')
  assert.ok(swiftBuild.includes('test -f "$APP/Contents/Resources/sidecar/office-skills/office/SKILL.md"'),
    'the packaged office-skills assets must ship with the native app')
  assert.ok(swiftBuild.includes('lipo -archs "$APP/Contents/Resources/sidecar/primary-runtime/dependencies/node/bin/node"'),
    'the payload node architecture must be asserted')
  assert.ok(swiftBuild.includes('lipo -archs "$ZIP_APP/Contents/Resources/sidecar/primary-runtime/dependencies/node/bin/node"'),
    'the payload node architecture must be asserted inside the uploaded zip .app too')
  assert.doesNotMatch(swiftBuild, /dsh-chamber-helper/,
    'the single-Node ruling removed dsh-chamber-helper from the native release leg')
  // Closure: the .app must carry the sidecar entrypoint, assembly package.json, the control-plane relative entry and all four host packages.
  assert.ok(swiftBuild.includes('test -f "$APP/Contents/Resources/sidecar/package.json"'))
  assert.ok(swiftBuild.includes('test -f "$APP/Contents/Resources/sidecar/dist/control-plane/index.js"'))
  // The loop's package list is pinned as an EXACT token set: a substring assertion would
  // stay green if a name gained a suffix (…-open-in → …-open-in-x). Exactness, not
  // mutation-proven text.
  const hostLoop = swiftBuild.match(/for HOST in ([^;]*); do/)
  assert.ok(hostLoop !== null, 'the closure check must iterate the host packages through $HOST')
  assert.deepEqual(
    (hostLoop?.[1] ?? '').replace(/\\\n\s*/g, ' ').trim().split(/\s+/).sort(),
    ['dsh-chamber-seed-archive-cleanup', 'dsh-chamber-seed-client-graph', 'dsh-chamber-seed-git-worktree', 'dsh-chamber-seed-open-in'],
    'the host-package loop list must be exactly the four shipped host packages')
  assert.ok(swiftBuild.includes('test -f "$APP/Contents/Resources/sidecar/dist/$HOST/dist/index.js"'),
    'the closure loop must test the per-host dist entry inside the .app')

  // ---------------------------------------------------------------- G16
  // G16 (release blocker): the appcast must run AFTER notarize/staple, because the formal
  // leg assembles with --no-zip --no-dmg: `test -f "$ZIP"` cannot see a zip that only exists
  // after stapling. It must follow the stapler step and sign the FINAL zip; otherwise a formal
  // release with SPARKLE_PRIVATE_KEY ships red or signs a stale, un-notarized zip.
  //
  // The beta appcast's enclosure must resolve to the ROLLING tag: the zip is only uploaded
  // to v<version>, so a version-fixed URL makes discovering beta.N+1 404. The load-bearing parts
  // pinned below are: (1) the beta generate_appcast
  // input dir holds ONLY beta-sourced archives (current beta zip + past beta zips as delta
  // baselines) — the stable zip is never copied there (two feeds in one dir + -o fails with
  // "multiple appcasts found"); (2) beta generation passes --download-url-prefix pinned to the
  // rolling download dir so every beta enclosure URL resolves there; (3) the rolling release — the
  // PUBLIC beta discovery surface — receives the current beta zip and its deltas BEFORE the
  // appcast, only after the fail-closed verification step; (4) the copied final item carries the
  // version-fixed releases/download/<stable-tag>/ prefix. The stable appcast is never published on
  // the rolling release; the refresh only pushes the final zip + stable deltas there (before
  // overwriting the rolling beta feed), while the stable feed keeps releases/latest/download.
  const appcastWorkflowStep = between(
    '      - name: Generate + sign the Sparkle appcast',
   ' - name: Verify native app + uploaded archives')
    .split('\n')
    .filter((line) => !/^[ \t]*#/.test(line))
    .join('\n')
  assert.match(appcastWorkflowStep, /bash scripts\/release\/feed\/build-native-appcast\.sh generate/)
  const appcastScript = readFileSync(new URL('../feed/build-native-appcast.sh', import.meta.url), 'utf8')
    .split('\n').filter(line => !/^\s*#/u.test(line)).join('\n')
  const appcastStep = appcastWorkflowStep + '\n' + appcastScript
  const verifyStep = between(
    '      - name: Verify native app + uploaded archives',
   ' - name: Upload native artifacts')
    .split('\n')
    .filter((line) => !/^[ \t]*#/.test(line))
    .join('\n')
  const uploadStep = between(
    '      - name: Upload native artifacts',
    '\n  finalize-release:')
    .split('\n')
    .filter((line) => !/^[ \t]*#/.test(line))
    .join('\n')
  const appcastIndex = swiftBuild.indexOf('Generate + sign the Sparkle appcast')
  const verifyIndex = swiftBuild.indexOf('Verify native app + uploaded archives')
  const uploadIndex = swiftBuild.indexOf('Upload native artifacts')
  assert.notEqual(appcastIndex, -1, 'the native leg must generate the Sparkle appcast')
  assert.ok(appcastIndex > zipWrite,
    'G16: the appcast must be generated AFTER the notarize/staple step (it signs the final stapled zip)')
  assert.ok(appcastIndex < uploadIndex, 'the appcast must be generated before the artifacts are uploaded')
  assert.match(appcastStep, /if: \$\{\{ github\.event\.inputs\.dry_run != 'true' \}\}/,
    'the appcast step is release-only: the dry run must skip it')
  assert.match(appcastStep, /::warning::SPARKLE_PRIVATE_KEY absent/,
    'a missing SPARKLE_PRIVATE_KEY must skip loudly, never publish an unsigned appcast')
  // Key gate: a keyless repo keeps the loud skip above; a repo with the PUBLIC key
  // configured but no private key ships a feed nobody signs — that arm must FAIL.
  assert.match(appcastStep, /::error::SPARKLE_PUBLIC_ED_KEY is configured but SPARKLE_PRIVATE_KEY is missing/,
    'public key without private key must fail closed, never ship a dead update chain')
  assert.match(appcastStep, /SPARKLE_PUBLIC_ED_KEY: \$\{\{ secrets\.SPARKLE_PUBLIC_ED_KEY \}\}/,
    'the appcast step must receive the public key so the inconsistent-key arm is reachable')
  assert.ok(appcastStep.includes('ZIP="${BASE}.zip"'),
    'the appcast must sign the final distribution zip path (BASE = the artifact basename)')
  const appcastZipGuard = appcastScript.indexOf('test -f "$ZIP"')
  const prepareGuard = appcastScript.indexOf('test -f "$APP/Contents/Info.plist"')
  const prepareEnd = appcastScript.indexOf('exit 0\nfi')
  assert.notEqual(appcastZipGuard, -1, 'the appcast must fail closed when the final zip is absent')
  assert.ok(appcastScript.indexOf('/bin/generate_appcast --ed-key-file') > appcastZipGuard,
    'the zip-existence guard must run BEFORE generate_appcast (no appcast without an artifact)')
  assert.ok(prepareGuard >= 0 && prepareGuard < appcastScript.indexOf('curl'))
  assert.ok(prepareEnd > prepareGuard && prepareEnd < appcastZipGuard,
    'prepare uses only signed app metadata, generation still requires the final stapled ZIP')

  // Beta releases are prereleases, so releases/latest/download never resolves for
  // them and a version-fixed URL would only show beta.N its own asset: the feed points at the
  // ROLLING tag/release asset, which also carries the archives the appcast references.
  assert.ok(swiftBuild.includes('https://github.com/${GITHUB_REPOSITORY}/releases/latest/download/appcast-swift.xml'),
    'the stable feed URL must stay unchanged')
  assert.ok(!swiftBuild.includes('/releases/download/v${VERSION}/appcast-swift-beta.xml'),
    'the beta feed must not be pinned to the version tag (beta.N could never see beta.N+1)')
  assert.ok(swiftBuild.includes('releases/download/${SPARKLE_BETA_ROLLING_TAG}/appcast-swift-beta.xml'),
    'beta builds must inject the rolling tag\'s beta appcast')
  assert.ok(swiftBuild.includes(`SPARKLE_BETA_ROLLING_TAG: ${NATIVE_BETA_ROLLING_TAG}`),
    'the rolling tag must be defined once (build-swift job env) and match release-artifacts.mjs')
  // 更新通道（design 25，纯用户偏好）：**两种通道的构建都注入两条 URL**
  // （stable + 滚动 beta）——运行期按设置页开关 / DSH_CHAMBER_UPDATE_CHANNEL 二选一，
  // 版本后缀不决定通道；SUFeedURL 仍是按通道选的发布链烤值。两条 URL 必须成对，
  // 且只能与 feed/公钥一起注入（build-swift-app 的 dry-run 对半配置 fail-closed），
  // 装配脚本必须真的解析/注入两条——否则发布腿传了也只是无声无息。
  const sparkleArgsLine = swiftBuild.split('\n').find((line) => line.includes('SPARKLE_ARGS=(--sparkle-feed'))
  assert.ok(sparkleArgsLine !== undefined, 'the Swift assembly step must build its Sparkle argv')
  assert.ok(sparkleArgsLine.includes('--sparkle-stable-feed "$SPARKLE_FEED_STABLE"'),
    'both channel builds must pass the stable feed URL (the runtime channel is a pure user preference)')
  assert.ok(sparkleArgsLine.includes('--sparkle-beta-feed "$SPARKLE_FEED_BETA"'),
    'both channel builds must pass the rolling beta feed URL (the runtime channel is a pure user preference)')
  assert.ok(sparkleArgsLine.includes('--sparkle-public-key "$SPARKLE_PUBLIC_ED_KEY"'),
    'the channel URL pair must be injected only together with the Sparkle feed/public-key pair')
  assert.ok(swiftAssembler.includes("'--sparkle-stable-feed'") && swiftAssembler.includes("'--sparkle-beta-feed'"),
    'build-swift-app must parse both --sparkle-stable-feed and --sparkle-beta-feed (otherwise the workflow argv throws unknown-argument)')
  assert.ok(swiftAssembler.includes('SPARKLE_STABLE_FEED_URL: options.sparkleStableFeed')
    && swiftAssembler.includes('SPARKLE_BETA_FEED_URL: options.sparkleBetaFeed'),
    'the assembler must inject both parsed channel feeds into Info.plist (DSHChamber*FeedURL)')

  // stable 与 beta 的收件目录/feed/上传面**完全分开**——generate_appcast 按
  // 归档内嵌 SUFeedURL 的文件名分组，两通道归档同目录 + -o 会直接失败 multiple appcasts found
  // （Sparkle 2.10.0 generate_appcast/Appcast.swift:45-62，本机复现）；而 delta 需要把本通道的
  // 历史归档放进同一个收件目录。staging 只取本通道归档、逐条精确文件名（绝不宽 glob）。
  assert.ok(appcastStep.includes('STAGE_DIR="/tmp/appcast-in-stable"')
    && appcastStep.includes('STAGE_DIR="/tmp/appcast-in-beta"'),
    'stable 与 beta 必须各有独立收件目录（同目录 + -o = multiple appcasts found）')
  assert.ok(appcastStep.includes('cp "$ZIP" "$STAGE_DIR/"'),
    '本版本的已签名 zip 必须被 stage 进本通道收件目录（S-36）')
  assert.ok(!appcastStep.includes('/tmp/appcast-in/'),
    '旧的两通道共用收件目录必须彻底消失')
  assert.ok(appcastStep.includes('--maximum-versions "$MAX_VERSIONS"')
    && appcastStep.includes('MAX_VERSIONS=1') && appcastStep.includes('MAX_VERSIONS=3'),
    'stable feed 只保留当前条目（MAX_VERSIONS=1），beta 保留最近 3 条')
  assert.ok(appcastStep.includes('--maximum-deltas "$DELTA_SOURCES"')
    && appcastStep.includes('DELTA_SOURCES="${SPARKLE_DELTA_SOURCES:-2}"'),
    'both channels must keep the default of 2 delta baselines')
  assert.doesNotMatch(appcastStep, /DEFAULT_DELTA_SOURCES|vars\.SPARKLE_DELTA_SOURCES/,
    'beta must not get a channel-specific delta default or repository-variable override')
  assert.match(appcastStep, /\[\[ "\$DELTA_SOURCES" =~ \^\[1-5\]\$ \]\]/,
    'delta 源数量必须被夹在 1..5（generate_appcast --maximum-deltas 上限）')
  assert.ok(appcastStep.includes('gh release list --repo "$GITHUB_REPOSITORY" --exclude-drafts --exclude-pre-releases'),
    'stable staging 必须从非 draft/非 prerelease 的历史 release 取归档')
  assert.match(appcastStep, /dsh-chamber-\[0-9\]\*-macos-arm64\.zip/,
    'stable 历史归档必须用精确命名匹配')
  assert.ok(appcastStep.includes('gh release download "$tag" --repo "$GITHUB_REPOSITORY" --pattern "$name" --dir "$STAGE_DIR" --clobber'),
    '历史归档必须逐条精确文件名下载进本通道收件目录')
  assert.match(appcastStep, /\[\[ "\$digest" == "\$\(cat "\$SIGNING_BASELINE\.sha256"\)" \]\] && cp -c/u,
    'the prefetched zip is eligible for delta staging only if the published asset digest still matches')
  assert.match(appcastStep, /grep -E '\^dsh-chamber-\[0-9\]\+/,
    'beta 历史归档必须从滚动 release 的资产列表按命名过滤')
  assert.ok(appcastStep.includes('sort -Vr'),
    'beta 历史归档必须按版本降序取最新若干')
  assert.ok(appcastStep.includes('[[ "$NAME" == "$CURRENT_NAME" ]] && continue'),
    '当前版本不能当作自己的 delta 基线')
  assert.ok(appcastStep.includes('STAGED_PREVIOUS') && appcastStep.includes('NEWEST_PREVIOUS_VERSION'),
    'staging 结果（条数与最新旧版本）必须进入 verify 门禁')
  assert.match(appcastStep,
    /VERIFY_ARGS\+=\(--expect-delta-from "\$NEWEST_PREVIOUS_VERSION" --expect-delta-count "\$STAGED_PREVIOUS"\)/,
    'staged 过旧归档时 verify 必须断言最新基线的 deltaFrom 且 delta 条数 ≥ staged 基线数'
    + '（只钉最新基线会让更旧的基线静默失去增量覆盖）')
  // Sparkle 会按「delta > 7/8 整包」规则主动放弃 delta
  // （Appcast.swift:360），只在缓存目录写 *.ignore、stdout 无提示。把「主动放弃」当成
  // 增量链退化会误红整个发布，所以必须区分两者：干净 CFFIXED_USER_HOME + 标记计数。
  assert.ok(appcastStep.includes('CFFIXED_USER_HOME="$DELTA_CACHE_HOME"')
    && appcastStep.includes('MARKER_DIR="$DELTA_CACHE_HOME/Library/Caches/Sparkle_generate_appcast"'),
    'generate_appcast 必须跑在干净的 CFFIXED_USER_HOME 下并从 Sparkle marker 目录统计放弃标记')
  assert.match(appcastStep, /if \[\[ "\$DECLINED_DELTAS" -eq 0 && "\$UNACCOUNTED_COUNT" -eq 0 \]\]; then/,
    '只有「没有任何放弃/丢失」时才允许要求全部基线都产出 delta（否则体积规则会误红正式发布）')
  assert.match(appcastStep, /EXPECTED_DELTAS=\$MATCHED_DELTAS/,
    '放弃/丢失之后，门禁只能要求「已核实的匹配数」（剩余基线仍要产出 delta）')
  assert.ok(appcastStep.includes('::warning::Sparkle 主动放弃 $DECLINED_DELTAS 个基线')
    && appcastStep.includes('这些基线走整包下载'),
    '主动放弃必须是 loud 警告（绝不静默）')
  assert.ok(appcastStep.includes('::warning::$UNACCOUNTED_COUNT 个基线因 delta 生成失败走整包'),
    'delta 生成失败也必须 loud 警告（与主动放弃分开报）')
  // 滚动 release 是公开面，重跑不许静默换字节——同名 beta zip 必须字节一致才允许
  // 覆盖（否则已发布 feed 的签名指向的字节变了，客户端先验签失败）。
  assert.ok(uploadStep.includes('REPUBLISH_ASSETS=') && uploadStep.includes('cmp -s "/tmp/republish-check/')
    && uploadStep.includes('::error::滚动 release 上已有同名 beta zip 但字节不同'),
    'beta 重跑必须先证明同名 zip 字节一致（或提示提升 beta 号），不许静默 clobber')

  // draft 上的 appcast 必须在 zip/delta 之后上传（「归档先于 feed」在
  // draft 面同样成立，不依赖「draft 不可见」的间接论证）。
  assert.ok(!appcastStep.includes('gh release upload "v${VERSION}" "macos/release/${APPCAST}"'),
    'appcast 步不许再往 draft 传 appcast（会先于归档落地）')
  assert.ok(uploadStep.includes('gh release upload "v${VERSION}" "macos/release/${APPCAST}" --clobber')
    && uploadStep.indexOf('gh release upload "v${VERSION}"') < uploadStep.indexOf('gh release upload "v${VERSION}" "macos/release/${APPCAST}"'),
    'draft appcast 必须在 dmg/zip（以及 delta）之后才上传')

  // 密钥门禁必须对称——私钥在而公钥缺同样 FAIL（否则会发布「带 appcast 但检查不到
  // 更新」的包，并在下一次发布把它当作产不出 delta 的基线）。
  assert.ok(appcastStep.includes('SPARKLE_PRIVATE_KEY is configured but SPARKLE_PUBLIC_ED_KEY is missing'),
    '私钥在而公钥缺必须 FAIL（镜像门禁；HAS_APPCAST 基线守卫只防旧包，不防新造出来的）')
  // 公钥与私钥不匹配时 generate_appcast 只打警告并把
  // 条目发成没有 sparkle:edSignature 的形状——必须在发布腿 FAIL，且脚本侧同时断言签名存在。
  assert.match(appcastStep, /does not match key EdDSA\|ignored, because it could not be signed/,
    '签名问题必须从 generate_appcast 输出里被识别')
  assert.ok(appcastStep.includes('::error::generate_appcast 报告 EdDSA 签名问题')
    && appcastStep.indexOf('::error::generate_appcast 报告 EdDSA 签名问题') < appcastStep.indexOf('DECLINED_DELTAS=0'),
    '签名问题必须在统计放弃标记之前 exit 1（否则"全部被放弃"会把发布放行）')
  // staged 归档必须带**与当前发布公钥一致**的 SUPublicEDKey（无公钥的旧 app 既不产
  // delta 也不写放弃标记；密钥轮换后的旧基线会让 generate_appcast 只打警告并发未签名条目）。
  assert.ok(appcastStep.includes('baseline_can_use_delta() {')
    && appcastStep.includes('plist_field() {')
    && appcastStep.includes('unzip -Z1 "$zip"')
    && appcastStep.includes('plutil -convert xml1 -o - -- -')
    && appcastStep.includes('[[ "$key" == "$SPARKLE_PUBLIC_ED_KEY" ]]')
    && appcastStep.includes('[[ "$branch" == "$CURRENT_MIN_SYSTEM" ]]')
    && !appcastStep.includes("grep -q 'SUPublicEDKey'")
    && !appcastStep.includes('unzip -p "$1" \'*Contents/Info.plist\''),
    'staged 归档必须解包检查**主 app** Info.plist 的 SUPublicEDKey 且与当前公钥一致（空值/取不到一律拒绝，'
    + '绝不用「键名存在」兜底），并与当前 app 同分支（branch point 不同会产出第二个 feed 条目）')
  assert.equal(appcastStep.split('baseline_can_use_delta "$STAGE_DIR/$NAME"').length - 1, 2,
    'stable 与 beta 两个 staging 循环都必须做 keyed/同分支基线过滤')
  assert.equal(appcastStep.split('STAGED_BUNDLES="$STAGED_BUNDLES $BUNDLE"').length - 1, 2,
    '两个循环都必须记录基线构建号（逐基线账目要用）')
  assert.equal(appcastStep.split('与已 staged 基线同构建号').length - 1, 2,
    '同构建号的历史包必须去重（否则逐基线账目会要求两个 deltaFrom）')
  // stable 收件目录必须显式拒绝 beta 命名（滚动 release 的 prerelease 标记一旦被清掉）。
  assert.ok(appcastStep.includes('dsh-chamber-[0-9]*-beta.*-macos-arm64.zip) ;;'),
    'stable staging glob 必须先排掉 beta 归档')
  // 被执行的三方工具链要 -f + 固定 SHA-256；私钥临时文件要 umask 077 + EXIT trap。
  assert.ok(appcastStep.includes('SPARKLE_TARBALL_SHA256=')
    && appcastStep.includes('curl -fsSL --retry 3 -o /tmp/sparkle.tar.xz')
    && appcastStep.includes('shasum -a 256 -c -'),
    'Sparkle tarball 必须校验固定 SHA-256 且 curl 用 -f')
  // 只断言「签名存在」挡不住密钥轮换后那个「任何公钥都
  // 验不过」的签名——验签必须真的用 Ed25519 公钥验归档字节，且公钥必须进到验签步。
  assert.equal(appcastStep.split('--signatures-dir "$STAGE_DIR" --public-key "$SPARKLE_PUBLIC_ED_KEY"').length - 1, 1,
    'the common final-feed verification must check the actual ZIP and delta bytes')
  assert.ok(uploadStep.includes('--signatures-dir /tmp/appcast-in-stable --public-key "$SPARKLE_PUBLIC_ED_KEY"'),
    'stable 刷新后的滚动 feed 验签必须真验（本版本 zip/delta 就在 /tmp/appcast-in-stable）')
  assert.ok(uploadStep.includes('SPARKLE_PUBLIC_ED_KEY: ${{ secrets.SPARKLE_PUBLIC_ED_KEY }}'),
    'upload 步必须注入公钥，否则刷新验签没有验签依据')

  // tarball 版本必须与 SwiftPM pin 锁步（否则升 Sparkle 时 URL/哈希会悄悄对不上）。
  const sparklePin = /releases\/download\/([0-9.]+)\/Sparkle-\1\.tar\.xz/.exec(appcastStep)
  assert.ok(sparklePin !== null, 'tarball URL 必须带版本号（与 SHA-256 一起构成 pin）')
  assert.ok(readFileSync(new URL('../../../macos/Package.resolved', import.meta.url), 'utf8')
    .includes(`"version" : "${sparklePin[1]}"`),
    `workflow 里的 Sparkle ${sparklePin[1]} 必须与 macos/Package.resolved 的 pin 一致`)
  // gh 的「缺失」文案有三种（release not found / no assets match / no assets to download），
  // 分类器必须大小写不敏感且三个都覆盖，否则首个 beta 会硬 FAIL。
  assert.equal(appcastStep.split("grep -qiE 'no assets (match|to download)|not found'").length - 1, 2,
    '两处 feed 读取都必须用覆盖三种缺省文案的、大小写不敏感的分类器')
  // 分类器本身要被真的执行到——只 pin 字符串等于没测。
  const classifierPattern = /grep -qiE '([^']+)' \/tmp\/(?:stable|rolling)-feed\.err/.exec(appcastStep)?.[1]
  assert.ok(classifierPattern, '必须能从 workflow 里取出分类器正则')
  const classifierMatches = (text) => new RegExp(classifierPattern, 'i').test(text)
  for (const text of ['release not found', 'no assets match the file pattern', 'no assets to download', 'gh: Not Found (HTTP 404)']) {
    assert.ok(classifierMatches(text), `必须把 "${text}" 判成「通道/资产不存在」`)
  }
  for (const text of ['gh: Bad credentials (HTTP 401)', 'dial tcp 1.2.3.4: i/o timeout', 'HTTP 502 Bad Gateway']) {
    assert.ok(!classifierMatches(text), `不得把 "${text}" 判成缺失（那是真实故障，必须 FAIL）`)
  }
  // 合并把旧 beta 条目并进来，但长度必须与 generate_appcast 的 --maximum-versions 同口径。
  assert.ok(appcastStep.includes('--beta-item-limit "$MAX_VERSIONS"'),
    'beta 合并必须传 --beta-item-limit（否则合并长度与 feed 生成口径不一致）')
  assert.ok(appcastStep.includes('umask 077') && appcastStep.includes("trap 'rm -f /tmp/ed-key.txt' EXIT"),
    'EdDSA 私钥文件必须 0600 且退出时清理（失败路径也要清）')
  // 逐基线账目——全部被放弃时 delta 门禁会退化成空断言，逐条归因仍然生效：
  // 每个基线必须有它自己的 delta 或标记，多 branch/多条 feed 的标记不能互相顶替。
  assert.ok(appcastStep.includes('for OLD in $STAGED_BUNDLES; do')
    && appcastStep.includes('grep -q "sparkle:deltaFrom=')
    && appcastStep.includes('${NEW_BUNDLE}-${OLD}.delta')
    && appcastStep.includes('::error::以下 staged 基线既没有 delta 也没有放弃标记'),
    '逐基线账目：每个 staged 基线必须有自己的 delta 或有 (新构建号, 它) 的放弃标记，否则点名 FAIL')
  // marker 只能数 cache 根目录的直接子项（Sparkle 把解包出的 app bundle 也放在同一棵 cache 树里，
  // 递归 find 会把 bundle 里任何 *.ignore 算成「放弃」，从而绕过账目门禁）。
  assert.ok(appcastStep.includes('MARKER_DIR="$DELTA_CACHE_HOME/Library/Caches/Sparkle_generate_appcast"')
    && appcastStep.includes('ls "$MARKER_DIR"/*"${NEW_BUNDLE}-${OLD}.delta"*.ignore'),
    '放弃标记必须落在 Sparkle marker 目录、并按 (新构建号, 基线) 精确归因'
    + '（不解包树递归、也不靠总数相减）')
  // 「delta 根本生成不出来」不算放弃标记，但逐基线账目要用它解释「既无 delta 又无标记」的差额；
  // 超出该差额的基线才是真丢失（fail-closed）。
  assert.ok(appcastStep.includes("CREATE_FAILURES=\"$(grep -c 'Could not create delta update'")
    && appcastStep.includes('if [[ "$UNACCOUNTED_COUNT" -gt "$CREATE_FAILURES" ]]; then'),
    'delta 生成失败必须作为「无标记但可解释」的差额，超出的基线才 FAIL')
  assert.ok(appcastStep.includes('无法统计 delta 生成失败条数'),
    '空字符串在算术里等于 0：统计失败必须是显式 ::error::，不许被当成「没有失败」')
  // 公开放入口必须良构，且合并只增不减——verify 只看「本版本条目 + final」，
  // 看不到 beta 条目被丢掉这类静默退化。
  assert.equal(appcastStep.split('xmllint --noout').length - 1, 2,
    '生成 feed 与合并 feed 都必须过 xmllint --noout（非良构 feed 会让 Sparkle 拒绝整个通道）')
  assert.ok(uploadStep.includes('xmllint --noout /tmp/appcast-stable-refresh-out/appcast-swift-beta.xml'),
    '刷新后的滚动 feed 同样要过良构校验')
  assert.ok(appcastStep.includes('FRESH_ITEMS=') && appcastStep.includes('MERGED_ITEMS=')
    && appcastStep.includes('::error::合并后条目数减少'),
    '合并必须只增不减：beta 条目丢失必须 FAIL')

  // 非 404 的探测/下载失败不得被当成「通道不存在」而静默跳过。
  assert.ok(appcastStep.includes('::error::读取 latest final $STABLE_TAG 的 appcast 失败（非 404/缺资产）')
    && appcastStep.includes('::error::读取滚动 beta feed 失败（非 404/缺资产）')
    && appcastStep.includes('/tmp/rolling-feed.err'),
    'beta 腿的两处 feed 读取必须保留 stderr 并区分 404/缺资产 与真实错误')
  assert.ok(uploadStep.includes('::error::探测 beta 滚动通道失败（非 404）')
    && uploadStep.includes('ROLLING_PROBE_ERR')
    && uploadStep.includes('releases/tags/${ROLLING_TAG}'),
    'stable 刷新必须把「滚动通道不存在（404）」与「探测失败（网络/鉴权）」分开，后者 fail-closed')
  assert.match(appcastStep, /\[\[ "\$CHANNEL" == "stable" \]\] && VERIFY_ARGS\+=\(--single-item\)/,
    'stable feed 必须恰好 1 个条目（历史条目会引用 releases/latest 上的死链）')
  // 变异测试暴露的死 flag 面：只钉 += 赋值不够，必须钉「调用点真的展开数组」与 guard 表达式，
  // 否则删掉 ${VERIFY_ARGS[@]+…}/{FINAL_ARGS[@]+…} 或把 guard 反向（-z），CI 依旧全绿。
  assert.match(appcastStep, /\[\[ "\$STAGED_PREVIOUS" -ge 1 && -n "\$NEWEST_PREVIOUS_VERSION" \]\]/,
    'delta 期望只在 staged ≥1 且有最新旧版本号时启用（guard 反向突变必须被抓）')
  const mergeVerify = appcastScript.indexOf('node scripts/release/feed/verify-native-appcast.mjs')
  assert.equal(appcastScript.split('node scripts/release/feed/verify-native-appcast.mjs').length - 1, 1,
    'verify the final archive bytes once for either release channel')
  assert.ok(mergeVerify > appcastScript.indexOf('mv "/tmp/appcast-out/${APPCAST}.merged"')
    && mergeVerify < appcastScript.indexOf('cp "/tmp/appcast-out/${APPCAST}"'),
    'the shared verification must run after a beta merge and before the feed is staged for upload')
  assert.ok(appcastScript.indexOf('repos/${GITHUB_REPOSITORY}/releases/latest')
    < appcastScript.indexOf('> "$STAGE_DIR/.prepared"'), 'snapshot the public feeds during notarization')
  assert.doesNotMatch(appcastWorkflowStep, /GH_TOKEN:/u, 'appcast generation needs no GitHub authentication')
  assert.match(appcastScript.slice(mergeVerify), /--signatures-dir "\$STAGE_DIR" --public-key "\$SPARKLE_PUBLIC_ED_KEY"/u)
  assert.ok(appcastStep.includes('${FINAL_ARGS[@]+"${FINAL_ARGS[@]}"} ${VERIFY_ARGS[@]+"${VERIFY_ARGS[@]}"}'),
    'beta 合并路径的 verify 调用必须同时展开 FINAL_ARGS 与 VERIFY_ARGS')
  // beta feed 的 final 条目从**已发布 stable feed** 复制，绝不把 stable
  // zip 放进 beta 收件目录；取不到 stable feed 时保留上次滚动 feed 的 final 条目。
  assert.ok(appcastStep.includes('node scripts/release/feed/merge-native-feed.mjs'),
    'S-23：beta feed 的 final 条目必须由 merge-native-feed 从已发布 stable feed 复制')
  assert.ok(appcastStep.includes('FINAL_ARGS+=(--expect-final-item)')
    && appcastStep.includes('"$MERGE_OUTPUT" == *"finalItem=0"*'),
    'G42：只有合并结果真的带 final 条目才要求 --expect-final-item（尚无 keyed final 时 loud 降级，绝不阻塞 beta）')
  assert.ok(appcastStep.includes('HAS_APPCAST="true"')
    && appcastStep.includes('has no appcast-swift.xml (当时未配置 Sparkle 密钥) — 不作 delta 基线'),
    '没有 appcast 的旧 stable 发布不得作 delta 基线：其 app 可能产不出 delta（verify 会误红）或内嵌别的 feed')
  const nativeStableHead = NATIVE_STABLE_ZIP_PATTERN.split('*')[0]
  const nativeStableTail = NATIVE_STABLE_ZIP_PATTERN.split('*')[1]
  assert.ok(appcastStep.includes(`${nativeStableHead}[0-9]*${nativeStableTail}`),
    'stable staging glob 必须是 NATIVE_STABLE_ZIP_PATTERN 的数字起始特化（同头同尾，避免两处各自漂移）')
  assert.ok(appcastStep.includes('releases/download/${STABLE_TAG}/'),
    'final 条目必须改挂版本固定前缀：releases/latest 会被后续正式版移走 ⇒ S-36 404')
  assert.match(appcastStep, /gh release download "\$STABLE_TAG" --repo "\$GITHUB_REPOSITORY" --pattern 'appcast-swift\.xml'/,
    'final 条目从最新正式版的 appcast 复制（不再下载 stable zip）')
  assert.ok(appcastStep.includes('repos/${GITHUB_REPOSITORY}/releases/latest'),
    'final feed 必须来自 /releases/latest（绝不含 prerelease/draft）')
  assert.match(appcastStep, /if STABLE_TAG="\$\(gh api/,
    'the /releases/latest lookup must distinguish 404 (no final release) from real failures')
  assert.match(appcastStep, /elif grep -q 'Not Found' \/tmp\/stable-latest\.err/,
    'only an explicit 404 may be treated as "no final release yet"')
  assert.match(appcastStep, /::error::解析 \/releases\/latest 失败（非 404）/,
    'a non-404 latest-release resolution failure must fail closed')
  assert.match(appcastStep, /node scripts\/release\/feed\/verify-native-appcast\.mjs "\$VERSION" "\/tmp\/appcast-out\/\$\{APPCAST\}"/,
    'the signed appcast must be proven to carry this version before it is uploaded')

  // Generation: exactly one generate_appcast call — no prefix for stable, the rolling prefix
  // for beta (the guarded bash-3.2 array expansion keeps the stable command byte-identical).
  assert.equal(appcastStep.split('/tmp/sparkle-bin/bin/generate_appcast --ed-key-file /tmp/ed-key.txt').length - 1, 1,
    'exactly one generate_appcast invocation can sign a release')
  assert.match(appcastScript, /--ed-key-file - --versions __chamber_cache_only__ --maximum-deltas 0 --verbose/,
    'the historical extraction pass must use an isolated placeholder and select no release version')
  assert.ok(appcastStep.includes('PREFIX_ARGS=()'),
    'the prefix array must start empty (stable generation passes no flag)')
  const prefixAssign = appcastStep.indexOf('PREFIX_ARGS=(--download-url-prefix')
  assert.notEqual(prefixAssign, -1, 'the beta branch must assign the rolling download prefix')
  assert.ok(
    appcastStep.lastIndexOf('if [[ -n "$ROLLING_TAG" ]]; then', prefixAssign) !== -1
    && appcastStep.lastIndexOf('if [[ -n "$ROLLING_TAG" ]]; then', prefixAssign) < prefixAssign,
    'the prefix assignment must sit inside the beta-only branch (stable never gets one)')
  assert.ok(appcastStep.includes('--download-url-prefix "https://github.com/${GITHUB_REPOSITORY}/releases/download/${ROLLING_TAG}/"'),
    'the prefix must be the rolling download dir (trailing slash)')
  assert.ok(appcastStep.includes('${PREFIX_ARGS[@]+"${PREFIX_ARGS[@]}"}'),
    'the optional prefix must use the bash-3.2-guarded array expansion')
  assert.ok(swiftBuild.includes('gh release upload "v${VERSION}" "macos/release/${APPCAST}" --clobber'),
    'the channel appcast must actually be uploaded to the draft release')
  // Sparkle's -o takes the output FILE, not a directory ("Is a directory" / "The file
  // appcast-out couldn't be opened"), so pin the file form against silent regression.
  assert.ok(appcastStep.includes('-o "/tmp/appcast-out/${APPCAST}" "$STAGE_DIR"'),
    'the appcast must be written to an explicit channel-named .xml file path (-o takes a filename)')
  assert.doesNotMatch(appcastStep, /-o \/tmp\/appcast-out /,
    'passing a directory to -o fails at runtime (Sparkle expects a file path)')
  assert.ok(uploadStep.includes('-o /tmp/appcast-stable-refresh-out/appcast-swift-beta.xml'),
    'the stable refresh must write the merged rolling feed under its exact asset name')
  assert.match(
    swiftBuild,
    /if \[\[ "\$VERSION" == \*-\* \]\]; then\n\s+SPARKLE_FEED="\$SPARKLE_FEED_BETA"\n\s+else\n\s+SPARKLE_FEED="\$SPARKLE_FEED_STABLE"\n\s+fi/,
    'the feed must be selected from the release channel (beta vs stable)')
  assert.ok(swiftBuild.includes('--sparkle-feed "$SPARKLE_FEED"'),
    'the build must inject the selected feed, not a hard-coded URL')
  assert.ok(
    appcastStep.includes('APPCAST="appcast-swift-beta.xml"') && appcastStep.includes('APPCAST="appcast-swift.xml"'),
    'the appcast output name must be channel-selected to match the injected feed')

  // Rolling publish happens in the POST-verify upload step: archives first, then the appcast
  // that references them. The probe/create-if-absent guard keeps the same rule (prerelease → never
  // releases/latest); the stable branch never publishes its own appcast there — only the
  // refresh writes to the rolling release, and it does so after the archives.
  assert.match(appcastStep, /ROLLING_TAG=""/,
    'the stable branch must not touch the rolling release (only beta republishes it)')
  assert.doesNotMatch(appcastStep, /gh release upload "\$ROLLING_TAG"/,
    'S-36: the public rolling publish must not run before the fail-closed verify step')
  assert.match(verifyStep, /spctl --assess --type execute --verbose=4 "\$ZIP_APP"/,
    'the fail-closed executable assessment must be part of the step that precedes the rolling publish')
  assert.ok(appcastIndex < verifyIndex && verifyIndex < uploadIndex,
    'order must be generate/sign → verify uploaded blobs → rolling publish + draft upload')
  assert.match(uploadStep, /if \[\[ "\$VERSION" == \*-\* \]\]; then/,
    'only a beta release republishes the rolling channel')
  assert.match(uploadStep, /ROLLING_TAG="\$\{SPARKLE_BETA_ROLLING_TAG\}"/,
    'the beta upload step must select the rolling tag from the job env')
  assert.match(uploadStep, /gh release view "\$ROLLING_TAG" --repo "\$GITHUB_REPOSITORY"/,
    'the rolling release must be probed before creating it')
  assert.match(uploadStep, /gh release create "\$ROLLING_TAG"/,
    'the rolling release/tag must be created when absent')
  assert.ok(
    uploadStep.indexOf('gh release view "$ROLLING_TAG"') < uploadStep.indexOf('gh release create "$ROLLING_TAG"'),
    'the create must be guarded by the existence probe')
  assert.match(uploadStep, /--prerelease/,
    'the rolling release must be a prerelease so releases/latest stays on stable')
  assert.ok(uploadStep.includes('STAGED_ZIP="/tmp/appcast-in-beta/$(basename "${BASE}.zip")"'),
    'the appcast-referenced beta zip must be located by its exact basename in the beta staging dir')
  assert.ok(uploadStep.includes('gh release upload "$ROLLING_TAG" "$STAGED_ZIP" --clobber'),
    'the current beta zip must be published to the rolling release (it is the beta enclosure)')
  assert.ok(uploadStep.includes('for ARCHIVE in /tmp/appcast-in-beta/*.delta; do'),
    'delta archives the appcast references must be published to the rolling release (S-36)')
  assert.ok(
    uploadStep.indexOf('gh release upload "$ROLLING_TAG" "$STAGED_ZIP" --clobber')
    < uploadStep.indexOf('gh release upload "$ROLLING_TAG" "$BETA_APPCAST" --clobber'),
    'archives must be published BEFORE the appcast that references them')
  assert.ok(
    uploadStep.indexOf('for ARCHIVE in /tmp/appcast-in-beta/*.delta; do')
    < uploadStep.indexOf('gh release upload "$ROLLING_TAG" "$BETA_APPCAST" --clobber'),
    'delta 归档必须先于引用它的 appcast 上传（S-36：delta enclosure 不留 404）')
  assert.ok(!uploadStep.includes('/tmp/appcast-in/'),
    '旧的两通道共用收件目录必须彻底消失（历史 beta zip 已在滚动 release 上，不重复上传）')
  assert.match(uploadStep, /::error::appcast 引用的 beta zip 不在收件目录/,
    'an appcast whose staged zip vanished must fail closed, never publish a 404 enclosure')
  // Key gate, both arms in the UPLOAD step too: the keyless repo keeps the loud
  // skip, but a CONFIGURED private key with a missing appcast must never be silently skipped.
  assert.match(uploadStep, /::warning::beta appcast 缺失（SPARKLE_PRIVATE_KEY 未配置）/,
    'a missing SPARKLE_PRIVATE_KEY stays a loud skip (release still ships)')
  assert.match(uploadStep, /::error::SPARKLE_PRIVATE_KEY 已配置但 \$BETA_APPCAST 缺失/,
    'a configured key with no beta appcast must fail closed, never skip the rolling publish')

  // A FINAL release also refreshes the rolling beta appcast, so a beta client discovers
  // the final version even when the final ships after the last beta (the native analog of
  // Electron's latest.yml fallback). stable 与 beta 的收件目录/feed 分开，刷新用
  // 「已发布滚动 feed 的 beta 条目 + 本次 stable final 条目」合并（不重跑 generate_appcast：
  // 两通道归档同目录 + -o 会 multiple appcasts found）。刷新 gated on 滚动 release 存在且本次
  // stable appcast 已生成；stable appcast 本身绝不被改写。
  assert.ok(uploadStep.includes('STABLE_APPCAST="macos/release/appcast-swift.xml"'),
    'the stable branch must gate the rolling refresh on the generated stable appcast')
  assert.match(uploadStep, /::warning::stable appcast 缺失（SPARKLE_PRIVATE_KEY 未配置）/,
    'a missing stable appcast (no private key) must skip the refresh loudly, never red the release')
  assert.match(uploadStep, /::error::SPARKLE_PRIVATE_KEY 已配置但 \$STABLE_APPCAST 缺失/,
    'a configured key with no stable appcast must fail closed, never skip the refresh silently')
  assert.ok(uploadStep.includes('node scripts/release/feed/merge-native-feed.mjs'),
    'the refresh must merge the published rolling feed with the new stable final item')
  assert.ok(uploadStep.includes('gh release download "$ROLLING_TAG" --repo "$GITHUB_REPOSITORY"')
    && uploadStep.includes("--pattern 'appcast-swift-beta.xml' --dir /tmp/rolling-feed --clobber"),
    'the refresh must read the published rolling feed (beta items are its only source)')
  assert.match(uploadStep, /::warning::滚动通道存在但缺少 appcast-swift-beta\.xml——本次跳过 beta 通道刷新/,
    'G42：滚动 release 在却缺 feed = beta 通道损坏——loud 跳过刷新（beta 客户端在下一个 beta 合并时看到 final），绝不用它阻塞正式发布')
  assert.match(uploadStep, /if gh release download "\$ROLLING_TAG" --repo "\$GITHUB_REPOSITORY" \\\n\s+--pattern 'appcast-swift-beta\.xml' --dir \/tmp\/rolling-feed --clobber; then/,
    '刷新必须在下载成功分支里做（缺 feed 走 warning 分支，而不是先合并再失败）')
  assert.ok(!uploadStep.includes('BETA_ZIP_NAME=') && !uploadStep.includes('sort -V'),
    'the refresh must no longer download the newest beta zip (beta items come from the feed)')
  assert.doesNotMatch(uploadStep, /generate_appcast/,
    'the refresh must not re-run generate_appcast (two feeds + -o = multiple appcasts found)')
  assert.ok(uploadStep.includes(
    '--download-url-prefix "https://github.com/${GITHUB_REPOSITORY}/releases/download/${ROLLING_TAG}/"'),
    'the refreshed rolling appcast must rewrite the final item onto the rolling download prefix')
  // Content gate: the merged feed must carry this final version (and keep the beta
  // items) — test -f alone proves nothing.
  assert.ok(uploadStep.includes('--signatures-dir /tmp/appcast-in-stable --public-key "$SPARKLE_PUBLIC_ED_KEY" --expect-final-item'),
    'the merged rolling feed must be proven to carry this final version before upload')
  assert.ok(uploadStep.includes('/tmp/appcast-stable-refresh-out/appcast-swift-beta.xml'),
    'the refreshed feed must be uploaded under the exact SUFeedURL asset name')
  // 归档先于 feed：final zip 与 stable delta 先落到滚动 release（合并后的 final 条目 URL 指向滚动前缀）。
  assert.ok(uploadStep.includes('gh release upload "$ROLLING_TAG" "${BASE}.zip" --clobber'),
    'the final zip must land on the rolling release before the merged feed references it')
  assert.ok(uploadStep.includes('for ARCHIVE in /tmp/appcast-in-stable/*.delta; do'),
    'the final item deltas must be published too (merged enclosure URLs point at them)')
  assert.ok(
    uploadStep.indexOf('gh release upload "$ROLLING_TAG" "${BASE}.zip" --clobber')
    < uploadStep.indexOf('gh release upload "$ROLLING_TAG" /tmp/appcast-stable-refresh-out/appcast-swift-beta.xml --clobber'),
    'the refresh must publish archives before the merged feed')
  assert.ok(
    uploadStep.indexOf('gh release upload "$ROLLING_TAG" "$ARCHIVE" --clobber', uploadStep.indexOf('STABLE_APPCAST='))
    < uploadStep.indexOf('gh release upload "$ROLLING_TAG" /tmp/appcast-stable-refresh-out/appcast-swift-beta.xml --clobber'),
    '刷新步的 delta 归档同样必须先于合并 feed 上传（S-36）')
  // stable feed 自己的 delta 也必须随 draft 上传（enclosure 指向 releases/latest/download/<delta>）。
  assert.ok(uploadStep.includes('gh release upload "v${VERSION}" "$ARCHIVE" --clobber'),
    'the stable deltas must be uploaded to the draft release before finalize')

  // G29: a reused output dir can hold older versions side by side (0.3.1 + 0.3.2-beta.1
  // reproduced locally), so the leg never globs — every reference and the upload are exact paths.
  assert.doesNotMatch(swiftBuild, /macos\/release\/\*\.(dmg|zip)/,
    'the native leg must never glob macos/release for dmg/zip')
  assert.ok(swiftBuild.includes('test -f "${BASE}.dmg"') && swiftBuild.includes('test -f "${BASE}.zip"'),
    'the verify step must assert the exact artifact names')
  assert.ok(swiftBuild.includes('"${BASE}.dmg" "${BASE}.zip" --clobber'),
    'the upload must name exactly the manifest artifacts (no stale sibling swept in)')

  // macOS and Linux Electron were both removed (2026-12): macOS ships only the
  // Swift native shell and Electron is Windows-only.
  assert.equal(workflow.includes('build-macos'), false,
    'macOS Electron was removed; release.yml must not define or reference a build-macos job')
  assert.equal(workflow.includes('build-linux'), false,
    'Linux Electron was removed; release.yml must not define or reference a build-linux job')
  assert.doesNotMatch(workflow, /latest-linux\.yml|beta-linux\.yml|--linux\b/u,
    'Linux Electron feeds and packaging flags must not remain in release.yml')

  for (const build of [windowsBuild]) {
    assert.match(build, /electron-builder\.beta\.yml/)
    assert.match(build, /VERSION.*\*-\*/s)
    assert.match(build, /if \[\[ "\$DRY_RUN" == "true" \]\]/)
    assert.match(build, /unset .*GH_TOKEN/)
  }
  assert.match(windowsBuild, /CSC_LINK: \$\{\{ env\.SIGN_WINDOWS == 'true' && secrets\.WIN_CSC_LINK \|\| '' \}\}/,
    'the Windows leg must expose the optional Authenticode CSC_LINK position')
  assert.match(windowsBuild, /CSC_KEY_PASSWORD: \$\{\{ env\.SIGN_WINDOWS == 'true' && secrets\.WIN_CSC_KEY_PASSWORD \|\| '' \}\}/,
    'the Windows leg must expose the optional Authenticode CSC_KEY_PASSWORD position')
  assert.match(windowsBuild, /WIN_CSC_PUBLISHER_NAME: \$\{\{ secrets\.WIN_CSC_PUBLISHER_NAME \}\}/,
    'the Windows leg must expose the optional app-update.yml publisherName override')
  assert.match(windowsBuild, /--config\.win\.forceCodeSigning=true/,
    'signed Windows builds must force code signing verification so electron-builder writes app-update.yml publisherName')
  assert.match(windowsBuild, /--config\.win\.signtoolOptions\.publisherName=/,
    'an explicit publisherName must be injectable for the signed Windows release leg')
  assert.match(windowsBuild, /WINDOWS_SIGNED: \$\{\{ steps\.package-windows\.outputs\.signed \}\}/,
    'the Windows verify step must know whether the build was signed')
  assert.match(windowsBuild, /verify-windows-pack\.mjs packages\/desktop\/release\/win-unpacked/,
    'the Windows release verify step must run the shared win-unpacked verifier')
  assert.match(windowsBuild, /--signed --verify-signer/,
    'signed Windows builds must verify the Authenticode signer against app-update.yml publisherName')
  assert.match(windowsBuild, /VERIFY_ARGS=\(--unsigned\)/,
    'unsigned builds verify the unsigned publisherName policy')
  assert.match(windowsBuild, /formal Windows release requires WIN_CSC_LINK and WIN_CSC_KEY_PASSWORD/,
    'a required signature cannot silently fall back to an unsigned release')
  assert.match(windowsBuild, /SIGN_WINDOWS: \$\{\{ needs\.create-release\.outputs\.sign_windows \}\}/)
  assert.match(windowsBuild, /Windows signing preflight\n\s+if: env\.SIGN_WINDOWS == 'true'/)
  assert.match(windowsBuild, /if \[\[ "\$WINDOWS_SIGNED" != "\$SIGN_WINDOWS" \]\]; then[\s\S]*?exit 1/,
    'the packaged app must match the signing decision made before draft creation')
  assert.match(windowsBuild, /--installer "\$INSTALLER"/,
    'signed verification must include the NSIS installer that electron-updater checks after download')
  assert.match(windowsBuild, /- name: Windows signing preflight/,
    'build-windows must run a lightweight signing preflight before packaging')
  assert.ok(windowsBuild.indexOf('Windows signing preflight') < windowsBuild.indexOf('Build and package Windows app'),
    'the signing preflight must run before the package build')
  assert.match(windowsBuild, /windows-signing-preflight\.mjs/)
  assert.match(windowsBuild, /--config\.win\.artifactName='dsh-chamber-electron-\$\{version\}-\$\{arch\}-unsigned\.\$\{ext\}'/,
    'dry-run builds must pass the unsigned artifactName override; the package default must stay usable locally')
  assert.doesNotMatch(windowsBuild, /DSH_CHAMBER_ARTIFACT_SUFFIX/,
    'artifactName must not require an unset env macro for the local default command')
  assert.match(windowsBuild, /DSH_CHAMBER_BUILD_COMMIT: \$\{\{ github\.sha \}\}/,
    'the Windows build must record the commit SHA in runtime traceability')
  assert.match(windowsBuild, /DSH_CHAMBER_BUILD_DIRTY: 'false'/,
    'release Windows builds must record a clean working tree')
  assert.match(windowsBuild, /DSH_CHAMBER_BUILD_COMMIT: \$\{\{ github\.sha \}\}[\s\S]*verify-windows-pack\.mjs/,
    'the Windows verify step must check the recorded commit against github.sha')
  assert.match(windowsBuild, /dsh-chamber-electron-\$\{VERSION\}-x64\$\{SUFFIX\}\.exe/,
    'release verification must select the exact versioned installer instead of a glob')
  assert.doesNotMatch(windowsBuild, /ls packages\/desktop\/release\/\*\.exe/,
    'release verification must not select an installer through ls|head')
  assert.match(windowsBuild, /- name: Windows packaged runtime smoke/,
    'build-windows must run the packaged Python runtime smoke after signing/verification')
  assert.match(windowsBuild, /windows-runtime-smoke\.mjs/)
  assert.match(windowsBuild, /WIN_CSC_THUMBPRINT: \$\{\{ secrets\.WIN_CSC_THUMBPRINT \}\}/,
    'signed verification must pass the optional expected signing thumbprint')
  assert.match(createJob, /prerelease: \$\{\{ contains\(steps\.get_version\.outputs\.version, '-'\) \}\}/,
    'beta (version contains -) must create a GitHub prerelease; stable must not')
  assert.match(windowsBuild, /unset [^\n]*CSC_LINK[^\n]*CSC_KEY_PASSWORD/,
    'a dry-run Windows build must strip signing credentials')
  assert.match(windowsBuild, /prepare-python-payload\.mjs --target win-x64/,
    'the Windows leg prepares the win-x64 primary-runtime payload before packaging')
  assert.match(windowsBuild, /prepare-python-payload\.mjs --verify[\s\S]*?win-unpacked\/resources\/primary-runtime/,
    'the Windows leg verifies the packaged primary-runtime payload fail-closed')
  assert.match(windowsBuild, /prepare-office-assets\.mjs --verify[\s\S]*?win-unpacked\/resources\/office-skills/,
    'the Windows leg verifies the packaged office-skills assets fail-closed')
  assert.match(windowsBuild, /beta\.yml/)
  assert.match(windowsBuild, /latest\.yml/)
  assert.match(workflow, /make_latest=false/)
  assert.match(workflow, /make_latest=true/)
  // finalize-release carries BOTH: the draft (create-release) and the full
  // validation job — the split lets the build legs start early without letting the
  // publish path skip the heavy suite.
  assert.match(workflow, /needs: \[validation, create-release, build-gateway, build-windows, build-swift\]/)
  const finalizeJob = jobBlock(workflow, 'finalize-release')
  assert.match(finalizeJob, /needs\.build-windows\.result == 'success'/,
    'finalize-release must require the active Windows Electron leg to succeed')
  assert.match(finalizeJob, /needs\.build-gateway\.result == 'success'/,
    'finalize-release must require the gateway tarball leg to succeed, not merely tolerate it')
  assert.doesNotMatch(finalizeJob, /needs\.build-gateway\.result != 'failure'/,
    'a skipped build-gateway leg must never publish without its tarball')
  assert.doesNotMatch(finalizeJob, /needs\.build-macos\.result/,
    'macOS Electron was removed; finalize-release must not reference a build-macos leg')
  assert.doesNotMatch(finalizeJob, /needs\.build-linux\.result/,
    'Linux Electron was removed; finalize-release must not reference a build-linux leg')
  // The release path validates itself because a tag push runs ci.yml and release.yml in
  // PARALLEL — publishing an untested commit must be impossible. The list below must therefore
  // track ci.yml's gate set, including the gates only ci.yml runs (design-token conformance,
  // upgrade tooling, the third-party-notices diff, desktop packaging sub-builds,
  // the upstream-touchpoint registry/C8 gate).
  // ---------------------------------------------------------------- mechanical alignment contract
  // The contract is derived FROM ci.yml — every gate command the push path runs must appear
  // in release validation, or be listed in EXEMPT with the reason and where its coverage
  // lives instead.
  const ciWorkflow = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const ciTestJob = jobBlock(ciWorkflow, 'test-linux-checks')
  const ciBuildJob = jobBlock(ciWorkflow, 'test-linux-build')
  const ciPackageJob = jobBlock(ciWorkflow, 'test-packages')
  const ciLinuxStatusJob = jobBlock(ciWorkflow, 'test')

  /** Root manifest scripts, so 'pnpm run x' and its node command compare equal. */
  const rootScriptCommands = JSON.parse(
    readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).scripts

  /** Canonical spelling of one gate command: a root script resolves to its node command. */
  function canonicalRun(command) {
    const match = /^pnpm run ([A-Za-z0-9:_-]+)$/u.exec(command)
    const script = match === null ? undefined : rootScriptCommands[match[1]]
    return typeof script === 'string' && script.startsWith('node ') ? script.trim() : command
  }

  /** Every gate command a job runs: `run:` blocks, inline or multi-line. */
  function gateCommands(jobText) {
    const commands = new Set()
    for (const raw of jobText.split('\n')) {
      let line = raw.trim()
      if (line === '' || line.startsWith('#')) continue
      line = line.replace(/^-\s+/, '').replace(/^run:\s*/, '')
        .replace(/^node scripts\/lib\/test-ram\.mjs /u, '')
      if (['|', '>', '|-', '>-'].includes(line)) continue
      for (const [pattern, normalize] of [
        [/^pnpm run ([A-Za-z0-9:_-]+)/, match => `pnpm run ${match[1]}`],
        [/^pnpm --filter (\S+) run ([A-Za-z0-9:_-]+)/, match => `pnpm --filter ${match[1]} run ${match[2]}`],
        [/^node (scripts\/gates\/runners\/run-checks\.mjs (?:tests(?: --remote-state)?|typecheck))(?: --shard "\$PACKAGE_SHARD\/\d+")?$/u, match => `node ${match[1]}`],
        [/^node (scripts\/[^\s]+\.mjs)/, match => `node ${match[1]}`],
        [/^(git diff --exit-code -- [^\s]+)/, match => match[1]],
      ]) {
        const match = line.match(pattern)
        if (match) { commands.add(canonicalRun(normalize(match))); break }
      }
    }
    return [...commands].sort()
  }

  /** Gates the push path runs that release validation deliberately does NOT: each entry names
   * the reason and where the coverage lives instead; a gate simply missing is a failure. */
  const EXEMPT = new Map([
    ['pnpm run smoke', 'the release path has never wired smoke (ci.yml says so at its own step): a checkout carries no bundled dsh runtime, so it would only print SKIP. Real gap — a post-bundle smoke inside the build legs — is a separate change, not a silent exemption.'],
    ['node scripts/gates/registry/classify-ci-changes.mjs', 'The classifier selects push coverage. Release uses the completed CI proof for the tagged SHA.'],
    ['pnpm run build:dsh-runtime', `validation's ensure:artifacts step builds the same dsh-runtime bundle the build:artifacts manifest names (the same leaf build script), which the C8 gate above rebuild-compares byte-for-byte; the gateway leg builds it again for its own tarball, so a third identical build in validation adds no evidence.`],
    ['pnpm run build:host-packages', `same five-group build: ensure:artifacts runs the four seed packages' own build scripts (the groups the build:artifacts manifest names) for the C8 gate above to rebuild-compare; the explicit rebuild was a third copy of that same build.`],
    ['node scripts/release/preflight/verify-pin-alignment.mjs', `release.yml runs the same source/runtime pairing arm in validation-metadata (Bootstrap vendor tree → Pin alignment (payload / pnpm / runtime)), which create-release and every build leg depend on; the push-path twin is the file-only pre-install gate.`],
    ['pnpm --filter @dsh-chamber/desktop run build:preload', 'Windows Electron is active (design 23): the push path builds the preload to feed the compiled-artifact smoke gate; release validation runs only the shared desktop sub-steps, while release build-windows rebuilds the full build:desktop chain (which includes build:preload) and the CI proof requires the test-linux-build preload step to have succeeded.'],
    ['node scripts/gates/checks/verify-electron-artifacts.mjs', 'packaging.electron-artifacts is a local/push-path gate (surfaces.release=false): release validation does not compile Electron artifacts, and the release build-windows leg instead verifies the packaged payload with verify-windows-pack; the exact-SHA CI proof requires the test-linux-build smoke step to have succeeded.'],
    ...Object.keys(CI_PACKAGE_CHECK_STEPS).map(mode => [
      `node scripts/gates/runners/run-checks.mjs ${mode}${mode === 'tests' ? ' --remote-state' : ''}`,
      'The exact-SHA CI proof requires this step to have completed successfully.',
    ]),
  ])

  const validationCommands = new Set(gateCommands(validation))
  const exemptCommands = new Set([...EXEMPT.keys()].map(canonicalRun))
  const pushCommands = gateCommands([ciTestJob, ciBuildJob, ciPackageJob].join('\n'))
  const missingGates = pushCommands.filter(gate => !validationCommands.has(gate) && !exemptCommands.has(gate))
  assert.deepEqual(
    missingGates,
    [],
    `release validation must run every gate the push path runs (or list it in EXEMPT with a reason). Missing: ${missingGates.join(', ')}`)
  // An exemption that stops being needed must be removed, not left to rot.
  for (const gate of EXEMPT.keys()) {
    assert.ok(
      pushCommands.includes(canonicalRun(gate)),
      `EXEMPT lists ${gate}, but the push path no longer runs it — drop the exemption`,
    )
    assert.ok(
      !validation.includes(gate),
      `EXEMPT lists ${gate}, but release validation runs it now — drop the exemption`)
  }

  // ---------------------------------------------------------------- CI proof + alignment
  // A release PROVES its commit passed CI instead of re-running the chain on the tag:
  // ci.yml has no tag path at all, so tagging a commit that never went through main cannot
  // skip the linux chain — release validation carries the proof.
  // The classifier stays frozen so widening the prose allowlist (which SKIPS gates) is deliberate.
  assert.doesNotMatch(
    ciWorkflow,
    /github\.ref_type/,
    'ci.yml must not branch on tags anymore: a release proves its commit ran this chain on main instead of re-running it')
  assert.doesNotMatch(
    ciWorkflow,
    /^\s+tags:\s*\[[^\]]*'v\*'[^\]]*\]\s*$/m,
    'ci.yml must not trigger on tag pushes: release.yml owns the tag path and rejects a commit main never validated')
  // Windows Electron is active (2026-12 scope ruling, design 23): ci.yml runs
  // the Windows contract leg and the packaging rehearsal; release.yml publishes
  // the Windows installer + feed from build-windows. macOS and Linux Electron
  // legs were removed (2026-12): macOS ships the Swift native shell only and
  // Electron is Windows-only.
  assert.match(ciWorkflow, /^  push:\n    branches: \[main\]$/m,
    'CI push runs target main, the branch required for release proof')
  const ciWindowsContract = jobBlock(ciWorkflow, 'test-windows')
  const ciWindowsPack = jobBlock(ciWorkflow, 'test-windows-pack')
  assert.match(ciWindowsContract, /^    runs-on: windows-2022$/m)
  assert.match(ciWindowsContract, /run: pnpm run test:win32/)
  assert.match(ciWindowsContract, /Assert lockfile not rewritten/)
  assert.match(ciWindowsPack, /^    runs-on: windows-2022$/m)
  assert.match(ciWindowsPack, /prepare-python-payload\.mjs --target win-x64/)
  assert.match(ciWindowsPack, /electron-builder --win --x64 --publish=never/)
  assert.doesNotMatch(ciWindowsPack, /electron-builder --win --x64 --dir/,
    'the rehearsal must build the NSIS target so app-update.yml is generated and the NSIS scripts compile')
  assert.match(ciWindowsPack, /Verify packaged Windows app rehearsal/)
  assert.match(ciWindowsPack, /- name: Windows Electron compiled artifacts smoke \(control-plane boot \+ preload surface\)/,
    'the Windows packaging leg also executes the compiled control-plane/preload smoke on Windows')
  assert.ok(ciWindowsPack.indexOf('pnpm run build:desktop') < ciWindowsPack.indexOf('Windows Electron compiled artifacts smoke'),
    'the Windows compiled-artifacts smoke must run after build:desktop produced both artifacts')
  assert.match(ciWindowsPack, /electron-builder --win --x64 --publish=never[\s\S]*?Verify packaged Windows app rehearsal/,
    'the Windows packaging rehearsal must build the unpacked app before verifying it')
  assert.match(ciWindowsPack, /verify-windows-pack\.mjs "\$APP" --unsigned/,
    'the rehearsal verifies app-update.yml and the unsigned publisherName policy')
  assert.match(ciWindowsPack, /release-semver\.mjs channel "\$VERSION"/,
    'the push rehearsal derives the channel from the desktop package version')
  assert.match(ciWindowsPack, /if \[\[ "\$CHANNEL" == "beta" \]\]; then[\s\S]*?--config electron-builder\.beta\.yml[\s\S]*?electron-builder --win --x64 --publish=never "\$\{BUILDER_CONFIG\[@\]\}"/,
    'a beta candidate must use the same channel configuration as the release workflow')
  assert.match(ciWindowsPack, /if \[\[ "\$CHANNEL" == "beta" \]\]; then VERIFY_ARGS\+=\(--beta\); fi\s+node packages\/desktop\/scripts\/verify-windows-pack\.mjs "\$APP" --unsigned "\$\{VERIFY_ARGS\[@\]\}"/,
    'the packaged-app rehearsal verifies the selected channel')
  assert.match(ciWindowsPack, /prepare-python-payload\.mjs --verify/,
    'the Windows rehearsal verifies the packaged primary-runtime payload')
  assert.match(ciWindowsPack, /prepare-office-assets\.mjs --verify/,
    'the Windows rehearsal verifies the packaged office-skills assets')
  assert.match(ciWindowsPack, /--config\.win\.artifactName='dsh-chamber-electron-\$\{version\}-\$\{arch\}-unsigned\.\$\{ext\}'/,
    'the Windows rehearsal builds an explicitly unsigned-named installer')
  assert.match(ciWindowsPack, /DSH_CHAMBER_BUILD_COMMIT: \$\{\{ github\.sha \}\}/,
    'the Windows rehearsal must record the commit SHA')
  assert.match(ciWindowsPack, /DSH_CHAMBER_BUILD_COMMIT: \$\{\{ github\.sha \}\}[\s\S]*verify-windows-pack\.mjs/,
    'the Windows rehearsal verifier must check the recorded commit')
  assert.match(ciWindowsPack, /dsh-chamber-electron-\$\{VERSION\}-x64-unsigned\.exe/,
    'the Windows rehearsal verifies the exact installer path instead of ls|head')
  assert.doesNotMatch(ciWindowsPack, /ls packages\/desktop\/release\/\*\.exe/,
    'the Windows rehearsal must not select an installer through ls|head')
  assert.match(ciWindowsPack, /- name: Windows packaged runtime smoke/,
    'the Windows rehearsal must execute the packaged Python runtime smoke')
  assert.match(ciWindowsPack, /windows-runtime-smoke\.mjs/)
  for (const job of [ciWindowsPack, windowsBuild]) {
    const step = job.split('- name: Windows packaged desktop smoke')[1]?.split('- name:')[0]
    assert.ok(step, 'both Windows jobs must launch the actual packaged desktop')
    assert.ok(job.indexOf('Windows packaged runtime smoke') < job.indexOf('Windows packaged desktop smoke'))
    assert.ok(step.includes('shell: pwsh'), 'preserve native Windows process and module discovery in the desktop smoke')
    assert.ok(step.includes('CHAMBER_SMOKE_RUNNER: ${{ runner.environment }}'))
    assert.ok(step.includes('run: node packages/desktop/scripts/windows-app-smoke.mjs packages/desktop/release/win-unpacked'))
    assert.doesNotMatch(step, /continue-on-error|secrets\./u)
  }
  assert.ok(ciWindowsPack.indexOf('Verify packaged Windows app rehearsal') < ciWindowsPack.indexOf('Windows packaged runtime smoke'),
    'the packaged runtime smoke runs after the structural verifier')
  const ciLinuxBuild = jobBlock(ciWorkflow, 'test-linux-build')
  // test-linux-build is generic Linux CI; it still compiles the cross-platform Windows
  // Electron preload/control-plane artifacts for the compiled-artifact smoke (Windows
  // Electron gate, not a Linux Electron desktop leg).
  assert.match(ciLinuxBuild, /- name: Desktop preload build/,
    'Windows Electron (design 23) compiles the preload on the push path')
  assert.match(ciLinuxBuild, /run: node scripts\/gates\/checks\/verify-electron-artifacts\.mjs/,
    'the restored packaging.electron-artifacts gate runs on the push path')
  assert.match(ciWindowsPack, /verify-windows-pack\.mjs/, 'the Windows packaging rehearsal verifies the unpacked app')
  assert.doesNotMatch(workflow, /verify-electron-artifacts\.mjs/,
    'release validation does not compile Electron artifacts; the release build-windows leg uses verify-windows-pack')
  assert.doesNotMatch(workflow, /TEMPORARY/,
    'the frozen scope is marked ARCHIVED; a TEMPORARY marker would invite restoring the Electron legs by deleting a guard')
  assert.equal(workflow.includes('build-macos'), false, 'macOS Electron was removed; no build-macos job remains')
  assert.equal(workflow.includes('build-linux'), false, 'Linux Electron was removed; no build-linux job remains')
  assert.doesNotMatch(jobBlock(workflow, 'build-windows'), /^\s+if: \$\{\{ false \}\}$/m,
    'build-windows is an active publication leg (design 23) and must not be skipped')
  assert.doesNotMatch(ciWorkflow, /^  test-macos-pack:/mu, 'branch CI uses one macOS job')
  const ciCommands = ciWorkflow.split('\n').filter(line => !/^\s*#/u.test(line)).join('\n')
  assert.doesNotMatch(ciCommands,
    /test:macos\b|build:sidecar|build:swift-app|compiled-sidecar-smoke\.mjs|test:sidecar:compiled|--require-assembly|hdiutil\b/u,
    'ordinary CI must keep native packaging and real DMG mounts on the release path')
  // The proof names every required leg explicitly, so release validation cannot pass on a commit whose linux chain or macOS legs never ran.
  assert.match(
    validation,
    /- name: Release commit passed CI on main[\s\S]{0,400}?run: node scripts\/release\/preflight\/verify-release-ci-proof\.mjs --sha/,
    'release validation must prove the released commit passed ci.yml on main (linux + macOS legs)')
  assert.match(
    validation,
    /permissions:\n\s+contents: read\n\s+actions: read\n/,
    'the proof lists workflow runs/jobs, so the validation job needs actions: read')
  assert.match(
    ciWorkflow,
    /^concurrency:\n  group:\s*ci-\$\{\{\s*github\.ref\s*\}\}\n  cancel-in-progress:\s*\$\{\{\s*github\.event_name\s*==\s*'pull_request'\s*\}\}$/m,
    'the push chain must serialize per ref and cancel ONLY pull-request runs: cancelling a branch push could drop the validation of a code commit when a prose-only push follows it (the classifier spares prose the heavy chain, so nothing would re-validate that commit)')
  assert.match(ciLinuxStatusJob, /needs: \[test-linux-checks, test-linux-build, test-packages\]/u)
  assert.match(ciLinuxStatusJob, /if: \$\{\{ always\(\) \}\}/u)
  assert.match(ciLinuxStatusJob, /test "\$CHECKS" = success && test "\$BUILD" = success && test "\$PACKAGES" = success/u)
  assert.ok(ciPackageJob.includes('name: test-packages-${{ matrix.shard }}'))
  assert.equal((ciBuildJob.match(/run: pnpm run build:renderer\b/gu) ?? []).length, 1,
    'test-linux-build owns the single push-path renderer build that sharded tests omit')
  assert.doesNotMatch(ciPackageJob, /run: pnpm run build:renderer/,
    'sharded test-packages must not rebuild the renderer on each shard')
  const shardNumbers = CI_PACKAGE_JOB_IDS.map((_, index) => index + 1)
  assert.ok(ciPackageJob.includes(`shard: [${shardNumbers.join(', ')}]`))
  for (const [block, mode, command] of [
    [ciTestJob, 'typecheck', ['run: node scripts/gates/runners/run-checks.mjs typecheck']],
    [ciPackageJob, 'tests', [
      'env:',
      'PACKAGE_SHARD: ${{ matrix.shard }}',
      `run: node scripts/gates/runners/run-checks.mjs tests --remote-state --shard "$PACKAGE_SHARD/${shardNumbers.length}"`,
    ]],
  ]) {
    const lines = block.split('\n').map(line => line.trim())
    const index = lines.indexOf(`- name: ${CI_PACKAGE_CHECK_STEPS[mode]}`)
    assert.ok(index >= 0, `CI is missing its ${mode} step`)
    assert.deepEqual(lines.slice(index + 1, index + 2 + command.length), [
      "if: steps.classify.outputs.code == 'true'", ...command,
    ])
  }
  assert.ok(
    classifiesHeavySteps([ciTestJob, ciBuildJob, ciPackageJob].join('\n')) >= 10,
    'the heavy push chain must stay classified by the change classifier (floor 10 after the single-entry collapse)')

  /** Count the heavy steps the classifier can skip. */
  function classifiesHeavySteps(jobText) {
    return [...jobText.matchAll(/^\s+if:\s*steps\.classify\.outputs\.code\s*==\s*'true'\s*$/gm)].length
  }

  // The prose allowlist decides what SKIPS the heavy chain: widening it must be a deliberate edit to this assertion.
  const classifier = readFileSync(new URL('../../gates/registry/classify-ci-changes.mjs', import.meta.url), 'utf8')
  const prefixes = classifier.match(/export const PROSE_ONLY_PREFIXES = \[([^\]]*)\]/)
  const files = classifier.match(/export const PROSE_ONLY_FILES = \[([^\]]*)\]/)
  assert.ok(prefixes && files, 'the classifier must export its prose allowlist')
  assert.deepEqual(
    [...prefixes[1].matchAll(/'([^']+)'/g)].map(match => match[1]),
    ['docs/'],
    'prose prefixes decide which pushes skip gates — widen deliberately, in this test')
  assert.deepEqual(
    [...files[1].matchAll(/'([^']+)'/g)].map(match => match[1]),
    ['README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'LICENSE', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'docs/i18n-record.json'],
    'prose files decide which pushes skip gates — widen deliberately, in this test')
  // The upstream-touchpoint registry gate runs in TWO passes, both load-bearing: a substring
  // check on the script path alone would pass with either missing, so pin the exact command
  // lines AND their order around the install (advisory file-only before, C8 rebuild after).
  const upstreamGateRuns = validation.match(/^\s+run: node scripts\/upstream\/verify\/verify-upstream-touchpoints\.mjs.*$/gm) ?? []
  assert.equal(
    upstreamGateRuns.length,
    2,
    `release validation must run the upstream gate exactly twice (advisory + C8 rebuild), found ${upstreamGateRuns.length}`)
  const advisoryGate = validation.indexOf('run: node scripts/upstream/verify/verify-upstream-touchpoints.mjs --no-artifact-rebuild')
  const rebuildGate = validation.indexOf('run: node scripts/upstream/verify/verify-upstream-touchpoints.mjs\n')
  const installStep = validation.indexOf('run: pnpm install --frozen-lockfile')
  assert.notEqual(advisoryGate, -1, 'release validation must run the upstream gate in --no-artifact-rebuild mode')
  assert.notEqual(rebuildGate, -1, 'release validation must run the upstream gate in its default (C8 rebuild) mode')
  assert.ok(
    advisoryGate < installStep && installStep < rebuildGate,
    'the upstream gate must run file-only before the install and its C8 rebuild pass after it (ci.yml order)')
  // Regenerating the notices file is not a gate by itself — the committed file must be proven current, on both the English mirror and the canonical one.
  assert.match(
    validation,
    /git diff --exit-code -- THIRD_PARTY_NOTICES\.md docs\/THIRD_PARTY_NOTICES\.en-US\.md/,
    'release validation must assert the regenerated third-party notices are committed')
  assert.equal(releaseChannel('1.2.3'), 'latest')
  assert.equal(releaseChannel('1.2.3-beta.1'), 'beta')
  assert.equal(releaseChannel('1.2.3-beta.0'), 'beta')
  assert.throws(() => releaseChannel('1.2.3-rc.1'), /only X\.Y\.Z-beta\.N/)
  assert.throws(() => releaseChannel('1.2.3-alpha'), /only X\.Y\.Z-beta\.N/)
  assert.equal(compareReleaseVersions('1.2.3-beta.2', '1.2.3-beta.10'), -1)
  assert.equal(compareReleaseVersions('1.2.3-beta.10', '1.2.3'), -1)
  assert.equal(compareReleaseVersions('2.0.0', '1.99.99'), 1)
  assert.throws(() => releaseChannel('1.2.3;echo injected'))
  assert.equal(
    desktopPackage.build?.electronDownload,
    undefined,
    'formal desktop builds must not trust a committed third-party Electron mirror')
  // Windows Electron packaging surface (design 23, upstream electron-builder
  // alignment): chamber appId/protocol stay, the NSIS installer is the trimmed
  // per-user assisted installer with directory selection, differential/blockmap
  // uploads stay off (design 11 §5 whole-directory cache cleanup), and the
  // unsigned channel stays explicit with a documented Authenticode position.
  assert.ok(
    Array.isArray(desktopPackage.build?.protocols)
    && desktopPackage.build.protocols.some(protocol => Array.isArray(protocol.schemes) && protocol.schemes.includes('dsh-chamber')),
    'the Windows installer must register the dsh-chamber protocol from build.protocols')
  assert.ok(desktopPackage.build?.win?.target?.includes('nsis'), 'the Windows target is NSIS')
  assert.equal(desktopPackage.build?.win?.forceCodeSigning, false,
    'unsigned Windows builds are an explicit supported channel (design 11 §7 / design 23 F6)')
  assert.equal(desktopPackage.build?.win?.signtoolOptions?.publisherName, undefined,
    'the unsigned default must not pin a publisherName; the signed release leg injects it')
  assert.deepEqual(desktopPackage.build?.win?.signtoolOptions?.signingHashAlgorithms, ['sha256'],
    'Authenticode uses the upstream sha256 signing algorithm')
  assert.equal(desktopPackage.build?.win?.signtoolOptions?.rfc3161TimeStampServer, 'http://timestamp.digicert.com',
    'Authenticode uses the upstream DigiCert RFC 3161 timestamp server')
  assert.match(desktopPackage.build?.win?.artifactName ?? '',
    /dsh-chamber-electron-\$\{version\}-\$\{arch\}\.\$\{ext\}/u,
    'the Windows artifact name must be explicit and usable without optional env variables')
  assert.doesNotMatch(desktopPackage.build?.win?.artifactName ?? '', /\$\{env\./u,
    'the default artifactName must not depend on env macros (local electron-builder command must work)')
  assert.deepEqual(desktopPackage.build?.win?.signExts,
    ['.exe', '.dll', '.node', '.pyd'],
    'electron-builder must sign runtime PE files (exe/dll/node/pyd), not only app executables')
  assert.ok(desktopPackage.build?.files?.includes('!**/node_modules/pnpm/**'),
    'pnpm must stay out of app.asar so its foreign @reflink .node prebuilds are neither packed nor smart-unpacked into signing scope')
  assert.equal(desktopPackage.build?.afterSign, './scripts/after-sign-windows.mjs',
    'Windows afterSign must refresh the runtime descriptor and addon records after signing')
  assert.equal(desktopPackage.build?.nsis?.oneClick, false, 'the assistant installer replaces the default one-click installer')
  assert.equal(desktopPackage.build?.nsis?.perMachine, false, 'Windows installs per user like upstream')
  assert.equal(desktopPackage.build?.nsis?.allowElevation, false, 'per-user installs need no elevation')
  assert.equal(desktopPackage.build?.nsis?.allowToChangeInstallationDirectory, true,
    'the trimmed assistant installer keeps directory selection without upstream custom UI')
  assert.equal(desktopPackage.build?.nsis?.differentialPackage, false,
    'Windows differential packages stay off: the update feed never references blockmaps')
  assert.equal(desktopPackage.build?.nsis?.include, 'scripts/nsis-uninstall-cleanup.nsh',
    'the NSIS uninstall cleanup include (Run values + protocol key) must be wired')
  // Electron pin alignment (2026-12 Windows revival): the desktop devDependency
  // follows the upstream apps/desktop pin (44.11.5 / ^26.17.0) and the electron
  // download stays resolved through the committed lockfile, never a mirror.
  const upstreamDesktopPackage = JSON.parse(
    readFileSync(new URL('../../../vendor/harness-checkout/apps/desktop/package.json', import.meta.url), 'utf8'))
  assert.equal(
    desktopPackage.devDependencies?.electron?.replace(/^[~^]/u, ''),
    upstreamDesktopPackage.devDependencies?.electron?.replace(/^[~^]/u, ''),
    'the Electron devDependency must follow the upstream desktop pin')
  assert.equal(
    desktopPackage.devDependencies?.['electron-builder'],
    upstreamDesktopPackage.devDependencies?.['electron-builder'],
    'electron-builder must follow the upstream desktop range')
  // Support-matrix floor (S-30): macOS Electron was removed (2026-12), so macOS
  // ships only the Swift native shell. The shell runs the SHIPPED BUNDLE on the OS
  // WebKit, so the floor is the JS baseline that bundle needs. The bundle calls
  // Promise.withResolvers unconditionally (approval / user-question / PDF-preview
  // paths), which first ships in Safari 17.4 / macOS 14.4, so 13.x and 14.0–14.3 are
  // unservable and the floor is 14.4. SwiftPM names a major (.macOS(.v14)) while the
  // plist carries the EXACT 14.4, so the plist assertion below is the exact-floor
  // check. (build.mac.minimumSystemVersion is gone with macOS Electron.)
  const nativeInfoPlistTemplate = readFileSync(new URL('../../../macos/Info.plist.template', import.meta.url), 'utf8')
  const swiftPackageManifest = readFileSync(new URL('../../../macos/Package.swift', import.meta.url), 'utf8')
  assert.match(
    nativeInfoPlistTemplate,
    /<key>LSMinimumSystemVersion<\/key>\s*<string>14\.4<\/string>/,
    'the native .app must carry the exact LSMinimumSystemVersion 14.4 (the release floor)')
  // 更新通道的 plist 注入点（design 25）：两个键 + 占位符是装配腿唯一写入口；
  // 空串 = 未注入（通道切换不可用）。这些断言也防止占位符被改名后装配腿静默留字面量。
  assert.match(
    nativeInfoPlistTemplate,
    /<key>DSHChamberStableFeedURL<\/key>\s*<string>__SPARKLE_STABLE_FEED_URL__<\/string>/,
    'the native plist must carry the stable feed injection point (DSHChamberStableFeedURL)')
  assert.match(
    nativeInfoPlistTemplate,
    /<key>DSHChamberBetaFeedURL<\/key>\s*<string>__SPARKLE_BETA_FEED_URL__<\/string>/,
    'the native plist must carry the beta feed injection point (DSHChamberBetaFeedURL)')
  assert.match(
    swiftPackageManifest,
    /\.macOS\(\.v14\)/,
    'the Swift package must declare the same macOS floor (.v14) as the shipped plist')
  assert.doesNotMatch(nativeInfoPlistTemplate, /<string>1[23]\.0<\/string>/,
    'no pre-14.4 fallback may be reintroduced in the native plist')
  assert.doesNotMatch(swiftPackageManifest, /\.macOS\(\.v1[23]\)/,
    'no pre-14.4 fallback may be reintroduced in the Swift package')
  // Identity lockstep: the Swift shell (macOS) and the Electron shell (Windows
  // only; macOS and Linux Electron removed) keep distinct bundle identifiers; appId is the
  // Electron identity (same string as main.ts setAppUserModelId) and the native
  // plist identifier is the Swift shell's. Each identifier is pinned BY NAME here:
  // the native plist and the Electron manifest live in different trees, so renaming
  // either side must be an explicit, reviewed edit (T-14/T-29). macOS Electron was
  // removed (2026-12), so the two shells no longer coexist on macOS.
  const nativeBundleIdentifier = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/
    .exec(nativeInfoPlistTemplate)?.[1]
  assert.equal(
    nativeBundleIdentifier,
    'com.dshchamber.native',
    'the native shell bundle id is released identity: changing it re-asks notification permission and moves WebKit storage')
  assert.equal(
    desktopPackage.build?.appId,
    'com.dshchamber.desktop',
    'the Electron shell appId is the released identity on its side (same string as main.ts setAppUserModelId)')
  assert.notEqual(
    nativeBundleIdentifier,
    desktopPackage.build?.appId,
    'the two flavors must never share a bundle id — they coexist on one machine and must stay distinguishable')
  // macOS and Linux Electron were removed (2026-12): build.mac / build.dmg and
  // the Linux packaging configuration are gone; the top-level electronLanguages
  // stays for the Windows Electron leg.
  assert.equal(desktopPackage.build?.mac, undefined,
    'macOS Electron was removed; build.mac must not be configured')
  assert.equal(desktopPackage.build?.dmg, undefined,
    'macOS Electron was removed; build.dmg must not be configured')
  assert.ok(
    Array.isArray(desktopPackage.build?.electronLanguages)
    && desktopPackage.build.electronLanguages.includes('zh-CN'),
    'the Windows Electron .pak leg keeps the hyphenated zh-CN spelling')

  // Every build job (build-gateway / build-windows / build-swift)
  // must build from the exact SHA create-release validated and bound the tag to; a default-branch
  // advance must never ship an unvalidated commit under a validated tag. macOS
  // and Linux Electron were removed, so there are three build-job checkout pins.
  const buildJobs = workflow.slice(workflow.indexOf('  build-gateway:'))
  const buildRefPins = buildJobs.match(/ref: \$\{\{ github\.sha \}\}/g) ?? []
  assert.equal(
    buildRefPins.length,
    3,
    'every build-job checkout must pin ref: ${{ github.sha }} to the validated workflow SHA')
  assert.match(
    swiftBuild,
    /ref: \$\{\{ github\.sha \}\}/,
    'the native leg ships artifacts from the tag too: it must build the validated SHA like every other leg')

  // --------------------------------------------------------- proof decision logic
  // The proof gate's decision surface is pure, so every arm is covered here (the network poll
  // only runs in release.yml): green, in-flight, failed run, failed leg, missing leg, flaky re-run.
  const GREEN_RUN = {
    id: 1,
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://example.test/run/1',
    head_sha: 'a'.repeat(40),
    event: 'push',
    head_branch: 'main',
    created_at: '2026-09-13T07:00:00Z',
  }
  /** A GitHub jobs-API shape: every step the proof requires, green by default. */
  const job = (name, conclusion, stepConclusion = 'success') => ({
    name,
    conclusion,
    steps: (REQUIRED_JOB_STEPS[name] ?? []).map(step => ({ name: step, conclusion: stepConclusion })),
  })
  /** The same job with one required step deleted (a leg step removed from ci.yml). */
  const jobWithoutStep = (name, stepName) => {
    const entry = job(name, 'success')
    return { ...entry, steps: entry.steps.filter(step => step.name !== stepName) }
  }
  const GREEN_JOBS = REQUIRED_JOBS.map(name => job(name, 'success'))
  const withJob = override => GREEN_JOBS.map(entry => entry.name === override.name ? override : entry)
  assert.equal(judgeRun(GREEN_RUN, GREEN_JOBS).state, 'ok')
  assert.equal(judgeRun(GREEN_RUN, withJob(job('test-macos', 'skipped'))).state, 'failed',
    'a skipped macOS leg does not prove the native artifacts')
  for (const name of REQUIRED_JOBS) {
    const verdict = judgeRun(GREEN_RUN, GREEN_JOBS.filter(entry => entry.name !== name))
    assert.equal(verdict.state, 'failed')
    assert.ok(verdict.reason.includes(`has no ${name} job`))
  }
  assert.equal(judgeRun({ ...GREEN_RUN, status: 'in_progress', conclusion: null }, []).state, 'pending',
    'a run still in flight keeps the release waiting instead of failing')
  assert.equal(judgeRun({ ...GREEN_RUN, conclusion: 'failure' }, []).state, 'failed')
  assert.equal(judgeRun(null, []).state, 'failed', 'a missing run entry must fail closed')
  // G25: job names alone are not a proof — the load-bearing steps must exist and be green,
  // not a green job whose `swift test` step was deleted or prose-classifier-skipped.
  for (const [name, step] of [
    ['test-macos', CI_MACOS_VERIFICATION_STEP],
    ['test-linux-checks', CI_PACKAGE_CHECK_STEPS.typecheck],
    ['test-linux-build', 'Gateway package build and installed CLI smoke'],
    ['test-windows-pack', 'Windows packaged desktop smoke'],
    ...CI_PACKAGE_JOB_IDS.map(name => [name, CI_PACKAGE_CHECK_STEPS.tests]),
  ]) {
    const verdict = judgeRun(GREEN_RUN, withJob(jobWithoutStep(name, step)))
    assert.equal(verdict.state, 'failed')
    assert.ok(verdict.reason.includes(`job ${name} has no "${step}" step`))
  }
  for (const name of [CI_PACKAGE_JOB_IDS[0], 'test-macos', 'test-windows-pack']) {
    assert.equal(judgeRun(GREEN_RUN, withJob(job(name, 'success', 'skipped'))).state, 'failed',
      'a step the classifier skipped does not prove that gate ran on the release commit')
  }
  const beforeCombinedMacStep = {
    name: 'test-macos',
    conclusion: 'success',
    steps: [
      'Build Release XCTest and prepare sidecar sources',
      'Assert lockfile not rewritten',
      'Swift tests (release configuration, XCTSkip == 0)',
      'Bridge manifest + shim surface + payload shape lockstep',
      'Darwin directory lock',
    ].map(name => ({ name, conclusion: 'success' })),
  }
  const oldMacProof = judgeRun(GREEN_RUN, withJob(beforeCombinedMacStep))
  assert.equal(oldMacProof.state, 'failed')
  assert.match(oldMacProof.reason, /has no "Run macOS verification" step/u)
  assert.equal(
    judgeRun(GREEN_RUN, withJob({ name: 'test', conclusion: 'success' })).state,
    'failed',
    'a job entry with no step data cannot prove its steps ran (fail closed)')
  assert.deepEqual(
    pickCandidateRuns([
      GREEN_RUN,
      { ...GREEN_RUN, id: 2, event: 'pull_request' },
      { ...GREEN_RUN, id: 3, head_branch: 'feature' },
      { ...GREEN_RUN, id: 4, head_sha: 'b'.repeat(40) },
    ], { sha: GREEN_RUN.head_sha, branch: 'main' }).map(run => run.id),
    [1],
    'only a push run on the base branch proves a release')
  assert.equal(
    judgeCandidates([GREEN_RUN, { ...GREEN_RUN, id: 5, created_at: '2026-09-13T06:00:00Z' }], new Map([
      [5, withJob(job('test-macos', 'failure'))],
      [1, GREEN_JOBS],
    ])).state,
    'ok',
    'a flaky failure that was re-run green still proves the commit')
  assert.equal(judgeCandidates([{ ...GREEN_RUN, status: 'queued', conclusion: null }], new Map()).state, 'pending')
  assert.equal(judgeCandidates([], new Map()).state, 'pending', 'no run yet is "not proven yet", never a failure')

  // The proof's required set is the release's platform contract: freezing it here makes dropping
  // a leg a deliberate edit, and the native artifacts ship from the same tag.
  assert.deepEqual(
    REQUIRED_JOBS,
    ['test', 'test-linux-checks', 'test-linux-build', ...CI_PACKAGE_JOB_IDS, 'test-macos', 'test-windows', 'test-windows-pack'],
    'the proof must require the Linux chain, the macOS source-level tests and the Windows Electron legs')
  // G25: job names alone are not a proof. Every required job pins its load-bearing steps, and
  // those names must exist verbatim in the ci.yml job the proof watches (rename => two-file edit).
  assert.deepEqual(
    Object.keys(REQUIRED_JOB_STEPS).sort(),
    [...REQUIRED_JOBS].sort(),
    'every required job must pin the load-bearing steps the proof checks')
  assert.deepEqual(REQUIRED_JOB_STEPS['test-macos'], [CI_MACOS_VERIFICATION_STEP],
    'the proof must require the combined native verification step')
  // macOS Electron support was removed (2026-12): neither the push path nor
  // release validation may rehearse a macOS Electron app. The native Swift
  // assembly steps keep their own required pins; this guard stops a macOS
  // Electron rehearsal from quietly returning.
  assert.equal(ciWorkflow.includes('macOS packaging rehearsal'), false,
    'macOS Electron was removed; no macOS Electron packaging rehearsal may exist')
  assert.equal(ciWorkflow.includes('Windows packaging rehearsal'), true,
    'the Windows packaging rehearsal is active (design 23)')
  assert.equal(ciBuildJob.includes('build:preload'), true,
    'Windows Electron is active (design 23): the push path builds the preload so the compiled-artifact smoke gate has both inputs')
  assert.match(ciBuildJob, /Electron compiled artifacts smoke \(control-plane boot \+ preload surface\)/,
    'the push path must run the restored packaging.electron-artifacts gate')
  assert.equal(validation.includes('build:preload'), false,
    'release validation does not compile Electron artifacts; build-windows verifies its own package')
  for (const [jobName, steps] of Object.entries(REQUIRED_JOB_STEPS)) {
    const block = CI_PACKAGE_JOB_IDS.includes(jobName) ? ciPackageJob : jobBlock(ciWorkflow, jobName)
    for (const step of steps) {
      assert.ok(
        block.includes(`- name: ${step}`),
        `ci.yml job ${jobName} must keep the step the proof requires: ${step}`,
      )
    }
  }
  const executedAssembly = between('      - name: Verify bundled sidecar startup and renderer assets',
    '      - name: Notarize signed DMG and staple both tickets (release only)')
  assert.match(executedAssembly, /BUILT_APP: \$\{\{ steps\.assemble-native\.outputs\.app_path \}\}/u,
    'G32/G33 must probe the actual app being released')
  assert.doesNotMatch(executedAssembly, /^\s*(?:if|continue-on-error):/mu,
    'bundled startup and renderer checks must gate dry runs and releases')
  assert.match(executedAssembly, /RESOURCES="\$BUILT_APP\/Contents\/Resources"\n\s+SIDECAR="\$RESOURCES\/sidecar"/u)
  assert.match(executedAssembly, /BUNDLED_NODE="\$SIDECAR\/primary-runtime\/dependencies\/node\/bin\/node"\n\s+test -f "\$BUNDLED_NODE"\n\s+test -x "\$BUNDLED_NODE"/u)
  assert.match(executedAssembly, /^\s+DSH_CHAMBER_SIDECAR_DIR="\$SIDECAR" pnpm run test:sidecar:compiled$/mu)
  assert.match(executedAssembly, /node scripts\/gui-acceptance\/drivers\/run\.mjs --flavor native --require-assembly \\\n\s+--sidecar-dir "\$SIDECAR" --web-dist "\$RESOURCES\/dist\/web"/u)
  assert.match(jobBlock(ciWorkflow, 'test-macos'),
    /uses: \.\/\.github\/actions\/swift-package-cache\n\s+if: steps\.classify\.outputs\.code == 'true'\n\s+with:\n\s+profile: xctest/u)
  const macCommands = macVerificationShell(ciWorkflow).split('\n').map(line => line.trim())
  assert.equal(macCommands.filter(line => line.startsWith('node scripts/lib/test-ram.mjs ')).length, 1)
  assert.equal(macCommands[0], "node scripts/lib/test-ram.mjs bash -euo pipefail -c '")
  let start = 0
  for (const command of [
    'git submodule update --init --depth 1 -- vendor/harness-checkout',
    'node scripts/dev/bootstrap/ensure-harness-vendor.mjs',
    'node scripts/gates/runners/run-swift-tests.mjs --list >"$discovery_file" &',
    'trap cleanup_discovery EXIT',
    'export TMPDIR="${RUNNER_TEMP%/}/" TMP="$RUNNER_TEMP" TEMP="$RUNNER_TEMP"',
    'unset NODE_COMPILE_CACHE',
    'pnpm install --frozen-lockfile',
    'pnpm run ensure:artifacts',
    'wait "$swift_pid"',
    'trap - EXIT',
    'git diff --exit-code -- pnpm-lock.yaml',
    'node scripts/gates/runners/run-swift-tests.mjs --shards 2 --discovery-file "$discovery_file"',
    'node --test packages/desktop/test/forward/forward-macos-listener.test.ts',
    'node scripts/gates/checks/verify-shim-payload-shape.mjs',
  ]) {
    const index = macCommands.indexOf(command, start)
    assert.notEqual(index, -1, 'required macOS verification command is missing or out of order: ' + command)
    start = index + 1
  }

  console.log('release workflow policy: commit-bound, published-immutable, beta-isolated, signed, GitHub-only gateway')
})

test('Windows stable and beta stay unsigned while macOS signing remains mandatory', t => {
  const dir = mkdtempSync(join(tmpdir(), 'windows-signing-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const output = join(dir, 'result')
  function run(start, end, env) {
    const script = between('      - name: ' + start, '      - name: ' + end).split('        run: |\n')[1]
    assert.ok(script)
    return spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
      encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...env },
    })
  }
  const apple = { CSC_LINK: 'mac', CSC_KEY_PASSWORD: 'key', APPLE_ID: 'id', APPLE_TEAM_ID: 'team', APPLE_APP_SPECIFIC_PASSWORD: 'app' }
  const windows = { WIN_CSC_LINK: 'win', WIN_CSC_KEY_PASSWORD: 'key' }
  for (const [version, manual, dry] of [
    ['0.4.8-beta.2', false, false], ['0.4.8', false, false],
    ['1.0.0-beta.1', true, false], ['1.0.0', true, false], ['1.0.0', true, true],
  ]) {
    writeFileSync(output, '')
    const result = run('Get version', 'Bind release tag', {
      ...windows, RELEASE_INPUT_VERSION: manual ? version : '', RELEASE_REF: manual ? 'refs/heads/main' : 'refs/tags/v' + version,
      DRY_RUN: String(dry),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(readFileSync(output, 'utf8').trim().split('\n'), ['version=' + version, 'sign_windows=false'])
  }
  const gate = env => run('Require release signing credentials', 'Refuse published release', env).status
  assert.equal(gate({ ...apple, SIGN_WINDOWS: 'false' }), 0)
  assert.equal(gate({ ...apple, ...windows, SIGN_WINDOWS: 'false' }), 0)
  for (const key of Object.keys(apple)) assert.notEqual(gate({ ...apple, [key]: '', SIGN_WINDOWS: 'false' }), 0)
  for (const key of Object.keys(windows)) assert.notEqual(gate({ ...apple, ...windows, [key]: '', SIGN_WINDOWS: 'true' }), 0)
  assert.equal(gate({ ...apple, ...windows, SIGN_WINDOWS: 'true' }), 0)
  assert.notEqual(gate({ ...apple, SIGN_WINDOWS: '' }), 0)
})

test('the macOS proof step cannot turn command failures into a successful conclusion', () => {
  const ci = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const bodyEnd = '            node scripts/gates/checks/verify-shim-payload-shape.mjs\n            echo "::endgroup::"\n          \'\n'
  assert.ok(ci.includes(bodyEnd))
  assert.throws(() => macVerificationShell(ci.replace(bodyEnd, bodyEnd + '        continue-on-error: true\n')),
    /required macOS step must propagate failures/u)
  assert.throws(() => macVerificationShell(ci.replace('\n  test-macos:\n', '\n  test-macos:\n    continue-on-error: true\n')),
    /required macOS job must propagate failures/u)
})

test('macOS CI separates preparation from test scratch and reaps discovery on failure', t => {
  const ci = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const scratch = mkdtempSync(join(tmpdir(), 'chamber-macos-ci-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const runner = join(scratch, 'runner')
  const ram = join(scratch, 'ram')
  mkdirSync(runner)
  mkdirSync(ram)
  const stubs = `
    expectPreparationTemp() {
      [[ "$TMPDIR" == "$RUNNER_TEMP/" && "$TMP" == "$RUNNER_TEMP" && "$TEMP" == "$RUNNER_TEMP" ]]
      [[ -z "\${NODE_COMPILE_CACHE+x}" ]]
    }
    expectTestTemp() {
      [[ "$TMPDIR" == "$PROBE_RAM/" && "$TMP" == "$PROBE_RAM" && "$TEMP" == "$PROBE_RAM" ]]
      [[ "$NODE_COMPILE_CACHE" == "$PROBE_RAM/node-compile-cache" ]]
    }
    git() {
      if [[ "$1" == submodule ]]; then expectPreparationTemp; else expectTestTemp; fi
      echo "probe:git:$1"
    }
    buildDiscovery() {
      expectTestTemp
      if [[ "$FAIL_STAGE" == bootstrap ]]; then
        trap 'echo "probe:discovery-stopped" >&2; exit 0' TERM
        : > "$TMPDIR/swift-started"
        while :; do sleep 0.02; done
      fi
      [[ "$FAIL_STAGE" != discovery ]] || return 7
      echo "DSHChamberTests.FixtureTests/testDiscovery"
    }
    pnpm() {
      expectPreparationTemp
      echo "probe:pnpm:$*"
      if [[ "$FAIL_STAGE" == bootstrap && "$1" == install ]]; then
        until [[ -f "$PROBE_RAM/swift-started" ]]; do sleep 0.01; done
        return 9
      fi
    }
    node() {
      if [[ "$1" == scripts/lib/test-ram.mjs ]]; then
        shift
        export TMPDIR="$PROBE_RAM/" TMP="$PROBE_RAM" TEMP="$PROBE_RAM"
        export NODE_COMPILE_CACHE="$PROBE_RAM/node-compile-cache"
        "$@"
        return
      fi
      if [[ "$1" == scripts/dev/bootstrap/ensure-harness-vendor.mjs ]]; then
        expectPreparationTemp
      else
        expectTestTemp
      fi
      if [[ "$*" == 'scripts/gates/runners/run-swift-tests.mjs --list' ]]; then
        buildDiscovery
        return
      fi
      echo "probe:node:$1"
      if [[ "$1" == scripts/gates/runners/run-swift-tests.mjs ]]; then
        [[ "$(<"$5")" == "DSHChamberTests.FixtureTests/testDiscovery" ]]
        [[ "$FAIL_STAGE" != xctest ]] || return 13
      fi
    }
    export -f expectPreparationTemp expectTestTemp git buildDiscovery pnpm node
  `
  const execute = stage => spawnSync('bash', ['-euo', 'pipefail', '-c', stubs + macVerificationShell(ci)], {
    env: { ...process.env, RUNNER_TEMP: runner, PROBE_RAM: ram, FAIL_STAGE: stage },
    encoding: 'utf8',
    timeout: 5_000,
  })
  const success = execute('none')
  assert.equal(success.status, 0, success.stderr)
  assert.match(success.stdout, /^probe:pnpm:run ensure:artifacts$/mu)
  const discovery = execute('discovery')
  assert.equal(discovery.status, 7, discovery.stderr)
  assert.doesNotMatch(discovery.stdout, /^probe:node:scripts\/gates\/runners\/run-swift-tests\.mjs$/mu)
  const suite = execute('xctest')
  assert.equal(suite.status, 13, suite.stderr)
  // XCTest failure must stop the composite before the next payload group.
  // The observation point is the command that follows the sharded XCTest run.
  assert.doesNotMatch(suite.stdout, /^probe:node:scripts\/gates\/checks\/verify-shim-payload-shape\.mjs$/mu)
  const bootstrap = execute('bootstrap')
  assert.equal(bootstrap.status, 9, bootstrap.stderr)
  assert.match(bootstrap.stderr, /^probe:discovery-stopped$/mu)
})

test('the preflight forces the vendor-admission gate into release mode (no manual-only step)', () => {
  // 机械门的承诺必须真的落在自动流程里：分支构建只给 advisory，发布预检必须以
  // DSH_CHAMBER_RELEASE=1 运行它并在任何 pending 条目上退出 1（design 09 §3.6）。
  assert.match(preflightSource, /env: \{ \.\.\.process\.env, DSH_CHAMBER_RELEASE: '1' \}/,
    'the check must force the release-mode env for the gate')
  assert.match(preflightSource, /check\('vendor patch admission \(DSH_CHAMBER_RELEASE=1\)'\)/,
    'the check names its forced mode so a failure is diagnosable')
  assert.match(preflightSource, /'scripts\/gates\/checks\/verify-vendor-admission\.mjs'/,
    'the gate script is the single implementation the preflight spawns')
  // 位置锁：必须是 runPreflight 的顶层语句（两空格缩进），且之前没有提前 return——
  // 否则“完整 preflight 不再跑该门”时上面的存在性断言仍然绿（条件执行/early return）。
  // 注释里出现 "return" 不得让 early-return 扫描误红：先剥注释再判定。
  const preflightBody = stripComments(functionBodyBlock(preflightSource, 'async function runPreflight()'))
  assert.match(preflightBody, /^  checkVendorAdmission\(\)(?:; |\r?\n  )ran\.push\('vendor patch admission'\)$/m,
    'the gate must be a top-level statement of runPreflight, never behind a flag')
  const callAt = preflightBody.indexOf('checkVendorAdmission()')
  assert.ok(!/\breturn\b/.test(preflightBody.slice(0, callAt)),
    'no early return may precede the gate (a skipped preflight must not look gated)')
  assert.ok(callAt < preflightBody.indexOf('printFullBatteryNotice()'),
    'the gate runs before the full-battery notice and the pass message')
  // 条件包裹也算「没跑」：同缩进的 `if (...) { call }` 不会改变调用的缩进，上面的顶层
  // 断言看不见它。这里从主 try 块起做花括号栈扫描，断言调用不在任何控制流块内。
  const mainTryAt = preflightBody.lastIndexOf('try {', callAt)
  assert.notEqual(mainTryAt, -1, 'the preflight flow keeps its main try block')
  const scan = preflightBody.slice(mainTryAt + 'try {'.length, callAt)
  const openers = []
  for (let index = 0; index < scan.length; index += 1) {
    if (scan[index] === '{') openers.push(scan.lastIndexOf('\n', index) + 1)
    else if (scan[index] === '}') openers.pop()
  }
  for (const lineStart of openers) {
    const opener = scan.slice(lineStart, scan.indexOf('\n', lineStart))
    assert.doesNotMatch(opener, /\b(if|for|while|switch|catch)\s*\(/,
      'the gate must not sit inside a control-flow block: ' + opener.trim())
  }
  // 同一道门也必须在发布 workflow 的 validation 里跑（不能只靠本地预检）：install 前、
  // 强制 release 档；pending 候选因此无法进入 tag 运行。
  assert.match(validation, /- name: Vendor patch admission \(no ADMISSION PENDING on a release build\)/,
    'release validation must carry the vendor-admission step')
  assert.match(validation, /run: node scripts\/gates\/checks\/verify-vendor-admission\.mjs/,
    'the step runs the single gate implementation')
  assert.match(validation, /DSH_CHAMBER_RELEASE: '1'/,
    'the CI step forces release mode (advisory mode would pass)')
})

test('the fork baseline derives from the vendored @deepseek-ai/dsh package, never a literal', () => {
  const root = mkdtempSync(join(tmpdir(), 'fork-version-'))
  try {
    mkdirSync(join(root, 'vendor/harness-checkout/apps/cli'), { recursive: true })
    writeFileSync(join(root, 'vendor/harness-checkout/apps/cli/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.2.3-alpha.4' }))
    assert.deepEqual(deriveForkVersion(root), {
      version: '1.2.3-alpha.4',
      source: 'vendor/harness-checkout/apps/cli (@deepseek-ai/dsh)',
    })
    // A checkout without the submodule falls back to the committed runtime lock.
    rmSync(join(root, 'vendor'), { recursive: true, force: true })
    mkdirSync(join(root, 'packages/desktop/vendor/dsh'), { recursive: true })
    writeFileSync(join(root, 'packages/desktop/vendor/dsh/pnpm-lock.yaml'),
      "'@deepseek-ai/dsh':\n        specifier: 2.0.0-beta.1\n        version: 2.0.0-beta.1(hash)\n")
    assert.deepEqual(deriveForkVersion(root), {
      version: '2.0.0-beta.1',
      source: 'packages/desktop/vendor/dsh/pnpm-lock.yaml',
    })
    // An unrelated vendor manifest never becomes the baseline.
    rmSync(join(root, 'packages'), { recursive: true, force: true })
    mkdirSync(join(root, 'vendor/harness-checkout/apps/cli'), { recursive: true })
    writeFileSync(join(root, 'vendor/harness-checkout/apps/cli/package.json'), JSON.stringify({ name: '@deepseek-ai/something-else', version: '9.9.9' }))
    assert.equal(deriveForkVersion(root), null)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('release.yml validation-metadata runs the pairing arm before its frozen install', () => {
  const executable = workflow.split('\n').filter(line => !/^\s*#/u.test(line)).join('\n')
  const job = /^  validation-metadata:\n([\s\S]*?)(?=^  [A-Za-z0-9_-]+:\n)/mu.exec(executable)?.[1]
  assert.ok(job !== undefined, 'release.yml carries the validation-metadata job')
  const pairing = job.indexOf('run: node scripts/release/preflight/verify-pin-alignment.mjs')
  const install = job.indexOf('pnpm install --frozen-lockfile')
  assert.ok(pairing !== -1, 'release.yml validation-metadata runs the source/runtime pairing arm')
  assert.ok(install !== -1 && pairing < install,
    'the pairing arm precedes the frozen install in validation-metadata')
})

test('release preflight does not exempt itself from the clean-tree gate', () => {
  assert.doesNotMatch(preflightSource, /SELF_PATH/u,
    'the release preflight must include its own path in git-status cleanliness')
})

test('release-preflight derives the fork baseline (no literal default) and keeps --fork-version as override', () => {
  assert.doesNotMatch(preflightSource, /const FORK_VERSION = flags\.forkVersion \?\? '[^']*'/u,
    'the fork baseline must not be a hardcoded default')
  assert.match(preflightSource, /deriveForkVersion\(REPO_ROOT\)/u, 'the preflight derives the baseline at run time')
  assert.match(preflightSource, /flags\.forkVersion \?\? DERIVED_FORK_VERSION\?\.version/u,
    '--fork-version stays the explicit override')
  assert.match(preflightSource, /requireForkVersion\(\)/u, 'an underivable baseline must fail before any check')
  const derived = deriveForkVersion(new URL('../../..', import.meta.url).pathname)
  assert.ok(derived !== null && /^\d+\.\d+\.\d+-(?:alpha|beta|rc)\.\d+$/u.test(derived.version))
})

test('ci.yml runs the source/runtime generation pairing arm before the install', () => {
  const ci = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  // A commented-out step must not satisfy the order lock; the YAML comments are
  // the only lines the source text can fake without a real parser.
  const executable = ci.split('\n').filter(line => !/^\s*#/u.test(line)).join('\n')
  const bootstrap = executable.indexOf('run: node scripts/dev/bootstrap/ensure-harness-vendor.mjs')
  const pairing = executable.indexOf('run: node scripts/release/preflight/verify-pin-alignment.mjs')
  const install = executable.indexOf('run: pnpm install --frozen-lockfile')
  assert.notEqual(
    pairing,
    -1,
    'push CI must pair the runtime line with the source line: apply-pin-check proves each derivative against its own derivation, not that the tag and commit are one generation')
  assert.ok(bootstrap !== -1 && bootstrap < pairing,
    'the pairing arm reads the vendored pin tree, so the vendor bootstrap must run first (ci.yml order)')
  assert.ok(pairing < install,
    'the pairing arm is file-only: it must run before the install like the other pin gates')
  assert.match(executable.slice(bootstrap, pairing), /source\/runtime same generation/u,
    'the step must name itself as the source/runtime same-generation pairing arm')
})

test('verify-windows-feed validates local feed metadata and fails closed on every mismatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'windows-feed-local-'))
  const nl = String.fromCharCode(10)
  try {
    const installerBytes = Buffer.from('windows-installer-fixture-bytes', 'utf8')
    const installerSha512 = createHash('sha512').update(installerBytes).digest('base64')
    const version = '1.2.3'
    const installerName = expectedWindowsInstallerName(version)
    assert.equal(installerName, 'dsh-chamber-electron-1.2.3-x64.exe')
    assert.equal(windowsFeedFileName(version), 'latest.yml')
    assert.equal(windowsFeedFileName('1.2.3-beta.1'), 'beta.yml')
    writeFileSync(join(root, installerName), installerBytes)
    const stableFeed = ({ includeSizes = true } = {}) => [
      `version: ${version}`,
      'files:',
      `  - url: ${installerName}`,
      `    sha512: ${installerSha512}`,
      ...(includeSizes ? [`    size: ${installerBytes.length}`] : []),
      `path: ${installerName}`,
      `sha512: ${installerSha512}`,
      ...(includeSizes ? [`size: ${installerBytes.length}`] : []),
      `releaseDate: '2026-12-16T00:00:00.000Z'`,
      '',
    ].join(nl)
    writeFileSync(join(root, 'latest.yml'), stableFeed())
    const facts = await verifyWindowsFeedLocal({ releaseDir: root, version })
    assert.equal(facts.feedName, 'latest.yml')
    assert.equal(facts.channel, 'latest')
    assert.equal(facts.installerName, installerName)
    assert.equal(facts.installerSize, installerBytes.length)
    assert.equal(facts.installerSha512, installerSha512)
    // electron-builder 26 with differentialPackage=false emits no size fields;
    // those feeds stay valid and the draft readback checks the remote asset size.
    writeFileSync(join(root, 'latest.yml'), stableFeed({ includeSizes: false }))
    const noSize = await verifyWindowsFeedLocal({ releaseDir: root, version })
    assert.equal(noSize.installerSize, installerBytes.length)
    writeFileSync(join(root, 'latest.yml'), [
      `version: '${version}'`,
      'files:',
      `  - url: ${installerName}`,
      `    sha512: ${installerSha512}`,
      `path: ${JSON.stringify(installerName)}`,
      `sha512: ${installerSha512}`,
    ].join(nl))
    const parsed = parseWindowsFeed(readFileSync(join(root, 'latest.yml'), 'utf8'))
    assert.equal(parsed.version, version)
    assert.equal(parsed.path, installerName)
    assert.equal(parsed.files[0].sha512, installerSha512)
    // beta channel positive
    rmSync(join(root, 'latest.yml'))
    const betaVersion = '1.2.3-beta.1'
    const betaInstaller = expectedWindowsInstallerName(betaVersion)
    writeFileSync(join(root, betaInstaller), installerBytes)
    writeFileSync(join(root, 'beta.yml'), [
      `version: ${betaVersion}`,
      'files:',
      `  - url: ${betaInstaller}`,
      `    sha512: ${installerSha512}`,
      `path: ${betaInstaller}`,
      `sha512: ${installerSha512}`,
    ].join(nl))
    const beta = await verifyWindowsFeedLocal({ releaseDir: root, version: betaVersion })
    assert.equal(beta.channel, 'beta')
    assert.equal(beta.feedName, 'beta.yml')
    rmSync(join(root, betaInstaller))
    rmSync(join(root, 'beta.yml'))
    writeFileSync(join(root, installerName), installerBytes)
    const rejects = async (text, pattern) => {
      writeFileSync(join(root, 'latest.yml'), text)
      await assert.rejects(() => verifyWindowsFeedLocal({ releaseDir: root, version }), pattern)
    }
    const base = stableFeed()
    const wrongSha512 = createHash('sha512').update('tampered').digest('base64')
    await rejects(base.replace(`sha512: ${installerSha512}`, `sha512: ${wrongSha512}`), /sha512/)
    await rejects(base.replace(`size: ${installerBytes.length}`, `size: ${installerBytes.length + 1}`), /size/)
    await rejects(base.replace(`  - url: ${installerName}`, '  - url: wrong-installer.exe'), /url/)
    await rejects(base.replace(`path: ${installerName}`, 'path: wrong-installer.exe'), /path/)
    await rejects(base.replace(`version: ${version}`, 'version: 9.9.9'), /version/)
    writeFileSync(join(root, 'latest.yml'), base)
    writeFileSync(join(root, 'beta.yml'), base)
    await assert.rejects(() => verifyWindowsFeedLocal({ releaseDir: root, version }), /coexist/)
    rmSync(join(root, 'beta.yml'))
    rmSync(join(root, 'latest.yml'))
    writeFileSync(join(root, 'beta.yml'), base)
    await assert.rejects(() => verifyWindowsFeedLocal({ releaseDir: root, version }), /missing Windows latest update feed/)
    rmSync(join(root, 'beta.yml'))
    writeFileSync(join(root, 'latest.yml'), base)
    writeFileSync(join(root, 'dsh-chamber-electron-1.2.3-x64.exe.blockmap'), 'blockmap')
    await assert.rejects(() => verifyWindowsFeedLocal({ releaseDir: root, version }), /blockmap/)
    rmSync(join(root, 'dsh-chamber-electron-1.2.3-x64.exe.blockmap'))
    rmSync(join(root, 'latest.yml'))
    await assert.rejects(() => verifyWindowsFeedLocal({ releaseDir: root, version }), /missing Windows latest update feed/)
    writeFileSync(join(root, 'latest.yml'), base.replace(`sha512: ${installerSha512}`, ''))
    await assert.rejects(() => verifyWindowsFeedLocal({ releaseDir: root, version }), /sha512/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verify-windows-feed CLI is fail-closed on a tampered feed', () => {
  const root = mkdtempSync(join(tmpdir(), 'windows-feed-cli-'))
  const nl = String.fromCharCode(10)
  try {
    const installerBytes = Buffer.from('cli-installer-bytes', 'utf8')
    const sha512 = createHash('sha512').update(installerBytes).digest('base64')
    const version = '2.0.0'
    const installerName = expectedWindowsInstallerName(version)
    writeFileSync(join(root, installerName), installerBytes)
    const feed = [
      `version: ${version}`,
      'files:',
      `  - url: ${installerName}`,
      `    sha512: ${sha512}`,
      `path: ${installerName}`,
      `sha512: ${sha512}`,
    ].join(nl)
    writeFileSync(join(root, 'latest.yml'), feed)
    const script = new URL('./verify-windows-feed.mjs', import.meta.url).pathname
    const args = [script, '--release-dir', root, '--version', version]
    const good = spawnSync(process.execPath, args, { encoding: 'utf8' })
    assert.equal(good.status, 0, good.stderr)
    assert.ok(good.stdout.includes('Windows feed verified'))
    writeFileSync(join(root, 'latest.yml'), feed.replace(`sha512: ${sha512}`, `sha512: ${createHash('sha512').update('bad').digest('base64')}`))
    const bad = spawnSync(process.execPath, args, { encoding: 'utf8' })
    assert.equal(bad.status, 1, bad.stdout)
    assert.ok(bad.stderr.includes('Windows update feed verification failed'))
    assert.ok(bad.stderr.includes('sha512'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('verifyDraftReleaseAssets matches names/sizes/hashes and fails closed', async () => {
  const nl = String.fromCharCode(10)
  const installer = Buffer.from('draft-installer-bytes', 'utf8')
  const feedBytes = Buffer.from(`version: 4.5.6${nl}`, 'utf8')
  const sha256 = data => createHash('sha256').update(data).digest('hex')
  const expectedInstaller = { name: expectedWindowsInstallerName('4.5.6'), size: installer.length, sha256: sha256(installer) }
  const expectedFeed = { name: windowsFeedFileName('4.5.6'), size: feedBytes.length, sha256: sha256(feedBytes) }
  const apiBase = 'https://api.test'
  const repository = 'owner/repo'
  const releaseId = '42'
  const releaseUrl = `${apiBase}/repos/${repository}/releases/${releaseId}`
  const assetsUrl = `${apiBase}/repos/${repository}/releases/${releaseId}/assets?per_page=100`
  const installerUrl = `${apiBase}/repos/${repository}/releases/assets/7`
  const feedUrl = `${apiBase}/repos/${repository}/releases/assets/8`
  const baseAssets = [
    { name: expectedInstaller.name, size: expectedInstaller.size, digest: `sha256:${expectedInstaller.sha256}`, url: installerUrl, id: 7 },
    { name: expectedFeed.name, size: expectedFeed.size, digest: null, url: feedUrl, id: 8 },
    { name: 'gateway.tgz', size: 1, digest: null, url: `${apiBase}/repos/${repository}/releases/assets/9`, id: 9 },
  ]
  const makeFetch = ({ assets, downloads = new Map(), status = 200, release = { draft: true, tag_name: 'v4.5.6' } }) => {
    const calls = []
    const fetchImpl = async (url, init = {}) => {
      const href = String(url)
      calls.push({ url: href, init })
      if (href === releaseUrl) {
        if (status !== 200) return new Response('denied', { status })
        return new Response(JSON.stringify(release), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (status !== 200 && href === assetsUrl) return new Response('denied', { status })
      if (href === assetsUrl) return new Response(JSON.stringify(assets), { status: 200, headers: { 'content-type': 'application/json' } })
      const body = downloads.get(href)
      if (body !== undefined) return new Response(body, { status: 200 })
      return new Response('not found', { status: 404 })
    }
    return { calls, fetchImpl }
  }
  const baseArgs = { releaseId, repository, version: '4.5.6', installer: expectedInstaller, feed: expectedFeed, token: 'test-token', apiBase }
  const success = makeFetch({ assets: baseAssets, downloads: new Map([[feedUrl, feedBytes]]) })
  const result = await verifyDraftReleaseAssets({ ...baseArgs, fetchImpl: success.fetchImpl })
  assert.deepEqual(result.assets, [
    { role: 'installer', name: expectedInstaller.name, size: expectedInstaller.size, sha256: expectedInstaller.sha256, hashSource: 'digest' },
    { role: 'feed', name: expectedFeed.name, size: expectedFeed.size, sha256: expectedFeed.sha256, hashSource: 'download' },
  ])
  assert.equal(success.calls.length, 3)
  assert.equal(success.calls[0].url, releaseUrl)
  assert.equal(success.calls[0].init.headers.authorization, 'Bearer test-token')
  assert.equal(success.calls[1].url, assetsUrl)
  assert.equal(success.calls[2].url, feedUrl)
  assert.equal(success.calls[2].init.headers.accept, 'application/octet-stream')
  const fallback = makeFetch({ assets: baseAssets.map(asset => ({ ...asset, digest: null })), downloads: new Map([[installerUrl, installer], [feedUrl, feedBytes]]) })
  const fallbackResult = await verifyDraftReleaseAssets({ ...baseArgs, fetchImpl: fallback.fetchImpl })
  assert.deepEqual(fallbackResult.assets.map(asset => asset.hashSource), ['download', 'download'])
  assert.equal(fallback.calls.length, 4)
  const reject = async (assets, downloads, pattern, overrides = {}) => {
    const mock = makeFetch({ assets, downloads, ...overrides })
    await assert.rejects(() => verifyDraftReleaseAssets({ ...baseArgs, fetchImpl: mock.fetchImpl }), pattern)
  }
  await reject(baseAssets.filter(asset => asset.name !== expectedInstaller.name), new Map(), /missing required installer asset/)
  await reject(baseAssets.map(asset => asset.name === expectedInstaller.name ? { ...asset, size: asset.size + 1 } : asset), new Map(), /size/)
  await reject(baseAssets.map(asset => asset.name === expectedInstaller.name ? { ...asset, digest: `sha256:${'0'.repeat(64)}` } : asset), new Map(), /sha256 digest/)
  await reject(baseAssets, new Map([[feedUrl, Buffer.alloc(feedBytes.length, 0x78)]]), /sha256 does not match local bytes/)
  await reject(baseAssets.map(asset => asset.name === expectedInstaller.name ? { ...asset, digest: null } : asset), new Map([[feedUrl, feedBytes]]), /download failed .*HTTP 404/)
  await reject(baseAssets, new Map(), /HTTP 401/, { status: 401 })
  await reject([...baseAssets, { ...baseAssets[0] }], new Map(), /duplicate installer/)
  await reject([...baseAssets, { name: 'beta.yml', size: 1, digest: null, url: `${apiBase}/repos/${repository}/releases/assets/10`, id: 10 }], new Map(), /opposite-channel feed/)
  await reject([...baseAssets, { name: 'dsh-chamber-electron-4.5.6-x64.exe.blockmap', size: 1, digest: null, url: `${apiBase}/repos/${repository}/releases/assets/11`, id: 11 }], new Map(), /blockmap/)
  await reject(baseAssets, new Map(), /not a draft/, { release: { draft: false, tag_name: 'v4.5.6' } })
  await reject(baseAssets, new Map(), /tag_name/, { release: { draft: true, tag_name: 'v9.9.9' } })
  await assert.rejects(() => verifyDraftReleaseAssets({ ...baseArgs, token: '', fetchImpl: success.fetchImpl }), /GH_TOKEN or GITHUB_TOKEN/)
})

test('verifyDraftReleaseAssets enforces HTTPS/origin redirects, remote blockmap/tag/draft, and fetch timeouts', async () => {
  const nl = String.fromCharCode(10)
  const q = String.fromCharCode(34)
  const installer = Buffer.from('hardening-installer', 'utf8')
  const feedBytes = Buffer.from('version: 4.5.6' + nl, 'utf8')
  const sha256 = data => createHash('sha256').update(data).digest('hex')
  const version = '4.5.6'
  const repository = 'owner/repo'
  const releaseId = '42'
  const expectedInstaller = { name: expectedWindowsInstallerName(version), size: installer.length, sha256: sha256(installer) }
  const expectedFeed = { name: windowsFeedFileName(version), size: feedBytes.length, sha256: sha256(feedBytes) }
  const apiBase = 'https://api.test'
  const urlsFor = base => ({
    release: base + '/repos/' + repository + '/releases/' + releaseId,
    assets: base + '/repos/' + repository + '/releases/' + releaseId + '/assets?per_page=100',
    installer: base + '/repos/' + repository + '/releases/assets/7',
    feed: base + '/repos/' + repository + '/releases/assets/8',
  })
  const json = (value, headers = {}) => new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  })
  const routeFetch = routes => {
    const calls = []
    const fetchImpl = async (url, init = {}) => {
      const href = String(url)
      calls.push({ url: href, init })
      const handler = routes.get(href)
      if (handler === undefined) return new Response('not found', { status: 404 })
      return await (typeof handler === 'function' ? handler(href, init) : handler)
    }
    return { calls, fetchImpl }
  }
  const assetsFor = (u, installerDigest = null, feedDigest = 'sha256:' + expectedFeed.sha256) => [
    { name: expectedInstaller.name, size: expectedInstaller.size, digest: installerDigest, url: u.installer, id: 7 },
    { name: expectedFeed.name, size: expectedFeed.size, digest: feedDigest, url: u.feed, id: 8 },
  ]
  const baseRoutes = (u, assets = assetsFor(u)) => new Map([
    [u.release, () => json({ draft: true, tag_name: 'v' + version })],
    [u.assets, () => json(assets)],
    [u.installer, () => new Response(installer, { status: 200 })],
    [u.feed, () => new Response(feedBytes, { status: 200 })],
  ])
  const argsFor = (base, extra = {}) => ({
    releaseId,
    repository,
    version,
    installer: expectedInstaller,
    feed: expectedFeed,
    token: 'test-token',
    apiBase: base,
    ...extra,
  })
  // 1. HTTP API base is refused unless the explicit loopback test exception is set.
  const httpBase = 'http://127.0.0.1:1234'
  const httpUrls = urlsFor(httpBase)
  const refusedHttp = routeFetch(baseRoutes(httpUrls))
  await assert.rejects(() => verifyDraftReleaseAssets({ ...argsFor(httpBase), fetchImpl: refusedHttp.fetchImpl }), /HTTPS/)
  assert.equal(refusedHttp.calls.length, 0)
  const loopback = routeFetch(baseRoutes(httpUrls))
  const loopbackResult = await verifyDraftReleaseAssets({ ...argsFor(httpBase, { allowLoopbackHttp: true }), fetchImpl: loopback.fetchImpl })
  assert.equal(loopbackResult.assets.length, 2, 'explicit loopback HTTP exception still verifies')
  // 2. Malicious Link next is refused before any cross-origin request.
  const u = urlsFor(apiBase)
  const evilLink = '<https://evil.test/next>; rel=' + q + 'next' + q
  const linkRoutes = baseRoutes(u, [assetsFor(u)[0]])
  linkRoutes.set(u.assets, () => json([assetsFor(u)[0]], { link: evilLink }))
  const badLink = routeFetch(linkRoutes)
  await assert.rejects(() => verifyDraftReleaseAssets({ ...argsFor(apiBase), fetchImpl: badLink.fetchImpl }), /cross-origin/)
  assert.equal(badLink.calls.some(call => call.url.includes('evil.test')), false)
  // 3. Cross-origin asset.url is refused before any download.
  const evilUrl = 'https://evil.test/installer.exe'
  const evilAssetRoutes = baseRoutes(u, [
    { name: expectedInstaller.name, size: expectedInstaller.size, digest: null, url: evilUrl, id: 7 },
    assetsFor(u)[1],
  ])
  const badAsset = routeFetch(evilAssetRoutes)
  await assert.rejects(() => verifyDraftReleaseAssets({ ...argsFor(apiBase), fetchImpl: badAsset.fetchImpl }), /cross-origin/)
  assert.equal(badAsset.calls.some(call => call.url.includes('evil.test')), false)
  // 4. API redirects: cross-origin and non-HTTPS both fail closed.
  const crossApiRoutes = baseRoutes(u)
  crossApiRoutes.set(u.release, () => new Response(null, { status: 302, headers: { location: 'https://evil.test/release' } }))
  const crossApi = routeFetch(crossApiRoutes)
  await assert.rejects(() => verifyDraftReleaseAssets({ ...argsFor(apiBase), fetchImpl: crossApi.fetchImpl }), /cross-origin redirect/)
  assert.equal(crossApi.calls.some(call => call.url.includes('evil.test')), false)
  const plainApiRoutes = baseRoutes(u)
  plainApiRoutes.set(u.release, () => new Response(null, { status: 302, headers: { location: 'http://api.test/release' } }))
  const plainApi = routeFetch(plainApiRoutes)
  await assert.rejects(() => verifyDraftReleaseAssets({ ...argsFor(apiBase), fetchImpl: plainApi.fetchImpl }), /non-HTTPS/)
  // 5. Asset download follows a cross-origin HTTPS redirect without Authorization.
  const objectsUrl = 'https://objects.test/download/7'
  const crossDownloadRoutes = baseRoutes(u, assetsFor(u, null, 'sha256:' + expectedFeed.sha256))
  crossDownloadRoutes.set(u.installer, () => new Response(null, { status: 302, headers: { location: objectsUrl } }))
  crossDownloadRoutes.set(objectsUrl, () => new Response(installer, { status: 200 }))
  const crossDownload = routeFetch(crossDownloadRoutes)
  const downloaded = await verifyDraftReleaseAssets({ ...argsFor(apiBase), fetchImpl: crossDownload.fetchImpl })
  assert.equal(downloaded.assets[0].hashSource, 'download')
  const objectsCall = crossDownload.calls.find(call => call.url === objectsUrl)
  assert.ok(objectsCall, 'the cross-origin redirect was followed')
  assert.equal(objectsCall.init.headers.authorization, undefined, 'Authorization is stripped across origins')
  assert.equal(crossDownload.calls.find(call => call.url === u.installer).init.headers.authorization, 'Bearer test-token')
  // 6. Non-HTTPS download redirects fail closed.
  const httpDownloadRoutes = baseRoutes(u, assetsFor(u, null, 'sha256:' + expectedFeed.sha256))
  httpDownloadRoutes.set(u.installer, () => new Response(null, { status: 302, headers: { location: 'http://objects.test/download/7' } }))
  const httpDownload = routeFetch(httpDownloadRoutes)
  await assert.rejects(() => verifyDraftReleaseAssets({ ...argsFor(apiBase), fetchImpl: httpDownload.fetchImpl }), /non-HTTPS/)
  assert.equal(httpDownload.calls.some(call => call.url.startsWith('http://objects.test')), false)
  // 7. Same-origin Link pagination still works.
  const pageTwo = u.assets + '&page=2'
  const pageLink = '<' + pageTwo + '>; rel=' + q + 'next' + q
  const pagedAssets = assetsFor(u, 'sha256:' + expectedInstaller.sha256)
  const pagedRoutes = new Map([
    [u.release, () => json({ draft: true, tag_name: 'v' + version })],
    [u.assets, () => json([pagedAssets[0]], { link: pageLink })],
    [pageTwo, () => json([pagedAssets[1]])],
  ])
  const paged = routeFetch(pagedRoutes)
  const pagedResult = await verifyDraftReleaseAssets({ ...argsFor(apiBase), fetchImpl: paged.fetchImpl })
  assert.equal(pagedResult.assets.length, 2)
  assert.equal(paged.calls.some(call => call.url === pageTwo), true)
  // 8. Fetch timeouts fail closed for API requests and asset downloads.
  const hanging = (href, init) => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const apiTimeoutRoutes = baseRoutes(u)
  apiTimeoutRoutes.set(u.release, hanging)
  const apiTimeout = routeFetch(apiTimeoutRoutes)
  await assert.rejects(
    () => verifyDraftReleaseAssets({ ...argsFor(apiBase, { timeoutMs: 20 }), fetchImpl: apiTimeout.fetchImpl }),
    error => {
      assert.match(error.message, /timed out/)
      assert.equal(error.message.includes('test-token'), false)
      return true
    },
  )
  const downloadTimeoutRoutes = baseRoutes(u, assetsFor(u, null, 'sha256:' + expectedFeed.sha256))
  downloadTimeoutRoutes.set(u.installer, hanging)
  const downloadTimeout = routeFetch(downloadTimeoutRoutes)
  await assert.rejects(
    () => verifyDraftReleaseAssets({ ...argsFor(apiBase, { downloadTimeoutMs: 20 }), fetchImpl: downloadTimeout.fetchImpl }),
    /timed out/,
  )
})

test('release workflow verifies Windows feed after upload and draft assets before finalize', () => {
  const nl = String.fromCharCode(10)
  const code = windowsBuild.split(nl).filter(line => !line.trim().startsWith('#')).join(nl)
  const stepOf = name => {
    const marker = '      - name: ' + name
    const start = code.indexOf(marker)
    assert.ok(start !== -1, 'missing Windows build step: ' + name)
    const nextMarker = nl + '      - name: '
    const next = code.indexOf(nextMarker, start + 1)
    return code.slice(start, next === -1 ? undefined : next)
  }
  const packageStep = stepOf('Build and package Windows app')
  const verifyStep = stepOf('Verify packaged Windows app against the signing policy')
  const draftStep = stepOf('Verify draft Windows release assets (feed + installer)')
  const smokeStep = stepOf('Windows packaged runtime smoke')
  assert.ok(packageStep.includes('--publish='), 'the package step performs the upload')
  assert.ok(packageStep.includes('always'), 'formal runs publish to the draft release')
  assert.ok(verifyStep.includes('verify-windows-feed.mjs'), 'the Windows verify step runs the feed verifier')
  assert.ok(verifyStep.includes('--release-dir packages/desktop/release'))
  assert.ok(verifyStep.includes('--version'))
  assert.ok(verifyStep.indexOf('dry_run') < verifyStep.indexOf('verify-windows-feed.mjs'), 'local feed verification is gated to formal runs')
  assert.ok(draftStep.includes('dry_run !='), 'draft readback is skipped for dry runs')
  assert.ok(draftStep.includes('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}'))
  assert.ok(draftStep.includes('RELEASE_ID: ${{ needs.create-release.outputs.release_id }}'))
  assert.ok(draftStep.includes('VERSION: ${{ needs.create-release.outputs.version }}'))
  assert.ok(draftStep.includes('GITHUB_REPOSITORY: ${{ github.repository }}'))
  assert.ok(draftStep.includes('create-release did not expose a release id'))
  assert.ok(draftStep.includes('verify-windows-feed.mjs'))
  assert.ok(draftStep.includes('--draft-release-id'))
  assert.equal(draftStep.includes('continue-on-error'), false, 'draft readback failure must block build-windows/finalize')
  const packageAt = code.indexOf('Build and package Windows app')
  const verifyAt = code.indexOf('Verify packaged Windows app against the signing policy')
  const draftAt = code.indexOf('Verify draft Windows release assets (feed + installer)')
  const smokeAt = code.indexOf('Windows packaged runtime smoke')
  assert.ok(packageAt < verifyAt && verifyAt < draftAt && draftAt < smokeAt, 'upload -> local verify -> draft readback -> runtime smoke')
  assert.ok(smokeStep.includes('windows-runtime-smoke.mjs'))
  assert.ok(workflow.indexOf('Verify draft Windows release assets (feed + installer)') < workflow.indexOf('  finalize-release:'), 'draft readback runs before the finalize job')
  const finalize = jobBlock(workflow, 'finalize-release')
  assert.ok(finalize.includes(`needs.build-windows.result == 'success'`), 'finalize requires the Windows leg (including draft readback) to succeed')
})
