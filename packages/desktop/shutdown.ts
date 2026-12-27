export interface ShutdownLeg {
  label: string
  run(): void | Promise<unknown>
}

/**
 * 退出清理并行编排：dispose 与 cp.stop 两条腿同时启动、一起等待（allSettled——任一腿
 * 失败只 loud，不阻断另一条腿、不改变调用方/退出码语义）。串行会把退出耗时变成两者
 * 之和，cp.stop 可能还没开始就撞 4.5s 内部硬顶，留下孤儿进程。
 *
 * legs.map 在等待任何一条结算之前已同步启动每条腿（async IIFE 首个 await 之前的
 * run() 立即执行）；allSettled 只负责收尾。本函数从不 reject。
 */
export async function settleShutdownLegs(
  legs: readonly ShutdownLeg[],
  onLegError: (label: string, error: unknown) => void,
): Promise<void> {
  await Promise.allSettled(
    legs.map(async ({ label, run }) => {
      try {
        await run()
      } catch (error) {
        onLegError(label, error)
      }
    }),
  )
}
