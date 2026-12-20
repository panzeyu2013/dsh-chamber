#!/usr/bin/env node
/**
 * Shared Windows native shared-texture records/integrity checks.
 *
 * Upstream desktop writes one build record per addon beside each .node
 * (apps/desktop/native/shared-texture/scripts/build.ts:71-75) and verifies
 * record platform/sha256 + PE architecture on package (scripts/verify-shared-texture.mjs:17-27).
 * Chamber's build-textures, pack-input-guards and verify-windows-pack previously
 * kept three separate file lists and only checked frame-forwarding.json fields.
 * This module is the single manifest/validator for that contract.
 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Relative directory under the packaged app / desktop source that carries the addons. */
export const WINDOWS_NATIVE_TEXTURE_DIR = 'lib/native/win32-x64'

/** The three addons built by build-textures.mjs for Windows. */
export const NATIVE_TEXTURE_NAMES = Object.freeze(['shared-texture-hop', 'shared-texture-ingress', 'frame-forwarding'])

/** Addon names that carry a protocolVersion/capabilities record field. */
export const FRAME_FORWARDING_ADDON = 'frame-forwarding'

/** Required license files for the Windows addon set. */
export const WINDOWS_NATIVE_TEXTURE_LICENSES = Object.freeze(['frame-forwarding.LICENSE', 'win-delay-load.LICENSE'])

/** Required files in lib/native/win32-x64 (addons + records + licenses). */
export const WINDOWS_NATIVE_TEXTURE_FILES = Object.freeze([
  ...NATIVE_TEXTURE_NAMES.map(name => `${name}.node`),
  ...NATIVE_TEXTURE_NAMES.map(name => `${name}.json`),
  ...WINDOWS_NATIVE_TEXTURE_LICENSES,
])

/** PE COFF machine constants used by the architecture guard. */
export const PE_MACHINE = Object.freeze({ x64: 0x8664, arm64: 0xaa64 })

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function sha256File(file) {
  return sha256Hex(readFileSync(file))
}

/**
 * Validate the complete PE header envelope (DOS + PE signature + COFF +
 * PE32/PE32+ optional header magic/size + section table/file bounds).
 * Truncated images, missing/zero optional headers, e_lfanew out of bounds,
 * mismatched machine/magic pairs and out-of-file section tables fail closed.
 * @param {Buffer} bytes - buffer containing at least the header through the section table.
 * @param {number} fileSize - actual file size for raw-section bounds checks.
 */
function parsePeHeader(bytes, fileSize) {
  if (!Buffer.isBuffer(bytes) || fileSize < 64 || bytes.length < 64) return null
  if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) return null
  const peOffset = bytes.readUInt32LE(0x3c)
  if (peOffset < 64 || peOffset > 0x7fffffff || peOffset + 24 > fileSize || peOffset + 24 > bytes.length) return null
  if (
    bytes[peOffset] !== 0x50 ||
    bytes[peOffset + 1] !== 0x45 ||
    bytes[peOffset + 2] !== 0 ||
    bytes[peOffset + 3] !== 0
  )
    return null
  const machine = bytes.readUInt16LE(peOffset + 4)
  const sections = bytes.readUInt16LE(peOffset + 6)
  const optionalSize = bytes.readUInt16LE(peOffset + 20)
  if (sections < 1 || sections > 96) return null
  const optionalStart = peOffset + 24
  if (optionalSize < 2 || optionalStart + optionalSize > fileSize || optionalStart + optionalSize > bytes.length)
    return null
  const magic = bytes.readUInt16LE(optionalStart)
  if (magic !== 0x10b && magic !== 0x20b) return null
  const pe32Plus = magic === 0x20b
  if ((machine === 0x8664 || machine === 0xaa64) && !pe32Plus) return null
  if ((machine === 0x14c || machine === 0x1c0 || machine === 0x1c4) && pe32Plus) return null
  if (optionalSize < (pe32Plus ? 112 : 96)) return null
  const sectionTable = optionalStart + optionalSize
  const sectionTableEnd = sectionTable + sections * 40
  if (sectionTableEnd > fileSize || sectionTableEnd > bytes.length) return null
  for (let index = 0; index < sections; index += 1) {
    const section = sectionTable + index * 40
    const rawSize = bytes.readUInt32LE(section + 16)
    const rawPointer = bytes.readUInt32LE(section + 20)
    if (rawSize > 0 && (rawPointer > fileSize || rawSize > fileSize - rawPointer)) return null
  }
  return { machine, sections, optionalSize, magic, pe32Plus, peOffset, optionalStart, sectionTable }
}

/**
 * Read the COFF machine type from a PE/COFF buffer; all PE header envelope
 * checks from {@link parsePeHeader} apply (no header-only/truncated shortcut).
 * @returns {number | null} machine type, or null when the buffer is not a complete PE header.
 */
