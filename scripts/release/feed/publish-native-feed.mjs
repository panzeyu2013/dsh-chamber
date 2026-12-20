// Only publish-swift-feed calls this, after the version's release is public.
// All retries use its signed bytes. No signing credentials or build tree required.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { sha256File } from '../../../packages/desktop/scripts/build-manifest.mjs'
import { isCliEntry } from '../../lib/cli.mjs'
import {
  APPCAST_ITEM_PATTERN,
  NATIVE_BETA_ROLLING_TAG as rolling,
  nativeBetaRollingDownloadPrefix,
  nativeMacFeed,
  appcastSparkleField,
} from '../preflight/release-artifacts.mjs'
import { compareReleaseVersions, releaseChannel } from '../preflight/release-semver.mjs'
import { appcastItemBlocks, mergeRollingBetaFeed } from './merge-native-feed.mjs'
import { verifyNativeAppcast, verifyAdvertisedSignatures } from './verify-native-appcast.mjs'

const feed = 'appcast-swift-beta.xml'
const backup = feed + '.previous'

function github(repository, sha) {
  const api = 'repos/' + repository + '/releases'
  const gh = (...args) =>
    execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 ** 2 }).trim()
  function lookup(tag) {
    try {
      return gh('api', api + '/tags/' + tag, '--jq', 'select(.draft == false) | .id')
    } catch (error) {
      if (tag === rolling && /\bHTTP 404\b/u.test(error.stderr)) return null
      throw error
    }
  }
  return {
    lookup,
    create() {
      gh(
        'release',
        'create',
        rolling,
        '--repo',
        repository,
        '--target',
        sha,
        '--prerelease',
        '--title',
        'dsh-chamber Swift beta appcast (rolling)',
        '--notes',
        'Swift beta update feed and its signed archives.',
      )
    },
    assets() {
      const id = lookup(rolling)
      if (!id) throw new Error('Rolling release not public')
      const rows = gh('api', api + '/' + id + '/assets?per_page=100', '--paginate', '--jq', '.[] | [.name,.id] | @tsv')
      return new Map(rows ? rows.split('\n').map(row => row.split('\t')) : [])
    },
    download(tag, name, dir) {
      gh('release', 'download', tag, '--repo', repository, '--pattern', name, '--dir', dir, '--clobber')
      return join(dir, name)
    },
    upload(file) {
      gh('release', 'upload', rolling, file, '--repo', repository)
    },
    rename(id, name) {
      gh('api', '-X', 'PATCH', api + '/assets/' + id, '-f', 'name=' + name)
    },
    remove(id) {
      gh('api', '-X', 'DELETE', api + '/assets/' + id)
    },
    checkXml(file) {
      execFileSync('xmllint', ['--nonet', '--noout', file])
    },
  }
}

function sameBytes(a, b) {
  return sha256File(a) === sha256File(b)
}

// Never clobber the live feed during a network upload. Retain a recoverable
// copy across the two GitHub rename requests, including on a cancelled run.
function promote(remote, candidate, previous, checkDir) {
  const pending = feed + '.next'
  if (previous && sameBytes(previous, candidate)) return
  const files = remote.assets()
  // Never read back into the path we uploaded: a missing download must be visible.
  const staged = join(dirname(candidate), pending)
  copyFileSync(candidate, staged)
  if (files.has(pending)) remote.remove(files.get(pending))
  remote.upload(staged)
  const id = remote.assets().get(pending)
  if (!id || !sameBytes(candidate, remote.download(rolling, pending, checkDir)))
    throw new Error('Staged feed readback failed')
  const current = files.get(feed)
  try {
    if (current) {
      if (files.has(backup)) remote.remove(files.get(backup))
      remote.rename(current, backup)
    }
    remote.rename(id, feed)
  } catch (error) {
    const after = remote.assets()
    if (current && !after.has(feed) && after.has(backup)) remote.rename(after.get(backup), feed)
    throw error
  }
  if (!sameBytes(candidate, remote.download(rolling, feed, checkDir))) throw new Error('Published feed readback failed')
}

