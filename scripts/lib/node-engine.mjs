/** 仓库只声明稳定版区间。允许 v 前缀和构建元数据，拒绝预发布及残缺版本。 */
function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/u.exec(value)
  if (!match) return null
  const parts = match.slice(1).map(Number)
  return parts.every(Number.isSafeInteger) ? parts : null
}
/** 三元素版本比较。 */
function compareVersion(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1
  }
  return 0
}
/** 只接受本仓 pin 用到的区间形状：`^x.y.z || >=a.b.c`（未知子句即不满足）。 */
export function satisfiesEngines(version, range) {
  const parsed = parseVersion(version)
  if (parsed === null || typeof range !== 'string') return false
  return range.split('||').some(clause => {
    const match = /^(\^|>=)(\d+\.\d+\.\d+)$/u.exec(clause.trim())
    if (!match) return false
    const floor = parseVersion(match[2])
    if (!floor || compareVersion(parsed, floor) < 0) return false
    if (match[1] === '>=') return true
    // ^ 固定到第一个非零分量，^0.0.0 只匹配自身。
    const fixed = floor[0] ? 1 : floor[1] ? 2 : 3
    return floor.slice(0, fixed).every((part, index) => parsed[index] === part)
  })
}
