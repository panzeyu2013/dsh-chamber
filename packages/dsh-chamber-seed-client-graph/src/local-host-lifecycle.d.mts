// The launcher resolves the installed dsh module at runtime. Its Context type is intentionally opaque here.
export function installLocalHostLifecycle(ctx: unknown, controller?: { shutdown(code: number): Promise<void> }): void