export function peMachine(buffer) {
  return parsePeHeader(buffer, Buffer.isBuffer(buffer) ? buffer.length : 0)?.machine ?? null
}

function readExactAt(fd, length, position) {
  const buffer = Buffer.alloc(length)
  return readSync(fd, buffer, 0, length, position) === length ? buffer : null
}

/**
 * Inspect an arbitrary file's PE header without reading the whole body.
 * For non-x64 PE32/PE32+ files it also parses the CLR/COM descriptor
 * (data directory 14 -> IMAGE_COR20_HEADER) so callers can distinguish a
 * legitimate .NET AnyCPU assembly from a native x86 binary. Header envelope
 * validation is shared with peMachine; malformed/truncated PE files return
 * mz-invalid and never enter the runtime signing allow set.
 * @returns {{ kind: 'pe', machine: number, managed: { flags: number, ilOnly: boolean, requires32Bit: boolean, anyCpu: boolean } | null } | { kind: 'mz-invalid' } | { kind: 'other' } | { kind: 'unreadable' }}
 */
export function inspectPeFile(file) {
  let fd
  try {
    fd = openSync(file, 'r')
    const header = Buffer.alloc(64)
    const readBytes = readSync(fd, header, 0, 64, 0)
    if (readBytes < 2) return { kind: 'other' }
    if (header[0] !== 0x4d || header[1] !== 0x5a) return { kind: 'other' }
    if (readBytes < 64) return { kind: 'mz-invalid' }
    const fileSize = statSync(file).size
    const peOffset = header.readUInt32LE(0x3c)
    if (peOffset < 64 || peOffset > 0x7fffffff || peOffset + 24 > fileSize) return { kind: 'mz-invalid' }
    const coff = readExactAt(fd, 24, peOffset)
    if (coff === null || coff.readUInt32LE(0) !== 0x4550) return { kind: 'mz-invalid' }
    const sections = coff.readUInt16LE(6)
    const optionalSize = coff.readUInt16LE(20)
    if (sections < 1 || sections > 96 || optionalSize < 2) return { kind: 'mz-invalid' }
    const headerEnd = peOffset + 24 + optionalSize + sections * 40
    if (headerEnd > fileSize) return { kind: 'mz-invalid' }
    const prefix = readExactAt(fd, headerEnd, 0)
    if (prefix === null) return { kind: 'mz-invalid' }
    const layout = parsePeHeader(prefix, fileSize)
    if (layout === null) return { kind: 'mz-invalid' }
    let managed = null
    if (layout.optionalSize >= 4) {
      const optional = prefix.subarray(layout.optionalStart, layout.optionalStart + layout.optionalSize)
      const numberOfRvaAndSizesOffset = layout.pe32Plus ? 108 : 92
      const dataDirectoryBase = layout.pe32Plus ? 112 : 96
      if (optional.length >= numberOfRvaAndSizesOffset + 4) {
        const numberOfRvaAndSizes = optional.readUInt32LE(numberOfRvaAndSizesOffset)
        if (numberOfRvaAndSizes > 14 && optional.length >= dataDirectoryBase + 15 * 8) {
          const clrRva = optional.readUInt32LE(dataDirectoryBase + 14 * 8)
          const clrSize = optional.readUInt32LE(dataDirectoryBase + 14 * 8 + 4)
          if (clrRva !== 0 && clrSize !== 0) {
            let clrFileOffset = null
            for (let index = 0; index < layout.sections; index += 1) {
              const section = layout.sectionTable + index * 40
              const virtualSize = prefix.readUInt32LE(section + 8)
              const virtualAddress = prefix.readUInt32LE(section + 12)
              const sizeOfRawData = prefix.readUInt32LE(section + 16)
              const pointerToRawData = prefix.readUInt32LE(section + 20)
              const span = Math.max(virtualSize, sizeOfRawData)
              if (span > 0 && clrRva >= virtualAddress && clrRva < virtualAddress + span) {
                clrFileOffset = pointerToRawData + (clrRva - virtualAddress)
                break
              }
            }
            if (clrFileOffset !== null && clrFileOffset + 24 <= fileSize) {
              const corHeader = readExactAt(fd, 24, clrFileOffset)
              if (corHeader !== null && corHeader.readUInt32LE(0) >= 20) {
                const flags = corHeader.readUInt32LE(16)
                const ilOnly = (flags & 0x1) !== 0
                const requires32Bit = (flags & 0x2) !== 0
                const nativeEntryPoint = (flags & 0x10) !== 0
                managed = { flags, ilOnly, requires32Bit, anyCpu: ilOnly && !requires32Bit && !nativeEntryPoint }
              }
            }
          }
        }
      }
    }
    return { kind: 'pe', machine: layout.machine, managed }
  } catch {
    return { kind: 'unreadable' }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
/**
 * Policy shared by pnpm extraResources filtering and runtime PE verification:
 * target-machine PE is allowed; .exe/.dll may also be a managed IL-only
 * AnyCPU assembly. .node/.pyd must be a real target-machine native PE.
 * @param {string} fileName
 * @param {{ kind?: string, machine?: number, managed?: { anyCpu?: boolean } | null }} inspection
 * @param {number} [targetMachine]
 */
export function isAllowedWindowsRuntimePe(fileName, inspection, targetMachine = PE_MACHINE.x64) {
  if (inspection?.kind !== 'pe') return false
  if (inspection.machine === targetMachine) return true
  const lower = String(fileName).toLowerCase()
  return (lower.endsWith('.exe') || lower.endsWith('.dll')) && inspection.managed?.anyCpu === true
}
/**
 * Build a per-addon record matching upstream build.ts: platform + sha256, with
 * frame-forwarding also carrying protocolVersion/capabilities.
 * @param {{ name: string, platform: string, sha256: string, protocolVersion?: number, capabilities?: string[] }} input
 */
export function nativeTextureRecord({ name, platform, sha256, protocolVersion, capabilities }) {
  const record = { platform }
  if (name === FRAME_FORWARDING_ADDON) {
    record.protocolVersion = protocolVersion
    record.capabilities = capabilities === undefined ? undefined : [...capabilities]
  }
  record.sha256 = sha256
  return record
}

export function nativeTextureRecordPath(dir, name) {
  return join(dir, `${name}.json`)
}

/**
 * Validate the complete Windows addon directory: presence, record platform/sha256,
 * PE machine, frame-forwarding protocol fields and both licenses.
 * @param {string} dir - directory containing the addon files.
 * @param {{ platform?: string, arch?: 'x64' | 'arm64', names?: readonly string[], licenses?: readonly string[] }} [options]
 * @returns {{ problems: string[], records: Record<string, object> }}
 */
export function inspectNativeTextureDirectory(dir, options = {}) {
  const platform = options.platform ?? 'win32-x64'
  const arch = options.arch ?? 'x64'
  const names = options.names ?? NATIVE_TEXTURE_NAMES
  const licenses = options.licenses ?? WINDOWS_NATIVE_TEXTURE_LICENSES
  const expectedMachine = PE_MACHINE[arch]
  const problems = []
  const records = {}
  if (expectedMachine === undefined) throw new Error('unsupported texture architecture: ' + String(arch))
  for (const name of names) {
    const addonPath = join(dir, `${name}.node`)
    const recordPath = nativeTextureRecordPath(dir, name)
    if (!existsSync(addonPath)) {
      problems.push(`missing addon: ${name}.node`)
      continue
    }
    const bytes = readFileSync(addonPath)
    const actualSha256 = sha256Hex(bytes)
    const machine = peMachine(bytes)
    if (machine !== expectedMachine) {
      const rendered = machine === null ? 'not a PE image' : '0x' + machine.toString(16)
      problems.push(
        `${name}.node must be a ${arch} PE image (machine 0x${expectedMachine.toString(16)}), got ${rendered}`,
      )
    }
    if (!existsSync(recordPath)) {
      problems.push(`missing build record: ${name}.json`)
      continue
    }
    let record
    try {
      record = JSON.parse(readFileSync(recordPath, 'utf8'))
    } catch (error) {
      problems.push(`${name}.json is unreadable: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      problems.push(`${name}.json must be a JSON object`)
      continue
    }
    records[name] = record
    if (record.platform !== platform)
      problems.push(`${name}.json platform must be ${platform}, got ${JSON.stringify(record.platform)}`)
    if (typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(record.sha256)) {
      problems.push(`${name}.json must carry a lowercase 64-hex sha256`)
    } else if (record.sha256 !== actualSha256) {
      problems.push(`${name}.node sha256 differs from ${name}.json (expected ${record.sha256}, got ${actualSha256})`)
    }
    if (name === FRAME_FORWARDING_ADDON) {
      if (!Number.isInteger(record.protocolVersion) || record.protocolVersion <= 0) {
        problems.push(`${name}.json missing positive integer protocolVersion`)
      }
      if (!Array.isArray(record.capabilities) || record.capabilities.length === 0) {
        problems.push(`${name}.json missing non-empty capabilities`)
      }
    }
  }
  for (const license of licenses) {
    const licensePath = join(dir, license)
    if (!existsSync(licensePath)) {
      problems.push(`missing license: ${license}`)
      continue
    }
    try {
      if (statSync(licensePath).size === 0) problems.push(`empty license: ${license}`)
    } catch (error) {
      problems.push(`${license} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { problems, records }
}

/**
 * Pure convention helper used by tests and guard messages.
 * @returns {{ name: string, node: string, record: string }[]}
 */
export function nativeTextureEntries(names = NATIVE_TEXTURE_NAMES) {
  return names.map(name => ({ name, node: `${name}.node`, record: `${name}.json` }))
}
