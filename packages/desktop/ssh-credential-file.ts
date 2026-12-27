import { dirname } from 'node:path'
import { INSTANCE_ID_PATTERN } from './transport-provider.ts'
import { isCredentialBinding } from './credential-binding.ts'
import { isPlainRecord } from './store-file-hygiene.ts'
import { atomicWritePrivateFileNoFollow, ensurePrivateDirectoryNoFollow } from './control-plane-module.ts'
/**
 * 凭据镜像的加密边界，形状与 gateway 的 SecretCryptoAdapter 相同（刻意不共享类型：
 * 两个 store 的**可用性策略**不同，共享一个"可选"类型只会让调用点误以为语义一致）。
 * `decrypt` 必须对非本适配器产出的 blob 抛错——带 safeStorage 判别符却解不开 = 损坏。
 */
export interface SshCredentialCryptoAdapter {
  isAvailable(): boolean
  encrypt(plain: string): string
  decrypt(blob: string): string
}

/** 文件级持久化判别符：密文与明文永不靠字符形状猜测。 */
export type SshCredentialStorage = 'safeStorage' | 'plaintext'

/** 一条凭据：密码 + 它被写入时的 SSH endpoint 绑定（崩溃窗口 fail-closed 的锚）。 */
export interface SshCredentialEntry {
  password: string
  binding: string
}

/** 结构上已通过校验的文档（值仍是存储形态，未解密）。 */
interface SshCredentialDocument {
  storage: SshCredentialStorage
  passwords: Record<string, string>
  bindings: Record<string, string>
}

/** 结构/格式校验：schemaVersion 2（无判别符 = 明文）或 3（显式 storage），表形状与 id/binding 白名单。 */
export function parseDocument(parsed: unknown): SshCredentialDocument | null {
  if (!isPlainRecord(parsed)) return null
  if (!isPlainRecord(parsed.passwords) || !isPlainRecord(parsed.bindings)) return null
  let storage: SshCredentialStorage
  if (parsed.schemaVersion === 2) storage = 'plaintext'
  else if (parsed.schemaVersion === 3 && (parsed.storage === 'safeStorage' || parsed.storage === 'plaintext'))
    storage = parsed.storage
  else return null
  const passwords = parsed.passwords
  const bindings = parsed.bindings
  const passwordIds = Object.keys(passwords)
  if (passwordIds.length !== Object.keys(bindings).length) return null
  const document: SshCredentialDocument = { storage, passwords: Object.create(null), bindings: Object.create(null) }
  for (const id of passwordIds) {
    const value = passwords[id]
    const binding = bindings[id]
    // id 进 /api/i/dsh-<id> 路径段：白名单外的 id（含保留的 'local'）整文件拒绝。
    if (id === 'local' || !INSTANCE_ID_PATTERN.test(id) || typeof value !== 'string' || value === '') return null
    if (!Object.hasOwn(bindings, id) || !isCredentialBinding(binding)) return null
    document.passwords[id] = value
    document.bindings[id] = binding
  }
  return document
}

/** 按文件判别符解码：明文原样返回，密文交给适配器（抛错 = 该文件损坏）。 */
export function decodeEntry(
  value: string,
  storage: SshCredentialStorage,
  crypto: SshCredentialCryptoAdapter,
): string | null {
  if (storage === 'plaintext') return value
  try {
    return crypto.decrypt(value)
  } catch {
    return null
  }
}

/** 原子写回：随机 O_EXCL 0600 tmp → fsync → rename → parent fsync（控制面单源原语）。 */
export function writeCredentialFile(
  file: string,
  next: ReadonlyMap<string, SshCredentialEntry>,
  storage: SshCredentialStorage,
  encode: (plain: string) => string,
): void {
  const passwords: Record<string, string> = Object.create(null)
  const bindings: Record<string, string> = Object.create(null)
  for (const [id, entry] of next) {
    passwords[id] = encode(entry.password)
    bindings[id] = entry.binding
  }
  const payload = `${JSON.stringify({ schemaVersion: 3, storage, passwords, bindings }, undefined, 2)}\n`
  ensurePrivateDirectoryNoFollow(dirname(file), 0o700)
  atomicWritePrivateFileNoFollow(file, payload, { mode: 0o600 })
}
