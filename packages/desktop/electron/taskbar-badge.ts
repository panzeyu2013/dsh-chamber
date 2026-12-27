import type { BrowserWindow } from 'electron'
import { deflateSync } from 'node:zlib'
import { describeUnknownError } from '../deep-link.ts'
import type { HostSetBadgeResult } from '../host-edges.ts'

// --- Windows taskbar overlay badge (design 23 F10; Swift Dock badge parity) -------------
// A tiny 32x32 RGBA PNG (scaleFactor 2 → 16 logical DIP) with a red disc and white
// count text (cap 99+). Pure encoder keeps the main process dependency-free.
const OVERLAY_ICON_SIZE = 32
const OVERLAY_GLYPHS: Record<string, readonly string[]> = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  '+': ['000', '010', '111', '010', '000'],
}
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

function renderOverlayBadgePng(label: string): Buffer {
  const size = OVERLAY_ICON_SIZE
  const pixels = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x + 0.5 - size / 2
      const dy = y + 0.5 - size / 2
      const distance = Math.sqrt(dx * dx + dy * dy)
      if (distance > size / 2) continue
      const coverage = Math.min(1, size / 2 - distance)
      const offset = (y * size + x) * 4
      pixels[offset] = 229
      pixels[offset + 1] = 72
      pixels[offset + 2] = 77
      pixels[offset + 3] = Math.round(coverage * 255)
    }
  }
  const scale = label.length <= 2 ? 3 : 2
  const glyphWidth = 3 * scale
  const glyphHeight = 5 * scale
  const spacing = scale
  const textWidth = label.length * glyphWidth + (label.length - 1) * spacing
  let cursorX = Math.floor((size - textWidth) / 2)
  const cursorY = Math.floor((size - glyphHeight) / 2)
  for (const character of label) {
    const glyph = OVERLAY_GLYPHS[character]
    if (glyph !== undefined) {
      for (let row = 0; row < 5; row += 1) {
        const line = glyph[row] ?? ''
        for (let col = 0; col < 3; col += 1) {
          if (line[col] !== '1') continue
          for (let sy = 0; sy < scale; sy += 1) {
            for (let sx = 0; sx < scale; sx += 1) {
              const px = cursorX + col * scale + sx
              const py = cursorY + row * scale + sy
              if (px < 0 || py < 0 || px >= size || py >= size) continue
              const offset = (py * size + px) * 4
              pixels[offset] = 255
              pixels[offset + 1] = 255
              pixels[offset + 2] = 255
              pixels[offset + 3] = 255
            }
          }
        }
      }
    }
    cursorX += glyphWidth + spacing
  }
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0
    Buffer.from(pixels.buffer, pixels.byteOffset + y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Cache one rendered icon. Changes above the label cap still update the
 * accessible description, without re-encoding the same PNG. */
export function createTaskbarBadge(
  getWindow: () => BrowserWindow | null,
  nativeImage: Pick<typeof import('electron').nativeImage, 'createFromBuffer'>,
) {
  let cached: { label: string; image: Electron.NativeImage } | undefined
  /**
   * Windows taskbar overlay badge (host-edges electron-edges setBadge win32 hook):
   * count <= 0 clears the overlay; positive counts render the red disc / white count icon.
   * Returns the honest applied result; failures carry a reason and never throw.
   */
  return function applyTaskbarOverlayBadge(count: number): HostSetBadgeResult {
    const win = getWindow()
    if (win === null || win.isDestroyed())
      return { applied: false, reason: 'no main window for the taskbar overlay badge' }
    try {
      if (count <= 0) {
        win.setOverlayIcon(null, '')
        return { applied: true }
      }
      const label = count > 99 ? '99+' : String(count)
      const image =
        cached?.label === label
          ? cached.image
          : nativeImage.createFromBuffer(renderOverlayBadgePng(label), { scaleFactor: 2 })
      if (image.isEmpty()) return { applied: false, reason: 'taskbar overlay badge image is empty' }
      if (cached?.label !== label) cached = { label, image }
      win.setOverlayIcon(image, String(count))
      return { applied: true }
    } catch (error) {
      return { applied: false, reason: describeUnknownError(error) }
    }
  }
}