export function publishNativeFeed({ version, repository, releaseId, publicKey }, remote) {
  const channel = releaseChannel(version)
  const beta = channel === 'beta'
  const tag = 'v' + version
  if (!publicKey || !releaseId || remote.lookup(tag) !== releaseId)
    throw new Error('Expected public version release and public key')
  const exists = remote.lookup(rolling) !== null
  if (!exists && !beta) return 'no beta channel'
  const dir = mkdtempSync(join(tmpdir(), 'chamber-rolling-'))
  try {
    const checkDir = join(dir, 'readback')
    mkdirSync(checkDir)
    const files = exists ? remote.assets() : new Map()
    const previousName = files.has(feed) ? feed : files.has(backup) ? backup : null
    if (!beta && !previousName) return '::warning::rolling release has no beta feed, skipping stable refresh'
    const previous = previousName ? remote.download(rolling, previousName, checkDir) : null
    if (previous) remote.checkXml(previous)
    const previousXml = previous && readFileSync(previous, 'utf8')
    if (previousXml !== null) {
      // A truncated download must not turn an existing channel into a first publication.
      const history = appcastItemBlocks(previousXml).map(item => {
        if (!/^\d+(?:\.\d+)*$/u.test(appcastSparkleField(item, 'version')))
          throw new Error('Invalid rolling feed comparison version')
        const old = appcastSparkleField(item, 'shortVersionString')
        return { version: old, channel: releaseChannel(old) }
      })
      if (!history.some(item => item.channel === 'beta')) throw new Error('Rolling feed is missing its beta history')
      if (previousName === backup) remote.rename(files.get(backup), feed)
      for (const item of history) {
        if (item.channel === channel && compareReleaseVersions(item.version, version) > 0)
          throw new Error('Refusing to replace a newer rolling entry')
      }
    }
    const source = remote.download(tag, nativeMacFeed(version), dir)
    remote.checkXml(source)
    verifyNativeAppcast(version, source, { singleItem: !beta })
    const candidateDir = join(dir, 'candidate')
    mkdirSync(candidateDir)
    const candidate = join(candidateDir, feed)
    const prefix = nativeBetaRollingDownloadPrefix(repository)
    // Another channel may have advanced since the version was built. Keep
    // the highest final and never rewrite a previously published item's URLs.
    const sourceXml = readFileSync(source, 'utf8')
    // generate_appcast may rebuild historical deltas while staging this beta.
    // Only this version's signed archives are being published. Take older
    // items verbatim from the live feed, with their original URLs and signatures.
    const merged = mergeRollingBetaFeed({
      betaFeedXml: beta
        ? sourceXml.replace(APPCAST_ITEM_PATTERN, item =>
            appcastSparkleField(item, 'shortVersionString') === version ? item : '',
          )
        : previousXml,
      stableFeedXml: sourceXml,
      previousFeedXml: previousXml,
      downloadUrlPrefix: beta ? null : prefix,
    })
    writeFileSync(candidate, merged.xml)
    remote.checkXml(candidate)
    const advertised = verifyNativeAppcast(version, candidate, { requireFinalItem: !beta })
    const archives = [advertised.enclosure, ...advertised.deltas.map(d => d.url)].map(url => {
      const name = basename(url)
      if (url !== prefix + name || !/^[a-zA-Z0-9_.+-]+\.(zip|delta)$/u.test(name))
        throw new Error('Unexpected rolling enclosure ' + url)
      return remote.download(tag, name, dir)
    })
    verifyAdvertisedSignatures(advertised, { signaturesDir: dir, publicKey })
    if (!exists) remote.create()
    for (const file of archives) {
      const name = basename(file)
      if (!files.has(name)) remote.upload(file)
      if (!sameBytes(file, remote.download(rolling, name, checkDir)))
        throw new Error('Rolling archive bytes differ: ' + name)
    }
    promote(remote, candidate, previous, checkDir)
    return 'Verified rolling feed for ' + version
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (isCliEntry(import.meta.url)) {
  const {
    VERSION: version,
    GITHUB_REPOSITORY: repository,
    RELEASE_ID: releaseId,
    SPARKLE_PUBLIC_ED_KEY: publicKey,
    GITHUB_SHA: sha,
  } = process.env
  console.log(publishNativeFeed({ version, repository, releaseId, publicKey }, github(repository, sha)))
}
