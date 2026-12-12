// POSIX process groups owned by the test supervisor.
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

export const TEST_SUPERVISOR_PID = 'DSH_TEST_SUPERVISOR_PID'
export const TEST_GROUP_MESSAGE = 'dsh-test-process-group'

export function signalTestGroup(group, signal) {
  if (!Number.isInteger(group) || group < 2) return false
  try {
    process.kill(-group, signal)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    // Darwin can deny group signals while members are exiting. Keep live
    // members pending for the termination sweep and its final liveness check.
    if (error.code === 'EPERM') return liveTestGroups([group]).has(group)
    throw new Error('could not signal test process group ' + group + ': ' + error.message, { cause: error })
  }
}

function processTable() {
  const output = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,ppid=,pgid=,uid=,stat='], { encoding: 'utf8' })
  return output
    .trim()
    .split('\n')
    .map(line => {
      const [pid, parent, group, uid, state] = line.trim().split(/\s+/u)
      return { pid: Number(pid), parent: Number(parent), group: Number(group), uid: Number(uid), state }
    })
}

function liveTestGroups(groups) {
  const wanted = new Set(groups)
  return new Set(
    processTable()
      .filter(({ group, state }) => wanted.has(group) && !state?.startsWith('Z'))
      .map(({ group }) => group),
  )
}

/** Include separately detached groups whose members still descend from our commands. */
export function testGroupsBelow(roots) {
  const uid = process.geteuid()
  const processes = processTable().filter(row => row.uid === uid)
  const groupIds = new Set(roots)
  const descendants = new Set(roots)
  let changed
  do {
    changed = false
    for (const { pid, parent, group } of processes) {
      if (descendants.has(pid) || !(descendants.has(parent) || groupIds.has(group))) continue
      descendants.add(pid)
      if (group > 1) groupIds.add(group)
      changed = true
    }
  } while (changed)
  return groupIds
}

/** Drain ordinary children, then force-stop any surviving members before releasing their files. */
export async function stopTestGroups(groups) {
  let pending = [...groups].filter(group => signalTestGroup(group, 'SIGTERM'))
  for (let attempt = 0; pending.length > 0 && attempt < 10; ++attempt) {
    await sleep(40)
    pending = pending.filter(group => signalTestGroup(group, 0))
  }
  if (pending.length > 0) {
    pending = [...liveTestGroups(pending)].filter(group => signalTestGroup(group, 'SIGKILL'))
  }
  if (pending.length === 0) return
  for (let attempt = 0; attempt < 10; ++attempt) {
    await sleep(40)
    if (liveTestGroups(pending).size === 0) return
  }
  throw new Error('test process groups did not stop: ' + pending.join(', '))
}
