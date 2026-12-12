/** Durable source-proof file seam; lifecycle and flush policy belong to notification-sources.ts. */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { SourceProofStoreSeam } from './notifications.ts'
import { describeUnknownError } from './deep-link.ts'

/** <userData>/notification-source-proofs.json（design 19 §3.6：跨宿主重启存活、传输身份编辑轮换；只存 identity 摘要）。 */
export function notificationSourceProofsFilePath(userData: string): string {
  return path.join(userData, 'notification-source-proofs.json')
}

/** 与回执同纪律（0600、临时文件 + rename 原子替换）；读失败=空名册（一次轮换），写失败只告警。 */
export function notificationSourceProofsSeam(file: string): SourceProofStoreSeam {
  return {
    load: () => {
      try {
        return readFileSync(file, 'utf8')
      } catch {
        return null
      }
    },
    save: text => {
      const temporary = file + '.tmp'
      try {
        writeFileSync(temporary, text, { mode: 0o600 })
        renameSync(temporary, file)
      } catch (error) {
        console.warn('[dsh-chamber] 来源证明持久化失败（保留 dirty，下一个提交点重试）:', describeUnknownError(error))
        throw error
      }
    },
  }
}
